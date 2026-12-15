'use strict';

/* global empty */

/**
 * Payment Element and Bank Transfer Element options for a basket.
 */

var Site = require('dw/system/Site');

var checkoutHelper = require('*/cartridge/scripts/stripe/helpers/checkoutHelper');
var stripeHelper = require('*/cartridge/scripts/stripe/helpers/stripeHelper');

/**
 * Gets the Payment Element options, or the Checkout Session in Checkout Sessions mode.
 * @param {dw.order.Basket} basket - Current basket
 * @param {dw.customer.Customer} shopper - Current customer
 * @param {Object} [options] - { returnUrl } of the Checkout Session
 * @returns {Object} - paymentElementOptions or checkoutSessionClientSecret / checkoutElementsOptions, customerEmail, useCheckoutSessions
 */
function getPaymentElementOptions(basket, shopper, options) {
    var useCheckoutSessions = Site.getCurrent().getCustomPreferenceValue('stripeUseCheckoutSessions');
    var stripeOrderDetails = checkoutHelper.getStripeOrderDetails(basket);
    var appearanceOptions = stripeHelper.getStripePaymentElementAppearanceOptions();
    var result = {};

    if (!useCheckoutSessions) {
        result.paymentElementOptions = {
            mode: 'payment',
            amount: parseInt(stripeOrderDetails.amount, 10),
            currency: stripeOrderDetails.currency,
            appearance: appearanceOptions.appearance,
            captureMethod: Site.getCurrent().getCustomPreferenceValue('stripeChargeCapture') ? 'automatic' : 'manual'
        };

        if (appearanceOptions.fonts) {
            result.paymentElementOptions.fonts = appearanceOptions.fonts;
        }
    }

    var stripeCustomerId = checkoutHelper.getStripeCustomerId(shopper);
    if (stripeCustomerId) {
        result.customerEmail = shopper.profile.email;

        if (!useCheckoutSessions) {
            var customerSession = require('*/cartridge/scripts/stripe/services/stripeService').customerSessions.create({
                customer: stripeCustomerId,
                components: {
                    payment_element: {
                        enabled: true,
                        features: {
                            payment_method_redisplay: 'enabled',
                            // The site preference decides whether shoppers are offered to save the payment method
                            payment_method_save: stripeHelper.isStripePaymentElementsSavePaymentsEnabled() ? 'enabled' : 'disabled',
                            payment_method_save_usage: 'on_session',
                            payment_method_remove: 'enabled'
                        }
                    }
                }
            });

            result.paymentElementOptions.customerSessionClientSecret = customerSession.client_secret;

            // No setupFutureUsage on Elements: it would save every payment method and hide those that cannot be saved.
            // The shopper chooses with the save checkbox (payment_method_save above), which sets it on the Confirmation Token

            if (stripeHelper.isCVCRecollectionEnabled()) {
                result.paymentElementOptions.paymentMethodOptions = {
                    card: {
                        require_cvc_recollection: true
                    }
                };
            }
        }
    }

    if (empty(result.customerEmail)) {
        result.customerEmail = basket.getCustomerEmail();
    }

    if (useCheckoutSessions) {
        result.checkoutSessionClientSecret = checkoutHelper.createCheckoutSession(basket, options && options.returnUrl);
        // initCheckoutElementsSdk elementsOptions
        result.checkoutElementsOptions = { appearance: appearanceOptions.appearance };
        if (appearanceOptions.fonts) {
            result.checkoutElementsOptions.fonts = appearanceOptions.fonts;
        }
    }

    result.useCheckoutSessions = useCheckoutSessions;

    return result;
}

/**
 * Gets the Bank Transfer Element options.
 * @param {dw.order.Basket} basket - Current basket
 * @param {dw.customer.Customer} shopper - Current customer
 * @returns {Object} - customerEmail, paymentElementOptions
 */
function getBankTransferElementOptions(basket, shopper) {
    var stripeOrderDetails = checkoutHelper.getStripeOrderDetails(basket);
    var appearanceOptions = stripeHelper.getStripePaymentElementAppearanceOptions();
    var paymentElementOptions = {
        mode: 'payment',
        amount: parseInt(stripeOrderDetails.amount, 10),
        locale: checkoutHelper.getSiteLocale(),
        currency: stripeOrderDetails.currency,
        appearance: appearanceOptions.appearance,
        paymentMethodCreation: 'manual',
        paymentMethodTypes: ['customer_balance'] // Stripe.js option name (camelCase)
    };

    if (appearanceOptions.fonts) {
        paymentElementOptions.fonts = appearanceOptions.fonts;
    }

    // Registered shoppers get their Stripe customer before the Payment Intent is created
    var customerEmail = checkoutHelper.getStripeCustomerId(shopper) ? shopper.profile.email : '';

    return {
        customerEmail: customerEmail || basket.getCustomerEmail(),
        paymentElementOptions: paymentElementOptions
    };
}

module.exports = {
    getPaymentElementOptions: getPaymentElementOptions,
    getBankTransferElementOptions: getBankTransferElementOptions
};
