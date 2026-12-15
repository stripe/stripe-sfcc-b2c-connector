/* eslint-env es6 */
/* eslint-disable no-plusplus */
/* global empty, dw */

'use strict';

const CustomObjectMgr = require('dw/object/CustomObjectMgr');
const Transaction = require('dw/system/Transaction');
const PaymentTransaction = require('dw/order/PaymentTransaction');
const OrderMgr = require('dw/order/OrderMgr');
const Resource = require('dw/web/Resource');
const Status = require('dw/system/Status');
const Logger = require('dw/system/Logger');
const Order = require('dw/order/Order');
const Site = require('dw/system/Site');
const Money = require('dw/value/Money');

const stripeLogger = Logger.getLogger('stripe_payments_job', 'stripe');
const logger = Logger.getLogger('Stripe', 'stripe');
const stripeHooks = require('*/cartridge/scripts/stripe/helpers/stripeHooks');

const NOTIFICATIONS_CUSTOM_OBJECT_TYPE = 'StripeWebhookNotifications';

/**
* checks if Update SFCC Invoice on Stripe charge.refunded Webhook notification options is enabled from Site Prefs
* @returns {bool} true if stripeUpdateInvoiceOnRefundWebhook is enabled
*/
function isStripeUpdateInvoiceOnRefundWebhookEnabled() {
    return Site.current.getCustomPreferenceValue('stripeUpdateInvoiceOnRefundWebhook');
}

/**
* Send email with order status update to the customer.
*
* @param {dw.order.Order} order - Order to send email for
* @param {string} templateName - ISML template to use
* @param {string} subject - Email subject line
* @returns {dw.system.Status} - Status of sending the email
*/
function sendMail(order, templateName, subject) {
    const Mail = require('dw/net/Mail');
    const Template = require('dw/util/Template');
    const HashMap = require('dw/util/HashMap');

    if (!order || !templateName) {
        return new Status(Status.ERROR);
    }

    const mail = new Mail();
    mail.addTo(order.getCustomerEmail());
    mail.setSubject(subject || Resource.msg('order.orderconfirmation-email.001', 'order', null));
    mail.setFrom(Site.getCurrent().getCustomPreferenceValue('customerServiceEmail') || 'no-reply@salesforce.com');

    const context = new HashMap();
    context.put('Order', order);

    const template = new Template(templateName);
    const content = template.render(context).text;
    mail.setContent(content, 'text/html', 'UTF-8');

    return mail.send();
}

/**
 * Parses the Stripe event stored on a notification.
 * @param {dw.object.CustomObject} stripeNotificationObject - Notification CO
 * @returns {Object|null} - Stripe event, or null if unreadable
 */
function parseEvent(stripeNotificationObject) {
    try {
        return JSON.parse(stripeNotificationObject.custom.stripeWebhookData);
    } catch (e) {
        return null;
    }
}

/**
 * Lets an app.stripe.webhook.event hook process a notification instead of the connector.
 * @param {dw.object.CustomObject} stripeNotificationObject - Notification CO
 * @returns {boolean} - True if the hook handled it (CO set to PROCESSED)
 */
function isHandledByHook(stripeNotificationObject) {
    if (!stripeHooks.decide('app.stripe.webhook.event', 'beforeProcess', stripeNotificationObject, parseEvent(stripeNotificationObject)).handled) {
        return false;
    }

    Transaction.wrap(function () {
        stripeNotificationObject.custom.processingStatus = 'PROCESSED'; // eslint-disable-line no-param-reassign
    });
    stripeLogger.info('Notification {0} ({1}) processed by an app.stripe.webhook.event hook',
        stripeNotificationObject.custom.stripeEventId, stripeNotificationObject.custom.stripeType);
    return true;
}

/**
 * Marks a notification the job cannot process, so later runs stop querying it.
 * @param {dw.object.CustomObject} stripeNotificationObject - Notification CO
 * @param {string} reason - Logged reason
 * @param {boolean} [ownSiteOnly] - Only if the notification names this site
 */
function ignoreNotification(stripeNotificationObject, reason, ownSiteOnly) {
    const eventId = stripeNotificationObject.custom.stripeEventId;

    // Notifications are shared by all sites: without a site ID, another site's job may own it
    if (ownSiteOnly && stripeNotificationObject.custom.siteId !== Site.getCurrent().getID()) {
        stripeLogger.info('Notification {0} left in PROCESS for other sites: {1}', eventId, reason);
        return;
    }

    try {
        Transaction.wrap(function () {
            stripeNotificationObject.custom.processingStatus = 'IGNORED'; // eslint-disable-line no-param-reassign
        });
        stripeLogger.info('Notification {0} ({1}) ignored: {2}', eventId, stripeNotificationObject.custom.stripeType, reason);
    } catch (e) {
        logger.warn('Could not set notification {0} to IGNORED (is the metadata imported?): {1}', eventId, e.message);
        return;
    }

    stripeHooks.notify('app.stripe.webhook.event', 'onUnhandledEvent', stripeNotificationObject,
        parseEvent(stripeNotificationObject), { reason: reason });
}

/**
 * Sends the order failed email, unless disabled or sent by an app.stripe.email hook.
 * @param {dw.order.Order} order - Failed or cancelled order
 * @param {Object} event - Stripe event
 * @param {string} reason - payment_failed or review_closed
 * @returns {boolean} - True if the connector sent the email
 */
function sendOrderFailedEmail(order, event, reason) {
    if (stripeHooks.decide('app.stripe.email', 'sendOrderFailed', order, event, { reason: reason }).handled) {
        stripeLogger.info('Order failed email for order {0} handled by the app.stripe.email hook', order.orderNo);
        return false;
    }

    // null when the metadata is not imported: keeps sending
    if (Site.current.getCustomPreferenceValue('stripeSendFailedOrderEmail') === false) {
        return false;
    }

    try {
        return sendMail(order, 'stripe/mail/orderfailed', Resource.msg('order.orderfailed-email.001', 'stripe', null)).status === Status.OK;
    } catch (e) {
        logger.error('Order failed email for order {0} failed: {1}', order.orderNo, e.message);
        return false;
    }
}

/**
 * Retrieves the payment instrument using Stripe alternative payment method for
 * an order.
 *
 * @param {dw.order.Order} order - Order to get the payment isntrument for
 * @return {paymentInstrument} - Stripe APM payment instrument if found or null otherwise
 */
