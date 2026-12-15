'use strict';

/* global request, customer */

/**
 * Headless (SCAPI) side of the shared Stripe submit flow: basket checks, adapter, error responses.
 */

var BasketMgr = require('dw/order/BasketMgr');
var HookMgr = require('dw/system/HookMgr');
var Order = require('dw/order/Order');
var OrderMgr = require('dw/order/OrderMgr');
var PaymentInstrument = require('dw/order/PaymentInstrument');
var PaymentMgr = require('dw/order/PaymentMgr');
var RESTResponseMgr = require('dw/system/RESTResponseMgr');
var Transaction = require('dw/system/Transaction');

var checkoutHelper = require('*/cartridge/scripts/stripe/helpers/checkoutHelper');
var stripePaymentsHelper = require('*/cartridge/scripts/stripe/helpers/controllers/stripePaymentsHelper');
var submitOrderHelper = require('*/cartridge/scripts/stripe/helpers/submitOrderHelper');

var LOG_PREFIX = 'stripe-checkout submitOrder: ';
var SUBMITTABLE_METHODS = ['STRIPE_PAYMENT_ELEMENT', 'STRIPE_BANK_TRANSFER'];
// Payment Intent statuses after a redirect, as in stripePaymentsHelper.handleAPM
var PAID_STATUSES = ['succeeded', 'processing', 'requires_capture'];
var FAILED_STATUSES = ['requires_payment_method', 'requires_source', 'canceled'];

// submitOrderHelper reasons: HTTP status, problem type, title
var ERRORS = {
    payment_not_valid: [400, 'payment-not-valid', 'The payment method is not valid'],
    basket_not_valid: [400, 'basket-not-valid', 'The basket cannot be ordered'],
    validation: [400, 'validation-failed', 'Stopped by app.stripe.submitorder.validate'],
    fraud: [400, 'fraud-detected', 'Stopped by fraud detection'],
    session_changed: [409, 'checkout-session-changed', 'The Checkout Session does not match the basket'],
    amount_changed: [409, 'amount-changed', 'The basket total changed; create new Element options'],
    checkout_session: [500, 'checkout-session-error', 'The Checkout Session could not be linked to the order'],
    payment_intent: [500, 'payment-intent-error', 'The Payment Intent could not be created'],
    payment_unknown: [500, 'payment-outcome-unknown', 'Stripe did not answer; the order is left for the webhook job'],
    technical: [500, 'technical-error', 'The order could not be created']
};

/**
 * Renders a problem response.
 * @param {number} status - HTTP status
 * @param {string} type - Problem type
 * @param {string} title - Title
 * @param {string} [detail] - Detail
 */
function renderError(status, type, title, detail) {
    RESTResponseMgr.createError(status, type, title, detail || title).render();
}

/**
 * Gets a path parameter of the request.
 * @param {string} name - Parameter name
 * @returns {string|null} - Value
 */
function getPathParameter(name) {
    return request.getSCAPIPathParameters().get(name) || null;
}

/**
 * Reads the JSON request body.
 * @returns {Object} - Body, or an empty object
 */
function getBody() {
    try {
        return JSON.parse(request.httpParameterMap.requestBodyAsString || '{}') || {};
    } catch (e) {
        return {};
    }
}

/**
 * Checks that a value is an absolute https URL.
 * @param {*} url - Value
 * @returns {boolean} - True if valid
 */
