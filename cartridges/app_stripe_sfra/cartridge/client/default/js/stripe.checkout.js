/* eslint-env es6 */
/* eslint-disable require-jsdoc */
/* globals Stripe, $ */

'use strict';

var helpers = require('./helpers');
var stripeConfig = require('./stripe/config');
var extensions = require('./stripe/extensions');
var baseConfig = stripeConfig.get('base');
var checkoutConfig = stripeConfig.get('checkout');
var stripeOptions = {};

var STRIPE_CONSTANTS = {
    paymentElement: {
        ismlElementID: '#payment-element',
        instanceName: 'paymentElementInstance',
        elementsName: 'stripePaymentElements'
    },
    bankTransferElement: {
        ismlElementID: '#stripe-bank-transfer-element',
        instanceName: 'bankTransferElementInstance',
        elementsName: 'stripeBankTransferElements'
    }
};

if (baseConfig.betas && baseConfig.betas.length) {
    stripeOptions.betas = baseConfig.betas;
}

// Site locale, inherited by every Element
if (baseConfig.locale) {
    stripeOptions.locale = baseConfig.locale;
}

var stripe = Stripe(baseConfig.publicKey, stripeOptions);

var forceSubmit = false;

// Stripe method saved on the basket when the page loaded, then the one submitted on the billing step
var selectedPaymentMethod = checkoutConfig.selectedPaymentMethod || '';

// Missing on custom checkout pages: an error here would stop this script, including the Place Order handler
var submitPaymentButton = document.querySelector('button.submit-payment');
if (submitPaymentButton) {
    submitPaymentButton.addEventListener('click', function () {
        var methodId = $('#dwfrm_billing .' + $('.tab-pane.active').attr('id') + ' .payment-form-fields input.form-control').val();

        if (methodId !== 'STRIPE_PAYMENT_ELEMENT' && methodId !== 'STRIPE_BANK_TRANSFER') {
            // Any other payment method is submitted by the SFRA billing handler
            selectedPaymentMethod = '';
            return;
        }

        selectedPaymentMethod = methodId;
        $('.payment-details')
            .text($('*[data-method-id="' + methodId + '"] > a').text())
            .removeClass('payment-details')
            .addClass('payment-details-stripe');
    });
}

function initStripeElement(customerEmail, scope) {
    var names = STRIPE_CONSTANTS[scope];

    if (window[names.instanceName]) {
        try {
            window[names.instanceName].destroy();
        } catch (e) {
            // already destroyed by a concurrent re-init
        }
        window[names.instanceName] = null;
    }

    if (window[names.elementsName]) {
        var paymentElementOptions = {
            defaultValues: { billingDetails: helpers.getFormatedBillingAddress(customerEmail) },
            fields: {
                billingDetails: checkoutConfig.billingDetailsCollection
            }
        };
        if (checkoutConfig.paymentElementLayout) {
            paymentElementOptions.layout = checkoutConfig.paymentElementLayout;
        }
        window[names.instanceName] = window[names.elementsName].create('payment',
            extensions.applyFilters('paymentElementOptions', paymentElementOptions, { scope: scope }));
        window[names.instanceName].mount(names.ismlElementID);
    }
}

/**
 * Mounts the Checkout Session Payment Element and currency selector.
 * @param {string} checkoutSessionClientSecret - Checkout Session client secret
 * @param {string} scope - STRIPE_CONSTANTS key
 * @param {Object} [elementsOptions] - Appearance and fonts
 */