function getStripeAPMPaymentInstrument(order) {
    for (let i = 0; i < order.paymentInstruments.length; i++) {
        let paymentInstrument = order.paymentInstruments[i];
        let paymentTransaction = paymentInstrument.paymentTransaction;
        let paymentProcessor = paymentTransaction && paymentTransaction.paymentProcessor;

        if (paymentProcessor && 'STRIPE_APM'.equals(paymentProcessor.ID)) {
            return paymentInstrument;
        }
    }

    return null;
}

/**
 * Retrieves Stripe customer ID from customer profile associated with a given order.
 *
 * @param {dw.order.Order} order - Order to get Stripe customer ID from
 * @returns {string} - Stripe customer ID if available or null;
 */
function getStripeCustomerIdFromOrder(order) {
    const orderCustomer = order.getCustomer();
    var stripeCustomerId = null;

    if (orderCustomer && orderCustomer.profile && ('stripeCustomerID' in orderCustomer.profile.custom) && orderCustomer.profile.custom.stripeCustomerID) {
        stripeCustomerId = orderCustomer.profile.custom.stripeCustomerID;
    }

    return stripeCustomerId;
}

/**
 * Creates a charge for a given update.
 *
 * @param {dw.object.CustomObject} stripeNotificationObject - Notification CO
 * @param {dw.order.Order} order - Order for which to create charge for
 * @param {dw.order.OrderPaymentInstrument} stripePaymentInstrument - Stripe payment instrument
 */
function createCharge(stripeNotificationObject, order, stripePaymentInstrument) {
    // The source was already charged for this order (redelivered / re-stored source.chargeable
    // event, or a retry after a failure following the charge). Never charge it a second time.
    if (stripePaymentInstrument.custom.stripeChargeID) {
        Transaction.wrap(function () {
            stripeNotificationObject.custom.processingStatus = 'PROCESSED'; // eslint-disable-line
        });
        stripeLogger.info('Charge {0} already exists for order {1}, skipping CO event id {2}, source {3}', stripePaymentInstrument.custom.stripeChargeID, order.orderNo, stripeNotificationObject.custom.stripeEventId, stripeNotificationObject.custom.stripeSourceId);
        return;
    }

    var customerEmail = order.getCustomerEmail();

    var createChargePayload = {
        amount: stripeNotificationObject.custom.amount,
        currency: stripeNotificationObject.custom.currency,
        source: stripeNotificationObject.custom.stripeSourceId,
        description: 'Charge for ' + customerEmail + ', order ' + order.orderNo
    };

    var stripeCustomerId = stripePaymentInstrument.custom.stripeCustomerID || getStripeCustomerIdFromOrder(order);

    if (stripeCustomerId) {
        createChargePayload.customer = stripeCustomerId;
    }

    const stripeService = require('*/cartridge/scripts/stripe/services/stripeService');

    // If this job retries the same charge, Stripe returns the original charge instead of creating a new one.
    const idempotencyKey = require('*/cartridge/scripts/stripe/helpers/idempotencyHelper')
        .buildKey('source-charge', order.orderNo + '-' + stripeNotificationObject.custom.stripeSourceId, createChargePayload);

    var charge;
    try {
        charge = stripeService.charges.create(createChargePayload, idempotencyKey);
    } catch (e) {
        stripeLogger.info('Unsuccessful charge for order {0}, CO event id {1}, source {2} message {3}', order.orderNo, stripeNotificationObject.custom.stripeEventId, stripeNotificationObject.custom.stripeSourceId, e.message);

        const httpStatus = e.callResult && e.callResult.error;
        if (httpStatus >= 400 && httpStatus < 500 && httpStatus !== 409 && httpStatus !== 429) {
            Transaction.wrap(function () {
                stripeNotificationObject.custom.processingStatus = 'FAIL_OR_CANCEL'; // eslint-disable-line
            });
        }
        return;
    }

    Transaction.wrap(function () {
        stripePaymentInstrument.custom.stripeChargeID = charge.id; // eslint-disable-line
        stripeNotificationObject.custom.processingStatus = 'PROCESSED'; // eslint-disable-line
    });

    try {
        Transaction.wrap(function () {
            if (order.status.value === Order.ORDER_STATUS_CREATED) {
                OrderMgr.placeOrder(order);
            }

            if (charge.balance_transaction && stripePaymentInstrument.paymentTransaction) {
                stripePaymentInstrument.paymentTransaction.transactionID = charge.balance_transaction;  // eslint-disable-line
                stripePaymentInstrument.paymentTransaction.type = PaymentTransaction.TYPE_CAPTURE;  // eslint-disable-line
            }

            // Note: the Export ready and Paid status will be updated with further 'charge.succeeded' notification
            order.custom.stripeIsPaymentIntentInReview = false; // eslint-disable-line no-param-reassign
        });
        stripeLogger.info('Charge was successfull for order {0}, CO event id {1}, source {2}', order.orderNo, stripeNotificationObject.custom.stripeEventId, stripeNotificationObject.custom.stripeSourceId);
    } catch (e) {
        logger.error('Charge {0} created for order {1} but updating the order failed: {2}', charge.id, order.orderNo, e.message);
    }
}

/**
 * Failes an order for a given notification.
 *
 * @param {dw.object.CustomObject} stripeNotificationObject - Notification CO
 * @param {dw.order.Order} order - Order to fail
 * @param {dw.order.OrderPaymentInstrument} stripePaymentInstrument - Stripe payment instrument
 */
