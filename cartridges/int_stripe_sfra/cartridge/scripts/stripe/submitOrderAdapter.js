'use strict';

/* global session */

/**
 * SFRA side of the shared Stripe submit flow (submitOrderHelper): adapter, JSON responses, FailOrder lookup.
 */

var Order = require('dw/order/Order');
var OrderMgr = require('dw/order/OrderMgr');
var Resource = require('dw/web/Resource');
var Site = require('dw/system/Site');
var Transaction = require('dw/system/Transaction');
var URLUtils = require('dw/web/URLUtils');
var hooksHelper = require('*/cartridge/scripts/helpers/hooks');
var COHelpers = require('*/cartridge/scripts/checkout/checkoutHelpers');
var stripePaymentsHelper = require('*/cartridge/scripts/stripe/helpers/controllers/stripePaymentsHelper');

/**
 * Fails the order when the app.post.auth hook returned an error.
 * @param {Object} postAuthResult - Hook result
 * @param {dw.order.Order} order - Order created for the basket
 */
function failOrderOnPostAuthError(postAuthResult, order) {
    // Already failed when authorization failed, or by the hook itself
    if (!postAuthResult.error || order.status.value !== Order.ORDER_STATUS_CREATED) {
        return;
    }

    Transaction.wrap(function () {
        order.addNote('Order Failed Reason', 'app.post.auth hook returned an error');
        OrderMgr.failOrder(order, true);
    });
}

/**
 * SFRA steps used by the shared submit flow.
 * @param {Object} req - Request
 * @param {Object} res - Response
 * @param {Object} [options] - logPrefix, expressCheckout
 * @returns {Object} - submitOrderHelper adapter
 */
function getAdapter(req, res, options) {
    var settings = options || {};
    var logPrefix = settings.logPrefix || 'CheckoutServices.PlaceOrder: ';

    return {
        logPrefix: logPrefix,

        createOrder: function (basket) {
            // Express adds the Stripe instrument after the order exists: the flag keeps the reserved order number
            var order = COHelpers.createOrder(basket, settings.expressCheckout ? { stripeExpressCheckout: true } : undefined);
            if (order) {
                // Read by FailOrder for pages loaded before 24.2.0
                session.privacy.stripeOrderNumber = order.orderNo;
            }
            return order;
        },

        authorize: function (order) {
            var handlePaymentResult = COHelpers.handlePayments(order, order.orderNo);
            var postAuthCustomizations = hooksHelper('app.post.auth', 'postAuthorization', handlePaymentResult, order, { req: req, res: res },
                require('*/cartridge/scripts/hooks/postAuthorizationHandling').postAuthorization);

            if (postAuthCustomizations && Object.prototype.hasOwnProperty.call(postAuthCustomizations, 'error')) {
                failOrderOnPostAuthError(postAuthCustomizations, order);
                stripePaymentsHelper.LogStripeErrorMessage(logPrefix + 'Error on postAuthCustomizations');
                return { response: postAuthCustomizations };
            }

            return { error: !!handlePaymentResult.error };
        },

        fraudCheck: function (basket) {
            return hooksHelper('app.fraud.detection', 'fraudDetection', basket, require('*/cartridge/scripts/hooks/fraudDetection').fraudDetection);
        },

        // Through COHelpers so merchant overrides of the builders keep working
        buildPaymentIntentPayload: function (order, stripePaymentInstrument) {
            if (settings.expressCheckout) {
                return COHelpers.buildExpressCheckoutPaymentIntentPayload(order);
            }
            return COHelpers.buildPaymentIntentPayload(order, req, Site.getCurrent().getCustomPreferenceValue('stripeChargeCapture'), stripePaymentInstrument);
        }
    };
}

/**
 * Builds the JSON response for a submitOrderHelper result.
 * @param {Object} req - Request
 * @param {Object} result - submitOrderHelper.submit result
 * @returns {Object} - JSON response
 */
function toResponse(req, result) {
    var order = result.order;
    var technicalError = Resource.msg('error.technical', 'checkout', null);
    var orderFields = order ? {
        orderID: order.orderNo,
        orderToken: order.orderToken,
        continueUrl: URLUtils.url('Order-Confirm').toString()
    } : {};

    // The app.post.auth result is sent as it is, also when it has error: false (as base SFRA PlaceOrder does)
    if (result.response) {
        return result.response;
    }

    if (!result.error) {
        var response = { error: false };
        Object.keys(orderFields).forEach(function (key) { response[key] = orderFields[key]; });
        ['clientSecret', 'status', 'billingAddress', 'shippingAddress'].forEach(function (key) {
            if (result[key] !== undefined) {
                response[key] = result[key];
            }
        });
        return response;
    }

    switch (result.reason) {
        case 'payment_not_valid':
            return { error: true, errorMessage: Resource.msg('error.payment.not.valid', 'checkout', null) };
        case 'session_changed':
            return { error: true, errorMessage: Resource.msg('checkoutsession.error.sessionchanged', 'stripe', null) };
        case 'validation':
            return { error: true, errorStage: result.errorStage, errorMessage: result.errorMessage || technicalError };
        case 'fraud':
            // fraud detection failed
            req.session.privacyCache.set('fraudDetectionStatus', true);
            return {
                error: true,
                cartError: true,
                redirectUrl: URLUtils.url('Error-ErrorCode', 'err', result.errorCode).toString(),
                errorMessage: technicalError
            };
        case 'payment_unknown':
            // The order stays CREATED and the basket is gone: shown in place, no redirect
            orderFields.error = true;
            orderFields.paymentOutcomeUnknown = true;
            orderFields.errorMessage = Resource.msg('error.payment.outcomeunknown', 'stripe', null);
            return orderFields;
        case 'checkout_session':
        case 'payment_intent':
            // For stripe:submitOrderResponse handlers; the client doesn't store them (order failed or left for the job)
            orderFields.error = true;
            // Card errors show Stripe's shopper-facing decline message, as Stripe.js does in Checkout Sessions mode
            orderFields.errorMessage = result.amountChanged
                ? Resource.msg('checkoutsession.error.amountchanged', 'stripe', null)
                : (result.shopperMessage || technicalError);
            return orderFields;
        default:
            return { error: true, errorMessage: technicalError };
    }
}

/**
 * Gets the order a FailOrder request refers to.
 * @param {Object} req - Request
 * @returns {dw.order.Order|null} - Order matching orderID and orderToken, or the session's order
 */
function getSubmittedOrder(req) {
    if (req.form.orderID && req.form.orderToken) {
        return OrderMgr.getOrder(req.form.orderID, req.form.orderToken);
    }

    // Pages loaded before 24.2.0 don't send the order details
    return session.privacy.stripeOrderNumber ? OrderMgr.getOrder(session.privacy.stripeOrderNumber) : null;
}

module.exports = {
    getAdapter: getAdapter,
    toResponse: toResponse,
    getSubmittedOrder: getSubmittedOrder
};
