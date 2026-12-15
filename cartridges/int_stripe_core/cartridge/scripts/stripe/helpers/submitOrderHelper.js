'use strict';

/**
 * Stripe submit flow shared by storefronts: checks the Stripe input, creates the order and the
 * Payment Intent, or links the Checkout Session. Storefront-specific steps come from the adapter.
 */

var Order = require('dw/order/Order');
var OrderMgr = require('dw/order/OrderMgr');
var Site = require('dw/system/Site');
var Transaction = require('dw/system/Transaction');

var checkoutHelper = require('*/cartridge/scripts/stripe/helpers/checkoutHelper');
var stripePaymentsHelper = require('*/cartridge/scripts/stripe/helpers/controllers/stripePaymentsHelper');
var stripeHooks = require('*/cartridge/scripts/stripe/helpers/stripeHooks');
var stripeService = require('*/cartridge/scripts/stripe/services/stripeService');

var SUBMITTABLE_METHODS = ['STRIPE_PAYMENT_ELEMENT', 'STRIPE_BANK_TRANSFER'];
var PAID_STATUSES = ['succeeded', 'processing', 'requires_capture'];
var CANCELABLE_STATUSES = ['requires_payment_method', 'requires_confirmation', 'requires_action'];

/**
 * Checks that a payment instrument can be submitted through this flow.
 * @param {dw.order.PaymentInstrument} paymentInstrument - Stripe payment instrument
 * @returns {boolean} - True for Payment Element and Bank Transfer instruments
 */
function isSubmittableInstrument(paymentInstrument) {
    return !!paymentInstrument && SUBMITTABLE_METHODS.indexOf(paymentInstrument.paymentMethod) !== -1;
}

/**
 * Checks whether the instrument is paid through a Checkout Session.
 * @param {dw.order.PaymentInstrument} paymentInstrument - Stripe payment instrument
 * @returns {boolean} - True in Checkout Sessions mode for the Payment Element
 */
function usesCheckoutSession(paymentInstrument) {
    return !!Site.getCurrent().getCustomPreferenceValue('stripeUseCheckoutSessions')
        && paymentInstrument.paymentMethod === 'STRIPE_PAYMENT_ELEMENT';
}

/**
 * Checks that a value holds a Stripe object created by Stripe.js.
 * @param {string} value - JSON value
 * @returns {boolean} - True if it parses to an object with an ID
 */
function isStripeObjectJSON(value) {
    if (!value) {
        return false;
    }
    try {
        var parsed = JSON.parse(value);
        return !!parsed && typeof parsed.id === 'string' && parsed.id.length > 0;
    } catch (e) {
        return false;
    }
}

/**
 * Adds a note and fails the order.
 * @param {dw.order.Order} order - Order
 * @param {string} title - Note title
 * @param {string} text - Note text
 */
function failOrderWithNote(order, title, text) {
    Transaction.wrap(function () {
        order.addNote(title, String(text || '').substring(0, 1000));
        OrderMgr.failOrder(order, true);
    });
}

/**
 * Checks the basket's Checkout Session and links it to the order.
 * @param {dw.order.Order} order - Created order
 * @returns {Object} - { error } text for the order note, and amountChanged
 */
function linkCheckoutSession(order) {
    try {
        var checkoutSession = order.custom.stripeCheckoutSessionID
            ? stripeService.checkoutSessions.retrieve(order.custom.stripeCheckoutSessionID) : null;

        if (!checkoutSession || checkoutSession.status !== 'open') {
            return { error: 'Checkout Session ' + order.custom.stripeCheckoutSessionID + ' is missing or not open' };
        }
        if (!checkoutHelper.isCheckoutSessionAmountValid(checkoutSession, order)) {
            // The basket changed after the session was created (other tab, coupon, ...)
            return {
                error: 'Checkout Session ' + checkoutSession.id + ' amount does not match the order total',
                amountChanged: true,
                checkoutSession: checkoutSession
            };
        }
        if (checkoutSession.metadata && checkoutSession.metadata.order_id
            && checkoutSession.metadata.order_id !== order.orderNo) {
            // Its Payment Intent would point the webhooks to another order
            return { error: 'Checkout Session ' + checkoutSession.id + ' was created for order ' + checkoutSession.metadata.order_id };
        }

        // The Payment Intent is created by Stripe when the session is confirmed, so it is linked
        // to the order by the webhook job (checkout.session.completed), not here
        stripeService.checkoutSessions.update(checkoutSession.id, {
            metadata: {
                order_id: order.orderNo,
                site_id: Site.getCurrent().getID()
            }
        });
        return {};
    } catch (e) {
        return { error: e.message };
    }
}