function failOrder(stripeNotificationObject, order) {
    // If the order is failed, do not try to fail it (or email the customer) again
    if (order.status.value === Order.ORDER_STATUS_FAILED) {
        Transaction.wrap(function () {
            stripeNotificationObject.custom.processingStatus = 'FAIL_OR_CANCEL'; // eslint-disable-line
        });
        return;
    }

    // Only CREATED orders can be failed: a late failure (e.g. an earlier declined attempt) must not email the shopper
    if (order.status.value !== Order.ORDER_STATUS_CREATED) {
        Transaction.wrap(function () {
            order.addNote('Stripe Processing Job Note', 'Payment failure notification ' + stripeNotificationObject.custom.stripeEventId + ' ignored: the order is already placed or cancelled.');
            stripeNotificationObject.custom.processingStatus = 'PROCESSED'; // eslint-disable-line
        });
        stripeLogger.info('Payment failure notification {0} ignored for order {1} in status {2}', stripeNotificationObject.custom.stripeEventId, order.orderNo, order.status.displayValue);
        return;
    }

    var chargeJSON = JSON.parse(stripeNotificationObject.custom.stripeWebhookData);
    var failedDetailsForOrder = {
        failure_code: chargeJSON.data.object.failure_code ? chargeJSON.data.object.failure_code : '',
        failure_message: chargeJSON.data.object.failure_message ? chargeJSON.data.object.failure_message : '',
        fraud_details: chargeJSON.data.object.fraud_details ? chargeJSON.data.object.fraud_details : '',
        outcome: chargeJSON.data.object.outcome ? chargeJSON.data.object.outcome : ''
    };

    var orderFailed = Transaction.wrap(function () {
        order.addNote('Stripe Processing Job Note(failed details)', JSON.stringify(failedDetailsForOrder));
        var failStatus = OrderMgr.failOrder(order, true);
        if (failStatus.isError()) {
            stripeLogger.info('\n' + failStatus.message);
            logger.error('Error: {0}', failStatus.message);
        } else {
            stripeLogger.info('\nSuccessfully set order status to failed');
        }

        stripeNotificationObject.custom.processingStatus = 'FAIL_OR_CANCEL';  // eslint-disable-line
        return !failStatus.isError();
    });

    require('*/cartridge/scripts/stripe/helpers/checkoutHelper').cancelBankTransferPaymentIntent(order);

    var emailSent = false;
    if (orderFailed) {
        stripeHooks.notify('app.stripe.order.failed', 'onOrderFailed', order, chargeJSON, { reason: 'payment_failed' });
        emailSent = sendOrderFailedEmail(order, chargeJSON, 'payment_failed');
    }

    stripeLogger.info('\nSuccessfully proccesed CO with event id: {0}, source id: {1}, updated SFCC order status to "FAILED". Set up CO processingStatus to {2}, email send - {3}', stripeNotificationObject.custom.stripeEventId, stripeNotificationObject.custom.stripeSourceId, 'FAIL_OR_CANCEL', emailSent);
}

/**
 * @param {dw.order.Order} order - Order to check
 * @returns {boolean} - True if the order is placed (New, Open or Completed)
 */
function isOrderPlaced(order) {
    const orderStatus = order.status.value;
    return orderStatus === Order.ORDER_STATUS_NEW || orderStatus === Order.ORDER_STATUS_OPEN || orderStatus === Order.ORDER_STATUS_COMPLETED;
}

/**
 * Places and confirms an order for a successful payment. Must be called in a transaction.
 * @param {dw.object.CustomObject} stripeNotificationObject - Notification CO
 * @param {dw.order.Order} order - Order to confirm
 * @param {boolean} [paymentReceived] - False if the payment is only authorized
 * @returns {boolean} - True if the order was confirmed by this call, false otherwise
 */
function confirmPaidOrder(stripeNotificationObject, order, paymentReceived) {
    const orderStatus = order.status.value;
    const markPaid = paymentReceived !== false;

    stripeNotificationObject.custom.processingStatus = 'PROCESSED'; // eslint-disable-line

    if (orderStatus === Order.ORDER_STATUS_FAILED || orderStatus === Order.ORDER_STATUS_CANCELLED) {
        order.addNote('Stripe Processing Job Note', 'Successful payment notification ' + stripeNotificationObject.custom.stripeEventId + ' received for a failed or cancelled order. Manual review required.');
        logger.warn('Successful payment notification {0} received for failed or cancelled order {1}, order not updated.', stripeNotificationObject.custom.stripeEventId, order.orderNo);
        return false;
    }

    const isPlaced = isOrderPlaced(order);

    if (isPlaced && (!markPaid || order.paymentStatus.value === Order.PAYMENT_STATUS_PAID)) {
        return false;
    }

    if (!isPlaced) {
        // Already flagged by the other event of this payment (charge.succeeded / payment_intent.succeeded)
        if (order.custom.stripePlaceOrderFailed) {
            return false;
        }

        var placeOrderStatus = OrderMgr.placeOrder(order);
        if (placeOrderStatus.isError()) {
            // The payment succeeded: keep the order for manual review instead of failing it
            order.addNote('Stripe Processing Job Note', 'Payment notification ' + stripeNotificationObject.custom.stripeEventId + ' received but the order could not be placed: ' + placeOrderStatus.message + '. Manual review required.');
            try {
                order.custom.stripePlaceOrderFailed = true; // eslint-disable-line no-param-reassign
            } catch (e) {
                logger.warn('Could not set stripePlaceOrderFailed (is the metadata imported?): {0}', e.message);
            }
            logger.error('Order {0} was paid (event {1}) but could not be placed: {2}', order.orderNo, stripeNotificationObject.custom.stripeEventId, placeOrderStatus.message);
            return false;
        }
    }

    // Fraud hook returned 'flag' at submit: placed as not confirmed and confirmed after review, as in base SFRA
    if (!order.custom.stripeFraudFlagged) {
        order.setConfirmationStatus(Order.CONFIRMATION_STATUS_CONFIRMED);
    } else if (!isPlaced) {
        order.setConfirmationStatus(Order.CONFIRMATION_STATUS_NOTCONFIRMED);
    }
    if (markPaid) {
        order.setPaymentStatus(Order.PAYMENT_STATUS_PAID);
    }

    // Never move an order that was already exported back to READY (it would be exported again)
    if (order.exportStatus.value === Order.EXPORT_STATUS_NOTEXPORTED) {
        order.setExportStatus(Order.EXPORT_STATUS_READY);
    }

    return true;
}

/**
 * Sends the order confirmation email.
 * @param {dw.order.Order} order - Placed order
 * @param {Object} event - Stripe event
 * @returns {boolean} - True if the email was sent
 */
function sendOrderConfirmationEmail(order, event) {
    if (stripeHooks.decide('app.stripe.email', 'sendOrderConfirmation', order, event).handled) {
        stripeLogger.info('Order confirmation email for order {0} handled by the app.stripe.email hook', order.orderNo);
        return true;
    }

    try {
        if (require('*/cartridge/scripts/stripe/helpers/stripeHelper').isSFRA()) {
            var customerLocaleID = order.getCustomerLocaleID();
            require('*/cartridge/scripts/checkout/checkoutHelpers').sendConfirmationEmail(order, customerLocaleID || 'default');
            return true; // SFRA returns no status
        }

        return sendMail(order, 'mail/orderconfirmation', Resource.msg('order.orderconfirmation-email.001', 'order', null)).status === Status.OK;
    } catch (e) {
        // The order is already placed and the notification processed
        logger.error('Order confirmation email for order {0} failed: {1}', order.orderNo, e.message);
        return false;
    }
}