function initStripeCheckoutSession(checkoutSessionClientSecret, scope, elementsOptions) {
    // Replace the Elements of a previous session (e.g. after a shipping change)
    ['stripeCheckoutPaymentElement', 'stripeCheckoutCurrencySelector'].forEach(function (name) {
        if (window[name]) {
            try {
                window[name].destroy();
            } catch (e) {
                // already destroyed
            }
            window[name] = null;
        }
    });
    window.stripeCheckoutSessionActions = null;
    window.stripeCheckoutPaymentElementComplete = false;

    var checkoutSession = stripe.initCheckoutElementsSdk({
        clientSecret: checkoutSessionClientSecret,
        elementsOptions: extensions.applyFilters('elementsOptions', elementsOptions || {}, { scope: scope, checkoutSession: true }),
        adaptivePricing: { allowed: true }
    });
    window.stripeCheckoutSession = checkoutSession;

    checkoutSession.loadActions().then(function (result) {
        if (checkoutSession !== window.stripeCheckoutSession) {
            return; // a newer session was initialized meanwhile
        }

        if (result.type === 'success') {
            window.stripeCheckoutSessionActions = result.actions;
            // Name and address come from the SFCC billing form and are passed to confirm()
            var sessionPaymentElementOptions = {
                fields: { billingDetails: { name: 'never', address: 'never' } }
            };
            if (checkoutConfig.paymentElementLayout) {
                sessionPaymentElementOptions.layout = checkoutConfig.paymentElementLayout;
            }
            sessionPaymentElementOptions = extensions.applyFilters('paymentElementOptions', sessionPaymentElementOptions, { scope: scope, checkoutSession: true });
            window.stripeCheckoutPaymentElement = checkoutSession.createPaymentElement(sessionPaymentElementOptions);
            window.stripeCheckoutPaymentElement.on('change', function (event) {
                window.stripeCheckoutPaymentElementComplete = event.complete;
            });
            window.stripeCheckoutPaymentElement.mount(STRIPE_CONSTANTS[scope].ismlElementID);
            window.stripeCheckoutCurrencySelector = checkoutSession.createCurrencySelectorElement();
            window.stripeCheckoutCurrencySelector.mount('#stripe-currency-selector-container');
        } else {
            helpers.showCheckoutError(result.error.message || 'Payment initialization failed. Please refresh.');
        }
    });
}

function initNewStripeIntent(scope) {
    var getElementOptionsURL = scope === 'paymentElement' ? checkoutConfig.urls.paymentElementOptions : checkoutConfig.urls.bankTransferElementOptions;

    $.ajax({
        url: getElementOptionsURL,
        method: 'GET',
        dataType: 'json'
    }).done(function (response) {
        if (response.error) {
            return; // no basket: Place Order shows the incomplete-payment message
        }

        if (scope === 'paymentElement' && response.useCheckoutSessions) {
            initStripeCheckoutSession(response.checkoutSessionClientSecret, scope, response.checkoutElementsOptions);
        } else {
            var elementsOptions = extensions.applyFilters('elementsOptions', response.paymentElementOptions, { scope: scope });
            window[STRIPE_CONSTANTS[scope].elementsName] = stripe.elements(elementsOptions);
            initStripeElement(response.customerEmail, scope);
        }
    });
}

/**
 * Re-creates the Element, or fully initializes it if needed.
 * @param {string} scope - STRIPE_CONSTANTS key
 */
function reinitStripeElement(scope) {
    if (!$(STRIPE_CONSTANTS[scope].ismlElementID).length) {
        return;
    }

    if (window[STRIPE_CONSTANTS[scope].elementsName]) {
        initStripeElement(null, scope);
    } else if (!window.stripeCheckoutSession) {
        initNewStripeIntent(scope);
    }
}

function initAvailableElements() {
    reinitStripeElement('paymentElement');
    reinitStripeElement('bankTransferElement');
}

// fix issue with SFRA select payment method when edit payment from Order confirmation
helpers.ready(() => {
    helpers.showStoredCheckoutError();

    var editPaymentButton = document.querySelector('.payment-summary .edit-button');
    if (editPaymentButton) {
        editPaymentButton.addEventListener('click', () => {
            if (!window.stripePaymentElements && !window.stripeCheckoutSession) {
                reinitStripeElement('paymentElement');
            }
            if (!window.stripeBankTransferElements) {
                reinitStripeElement('bankTransferElement');
            }
            $('.payment-details').removeClass('payment-details').addClass('payment-details-stripe');
            helpers.showSelectedPaymentTab();
        });
    }

    var editShippingButton = document.querySelector('.shipping-summary .edit-button');
    if (editShippingButton) {
        editShippingButton.addEventListener('click', helpers.showSelectedPaymentTab);
    }
});

/**
 * Unlocks Place Order after a failed submit.
 */
function resetSubmitState() {
    forceSubmit = false;
    $.spinner().stop();
    $('body').trigger('checkout:enableButton', '.next-step-button button');
}

/**
 * Returns to the payment stage without reloading the page.
 */
function returnToPaymentStage() {
    resetSubmitState();

    var editPaymentButton = document.querySelector('.payment-summary .edit-button');
    if (editPaymentButton && $('.payment-summary').is(':visible')) {
        editPaymentButton.click();
    }
}

/**
 * Returns to the payment stage and shows an error.
 * @param {string} [message] - Error message, generic payment error if empty
 */
function showSubmitError(message) {
    returnToPaymentStage();
    helpers.showCheckoutError(message || $('#payment-element').data('errormsg'));
}