/**
 * Gets Stripe's shopper-facing message of a card error.
 * @param {Object} e - Error thrown by the Stripe service layer
 * @returns {string|null} - Message for card_error responses, else null
 */
function getCardErrorMessage(e) {
    try {
        var body = JSON.parse(e.callResult.errorMessage);
        return body.error && body.error.type === 'card_error' ? body.error.message : null;
    } catch (parseError) {
        return null;
    }
}

/**
 * Builds the Payment Intent payload with the adapter's builder, or the core one.
 * @param {dw.order.Order} order - Created order
 * @param {dw.order.OrderPaymentInstrument} stripePaymentInstrument - Order's Stripe instrument
 * @param {Object} input - submit input
 * @param {Object} adapter - Storefront adapter
 * @returns {Object} - Payment Intent create payload
 */
function buildPaymentIntentPayload(order, stripePaymentInstrument, input, adapter) {
    if (adapter.buildPaymentIntentPayload) {
        return adapter.buildPaymentIntentPayload(order, stripePaymentInstrument);
    }

    var paymentIntentPayloadHelper = require('*/cartridge/scripts/stripe/helpers/paymentIntentPayloadHelper');
    return input.expressCheckout
        ? paymentIntentPayloadHelper.buildExpressCheckoutPaymentIntentPayload(order, input)
        : paymentIntentPayloadHelper.buildPaymentIntentPayload(order, stripePaymentInstrument, input);
}

/**
 * Creates the Payment Intent and links it to the order.
 * @param {dw.order.Order} order - Created order
 * @param {dw.order.OrderPaymentInstrument} stripePaymentInstrument - Order's Stripe instrument
 * @param {Object} input - submit input
 * @param {Object} adapter - Storefront adapter
 * @returns {Object} - The Payment Intent, or { error } text for the order note
 */
function createPaymentIntent(order, stripePaymentInstrument, input, adapter) {
    var paymentIntent;
    var paymentIntentPayload;

    try {
        paymentIntentPayload = buildPaymentIntentPayload(order, stripePaymentInstrument, input, adapter);
        // Confirmed now: payment method for the confirmation page, latest charge for the risk outcome
        if (paymentIntentPayload.confirm) {
            paymentIntentPayload.expand = ['payment_method', 'latest_charge'];
        }
        var idempotencyHelper = require('*/cartridge/scripts/stripe/helpers/idempotencyHelper');
        var paymentIntentIdempotencyKey = idempotencyHelper.buildKey('pi-create', order.orderNo, paymentIntentPayload);
        paymentIntent = idempotencyHelper.callWithRetry(function () {
            return stripeService.paymentIntents.create(paymentIntentPayload, paymentIntentIdempotencyKey);
        }, paymentIntentIdempotencyKey);
    } catch (e) {
        return {
            error: e.message,
            shopperMessage: getCardErrorMessage(e),
            // The confirmed Payment Intent may exist and be paid
            outcomeUnknown: !!(e.outcomeUnknown && paymentIntentPayload && paymentIntentPayload.confirm)
        };
    }

    try {
        checkoutHelper.linkPaymentIntentToOrder(order, paymentIntent, stripePaymentInstrument);
    } catch (e) {
        stripePaymentsHelper.LogStripeErrorMessage('submitOrderHelper: Payment Intent ' + paymentIntent.id + ' not linked to order ' + order.orderNo + ': ' + e.message);
        // A paid Payment Intent keeps the order: the webhook job finds it by its order_id metadata
        if (PAID_STATUSES.indexOf(paymentIntent.status) === -1) {
            return { error: e.message, paymentIntent: paymentIntent };
        }
    }

    // Shown on the confirmation page only
    try {
        Transaction.wrap(function () {
            if (paymentIntent.payment_method && typeof paymentIntent.payment_method === 'object') {
                checkoutHelper.savePaymentMethodDetails(stripePaymentInstrument, paymentIntent.payment_method,
                    paymentIntent.payment_method.billing_details && paymentIntent.payment_method.billing_details.name);
            }
        });
    } catch (e) {
        stripePaymentsHelper.LogStripeErrorMessage('submitOrderHelper: payment method details not saved for order ' + order.orderNo + ': ' + e.message);
    }

    return { paymentIntent: paymentIntent };
}