/**
 * Places an order.
 *
 * @param {dw.object.CustomObject} stripeNotificationObject - Notification CO
 * @param {dw.order.Order} order - Order to place
 * @param {dw.order.OrderPaymentInstrument} stripePaymentInstrument - Stripe payment instrument
 * @param {boolean} [paymentReceived] - False if the payment is only authorized
 */
function placeOrder(stripeNotificationObject, order, stripePaymentInstrument, paymentReceived) { // eslint-disable-line
    var chargeJSON = JSON.parse(stripeNotificationObject.custom.stripeWebhookData);

    // Payment method details (if any) of the charge, on the order's Stripe instrument
    try {
        if (stripePaymentInstrument && chargeJSON && chargeJSON.data && chargeJSON.data.object && chargeJSON.data.object.payment_method_details) {
            Transaction.wrap(function () {
                require('*/cartridge/scripts/stripe/helpers/checkoutHelper').savePaymentMethodDetails(
                    stripePaymentInstrument,
                    chargeJSON.data.object.payment_method_details,
                    chargeJSON.data.object.billing_details && chargeJSON.data.object.billing_details.name
                );
            });
        }

        var stripeChargeOutcomeData = (chargeJSON && chargeJSON.data && chargeJSON.data.object && chargeJSON.data.object.outcome) || null;

        if (stripeChargeOutcomeData && !empty(stripeChargeOutcomeData.risk_level)) {
            Transaction.wrap(function () {
                order.custom.stripeRiskLevel = chargeJSON.data.object.outcome.risk_level;
            });
        }

        if (stripeChargeOutcomeData && stripeChargeOutcomeData.risk_score !== null && stripeChargeOutcomeData.risk_score !== undefined) {
            Transaction.wrap(function () {
                order.custom.stripeRiskScore = String(chargeJSON.data.object.outcome.risk_score); // string attribute
            });
        }
    } catch (e) {
        logger.error('Error saving payment method details or risk outcome for order {0}: {1}', order.orderNo, e.message);
    }

    const wasPlaced = isOrderPlaced(order);
    var orderConfirmed = Transaction.wrap(function () {
        /*
        stripePaymentInstrument.paymentTransaction.transactionID = chargeJSON.data.object.balance_transaction; // eslint-disable-line
        stripePaymentInstrument.paymentTransaction.type = PaymentTransaction.TYPE_CAPTURE; // eslint-disable-line
        stripePaymentInstrument.custom.stripeChargeID = chargeJSON.data.object.id; // eslint-disable-line
        stripePaymentInstrument.paymentTransaction.custom.stripeChargeId = chargeJSON.data.object.id; // eslint-disable-line
        stripePaymentInstrument.paymentTransaction.custom.stripeChargeOutcomeData = JSON.stringify(chargeJSON.data.object.outcome ? chargeJSON.data.object.outcome : {}); // eslint-disable-line
        stripePaymentInstrument.paymentTransaction.custom.stripeJsonData = stripeNotificationObject.custom.stripeWebhookData; // eslint-disable-line
        */
        return confirmPaidOrder(stripeNotificationObject, order, paymentReceived);
    });

    if (!orderConfirmed) {
        stripeLogger.info('CO with event id: {0}, source id: {1} processed, order {2} not updated (already paid, failed or could not be placed)', stripeNotificationObject.custom.stripeEventId, stripeNotificationObject.custom.stripeSourceId, order.orderNo);
        return;
    }

    // Already placed earlier (e.g. authorized, now captured): the confirmation email was sent then
    if (wasPlaced) {
        stripeHooks.notify('app.stripe.order.paid', 'onOrderPaid', order, chargeJSON);
        stripeLogger.info('CO with event id: {0} processed, order {1} marked as paid', stripeNotificationObject.custom.stripeEventId, order.orderNo);
        return;
    }

    stripeHooks.notify('app.stripe.order.placed', 'onOrderPlaced', order, chargeJSON,
        { paid: order.paymentStatus.value === Order.PAYMENT_STATUS_PAID });

    // processNotificationObject only gets here for orders with a STRIPE_APM instrument
    var emailSent = sendOrderConfirmationEmail(order, chargeJSON);

    stripeLogger.info('Successfully proccesed CO with event id: {0}, source id: {1} , updated SFCC order status to "EXPORT_STATUS_READY". Set up CO processingStatus to {2}, email send - {3}', stripeNotificationObject.custom.stripeEventId, stripeNotificationObject.custom.stripeSourceId, 'PROCESSED', emailSent);
}

/**
 * Process Charge Refunded notification
 *
 * @param {dw.object.CustomObject} stripeNotificationObject - Notification CO
 * @param {dw.order.Order} order - Order to place
 * @param {dw.order.OrderPaymentInstrument} stripePaymentInstrument - Stripe payment instrument
 */
function processChargeRefunded(stripeNotificationObject, order, stripePaymentInstrument) {
    var chargeRefundedJSON = JSON.parse(stripeNotificationObject.custom.stripeWebhookData);

    // amount_refunded is the charge's running total; this event's refund is the increase
    const previousAttributes = chargeRefundedJSON.data.previous_attributes;
    const previouslyRefunded = previousAttributes && typeof previousAttributes.amount_refunded === 'number'
        ? previousAttributes.amount_refunded : 0;
    const amountRefunded = chargeRefundedJSON.data.object.amount_refunded - previouslyRefunded;
    const currencyCode = order.getCurrencyCode();
    const moneyRefunded = new Money(require('*/cartridge/scripts/stripe/helpers/currencyHelper').fromStripeAmount(amountRefunded, currencyCode), currencyCode);

    Transaction.wrap(function () {
        const noteTitle = Resource.msg('order.amountrefunded', 'stripe', null);
        const noteMessage = Resource.msgf('order.amountrefundedmsg', 'stripe', null, moneyRefunded.toString(), order.getOrderNo());

        order.addNote(noteTitle, noteMessage);

        /*
         * Note: SFCC Invoice can be updated only when Order post-processing APIs is enabled in SFCC
         *
         * Order post-processing APIs (gillian) are now inactive by default and will throw an exception if accessed.
         * Activation needs preliminary approval by Product Management. Please contact support in this case.
         */
        if (isStripeUpdateInvoiceOnRefundWebhookEnabled()) {
            try {
                var invoices = order.getInvoices();
                var invoice = null;

                if (invoices === null || invoices === undefined || invoices.length === 0) {
                    var invoiceNum = order.getInvoiceNo();
                    var shippingOrderTab = order.createShippingOrder();
                    invoice = shippingOrderTab.createInvoice(invoiceNum);
                } else {
                    invoice = invoices[0];
                }

                invoice.addRefundTransaction(stripePaymentInstrument, moneyRefunded);
            } catch (e) {
                logger.error('Error: {0}', e.message);
            }
        }

        stripeNotificationObject.custom.processingStatus = 'PROCESSED'; // eslint-disable-line
    });

    stripeHooks.notify('app.stripe.order.refunded', 'onRefunded', order, chargeRefundedJSON, {
        amountRefunded: moneyRefunded,
        fullyRefunded: chargeRefundedJSON.data.object.refunded === true
    });
}