function isHttpsUrl(url) {
    return typeof url === 'string' && url.length <= 2000 && /^https:\/\/[^\s/?#]+[^\s]*$/.test(url);
}

/**
 * Gets the shopper's basket named in the path.
 * @returns {dw.order.Basket|null} - Basket of the current shopper
 */
function getBasket() {
    var basketId = getPathParameter('basketId');
    // Only the baskets of the shopper of the token are returned
    return basketId ? BasketMgr.getBasket(basketId) : null;
}

/**
 * Serializes a Stripe.js object sent as JSON, as the shared flow expects.
 * @param {Object|string} value - Object or JSON string
 * @returns {string|null} - JSON string
 */
function toJSONString(value) {
    if (!value) {
        return null;
    }
    return typeof value === 'string' ? value : JSON.stringify(value);
}

/**
 * Checks that a basket can be ordered: products, email, addresses, shipping methods.
 * @param {dw.order.Basket} basket - Basket
 * @returns {string|null} - Problem detail, or null
 */
function validateBasket(basket) {
    if (basket.getProductLineItems().isEmpty() && basket.getGiftCertificateLineItems().isEmpty()) {
        return 'The basket is empty';
    }

    var productLineItems = basket.getAllProductLineItems().iterator();
    while (productLineItems.hasNext()) {
        var productLineItem = productLineItems.next();
        var product = productLineItem.getProduct();
        if (!product || !product.isOnline() || !product.getAvailabilityModel().isOrderable(productLineItem.getQuantityValue())) {
            return 'Product ' + productLineItem.getProductID() + ' is not available';
        }
    }

    if (!basket.getCustomerEmail()) {
        return 'The basket has no customer email';
    }
    if (!basket.getBillingAddress()) {
        return 'The basket has no billing address';
    }

    var shipments = basket.getShipments().iterator();
    while (shipments.hasNext()) {
        var shipment = shipments.next();
        if (!shipment.getProductLineItems().isEmpty() && (!shipment.getShippingAddress() || !shipment.getShippingMethod())) {
            return 'Shipment ' + shipment.getID() + ' has no shipping address or shipping method';
        }
    }

    return null;
}

/**
 * Authorizes one payment instrument through its processor, as SFRA's COHelpers.handlePayments does.
 * @param {dw.order.Order} order - Created order
 * @param {dw.order.OrderPaymentInstrument} paymentInstrument - Instrument
 * @returns {boolean} - True if authorized
 */
function authorizePaymentInstrument(order, paymentInstrument) {
    var paymentMethod = PaymentMgr.getPaymentMethod(paymentInstrument.getPaymentMethod());
    var result;

    if (!paymentMethod) {
        return false;
    }

    var paymentProcessor = paymentMethod.getPaymentProcessor();
    if (!paymentProcessor) {
        // No processor to call: authorized with the order number, as on SFRA
        Transaction.wrap(function () {
            paymentInstrument.getPaymentTransaction().setTransactionID(order.getOrderNo());
        });
        return true;
    }

    if (paymentProcessor.getID() === 'STRIPE_APM') {
        // The SFRA processor hook is not on a headless cartridge path
        result = require('*/cartridge/scripts/stripe/helpers/paymentprocessors/stripeApmHelper').Authorize({
            Order: order,
            OrderNo: order.getOrderNo(),
            PaymentInstrument: paymentInstrument
        });
    } else {
        var hookName = 'app.payment.processor.' + paymentProcessor.getID().toLowerCase();
        // As on SFRA, a processor without a hook (e.g. BASIC_GIFT_CERTIFICATE) goes to the default hook, which declines;
        // gift certificates need the merchant's app.payment.processor.basic_gift_certificate hook
        if (!HookMgr.hasHook(hookName)) {
            hookName = 'app.payment.processor.default';
        }
        result = HookMgr.hasHook(hookName)
            ? HookMgr.callHook(hookName, 'Authorize', order.getOrderNo(), paymentInstrument, paymentProcessor)
            : null;
    }

    return !!result && !result.error;
}

/**
 * Authorizes the order's payment instruments and fails the order if one is declined, as SFRA's COHelpers.handlePayments does.
 * @param {dw.order.Order} order - Created order
 * @returns {Object} - { error }
 */
function authorizePayments(order) {
    // Stops at the first declined instrument
    var declined = null;
    order.getPaymentInstruments().toArray().some(function (paymentInstrument) {
        if (!authorizePaymentInstrument(order, paymentInstrument)) {
            declined = paymentInstrument;
        }
        return !!declined;
    });

    if (!declined) {
        return { error: false };
    }

    var paymentMethodID = declined.getPaymentMethod();
    stripePaymentsHelper.LogStripeErrorMessage(LOG_PREFIX + 'authorization failed for ' + paymentMethodID);
    Transaction.wrap(function () {
        order.addNote('Order Failed Reason', 'Payment authorization failed for ' + paymentMethodID);
        OrderMgr.failOrder(order, true);
    });

    return { error: true };
}

/**
 * Headless steps used by the shared submit flow; the Payment Intent payload comes from the core builders.
 * @returns {Object} - submitOrderHelper adapter
 */
function getAdapter() {
    return {
        logPrefix: LOG_PREFIX,

        createOrder: function (basket) {
            return checkoutHelper.createOrder(basket);
        },

        authorize: authorizePayments,

        fraudCheck: function (basket) {
            return HookMgr.hasHook('app.fraud.detection')
                ? HookMgr.callHook('app.fraud.detection', 'fraudDetection', basket)
                : { status: 'success' };
        }
    };
}

/**
 * Validates the basket and runs the shared submit flow.
 * @param {dw.order.Basket} basket - Shopper's basket
 * @param {Object} body - SubmitRequest
 * @returns {Object} - submitOrderHelper result, or { error, reason, detail }
 */
function submit(basket, body) {
    var expressCheckout = body.expressCheckout === true;

    if (!expressCheckout && SUBMITTABLE_METHODS.indexOf(body.paymentMethodId) === -1) {
        return { error: true, reason: 'payment_not_valid' };
    }

    submitOrderHelper.resetSubmitState(basket);

    var basketError = validateBasket(basket);
    if (basketError) {
        return { error: true, reason: 'basket_not_valid', detail: basketError };
    }

    Transaction.wrap(function () {
        // This submit pays with Stripe: another processor's instrument (added through Shopper Baskets)
        // would be authorized as well. Gift certificates are kept
        basket.getPaymentInstruments().toArray().forEach(function (paymentInstrument) {
            if (paymentInstrument.getPaymentMethod() !== PaymentInstrument.METHOD_GIFT_CERTIFICATE) {
                basket.removePaymentInstrument(paymentInstrument);
            }
        });
        if (HookMgr.hasHook('dw.order.calculate')) {
            HookMgr.callHook('dw.order.calculate', 'calculate', basket);
        }
        // After the calculation: the instrument takes the amount still to pay
        if (!expressCheckout) {
            checkoutHelper.createStripePaymentInstrument(basket, body.paymentMethodId, {});
        }
    });

    return submitOrderHelper.submit(basket, {
        expressCheckout: expressCheckout,
        confirmationToken: toJSONString(body.confirmationToken),
        bankTransferPaymentMethod: toJSONString(body.bankTransferPaymentMethod),
        checkoutSessionId: body.checkoutSessionId,
        // app.stripe.submitorder.validate reads req.form, as on SFRA
        request: { form: body, headless: true },
        customer: customer
    }, getAdapter());
}

/**
 * Renders the response for a submit result.
 * @param {Object} result - submit result
 */
function renderSubmitResult(result) {
    if (!result.error) {
        var order = result.order;
        var response = {
            orderNo: order.getOrderNo(),
            orderToken: order.getOrderToken()
        };
        ['clientSecret', 'status', 'billingAddress', 'shippingAddress'].forEach(function (key) {
            if (result[key] !== undefined) {
                response[key] = result[key];
            }
        });
        RESTResponseMgr.createSuccess(response).render();
        return;
    }

    var reason = result.reason === 'checkout_session' && result.amountChanged ? 'amount_changed' : result.reason;
    var error = ERRORS[reason] || ERRORS.technical;
    var detail = result.detail || result.errorMessage || (result.errorCode ? 'Fraud detection error code ' + result.errorCode : null);
    // The order exists (CREATED): the storefront can show its number
    if (reason === 'payment_unknown' && result.order) {
        detail = 'Order ' + result.order.getOrderNo();
    }

    renderError(error[0], error[1], error[2], detail);
}

/**
 * Checks the payment of an order after a redirect back from Stripe, as HandleAPM does on SFRA, and fails the order if it was not paid.
 * @param {dw.order.Order} order - Submitted order
 * @returns {Object} - { success, status }
 */
function handleReturn(order) {
    var orderStatus = order.getStatus().getValue();
    if (orderStatus === Order.ORDER_STATUS_FAILED || orderStatus === Order.ORDER_STATUS_CANCELLED) {
        return { success: false, status: 'order_failed' };
    }

    var stripeService = require('*/cartridge/scripts/stripe/services/stripeService');
    var status;

    if (order.custom.stripeCheckoutSessionID) {
        // The webhook job links the session's Payment Intent to the order; 'complete' includes delayed payments
        status = stripeService.checkoutSessions.retrieve(order.custom.stripeCheckoutSessionID).status;
        if (status === 'complete') {
            return { success: true, status: status };
        }
    } else {
        var paymentInstrument = checkoutHelper.getStripePaymentInstrument(order);
        var paymentIntentId = paymentInstrument ? paymentInstrument.getPaymentTransaction().getTransactionID() : null;
        var paymentIntent = paymentIntentId ? stripeService.paymentIntents.retrieve(paymentIntentId) : null;

        status = paymentIntent ? paymentIntent.status : 'missing';
        if (paymentIntent && FAILED_STATUSES.indexOf(status) === -1) {
            if (PAID_STATUSES.indexOf(status) !== -1) {
                stripePaymentsHelper.saveReturnedPaymentMethod(paymentIntent, stripePaymentsHelper.retrievePaymentMethod(paymentIntent));
            }
            return { success: true, status: status };
        }
    }

    // Keeps the order if the webhook job has meanwhile linked a paid Payment Intent
    var failed = submitOrderHelper.failOrderIfUnpaid(order, 'Payment returned with status ' + status);
    return { success: failed.kept, status: status };
}

module.exports = {
    renderError: renderError,
    getPathParameter: getPathParameter,
    getBody: getBody,
    isHttpsUrl: isHttpsUrl,
    getBasket: getBasket,
    submit: submit,
    renderSubmitResult: renderSubmitResult,
    handleReturn: handleReturn
};
