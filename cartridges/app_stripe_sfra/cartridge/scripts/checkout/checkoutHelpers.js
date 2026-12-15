/* eslint-env es6 */
/* global customer, request, empty */

'use strict';

var COHelpers = module.superModule;
var stripeHelper = require('*/cartridge/scripts/stripe/helpers/stripeHelper');
var stripePaymentsHelper = require('*/cartridge/scripts/stripe/helpers/controllers/stripePaymentsHelper');

if (stripeHelper.isStripeEnabled()) {
    var baseValidatePayment = COHelpers.validatePayment;
    var baseCreateOrder = COHelpers.createOrder;

    /**
     * @param {dw.order.LineItemCtnr} lineItemCtnr - basket or order
     * @returns {boolean} true when paid with a Stripe payment instrument
     */
    var isStripeBasket = function (lineItemCtnr) {
        return !!require('*/cartridge/scripts/stripe/helpers/checkoutHelper').getStripePaymentInstrument(lineItemCtnr);
    };

    /**
     * Validates payment - skipped for Stripe baskets.
     * @param {Object} req - The local instance of the request object
     * @param {dw.order.Basket} currentBasket - The current basket
     * @param {Boolean} isExpressCheckout - for express checkout payment instrument is created directly on order
     * @returns {Object} an object that has error information
     */
    COHelpers.validatePayment = function validatePayment(req, currentBasket, isExpressCheckout) {
        if (!isStripeBasket(currentBasket) && empty(isExpressCheckout)) {
            return baseValidatePayment(req, currentBasket);
        }

        return { error: false };
    };

    /**
     * Creates the order; Stripe orders use the order number reserved for the basket.
     * @param {dw.order.Basket} currentBasket - The current basket
     * @param {Object} [options] - stripeExpressCheckout: the Stripe instrument is added to the order afterwards
     * @returns {dw.order.Order|null} - Order
     */
    COHelpers.createOrder = function createOrder(currentBasket, options) {
        if (!isStripeBasket(currentBasket) && !(options && options.stripeExpressCheckout)) {
            return baseCreateOrder(currentBasket);
        }

        try {
            const stripeCheckoutHelper = require('*/cartridge/scripts/stripe/helpers/checkoutHelper');
            return stripeCheckoutHelper.createOrder(currentBasket);
        } catch (e) {
            stripePaymentsHelper.LogStripeErrorMessage('COHelpers.createOrder createOrder error: ' + e.message);
            return null;
        }
    };

    /**
     * Gets the Link persistent token saved in a cookie after an earlier Link payment.
     * @returns {string|null} - Token
     */
    var getLinkPersistentToken = function () {
        var cookie = request.httpCookies['stripe.link.persistent_token'];
        return cookie && cookie.value ? cookie.value : null;
    };

    /**
     * Builds the confirmed Payment Intent payload; see int_stripe_core paymentIntentPayloadHelper.
     * @param {dw.order.Order} order - The order
     * @param {Object} req - Request (confirmationToken / bankTransferPaymentMethod form fields)
     * @param {boolean} stripeChargeCapture - Automatic capture
     * @param {dw.order.OrderPaymentInstrument} stripePaymentInstrument - Order's Stripe instrument
     * @returns {Object} Payment Intent create payload
     */
    COHelpers.buildPaymentIntentPayload = function buildPaymentIntentPayload(order, req, stripeChargeCapture, stripePaymentInstrument) {
        return require('*/cartridge/scripts/stripe/helpers/paymentIntentPayloadHelper').buildPaymentIntentPayload(order, stripePaymentInstrument, {
            confirmationToken: req.form.confirmationToken,
            bankTransferPaymentMethod: req.form.bankTransferPaymentMethod,
            chargeCapture: stripeChargeCapture,
            linkPersistentToken: getLinkPersistentToken(),
            customer: customer
        });
    };

    /**
     * Builds the unconfirmed Express Checkout Payment Intent payload; see int_stripe_core paymentIntentPayloadHelper.
     * @param {dw.order.Order} order - The order
     * @returns {Object} Payment Intent create payload
     */
    COHelpers.buildExpressCheckoutPaymentIntentPayload = function buildExpressCheckoutPaymentIntentPayload(order) {
        return require('*/cartridge/scripts/stripe/helpers/paymentIntentPayloadHelper').buildExpressCheckoutPaymentIntentPayload(order, {
            linkPersistentToken: getLinkPersistentToken(),
            customer: customer
        });
    };
}

module.exports = COHelpers;