/**
 * Stops a failed order from being paid later: expires its open Checkout Session and cancels its open Payment Intent.
 * @param {dw.order.Order} order - Failed order
 * @param {Object|null} paymentIntent - Its Payment Intent
 * @param {Object|null} checkoutSession - Its Checkout Session
 */
function releaseFailedOrderPayment(order, paymentIntent, checkoutSession) {
    // A Stripe error here means the session or Payment Intent completed meanwhile: the webhook job reports it
    if (checkoutSession && checkoutSession.status === 'open') {
        try {
            stripeService.checkoutSessions.expire(checkoutSession.id);
        } catch (e) {
            stripePaymentsHelper.LogStripeErrorMessage('submitOrderHelper: could not expire Checkout Session ' + checkoutSession.id + ' of order ' + order.orderNo + ': ' + e.message);
        }
    }

    if (!paymentIntent) {
        checkoutHelper.cancelBankTransferPaymentIntent(order);
        return;
    }

    if (CANCELABLE_STATUSES.indexOf(paymentIntent.status) !== -1) {
        try {
            stripeService.paymentIntents.cancel(paymentIntent.id, 'abandoned');
        } catch (e) {
            stripePaymentsHelper.LogStripeErrorMessage('submitOrderHelper: could not cancel Payment Intent ' + paymentIntent.id + ' of order ' + order.orderNo + ': ' + e.message);
        }
    }
}

/**
 * Clears the state of an earlier submit attempt; call before validating the basket.
 * @param {dw.order.Basket} basket - Current basket
 */
function resetSubmitState(basket) {
    if (basket.custom.stripePaymentIntentID) {
        Transaction.wrap(function () {
            basket.custom.stripePaymentIntentID = null; // eslint-disable-line no-param-reassign
        });
    }
}

/**
 * Checks the Stripe input of a Payment Element / Bank Transfer basket before an order number is used.
 * @param {dw.order.Basket} basket - Basket
 * @param {Object} input - submit input
 * @param {Function} log - Logger
 * @returns {string|null} - Error reason, or null
 */
function checkBasketInput(basket, input, log) {
    // Another method was submitted meanwhile (e.g. in another tab)
    var basketStripePaymentInstrument = checkoutHelper.getStripePaymentInstrument(basket);
    if (!isSubmittableInstrument(basketStripePaymentInstrument)) {
        log('basket has no Payment Element / Bank Transfer instrument');
        return 'payment_not_valid';
    }

    // The browser must confirm the Checkout Session that is checked and linked to the order
    if (usesCheckoutSession(basketStripePaymentInstrument)) {
        if (input.checkoutSessionId !== basket.custom.stripeCheckoutSessionID) {
            log('submitted Checkout Session does not match the basket');
            return 'session_changed';
        }
        return null;
    }

    // The Payment Intent flow needs the object created by Stripe.js
    var stripeFieldName = basketStripePaymentInstrument.paymentMethod === 'STRIPE_BANK_TRANSFER' ? 'bankTransferPaymentMethod' : 'confirmationToken';
    if (!isStripeObjectJSON(input[stripeFieldName])) {
        log('missing or malformed ' + stripeFieldName);
        return 'payment_not_valid';
    }

    return null;
}