/**
 * Unlocks Place Order after a failed submit request and shows the generic payment error.
 */
function handleSubmitRequestError() {
    resetSubmitState();
    helpers.showCheckoutError($('#payment-element').data('errormsg'));
}

/**
 * Handles an error response from Place Order as base SFRA does.
 * @param {Object} data - Submit response with error: true
 */
function handleSubmitOrderErrorResponse(data) {
    // The order is failed or left for the webhook job: its token must not stay stored
    helpers.clearStoredOrderDetails();

    // The order is left for the webhook job: billing or the cart would show an empty basket
    if (data.paymentOutcomeUnknown) {
        helpers.showCheckoutError(data.errorMessage);
        return;
    }

    // Unavailable product (cart) or fraud failure (error page)
    if (data.cartError && data.redirectUrl) {
        window.location.href = data.redirectUrl;
        return;
    }

    helpers.redirectToBillingPageWithError(data.errorMessage || $('#payment-element').data('errormsg'),
        data.errorStage && data.errorStage.stage);
}

/**
 * Triggers stripe:submitOrderResponse; a handler that throws does not stop the payment.
 * @param {Object} data - Submit response
 */
function triggerSubmitOrderResponse(data) {
    try {
        $('body').trigger('stripe:submitOrderResponse', data);
    } catch (e) {
        console.error('stripe:submitOrderResponse handler failed', e); // eslint-disable-line no-console
    }
}

function elementSubmitControllerCallback(data) {
    triggerSubmitOrderResponse(data);

    if (data.error) {
        handleSubmitOrderErrorResponse(data);
        return;
    }

    // Only for an order that will be confirmed
    helpers.storeOrderDetails(data);

    if (data.status === 'requires_action') {
        stripe.handleNextAction({
            clientSecret: data.clientSecret
        }).then(function (handleNextActionResult) {
            if (handleNextActionResult.error) {
                $.spinner().start();

                $.ajax({
                    url: checkoutConfig.urls.failOrder,
                    method: 'POST',
                    dataType: 'json',
                    data: helpers.addSubmittedOrder({
                        csrf_token: $('[name="csrf_token"]').val(),
                        errorMessage: handleNextActionResult.error.message
                    }),
                    success: function (result) {
                        if (result.success === false) {
                            window.location.replace(result.redirectUrl);
                        } else {
                            helpers.redirectToBillingPageWithError($('#payment-element').data('errormsg'));
                        }
                    },
                    error: function () {
                        helpers.redirectToBillingPageWithError($('#payment-element').data('errormsg'));
                    }
                });
            } else {
                helpers.redirectToCheckoutSummaryPage();
            }
        });
    } else {
        helpers.redirectToCheckoutSummaryPage();
    }
    // enable the placeOrder button here
    $('body').trigger('checkout:enableButton', '.next-step-button button');
}

function handleStripeBankTransferSubmitOrder() {
    // Not created when the page loads on the Place Order stage, e.g. after a reload
    if (!window.stripeBankTransferElements) {
        returnToPaymentStage();
        return;
    }

    window.stripeBankTransferElements.submit().then(function (result) {
        if (result.error) {
            returnToPaymentStage();
            return;
        }

        $('body').trigger('checkout:disableButton', '.next-step-button button');
        $.spinner().start();

        stripe.createPaymentMethod({
            elements: window.stripeBankTransferElements,
            params: {
                billing_details: helpers.getConfirmationBillingDetails()
            }
        }).then(function (paymentMethodCreationResult) {
            if (paymentMethodCreationResult.error) {
                showSubmitError(paymentMethodCreationResult.error.message);
                return;
            }

            $.ajax({
                url: checkoutConfig.urls.submitOrder,
                method: 'POST',
                data: extensions.applyFilters('submitOrderData', {
                    csrf_token: $('[name="csrf_token"]').val(),
                    bankTransferPaymentMethod: JSON.stringify(paymentMethodCreationResult.paymentMethod)
                }, { scope: 'bankTransferElement' }),
                success: function (data) {
                    elementSubmitControllerCallback(data);
                },
                error: handleSubmitRequestError
            });
        });
    });
}