/**
 * Places an order after review.
 *
 * @param {dw.object.CustomObject} stripeNotificationObject - Notification CO
 * @param {dw.order.Order} order - Order to place
 * @param {Object} paymentIntent - Payment Intent of the review
 */
function placeOrderAfterReview(stripeNotificationObject, order, paymentIntent) {
    var event = JSON.parse(stripeNotificationObject.custom.stripeWebhookData);
    const wasPlaced = isOrderPlaced(order);
    // With manual capture the approved payment is only authorized (requires_capture), not paid
    const paymentReceived = paymentIntent.status === 'succeeded';
    var orderConfirmed = Transaction.wrap(function () {
        return confirmPaidOrder(stripeNotificationObject, order, paymentReceived);
    });

    if (!orderConfirmed) {
        stripeLogger.info('CO with event id: {0} processed, order {1} not updated (already paid, failed or could not be placed)', stripeNotificationObject.custom.stripeEventId, order.orderNo);
        return;
    }

    // Placed (authorized) while the review was open: the confirmation email was sent then
    if (wasPlaced) {
        stripeHooks.notify('app.stripe.order.paid', 'onOrderPaid', order, event);
        stripeLogger.info('Review approved, order {0} marked as paid', order.orderNo);
        return;
    }

    stripeHooks.notify('app.stripe.order.placed', 'onOrderPlaced', order, event,
        { paid: order.paymentStatus.value === Order.PAYMENT_STATUS_PAID });
    var emailSent = sendOrderConfirmationEmail(order, event);

    stripeLogger.info('Successfully proccesed CO with event id: {0}, source id: {1} , updated SFCC order status to "EXPORT_STATUS_READY". Set up CO processingStatus to {2}, email send - {3}', stripeNotificationObject.custom.stripeEventId, stripeNotificationObject.custom.stripeSourceId, 'PROCESSED', emailSent);
}

/**
 * Cancels a placed order whose review closed with a refund or dispute.
 * @param {dw.object.CustomObject} stripeNotificationObject - Notification CO
 * @param {dw.order.Order} order - Placed order
 */
function cancelOrderAfterReview(stripeNotificationObject, order) {
    const event = JSON.parse(stripeNotificationObject.custom.stripeWebhookData);
    const closedReason = event.data.object.closed_reason;
    const notePrefix = 'Review closed (' + closedReason + ') after the order was placed: ';
    const wasCancelled = order.status.value === Order.ORDER_STATUS_CANCELLED;
    var cancelled = false;

    Transaction.wrap(function () {
        order.setPaymentStatus(Order.PAYMENT_STATUS_NOTPAID);
        stripeNotificationObject.custom.processingStatus = 'FAIL_OR_CANCEL'; // eslint-disable-line

        if (wasCancelled) {
            return;
        }

        // The OMS owns an exported order
        if (order.exportStatus.value === Order.EXPORT_STATUS_EXPORTED) {
            order.addNote('Stripe Processing Job Note', notePrefix + 'the order was already exported. Cancel it in the OMS.');
            return;
        }

        var cancelStatus = OrderMgr.cancelOrder(order);
        cancelled = !cancelStatus.isError();
        order.addNote('Stripe Processing Job Note', notePrefix + (cancelled ? 'order cancelled.' : 'the order could not be cancelled (' + cancelStatus.message + '). Manual review required.'));
    });

    // Also for an exported order, which the merchant must cancel in the OMS
    if (!wasCancelled) {
        stripeHooks.notify('app.stripe.order.failed', 'onOrderFailed', order, event, { reason: 'review_closed' });
    }

    if (!cancelled) {
        logger.warn('Review closed ({0}) for placed order {1}, order not cancelled: manual review required', closedReason, order.orderNo);
        return;
    }

    var emailSent = sendOrderFailedEmail(order, event, 'review_closed');
    stripeLogger.info('Review closed ({0}): order {1} cancelled, email send - {2}', closedReason, order.orderNo, emailSent);
}

/**
 * Checks if a review closed as 'refunded' left part of its charge unrefunded.
 * @param {Object} review - Stripe review
 * @returns {boolean} - True for a partial refund
 */
function isPartialRefundReview(review) {
    if (review.closed_reason !== 'refunded' || !review.charge) {
        return false;
    }

    const chargeId = typeof review.charge === 'string' ? review.charge : review.charge.id;
    return require('*/cartridge/scripts/stripe/services/stripeService').charges.retrieve(chargeId).refunded !== true;
}

/**
 * Fail an order after review.
 *
 * @param {dw.object.CustomObject} stripeNotificationObject - Notification CO
 * @param {dw.order.Order} order - Order to place
 */
function failOrderAfterReview(stripeNotificationObject, order) {
    // If the order is failed, do not try to fail it (or email the customer) again
    if (order.status.value === Order.ORDER_STATUS_FAILED) {
        Transaction.wrap(function () {
            stripeNotificationObject.custom.processingStatus = 'FAIL_OR_CANCEL'; // eslint-disable-line
        });
        return;
    }

    // Placed while the review was open: it can only be cancelled
    if (order.status.value !== Order.ORDER_STATUS_CREATED) {
        // A partial refund (e.g. one line item) also closes the review as 'refunded': the payment mostly stands
        if (isPartialRefundReview(JSON.parse(stripeNotificationObject.custom.stripeWebhookData).data.object)) {
            Transaction.wrap(function () {
                order.addNote('Stripe Processing Job Note', 'Review closed (refunded) after the order was placed, with a partial refund: order kept.');
                stripeNotificationObject.custom.processingStatus = 'PROCESSED'; // eslint-disable-line no-param-reassign
            });
            stripeLogger.info('Review closed (refunded) for order {0} with a partial refund: order kept', order.orderNo);
            return;
        }

        cancelOrderAfterReview(stripeNotificationObject, order);
        return;
    }

    var orderFailed = Transaction.wrap(function () {
        order.addNote('Stripe Processing Job Note(failed details)', stripeNotificationObject.custom.stripeWebhookData);
        var failStatus = OrderMgr.failOrder(order, true);
        if (failStatus.isError()) {
            stripeLogger.info('\n' + failStatus.message);
            logger.error('Error: {0}', failStatus.message);
        } else {
            stripeLogger.info('\nSuccessfully set order status to failed');
        }

        order.setPaymentStatus(Order.PAYMENT_STATUS_NOTPAID);
        stripeNotificationObject.custom.processingStatus = 'FAIL_OR_CANCEL';  // eslint-disable-line
        return !failStatus.isError();
    });

    var emailSent = false;
    if (orderFailed) {
        var event = JSON.parse(stripeNotificationObject.custom.stripeWebhookData);
        stripeHooks.notify('app.stripe.order.failed', 'onOrderFailed', order, event, { reason: 'review_closed' });
        emailSent = sendOrderFailedEmail(order, event, 'review_closed');
    }

    stripeLogger.info('\nSuccessfully proccesed CO with event id: {0}, source id: {1}, updated SFCC order status to "FAILED". Set up CO processingStatus to {2}, email send - {3}', stripeNotificationObject.custom.stripeEventId, stripeNotificationObject.custom.stripeSourceId, 'FAIL_OR_CANCEL', emailSent);
}