/**
 * Submits a Stripe basket: creates the order, then the Payment Intent or the Checkout Session link.
 *
 * The caller has already validated and calculated the basket. Result reasons: payment_not_valid,
 * session_changed, validation, technical, post_auth, fraud, checkout_session, payment_intent,
 * payment_unknown (order left CREATED for the webhook job).
 *
 * @param {dw.order.Basket} basket - Basket with a Stripe payment instrument (any basket for Express Checkout)
 * @param {Object} input - expressCheckout, confirmationToken / bankTransferPaymentMethod (JSON), checkoutSessionId,
 *     request (for the validate hook); for the core payload builders: chargeCapture, linkPersistentToken, customer
 * @param {Object} adapter - logPrefix, createOrder(basket), authorize(order), fraudCheck(basket, order), optional buildPaymentIntentPayload(order, paymentInstrument)
 * @returns {Object} - { error, reason, order, ... }; on success clientSecret / status, or billingAddress / shippingAddress
 */
function submit(basket, input, adapter) {
    var logPrefix = adapter.logPrefix || 'submitOrderHelper: ';
    var log = function (message) {
        stripePaymentsHelper.LogStripeErrorMessage(logPrefix + message);
    };
    // Express Checkout: the wallet is confirmed by Stripe.js after the order and an unconfirmed Payment Intent exist
    var expressCheckout = !!input.expressCheckout;

    var inputError = expressCheckout ? null : checkBasketInput(basket, input, log);
    if (inputError) {
        return { error: true, reason: inputError };
    }

    // Merchant checks that must stop the submit before the order exists
    var customValidation = stripeHooks.decide('app.stripe.submitorder.validate', 'validate', basket, input.request);
    if (customValidation.error) {
        log('stopped by app.stripe.submitorder.validate');
        return {
            error: true,
            reason: 'validation',
            errorStage: customValidation.errorStage,
            errorMessage: customValidation.errorMessage
        };
    }

    var order = adapter.createOrder(basket);
    if (!order) {
        log('Error on createOrder');
        return { error: true, reason: 'technical' };
    }

    if (expressCheckout) {
        Transaction.wrap(function () {
            checkoutHelper.createStripePaymentInstrument(order, 'STRIPE_PAYMENT_ELEMENT', {});
        });
    }

    var authorization = adapter.authorize(order);
    if (authorization.response) {
        // The storefront's post-authorization result is returned as it is
        return {
            error: !!authorization.response.error,
            reason: 'post_auth',
            order: order,
            response: authorization.response
        };
    }
    if (authorization.error) {
        return { error: true, reason: 'technical', order: order };
    }

    // A fraud hook that returns nothing counts as success
    var fraudDetectionStatus = adapter.fraudCheck(basket, order) || {};
    if (fraudDetectionStatus.status === 'fail') {
        failOrderWithNote(order, 'Order Failed Reason', 'Fraud detection failed');
        log('Error on fraudDetectionStatus.status');
        return {
            error: true,
            reason: 'fraud',
            order: order,
            errorCode: fraudDetectionStatus.errorCode
        };
    }
    if (fraudDetectionStatus.status === 'flag') {
        checkoutHelper.flagOrderForFraudReview(order);
    }

    var stripePaymentInstrument = checkoutHelper.getStripePaymentInstrument(order);
    if (!isSubmittableInstrument(stripePaymentInstrument)) {
        log('order has no Stripe payment instrument');
        failOrderWithNote(order, 'Stripe Error', 'Try to process Order as STRIPE_PAYMENT_ELEMENT for a different payment method');
        return { error: true, reason: 'payment_not_valid', order: order };
    }

    // Bank Transfer and Express Checkout always use the Payment Intent flow below
    if (!expressCheckout && usesCheckoutSession(stripePaymentInstrument)) {
        var link = linkCheckoutSession(order);
        if (link.error) {
            failOrderWithNote(order, 'Stripe Checkout Session Error', link.error);
            // A session of another order is left open: it may be paying that order
            if (link.checkoutSession) {
                releaseFailedOrderPayment(order, null, link.checkoutSession);
            }
            log(link.error);
            return {
                error: true,
                reason: 'checkout_session',
                order: order,
                amountChanged: !!link.amountChanged
            };
        }

        // Passed to confirm() by Stripe.js, like billing_details / shipping in the Payment Intent flow
        var sessionResult = {
            error: false,
            order: order,
            billingAddress: checkoutHelper.getCheckoutSessionAddress(order.getBillingAddress())
        };
        if (Site.getCurrent().getCustomPreferenceValue('includeShippingDetailsInPaymentIntentPayload')) {
            sessionResult.shippingAddress = checkoutHelper.getCheckoutSessionAddress(order.getDefaultShipment().getShippingAddress());
        }
        return sessionResult;
    }

    var created = createPaymentIntent(order, stripePaymentInstrument, input, adapter);
    // Not failed: reopening the basket would let the shopper pay again under a new order number
    if (created.outcomeUnknown) {
        Transaction.wrap(function () {
            order.addNote('Stripe Outcome Unknown', 'Stripe did not answer the Payment Intent create: ' + created.error
                + '. The webhook job places or fails the order; if Stripe has no Payment Intent with order_id '
                + order.orderNo + ', fail the order.');
        });
        log('Payment Intent outcome unknown for order ' + order.orderNo + ', left for the webhook job');
        return { error: true, reason: 'payment_unknown', order: order };
    }
    if (created.error) {
        failOrderWithNote(order, 'Error When Create Stripe Payment Intent', created.error);
        // Cancels an open Payment Intent (Bank Transfer included) so the failed order cannot be paid
        releaseFailedOrderPayment(order, created.paymentIntent || null, null);
        return {
            error: true,
            reason: 'payment_intent',
            order: order,
            shopperMessage: created.shopperMessage || null
        };
    }

    return {
        error: false,
        order: order,
        clientSecret: created.paymentIntent.client_secret,
        status: created.paymentIntent.status
    };
}