function handleStripePaymentElementSubmitOrder() {
    // Not created when the page loads on the Place Order stage, e.g. after a reload
    if (!window.stripePaymentElements) {
        returnToPaymentStage();
        helpers.showCheckoutError($('#payment-element').data('incompletemsg'));
        return;
    }

    window.stripePaymentElements.submit().then(function (result) {
        if (result.error) {
            returnToPaymentStage();
            return;
        }

        $('body').trigger('checkout:disableButton', '.next-step-button button');
        $.spinner().start();

        stripe.createConfirmationToken({
            elements: window.stripePaymentElements,
            params: {
                return_url: checkoutConfig.urls.returnUrl,
                payment_method_data: {
                    billing_details: helpers.getConfirmationBillingDetails()
                }
            }
        }).then(function (createConfirmationTokenResult) {
            if (createConfirmationTokenResult.error) {
                $.ajax({
                    url: checkoutConfig.urls.logError,
                    method: 'POST',
                    dataType: 'json',
                    data: {
                        csrf_token: $('[name="csrf_token"]').val(),
                        msg: 'UPE stripe.createConfirmationToken Error ' + JSON.stringify(createConfirmationTokenResult.error)
                    }
                });

                showSubmitError(createConfirmationTokenResult.error.message);
                return;
            }

            $.ajax({
                url: checkoutConfig.urls.submitOrder,
                method: 'POST',
                data: extensions.applyFilters('submitOrderData', {
                    csrf_token: $('[name="csrf_token"]').val(),
                    confirmationToken: JSON.stringify(createConfirmationTokenResult.confirmationToken)
                }, { scope: 'paymentElement' }),
                success: function (data) {
                    elementSubmitControllerCallback(data);
                },
                error: handleSubmitRequestError
            });
        });
    });
}

/**
 * Refreshes the Element's pre-filled billing details.
 */
function refreshElementDefaultValues() {
    if (helpers.isBillingDetailsCollectedByElement()) {
        initAvailableElements();
    }
}

/**
 * Creates a new intent for every Element on the page.
 */
function initNewStripeIntents() {
    Object.keys(STRIPE_CONSTANTS).forEach(function (scope) {
        if ($(STRIPE_CONSTANTS[scope].ismlElementID).length) {
            initNewStripeIntent(scope);
        }
    });
}

/**
 * Applies the new basket total to the Checkout Session, keeping the Payment Element and the shopper's input.
 * @param {string} scope - STRIPE_CONSTANTS key
 */
function updateCheckoutSession(scope) {
    var checkoutSession = window.stripeCheckoutSession;
    var actions = window.stripeCheckoutSessionActions;
    var replaceSession = function () {
        // Not updated here: the Element is re-created; the server reuses the session if it can, else creates one
        if (checkoutSession === window.stripeCheckoutSession) {
            initNewStripeIntent(scope);
        }
    };

    // Not loaded yet, or a Stripe.js version without server updates
    if (!actions || typeof actions.runServerUpdate !== 'function') {
        replaceSession();
        return;
    }

    actions.runServerUpdate(function () {
        // Only the session ID is sent: the server builds the line items from the basket
        return Promise.resolve($.ajax({
            url: checkoutConfig.urls.updateCheckoutSession,
            method: 'POST',
            dataType: 'json',
            data: {
                csrf_token: $('[name="csrf_token"]').val(),
                checkoutSessionId: actions.getSession().id
            }
        })).then(function (response) {
            if (!response.success) {
                throw new Error('Checkout Session not updated');
            }
        });
    }).then(function (result) {
        if (result && result.type === 'error') {
            replaceSession();
        }
    }, replaceSession);
}

/**
 * Applies a new basket total to the Elements, or re-creates them when they can't be updated.
 * @param {Object} json - GetStripeOrderItems response
 */
function updateElementsAmount(json) {
    var amount = parseInt(json.amount, 10);
    // Keeps the shopper's input and Customer Session; a Checkout Session is updated on the server
    var canUpdate = amount > 0 && json.currency === checkoutConfig.order.currency;

    Object.keys(STRIPE_CONSTANTS).forEach(function (scope) {
        if (!$(STRIPE_CONSTANTS[scope].ismlElementID).length) {
            return;
        }

        var elements = window[STRIPE_CONSTANTS[scope].elementsName];
        if (canUpdate && elements) {
            elements.update({ amount: amount });
        } else if (canUpdate && scope === 'paymentElement' && window.stripeCheckoutSession) {
            updateCheckoutSession(scope);
        } else {
            initNewStripeIntent(scope);
        }
    });
}

/* Stripe Payment Element */
helpers.ready(() => {
    // HandleAPM sends a failed redirect payment back here: its order will not be confirmed
    if (/[?&]apm_return_error=/.test(window.location.search)) {
        helpers.clearStoredOrderDetails();
    }

    if (!$('.payment-summary').is(':visible')) {
        initNewStripeIntents();
    }
});