/**
 * Process Review Notification.
 *
 * @param {dw.object.CustomObject} stripeNotificationObject - Notification CO
 */
function processReviewNotification(stripeNotificationObject) {
    var event = JSON.parse(stripeNotificationObject.custom.stripeWebhookData);
    if (!event.data.object.payment_intent) {
        ignoreNotification(stripeNotificationObject, 'review has no Payment Intent');
        return;
    }

    const stripeService = require('*/cartridge/scripts/stripe/services/stripeService');
    var paymentIntent;
    try {
        paymentIntent = stripeService.paymentIntents.retrieve(event.data.object.payment_intent);
    } catch (e) {
        // Another site's Stripe account: leave the notification in PROCESS for that site. The webhook was confirmed
        // with the receiving site's account, so a site on that account handles it at its next run
        if (e.callResult && e.callResult.error === 404) {
            stripeLogger.info('Review CO with event id {0}: Payment Intent not in this site\'s Stripe account', stripeNotificationObject.custom.stripeEventId);
            return;
        }
        throw e;
    }
    const paymentSiteId = paymentIntent.metadata && paymentIntent.metadata.site_id;

    // Review events carry no site ID: only the site that created the Payment Intent handles them
    if (!paymentSiteId) {
        ignoreNotification(stripeNotificationObject, 'Payment Intent ' + paymentIntent.id + ' was not created by a site');
        return;
    }
    if (paymentSiteId !== Site.getCurrent().getID()) {
        return;
    }

    // review.opened: the order waits for review.closed
    if (event.type !== 'review.closed') {
        ignoreNotification(stripeNotificationObject, 'only review.closed is processed');
        return;
    }

    const order = OrderMgr.getOrder(paymentIntent.metadata.order_id);

    if (order === null) {
        ignoreNotification(stripeNotificationObject, 'order ' + paymentIntent.metadata.order_id + ' not found');
        return;
    }

    if (isForeignCheckoutSessionEvent(stripeNotificationObject, order, paymentIntent, paymentIntent.id)) {
        return;
    }

    switch (event.data.object.closed_reason) {
        case 'approved':
            placeOrderAfterReview(stripeNotificationObject, order, paymentIntent);
            break;
        case 'refunded':
        case 'refunded_as_fraud':
        case 'disputed':
            failOrderAfterReview(stripeNotificationObject, order);
            break;
        default:
            ignoreNotification(stripeNotificationObject, 'review closed as ' + event.data.object.closed_reason);
            break;
    }
}

/**
 * Stores a Checkout Session's Payment Intent on the order.
 * @param {string} paymentIntentId - Payment Intent ID, or null
 * @param {dw.order.Order} order - Order paid by the session
 * @param {dw.order.OrderPaymentInstrument} stripePaymentInstrument - Stripe payment instrument
 * @returns {string} - Payment Intent ID, or null if the session has none
 */
function recordCheckoutSessionPaymentIntent(paymentIntentId, order, stripePaymentInstrument) {
    if (!paymentIntentId || order.custom.stripePaymentIntentID === paymentIntentId) {
        return paymentIntentId;
    }

    const stripeChargeCapture = Site.getCurrent().getCustomPreferenceValue('stripeChargeCapture');

    Transaction.wrap(function () {
        order.custom.stripePaymentIntentID = paymentIntentId; // eslint-disable-line no-param-reassign
        stripePaymentInstrument.paymentTransaction.setTransactionID(paymentIntentId);
        stripePaymentInstrument.paymentTransaction.setType(stripeChargeCapture ? PaymentTransaction.TYPE_CAPTURE : PaymentTransaction.TYPE_AUTH);
    });

    // Lets the Payment Intent be traced back to the order in the Dashboard and in its later events
    try {
        require('*/cartridge/scripts/stripe/services/stripeService').paymentIntents.update(paymentIntentId, {
            metadata: { order_id: order.orderNo, site_id: Site.getCurrent().getID() }
        });
    } catch (e) {
        logger.warn('Could not add order metadata to Payment Intent {0} for order {1}: {2}', paymentIntentId, order.orderNo, e.message);
    }

    return paymentIntentId;
}

/**
 * Processes checkout.session.completed (paid, authorized or pending payment).
 * @param {dw.object.CustomObject} stripeNotificationObject - Notification CO
 * @param {dw.order.Order} order - Order paid by the session
 * @param {dw.order.OrderPaymentInstrument} stripePaymentInstrument - Stripe payment instrument
 */
function processCheckoutSessionCompleted(stripeNotificationObject, order, stripePaymentInstrument) {
    const checkoutSession = JSON.parse(stripeNotificationObject.custom.stripeWebhookData).data.object;
    const paymentIntentId = recordCheckoutSessionPaymentIntent(checkoutSession.payment_intent || null, order, stripePaymentInstrument);

    if (checkoutSession.payment_status === 'paid') {
        placeOrder(stripeNotificationObject, order, stripePaymentInstrument);
        return;
    }

    var paymentIntentStatus = null;
    if (paymentIntentId) {
        try {
            paymentIntentStatus = require('*/cartridge/scripts/stripe/services/stripeService').paymentIntents.retrieve(paymentIntentId).status;
        } catch (e) {
            // Left in PROCESS: retried by the next job run
            logger.error('Could not retrieve Payment Intent {0} for order {1}: {2}', paymentIntentId, order.orderNo, e.message);
            return;
        }
    }

    if (paymentIntentStatus === 'requires_capture') {
        placeOrder(stripeNotificationObject, order, stripePaymentInstrument, false);
        return;
    }

    Transaction.wrap(function () {
        order.addNote('Stripe Processing Job Note', 'Checkout Session ' + checkoutSession.id + ' completed, payment pending (Payment Intent status: ' + paymentIntentStatus + ')');
        stripeNotificationObject.custom.processingStatus = 'PROCESSED'; // eslint-disable-line
    });
}

