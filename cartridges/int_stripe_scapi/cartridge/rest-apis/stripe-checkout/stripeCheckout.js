'use strict';

/* global customer */

/**
 * stripe-checkout Shopper Custom API (see schema.yaml).
 */

var OrderMgr = require('dw/order/OrderMgr');
var RESTResponseMgr = require('dw/system/RESTResponseMgr');
var Site = require('dw/system/Site');

var scapiCheckoutHelper = require('*/cartridge/scripts/stripe/scapi/scapiCheckoutHelper');

/**
 * GET /config: Stripe.js configuration.
 */
function getConfig() {
    var stripeHelper = require('*/cartridge/scripts/stripe/helpers/stripeHelper');
    var site = Site.getCurrent();

    RESTResponseMgr.createSuccess({
        publicKey: stripeHelper.getPublicApiKey(),
        locale: require('*/cartridge/scripts/stripe/helpers/checkoutHelper').getSiteLocale(),
        useCheckoutSessions: !!site.getCustomPreferenceValue('stripeUseCheckoutSessions'),
        billingDetailsCollection: site.getCustomPreferenceValue('stripeCollectBillingDetailsOnPaymentElement') ? 'auto' : 'never',
        paymentElementLayout: stripeHelper.getStripePaymentElementLayout(),
        captureMethod: site.getCustomPreferenceValue('stripeChargeCapture') ? 'automatic' : 'manual'
    }).render();
}
getConfig.public = true;

/**
 * POST /baskets/{basketId}/payment-element-options
 */
function getPaymentElementOptions() {
    var basket = scapiCheckoutHelper.getBasket();
    if (!basket) {
        scapiCheckoutHelper.renderError(404, 'basket-not-found', 'Basket not found');
        return;
    }

    if (require('*/cartridge/scripts/stripe/helpers/checkoutHelper').getStripeAmount(basket) <= 0) {
        scapiCheckoutHelper.renderError(400, 'nothing-to-pay', 'The basket has no amount to pay');
        return;
    }

    var returnUrl = scapiCheckoutHelper.getBody().returnUrl;
    // Without it Stripe would send the shopper to the SFRA return controller
    if (Site.getCurrent().getCustomPreferenceValue('stripeUseCheckoutSessions') && !scapiCheckoutHelper.isHttpsUrl(returnUrl)) {
        scapiCheckoutHelper.renderError(400, 'return-url-required', 'An https returnUrl is required in Checkout Sessions mode');
        return;
    }

    // No storefront session on headless: the reserved order number lives only on the basket
    if (Site.getCurrent().getCustomPreferenceValue('stripeUseCheckoutSessions')
        && !require('*/cartridge/scripts/stripe/helpers/checkoutHelper').hasBasketOrderNumberAttribute(basket)) {
        scapiCheckoutHelper.renderError(500, 'configuration-error', 'Import the Basket attribute stripeOrderNumber (system-objecttype-extensions.xml)');
        return;
    }

    RESTResponseMgr.createSuccess(require('*/cartridge/scripts/stripe/helpers/elementOptionsHelper').getPaymentElementOptions(basket, customer, {
        returnUrl: returnUrl
    })).render();
}
getPaymentElementOptions.public = true;

/**
 * POST /baskets/{basketId}/bank-transfer-element-options
 */
function getBankTransferElementOptions() {
    var basket = scapiCheckoutHelper.getBasket();
    if (!basket) {
        scapiCheckoutHelper.renderError(404, 'basket-not-found', 'Basket not found');
        return;
    }

    RESTResponseMgr.createSuccess(require('*/cartridge/scripts/stripe/helpers/elementOptionsHelper').getBankTransferElementOptions(basket, customer)).render();
}
getBankTransferElementOptions.public = true;

/**
 * POST /baskets/{basketId}/submit
 */
function submitOrder() {
    var basket = scapiCheckoutHelper.getBasket();
    if (!basket) {
        scapiCheckoutHelper.renderError(404, 'basket-not-found', 'Basket not found');
        return;
    }

    scapiCheckoutHelper.renderSubmitResult(scapiCheckoutHelper.submit(basket, scapiCheckoutHelper.getBody()));
}
submitOrder.public = true;

/**
 * POST /orders/{orderNo}/fail
 */
function failOrder() {
    var orderNo = scapiCheckoutHelper.getPathParameter('orderNo');
    var body = scapiCheckoutHelper.getBody();
    // The token returned by submitOrder proves the order is the shopper's
    var order = orderNo && body.orderToken ? OrderMgr.getOrder(orderNo, body.orderToken) : null;

    if (!order) {
        scapiCheckoutHelper.renderError(404, 'order-not-found', 'Order not found');
        return;
    }

    var result;
    try {
        result = require('*/cartridge/scripts/stripe/helpers/submitOrderHelper').failOrderIfUnpaid(order, body.errorMessage);
    } catch (e) {
        // Stripe could not be reached: the order is left for the webhook job
        require('*/cartridge/scripts/stripe/helpers/controllers/stripePaymentsHelper').LogStripeErrorMessage('stripe-checkout failOrder: ' + e.message);
        scapiCheckoutHelper.renderError(500, 'technical-error', 'The payment could not be checked');
        return;
    }

    RESTResponseMgr.createSuccess({ kept: result.kept }).render();
}
failOrder.public = true;

/**
 * POST /orders/{orderNo}/return
 */
function handleReturn() {
    var orderNo = scapiCheckoutHelper.getPathParameter('orderNo');
    var body = scapiCheckoutHelper.getBody();
    var order = orderNo && body.orderToken ? OrderMgr.getOrder(orderNo, body.orderToken) : null;

    if (!order) {
        scapiCheckoutHelper.renderError(404, 'order-not-found', 'Order not found');
        return;
    }

    var result;
    try {
        result = scapiCheckoutHelper.handleReturn(order);
    } catch (e) {
        // Stripe could not be reached: the order is left for the webhook job
        require('*/cartridge/scripts/stripe/helpers/controllers/stripePaymentsHelper').LogStripeErrorMessage('stripe-checkout handleReturn: ' + e.message);
        scapiCheckoutHelper.renderError(500, 'technical-error', 'The payment could not be checked');
        return;
    }

    RESTResponseMgr.createSuccess(result).render();
}
handleReturn.public = true;

module.exports = {
    getConfig: getConfig,
    getPaymentElementOptions: getPaymentElementOptions,
    getBankTransferElementOptions: getBankTransferElementOptions,
    submitOrder: submitOrder,
    failOrder: failOrder,
    handleReturn: handleReturn
};