// Update stored order amount on shipping method change
$('body').on('checkout:updateCheckoutView', function () {
    $.ajax({
        url: checkoutConfig.urls.orderItems,
        method: 'GET',
        dataType: 'json'
    }).done(function (json) {
        // eslint-disable-next-line eqeqeq
        if (checkoutConfig.order && (checkoutConfig.order.amount != json.amount
            || (json.currency && checkoutConfig.order.currency !== json.currency))) {
            updateElementsAmount(json);
            checkoutConfig.order.amount = json.amount;
            checkoutConfig.order.currency = json.currency || checkoutConfig.order.currency;
        }
    });
});

helpers.ready(() => {
    var submitShippingButton = document.querySelector('.submit-shipping');
    if (submitShippingButton) {
        submitShippingButton.addEventListener('click', () => {
            Object.keys(STRIPE_CONSTANTS).forEach(function (scope) {
                var element = window[STRIPE_CONSTANTS[scope].instanceName];
                // A mounted Element keeps the shopper's input: checkout:updateCheckoutView applies the new amount
                if (element) {
                    // Email and name from the earlier steps (Link prefill, 'auto' fields)
                    element.update({ defaultValues: { billingDetails: helpers.getFormatedBillingAddress(null) } });
                } else {
                    reinitStripeElement(scope);
                }
            });
        });
    }

    ['_email', '_firstName', '_lastName', '_phone', '_postalCode', '_country'].forEach(function (suffix) {
        var field = document.querySelector('#dwfrm_billing [name$="' + suffix + '"]');
        if (field) {
            field.addEventListener('change', refreshElementDefaultValues);
        }
    });
});

/**
 * Creates the order and confirms the Checkout Session.
 */
function handleStripeCheckoutSessionSubmitOrder() {
    var checkoutSessionActions = window.stripeCheckoutSessionActions;

    // Validate before the SFCC order is created
    if (!checkoutSessionActions || !window.stripeCheckoutPaymentElementComplete) {
        returnToPaymentStage();
        helpers.showCheckoutError($('#payment-element').data('incompletemsg'));
        return;
    }

    $('body').trigger('checkout:disableButton', '.next-step-button button');
    $.spinner().start();

    $.ajax({
        url: checkoutConfig.urls.submitOrder,
        method: 'POST',
        data: extensions.applyFilters('submitOrderData', {
            csrf_token: $('[name="csrf_token"]').val(),
            checkoutSessionId: checkoutSessionActions.getSession().id
        }, { scope: 'checkoutSession' }),
        success: function (data) {
            triggerSubmitOrderResponse(data);

            if (data.error) {
                handleSubmitOrderErrorResponse(data);
                return;
            }

            helpers.storeOrderDetails(data);

            var confirmOptions = {};
            if (!checkoutSessionActions.getSession().email) {
                confirmOptions.email = helpers.getCustomerEmail();
            }
            if (data.billingAddress) {
                confirmOptions.billingAddress = data.billingAddress;
            }
            if (data.shippingAddress) {
                confirmOptions.shippingAddress = data.shippingAddress;
            }

            var confirmPromise = checkoutSessionActions.confirm(confirmOptions);

            // On success Stripe redirects to the return URL, so only errors are handled here
            confirmPromise.then(function (result) {
                if (result.type === 'error') {
                    helpers.failCheckoutSessionOrder(result.error);
                }
            }, helpers.failCheckoutSessionOrder);
        },
        error: handleSubmitRequestError
    });
}

document.addEventListener('click', function (event) {
    var placeOrderBtn = (event.target && event.target.closest) ? event.target.closest('button.place-order') : null;
    if (!placeOrderBtn) {
        return;
    }

    if (selectedPaymentMethod !== 'STRIPE_PAYMENT_ELEMENT' && selectedPaymentMethod !== 'STRIPE_BANK_TRANSFER') {
        return true;
    }

    event.stopImmediatePropagation();
    event.preventDefault();

    if (forceSubmit) {
        return false;
    }

    forceSubmit = true;
    if (selectedPaymentMethod === 'STRIPE_BANK_TRANSFER') {
        handleStripeBankTransferSubmitOrder();
    } else if (checkoutConfig.useCheckoutSessions) {
        handleStripeCheckoutSessionSubmitOrder();
    } else {
        handleStripePaymentElementSubmitOrder();
    }
    return false;
}, true); // capture phase so this runs before SFRA's button-level place-order handler