/**
 * Processes checkout.session.expired: fails the order if it was never paid.
 * @param {dw.object.CustomObject} stripeNotificationObject - Notification CO
 */
function processCheckoutSessionExpired(stripeNotificationObject) {
    const event = JSON.parse(stripeNotificationObject.custom.stripeWebhookData);
    const checkoutSession = event.data.object;
    const orderNo = stripeNotificationObject.custom.orderId;
    const order = orderNo ? OrderMgr.getOrder(orderNo) : null;
    var orderFailed = false;

    Transaction.wrap(function () {
        stripeNotificationObject.custom.processingStatus = 'PROCESSED'; // eslint-disable-line

        // Sessions of earlier billing page loads carry the same order number
        if (!order || order.custom.stripeCheckoutSessionID !== checkoutSession.id
            || order.status.value !== Order.ORDER_STATUS_CREATED
            // Paid by its own Payment Intent: linkPaymentIntentToOrder drops the session ID, this covers older orders
            || order.custom.stripePaymentIntentID) {
            return;
        }

        order.addNote('Stripe Processing Job Note', 'Checkout Session ' + checkoutSession.id + ' expired without payment');
        var failStatus = OrderMgr.failOrder(order, false);
        if (failStatus.isError()) {
            logger.error('Could not fail order {0} for expired Checkout Session {1}: {2}', order.orderNo, checkoutSession.id, failStatus.message);
        }
        orderFailed = !failStatus.isError();
    });

    if (orderFailed) {
        stripeHooks.notify('app.stripe.order.failed', 'onOrderFailed', order, event, { reason: 'session_expired' });
    }
}

/**
 * @param {dw.object.CustomObject} stripeNotificationObject - Notification CO
 * @returns {boolean} - False for a charge that is authorized but not captured
 */
function isPaymentCaptured(stripeNotificationObject) {
    const stripeObject = JSON.parse(stripeNotificationObject.custom.stripeWebhookData).data.object;
    return !(stripeObject.object === 'charge' && stripeObject.captured === false);
}

/**
 * Checks that an event for a Checkout Session order comes from that order's own session.
 * @param {dw.object.CustomObject} stripeNotificationObject - Notification CO
 * @param {dw.order.Order} order - Order found by the event metadata
 * @param {Object} stripeObject - Event object (checkout.session, payment_intent or charge)
 * @param {string} paymentIntentId - Payment Intent ID of the event, or null
 * @returns {boolean} - True if the event must not update the order
 */
function isForeignCheckoutSessionEvent(stripeNotificationObject, order, stripeObject, paymentIntentId) {
    const orderSessionId = order.custom.stripeCheckoutSessionID;
    const checkoutHelper = require('*/cartridge/scripts/stripe/helpers/checkoutHelper');
    var matches;

    if (!orderSessionId) {
        if (stripeObject.object !== 'checkout.session') {
            return false;
        }
        // Session event for an order created without a session
        matches = false;
    } else if (stripeObject.object === 'checkout.session') {
        // Every session created on the billing page carries the same order number
        matches = stripeObject.id === orderSessionId
            && checkoutHelper.isCheckoutSessionAmountValid(stripeObject, order);
    } else if (order.custom.stripePaymentIntentID) {
        matches = paymentIntentId === order.custom.stripePaymentIntentID;
    } else {
        try {
            const orderSession = require('*/cartridge/scripts/stripe/services/stripeService').checkoutSessions.retrieve(orderSessionId);
            // The basket total may have changed after the session was created
            matches = !!paymentIntentId && orderSession.payment_intent === paymentIntentId
                && checkoutHelper.isCheckoutSessionAmountValid(orderSession, order);
        } catch (e) {
            // Left in PROCESS: retried by the next job run
            logger.error('Could not retrieve Checkout Session {0} for order {1}: {2}', orderSessionId, order.orderNo, e.message);
            return true;
        }
    }

    if (!matches) {
        const mismatch = orderSessionId
            ? 'does not belong to Checkout Session ' + orderSessionId + ' of this order or its amount does not match'
            : 'is for a Checkout Session but this order has none';
        Transaction.wrap(function () {
            order.addNote('Stripe Processing Job Note', 'Event ' + stripeNotificationObject.custom.stripeEventId + ' ' + mismatch
                + ', order not updated. Any payment it carries is not refunded automatically. Manual review required.');
            stripeNotificationObject.custom.processingStatus = 'PROCESSED'; // eslint-disable-line
        });
        logger.warn('Event {0} {1}, order {2} not updated.', stripeNotificationObject.custom.stripeEventId, mismatch, order.orderNo);
    }

    return !matches;
}

/**
 * Processes a custom object containing notification from Stripe.
 *
 * @param {dw.object.CustomObject} stripeNotificationObject - Notification CO
 */
