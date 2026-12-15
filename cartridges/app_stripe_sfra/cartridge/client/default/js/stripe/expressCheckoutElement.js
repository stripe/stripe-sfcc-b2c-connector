'use strict';

/* global Stripe, $ */

/**
 * Express Checkout Element shared by the product, cart and mini-cart buttons.
 */

var helpers = require('../helpers');

var stripe = null;

/**
 * Gets the page's Stripe instance.
 * @param {Object} baseConfig - Base config (publicKey, locale)
 * @returns {Object} - Stripe instance
 */
function getStripe(baseConfig) {
    if (!stripe) {
        var stripeOptions = {};
        if (baseConfig.locale) {
            stripeOptions.locale = baseConfig.locale;
        }
        stripe = Stripe(baseConfig.publicKey, stripeOptions);
    }
    return stripe;
}

/**
 * Mounts an Express Checkout Element and handles the wallet's events.
 * @param {Object} options - selector, baseConfig, config (Express Checkout config), getAmount() (amount
 *     shown until the wallet reports the address), getProductData() (product to buy; an empty object buys the basket)
 * @returns {Object} - The mounted Express Checkout Element
 */
function mount(options) {
    var config = options.config;
    var stripeInstance = getStripe(options.baseConfig);
    var elements = stripeInstance.elements({
        mode: 'setup',
        currency: config.order.currency.toLowerCase(),
        appearance: config.appearance
    });
    var expressCheckoutElement = elements.create('expressCheckout');
    expressCheckoutElement.mount(options.selector);

    elements.update({
        mode: 'payment',
        amount: options.getAmount(),
        // captureMethod applies to payment mode only; later updates keep it
        captureMethod: config.captureMethod
    });

    expressCheckoutElement.on('click', function (event) {
        // Stripe opens the wallet only if resolve is called within 1 second; it accepts the shipping
        // rates from shippingaddresschange, which also updates the total
        elements.update({ mode: 'payment', amount: options.getAmount() });
        event.resolve({
            emailRequired: true,
            phoneNumberRequired: true,
            shippingAddressRequired: true
        });
    });

    expressCheckoutElement.on('shippingratechange', function (event) {
        var bodyData = options.getProductData();
        bodyData.selectedShippingRateId = event.shippingRate.id;
        $.ajax({
            url: config.urls.shippingOptions,
            method: 'GET',
            data: bodyData,
            success: function (data) {
                elements.update({ amount: data.cartTotal });
                event.resolve();
            },
            error: function () {
                event.reject();
            }
        });
    });

    expressCheckoutElement.on('shippingaddresschange', function (event) {
        var bodyData = options.getProductData();
        bodyData.shippingAddress = JSON.stringify(event.address);
        bodyData.shippingName = event.name;
        $.ajax({
            url: config.urls.shippingOptions,
            method: 'GET',
            data: bodyData,
            success: function (data) {
                elements.update({ mode: 'payment', amount: data.cartTotal });
                event.resolve({ shippingRates: data.shippingMethods });
            },
            error: function () {
                event.reject();
            }
        });
    });

    expressCheckoutElement.on('confirm', function (event) {
        var payloadData = options.getProductData();
        payloadData.billingAddress = JSON.stringify(event.billingDetails.address);
        payloadData.shippingAddress = JSON.stringify(event.shippingAddress.address);
        payloadData.csrf_token = $('[name="csrf_token"]').val();
        payloadData.billingName = event.billingDetails.name;
        payloadData.shippingName = event.shippingAddress.name;
        payloadData.email = event.billingDetails.email;
        payloadData.phone = event.billingDetails.phone;
        payloadData.selectedShippingRateId = event.shippingRate.id;

        elements.submit().then(function (result) {
            if (result.error) {
                return;
            }
            $.ajax({
                url: config.urls.quickCheckout,
                method: 'POST',
                data: payloadData,
                success: function (data) {
                    // Stopped before a Payment Intent exists (validation, fraud, basket): close the wallet sheet
                    if (data.error || !data.clientSecret) {
                        event.paymentFailed({ reason: 'fail' });
                        if (data.redirectUrl) {
                            window.location.href = data.redirectUrl;
                        }
                        return;
                    }

                    helpers.storeOrderDetails(data);
                    stripeInstance.confirmPayment({
                        elements: elements,
                        clientSecret: data.clientSecret,
                        confirmParams: { return_url: config.urls.returnUrl }
                    }).then(function (response) {
                        if (!response.error) {
                            return;
                        }
                        $.ajax({
                            url: config.urls.logError,
                            method: 'POST',
                            dataType: 'json',
                            data: {
                                csrf_token: $('[name="csrf_token"]').val(),
                                msg: 'UPE stripe.confirmPayment Error ' + JSON.stringify(response.error)
                            }
                        }).done(function () {
                            $.spinner().start();
                            $.ajax({
                                url: config.urls.failOrder,
                                method: 'POST',
                                dataType: 'json',
                                data: helpers.addSubmittedOrder({
                                    csrf_token: $('[name="csrf_token"]').val(),
                                    errorMessage: response.error.message
                                })
                            }).done(function () {
                                window.location.reload();
                            });
                            $.spinner().stop();
                        });
                    });
                },
                error: function () {
                    event.paymentFailed({ reason: 'fail' });
                }
            });
        });
    });

    return expressCheckoutElement;
}

module.exports = { mount: mount };
