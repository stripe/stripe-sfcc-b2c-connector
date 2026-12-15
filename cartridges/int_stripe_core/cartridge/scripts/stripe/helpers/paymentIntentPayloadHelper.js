'use strict';

/* global empty */

/**
 * Payment Intent create payloads for the storefront submit flows.
 */

var Site = require('dw/system/Site');

var checkoutHelper = require('*/cartridge/scripts/stripe/helpers/checkoutHelper');

/**
 * Builds the Payment Intent 'shipping' hash from the first shipment with an address.
 * @param {dw.order.Order} order - Order
 * @returns {Object|null} - Shipping hash, or null without a shipping address
 */
function getShipping(order) {
    var iter = order.getShipments().iterator();
    while (iter.hasNext()) {
        var shipment = iter.next();
        var shippingAddress = shipment.getShippingAddress();
        if (shippingAddress) {
            return {
                address: {
                    city: shippingAddress.city,
                    country: shippingAddress.countryCode.value,
                    line1: shippingAddress.address1,
                    line2: !empty(shippingAddress.address2) ? shippingAddress.address2 : '',
                    postal_code: shippingAddress.postalCode,
                    state: shippingAddress.stateCode
                },
                name: shippingAddress.fullName,
                phone: shippingAddress.phone,
                tracking_number: !empty(shipment.trackingNumber) ? shipment.trackingNumber : '',
                carrier: !empty(shipment.shippingMethod) ? shipment.shippingMethod.displayName : ''
            };
        }
    }
    return null;
}

/**
 * Adds the shipping hash when the site preference asks for it.
 * @param {Object} payload - Payment Intent payload
 * @param {dw.order.Order} order - Order
 */
function addShipping(payload, order) {
    if (!Site.getCurrent().getCustomPreferenceValue('includeShippingDetailsInPaymentIntentPayload')) {
        return;
    }

    var shipping = getShipping(order);
    if (shipping) {
        payload.shipping = shipping; // eslint-disable-line no-param-reassign
    }
}

/**
 * Builds the confirmed Payment Intent payload of the Payment Element and Bank Transfer flows.
 * @param {dw.order.Order} order - Created order
 * @param {dw.order.OrderPaymentInstrument} paymentInstrument - Order's Stripe instrument
 * @param {Object} options - confirmationToken / bankTransferPaymentMethod (JSON), chargeCapture, linkPersistentToken, customer
 * @returns {Object} - Payment Intent create payload
 */
function buildPaymentIntentPayload(order, paymentInstrument, options) {
    var site = Site.getCurrent();
    var isBankTransfer = paymentInstrument.paymentMethod === 'STRIPE_BANK_TRANSFER';
    var chargeCapture = options.chargeCapture !== undefined ? options.chargeCapture : site.getCustomPreferenceValue('stripeChargeCapture');

    var payload = {
        confirm: true,
        amount: checkoutHelper.getStripeAmount(order),
        currency: order.getCurrencyCode()
    };

    if (!isBankTransfer) {
        payload.capture_method = chargeCapture ? 'automatic' : 'manual';
        payload.automatic_payment_methods = { enabled: true };
        payload.payment_method_options = { card: {} };

        if (site.getCustomPreferenceValue('stripeMultiCaptureEnabled')) {
            payload.payment_method_options.card.request_multicapture = 'if_available';
        }
    }

    addShipping(payload, order);

    // Bank Transfer gets its payment_method_options from the billing country further down, and does not use Link
    if (!isBankTransfer && options.linkPersistentToken) {
        payload.payment_method_options.link = { persistent_token: options.linkPersistentToken };
    }

    // Only the input checked for this instrument (checkBasketInput)
    var confirmationToken = !isBankTransfer && options.confirmationToken ? JSON.parse(options.confirmationToken) : null;
    if (confirmationToken) {
        payload.confirmation_token = confirmationToken.id;

        if (!empty(confirmationToken.return_url)) {
            payload.return_url = confirmationToken.return_url;
        }
    }

    var stripeCustomerId = checkoutHelper.getStripeCustomerId(options.customer);
    if (stripeCustomerId) {
        if (!isBankTransfer && require('*/cartridge/scripts/stripe/helpers/stripeHelper').isCVCRecollectionEnabled()) {
            payload.payment_method_options.card.require_cvc_recollection = true;
        }

        payload.customer = stripeCustomerId;

        if (confirmationToken && !empty(confirmationToken.setup_future_usage)) {
            payload.setup_future_usage = confirmationToken.setup_future_usage;
        }
    }

    if (isBankTransfer && options.bankTransferPaymentMethod) {
        var billingAddress = order.getBillingAddress();
        payload.payment_method = JSON.parse(options.bankTransferPaymentMethod).id;
        payload.payment_method_types = ['customer_balance'];
        payload.payment_method_options = checkoutHelper.getBankTransferPaymentMethodOptions(billingAddress);

        // customer_balance needs a Stripe customer
        if (empty(payload.customer)) {
            var guestStripeCustomerPayload = checkoutHelper.getNewStripeCustomerPayload(order.getCustomerEmail(), billingAddress.fullName);
            var guestStripeCustomer = checkoutHelper.createStripeCustomer(guestStripeCustomerPayload, 'guest-customer', order.orderNo);

            payload.customer = guestStripeCustomer.id;
        }
    }

    payload.metadata = {
        order_id: order.orderNo,
        site_id: site.getID()
    };

    return payload;
}

/**
 * Builds the unconfirmed Express Checkout Payment Intent payload; Stripe.js confirms it.
 * @param {dw.order.Order} order - Created order
 * @param {Object} options - linkPersistentToken, customer
 * @returns {Object} - Payment Intent create payload
 */
function buildExpressCheckoutPaymentIntentPayload(order, options) {
    var site = Site.getCurrent();
    var paymentMethodOptions = {};

    var payload = {
        amount: checkoutHelper.getStripeAmount(order),
        currency: order.getCurrencyCode(),
        automatic_payment_methods: { enabled: true },
        capture_method: site.getCustomPreferenceValue('stripeChargeCapture') ? 'automatic' : 'manual'
    };

    // Same multicapture setting as the Payment Element flow
    if (site.getCustomPreferenceValue('stripeMultiCaptureEnabled')) {
        paymentMethodOptions.card = { request_multicapture: 'if_available' };
    }

    if (options.linkPersistentToken) {
        paymentMethodOptions.link = { persistent_token: options.linkPersistentToken };
    }

    if (Object.keys(paymentMethodOptions).length) {
        payload.payment_method_options = paymentMethodOptions;
    }

    // No shipping here, whatever includeShippingDetailsInPaymentIntentPayload says: Stripe.js sends the wallet's
    // address on confirm, and Stripe refuses it once shipping was set with the secret key

    var stripeCustomerId = checkoutHelper.getStripeCustomerId(options.customer);
    if (stripeCustomerId) {
        payload.customer = stripeCustomerId;
    }

    payload.metadata = {
        order_id: order.orderNo,
        site_id: site.getID()
    };

    return payload;
}

module.exports = {
    getShipping: getShipping,
    buildPaymentIntentPayload: buildPaymentIntentPayload,
    buildExpressCheckoutPaymentIntentPayload: buildExpressCheckoutPaymentIntentPayload
};