function processNotificationObject(stripeNotificationObject) {
    if (stripeNotificationObject.custom.stripeObjectType === 'review') {
        processReviewNotification(stripeNotificationObject);
        return;
    }

    if (stripeNotificationObject.custom.stripeType === 'checkout.session.expired') {
        processCheckoutSessionExpired(stripeNotificationObject);
        return;
    }

    const stripeEventId = stripeNotificationObject.custom.stripeEventId;

    // Ensure Payment Intent ID or Source ID existing in Custom Object
    const coStripePaymentIntentId = stripeNotificationObject.custom.stripePaymentIntentID || stripeNotificationObject.custom.stripeObjectId;
    const coStripeSourceId = stripeNotificationObject.custom.stripeSourceId;

    if (!coStripeSourceId && !coStripePaymentIntentId) {
        stripeLogger.info('\nBoth Payment Intent Id and Source id are empty, event id: {0}', stripeEventId);
        ignoreNotification(stripeNotificationObject, 'no Payment Intent or source ID');
        return;
    }

    // Ensure valid order
    var order = null;
    var orderNo = '';

    // try to get Order by Meta Data (if provided)
    if (!empty(stripeNotificationObject.custom.orderId)) {
        orderNo = stripeNotificationObject.custom.orderId;
        order = OrderMgr.getOrder(orderNo);
    } else if (!empty(coStripePaymentIntentId)) {
        order = OrderMgr.searchOrder('custom.stripePaymentIntentID={0}', coStripePaymentIntentId);
    } else if (!empty(coStripeSourceId)) {
        order = OrderMgr.searchOrder('custom.stripePaymentSourceID={0}', coStripeSourceId);
    }

    if (!order) {
        stripeLogger.info(
            '\nSFCC order does not exist, order id: {0}, CO event id: {1}, source id: {2}, paymentItentID: {3}, siteID: {4}',
            orderNo,
            stripeEventId,
            coStripeSourceId,
            coStripePaymentIntentId,
            Site.getCurrent().ID
        );
        ignoreNotification(stripeNotificationObject, 'order not found', true);
        return;
    }

    // Ensure Stripe APM order
    const stripeAPMPaymentInstrument = getStripeAPMPaymentInstrument(order);
    const stripePaymentInstrument = stripeAPMPaymentInstrument;

    if (!stripePaymentInstrument) {
        stripeLogger.info(
            '\nNo Stripe payment instrument found for order: {0}, CO event id: {1}, source id: {2}, paymentItentID: {3}, siteID: {4}',
            orderNo,
            stripeEventId,
            coStripeSourceId,
            coStripePaymentIntentId,
            Site.getCurrent().ID
        );
        ignoreNotification(stripeNotificationObject, 'order has no Stripe payment instrument', true);
        return;
    }

    if (stripeAPMPaymentInstrument && stripePaymentInstrument.custom.stripeSourceID) {
        const piStripeSourceId = stripePaymentInstrument.custom.stripeSourceID;

        if (coStripeSourceId !== piStripeSourceId) {
            stripeLogger.info(
                '\nSources do not match, SFCC order id: {0}, CO event id: {1}, \nSource from webhook: {2}, Source in payment transaction: {3}',
                orderNo,
                stripeEventId,
                coStripeSourceId,
                piStripeSourceId
            );
            ignoreNotification(stripeNotificationObject, 'source does not match the order', true);
            return;
        }
    }

    const stripeObject = JSON.parse(stripeNotificationObject.custom.stripeWebhookData).data.object;
    if (isForeignCheckoutSessionEvent(stripeNotificationObject, order, stripeObject, coStripePaymentIntentId || null)) {
        return;
    }

    const stripeEventType = stripeNotificationObject.custom.stripeType;
    switch (stripeEventType) {
        case 'source.chargeable':
            createCharge(stripeNotificationObject, order, stripePaymentInstrument);
            break;
        case 'source.canceled':
        case 'source.failed':
        case 'charge.failed':
        case 'payment_intent.payment_failed':
            failOrder(stripeNotificationObject, order);
            break;
        case 'charge.succeeded':
        case 'payment_intent.succeeded':
            // Checkout Session order without checkout.session.* events: link its Payment Intent here
            if (order.custom.stripeCheckoutSessionID && !order.custom.stripePaymentIntentID) {
                recordCheckoutSessionPaymentIntent(coStripePaymentIntentId || null, order, stripePaymentInstrument);
            }
            placeOrder(stripeNotificationObject, order, stripePaymentInstrument, isPaymentCaptured(stripeNotificationObject));
            break;
        case 'checkout.session.completed':
            processCheckoutSessionCompleted(stripeNotificationObject, order, stripePaymentInstrument);
            break;
        case 'checkout.session.async_payment_succeeded':
            recordCheckoutSessionPaymentIntent(JSON.parse(stripeNotificationObject.custom.stripeWebhookData).data.object.payment_intent || null, order, stripePaymentInstrument);
            placeOrder(stripeNotificationObject, order, stripePaymentInstrument);
            break;
        case 'checkout.session.async_payment_failed':
            failOrder(stripeNotificationObject, order);
            break;
        case 'charge.refunded':
            processChargeRefunded(stripeNotificationObject, order, stripePaymentInstrument);
            break;
        default:
            // e.g. charge.pending: the order waits for the success or failure event
            ignoreNotification(stripeNotificationObject, 'event type not processed by the job');
            break;
    }
}

/**
 * Checks if a notification is applicable for the current site.
 *
 * @param {dw.object.CustomObject} stripeNotificationObject - Notification CO
 * @return {boolean} - True if applicable, false otherwise.
 */
function appliesToCurrentSite(stripeNotificationObject) {
    /*
     * metadata.site_id is not sent with all Stripe notification
     * So if empty we proceed with process
     * and if order is not found by payment intent id, we skip further processing
     */
    if (empty(stripeNotificationObject.custom.siteId)) {
        return true;
    }

    const coSiteId = stripeNotificationObject.custom.siteId;

    return !coSiteId || coSiteId === Site.getCurrent().getID();
}

exports.execute = function () {
    const queryString = "custom.processingStatus='PROCESS'";
    var stripeObjectsIter;
    var failedCount = 0;

    try {
        // Oldest first, so events are mostly handled in the order they were received
        stripeObjectsIter = CustomObjectMgr.queryCustomObjects(NOTIFICATIONS_CUSTOM_OBJECT_TYPE, queryString, 'creationDate asc');

        while (stripeObjectsIter.hasNext()) {
            let stripeNotificationObject = stripeObjectsIter.next();

            if (appliesToCurrentSite(stripeNotificationObject)) {
                // A failing notification stays in PROCESS (retried next run) and does not stop the others.
                // beforeProcess may run again for it, or for one left to other sites: AGENTS.md hook contract 3
                try {
                    if (!isHandledByHook(stripeNotificationObject)) {
                        processNotificationObject(stripeNotificationObject);
                    }
                } catch (e) {
                    failedCount++;
                    logger.error('Notification {0} ({1}) failed, left in PROCESS: {2}\n{3}',
                        stripeNotificationObject.custom.stripeEventId, stripeNotificationObject.custom.stripeType, e.message, e.stack);
                }
            }
        }

        if (failedCount) {
            logger.warn('{0} notification(s) failed and will be retried by the next run', failedCount);
            // Shown as the step's exit status in Business Manager
            return new Status(Status.OK, 'FINISHED_WITH_WARNINGS', failedCount + ' notification(s) failed');
        }

        return new Status(Status.OK);
    } catch (e) {
        logger.error('Error: {0}', e.message);
        return new Status(Status.ERROR);
    } finally {
        if (stripeObjectsIter) {
            try {
                stripeObjectsIter.close();
            } catch (e) {
                Logger.error('Failed to close seekable iterator.');
            }
        }
    }
};