/**
 * Fails an order the shopper could not pay in the browser, unless it was paid.
 * @param {dw.order.Order} order - Submitted order
 * @param {string} [errorMessage] - Stripe.js error, added to the order note
 * @returns {Object} - { kept, linkPersistentToken }
 */
function failOrderIfUnpaid(order, errorMessage) {
    var stripePaymentInstrument = checkoutHelper.getStripePaymentInstrument(order);
    var paymentIntentId = stripePaymentInstrument ? stripePaymentInstrument.getPaymentTransaction().transactionID : null;
    var paymentIntent = paymentIntentId ? stripeService.paymentIntents.retrieve(paymentIntentId) : null;

    // Only a paid or processing payment keeps the order (requires_action means the shopper gave up)
    if (paymentIntent && PAID_STATUSES.indexOf(paymentIntent.status) !== -1) {
        var paymentMethod = stripePaymentsHelper.retrievePaymentMethod(paymentIntent);
        return {
            kept: true,
            linkPersistentToken: (paymentMethod && paymentMethod.link && paymentMethod.link.persistent_token) || null
        };
    }

    // Checkout Session order: the webhook job links its Payment Intent later, so the session tells whether it was paid
    var checkoutSessionId = order.custom.stripeCheckoutSessionID;
    var checkoutSession = !paymentIntent && checkoutSessionId ? stripeService.checkoutSessions.retrieve(checkoutSessionId) : null;
    if (checkoutSession && checkoutSession.status === 'complete') {
        return { kept: true, linkPersistentToken: null };
    }

    // Placed or already failed orders are left as they are
    if (order.status.value === Order.ORDER_STATUS_CREATED) {
        try {
            failOrderWithNote(order, 'Order Failed Reason', 'failed from storefront Stripe.js' + (errorMessage ? ': ' + errorMessage : ''));
            // The basket is reopened: nothing may pay this order afterwards
            releaseFailedOrderPayment(order, paymentIntent, checkoutSession);
        } catch (e) {
            stripePaymentsHelper.LogStripeErrorMessage('submitOrderHelper.failOrderIfUnpaid: ' + e.message);
        }
    }

    return { kept: false };
}

module.exports = {
    submit: submit,
    resetSubmitState: resetSubmitState,
    failOrderIfUnpaid: failOrderIfUnpaid
};
