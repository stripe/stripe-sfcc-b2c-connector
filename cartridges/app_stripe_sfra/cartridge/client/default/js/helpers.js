/* eslint-disable no-alert */
/* globals $ */

'use strict';

var stripeConfig = require('./stripe/config');

var CHECKOUT_ERROR_STORAGE_KEY = 'stripe_checkout_error';

// Order details of this page, used when localStorage is blocked
var pageOrderDetails = {};

/**
 * Reads a localStorage value, or null when storage is blocked.
 * @param {string} key - Storage key
 * @returns {string|null} - Stored value
 */
function readStorage(key) {
    try {
        return window.localStorage.getItem(key);
    } catch (e) {
        return null;
    }
}

/**
 * Stores the order details read by redirectToCheckoutSummaryPage.
 * @param {Object} data - CheckoutServices-PlaceOrder or StripeQuickCheckout response
 */
function storeOrderDetails(data) {
    pageOrderDetails = {
        continueUrl: data.continueUrl || '',
        orderId: data.orderID || '',
        orderToken: data.orderToken || ''
    };

    // The order already exists: blocked storage must not stop the payment from being confirmed
    try {
        window.localStorage.setItem('stripe_pe_continueurl', pageOrderDetails.continueUrl);
        window.localStorage.setItem('stripe_pe_orderid', pageOrderDetails.orderId);
        window.localStorage.setItem('stripe_pe_ordertoken', pageOrderDetails.orderToken);
    } catch (e) {
        // Kept in pageOrderDetails for this page
    }
}

/**
 * Adds the order submitted from this page to FailOrder request data.
 * @param {Object} data - Request data
 * @returns {Object} - The same data with orderID and orderToken when known
 */
function addSubmittedOrder(data) {
    // Only this page's order: a stored one may belong to an earlier checkout
    if (pageOrderDetails.orderId && pageOrderDetails.orderToken) {
        data.orderID = pageOrderDetails.orderId; // eslint-disable-line no-param-reassign
        data.orderToken = pageOrderDetails.orderToken; // eslint-disable-line no-param-reassign
    }
    return data;
}

/**
 * Removes the stored order details.
 */
function clearStoredOrderDetails() {
    // The order token must not outlive the checkout
    try {
        ['stripe_pe_continueurl', 'stripe_pe_orderid', 'stripe_pe_ordertoken'].forEach(function (key) {
            window.localStorage.removeItem(key);
        });
    } catch (e) {
        // Storage blocked: nothing was stored
    }
}

/**
 * Posts the stored order details to the order confirmation page.
 */
function redirectToCheckoutSummaryPage() {
    var continueUrl = pageOrderDetails.continueUrl || readStorage('stripe_pe_continueurl');
    var orderId = pageOrderDetails.orderId || readStorage('stripe_pe_orderid');
    var orderToken = pageOrderDetails.orderToken || readStorage('stripe_pe_ordertoken');

    clearStoredOrderDetails();

    if (continueUrl && orderId && orderToken) {
        var form = document.createElement('form');
        form.style.display = 'none';

        document.body.appendChild(form);

        form.method = 'POST';
        form.action = continueUrl;

        var orderIdInput = document.createElement('input');
        orderIdInput.name = 'orderID';
        orderIdInput.value = orderId;
        form.appendChild(orderIdInput);

        var orderTokenInput = document.createElement('input');
        orderTokenInput.name = 'orderToken';
        orderTokenInput.value = orderToken;
        form.appendChild(orderTokenInput);

        form.submit();
    }
}

/**
 * Returns the given email, or the one from the checkout summary or form.
 * @param {string} ownerEmail - known email, may be empty
 * @returns {string} customer email
 */
function getCustomerEmail(ownerEmail) {
    if (ownerEmail && ownerEmail !== 'null') {
        return ownerEmail;
    }

    var summaryEmail = $('.customer-summary-email').length ? $('.customer-summary-email').text().trim() : '';
    if (summaryEmail && summaryEmail !== 'null') {
        return summaryEmail;
    }

    var emailInput = document.querySelector('#dwfrm_billing input[name$="_email"]')
        || document.querySelector('input[name$="_email"]');
    return emailInput ? emailInput.value : '';
}

/**
 * Reads the billing details from the SFRA billing form.
 * @param {string} ownerEmail - known email, may be empty
 * @returns {Object} { billingDetails }
 */
function getBillingDetails(ownerEmail) {
    return {
        billingDetails: {
            email: getCustomerEmail(ownerEmail),
            name: (document.querySelector('#dwfrm_billing input[name$="_firstName"]') && document.querySelector('#dwfrm_billing input[name$="_lastName"]')) ? document.querySelector('#dwfrm_billing input[name$="_firstName"]').value + ' ' + document.querySelector('#dwfrm_billing input[name$="_lastName"]').value : '',
            phone: document.querySelector('#dwfrm_billing input[name$="_phone"]') ? document.querySelector('#dwfrm_billing input[name$="_phone"]').value : '',
            address: {
                postal_code: document.querySelector('#dwfrm_billing input[name$="_postalCode"]') ? document.querySelector('#dwfrm_billing input[name$="_postalCode"]').value : '',
                country: document.querySelector('#dwfrm_billing select[name$="_country"]') ? document.querySelector('#dwfrm_billing select[name$="_country"]').value : '',
                state: document.querySelector('#dwfrm_billing [name$="_stateCode"]') ? document.querySelector('#dwfrm_billing [name$="_stateCode"]').value : '',
                city: document.querySelector('#dwfrm_billing input[name$="_city"]') ? document.querySelector('#dwfrm_billing input[name$="_city"]').value : '',
                line1: document.querySelector('.billing-address input[name$="_address1"]') ? document.querySelector('.billing-address input[name$="_address1"]').value : '',
                line2: document.querySelector('.billing-address input[name$="_address2"]') ? document.querySelector('.billing-address input[name$="_address2"]').value : ''
            }
        }
    };
}

/**
 * @returns {boolean} true when the Element collects billing details ('auto')
 */
function isBillingDetailsCollectedByElement() {
    return stripeConfig.get('checkout').billingDetailsCollection !== 'never';
}

/**
 * Removes empty billing values.
 * @param {Object} details - billing details
 * @returns {Object} billing details without empty values
 */
function removeEmptyBillingValues(details) {
    var result = {};
    Object.keys(details).forEach(function (key) {
        var value = details[key];
        if (value && typeof value === 'object') {
            value = removeEmptyBillingValues(value);
            if (Object.keys(value).length) {
                result[key] = value;
            }
        } else if (value) {
            result[key] = value;
        }
    });
    return result;
}

/**
 * Returns Billing Details without empty values
 * @param {string} customerEmail - customer email
 * @returns {Object} billing details without empty values
 */
function getFormatedBillingAddress(customerEmail) {
    return removeEmptyBillingValues(getBillingDetails(customerEmail).billingDetails);
}

/**
 * Billing details to pass on confirmation.
 * @returns {Object} billing details
 */
function getConfirmationBillingDetails() {
    var billingDetails = getBillingDetails(null).billingDetails;

    // 'never': Stripe requires every field on confirm, so keep empty values
    // 'auto': drop empty values so they don't override what the Element collected
    if (!isBillingDetailsCollectedByElement()) {
        return billingDetails;
    }

    var details = removeEmptyBillingValues(billingDetails);

    // 'auto' card Element shows country and postal code only: those win over the SFCC billing form
    // Street, city and state still come from the form (AVS and Radar address checks need line1)
    if (details.address) {
        delete details.address.country;
        delete details.address.postal_code;
        if (!Object.keys(details.address).length) {
            delete details.address;
        }
    }

    // A phone without country code would override the one entered in the Element (e.g. MB WAY)
    if (details.phone) {
        var phone = details.phone.replace(/[\s().-]/g, '');
        if (/^\+[1-9]\d{6,14}$/.test(phone)) {
            details.phone = phone;
        } else {
            delete details.phone;
        }
    }

    return details;
}

/**
 * Redirects to the billing page (same-origin http(s) URLs only).
 * @param {string} [stage] - 'shipping' to open the shipping step instead
 */
function redirectToBillingPage(stage) {
    var billingPageUrl = (stripeConfig.get('checkout').urls || {}).billingPage;
    var safeUrl = null;

    if (billingPageUrl) {
        try {
            var parsedUrl = new URL(billingPageUrl, window.location.href);
            if ((parsedUrl.protocol === 'https:' || parsedUrl.protocol === 'http:')
                && parsedUrl.origin === window.location.origin) {
                // Only stages every SFRA version has ('customer' exists from SFRA 6)
                if (stage === 'shipping') {
                    parsedUrl.searchParams.set('stage', 'shipping');
                }
                safeUrl = parsedUrl.href;
            }
        } catch (e) {
            safeUrl = null;
        }
    }

    if (safeUrl) {
        window.location.replace(safeUrl);
    } else {
        window.location.reload();
    }
}

/**
 * Shows an error in the checkout error banner.
 * @param {string} message - error message
 */
function showCheckoutError(message) {
    if (!message) {
        return;
    }

    var $errorBlock = $('.error-message');
    if ($errorBlock.length) {
        $errorBlock.find('.error-message-text').text(message);
        $errorBlock.show();
        $errorBlock.get(0).scrollIntoView({ behavior: 'smooth', block: 'start' });
    } else {
        alert(message);
    }
}

/**
 * Redirects to the billing page and shows the error there.
 * @param {string} message - error message
 * @param {string} [stage] - 'shipping' to open the shipping step instead
 */
function redirectToBillingPageWithError(message, stage) {
    if (message) {
        try {
            window.sessionStorage.setItem(CHECKOUT_ERROR_STORAGE_KEY, message);
        } catch (e) {
            alert(message);
        }
    }

    redirectToBillingPage(stage);
}

/**
 * Shows the error stored by redirectToBillingPageWithError, once.
 */
function showStoredCheckoutError() {
    try {
        var storedError = window.sessionStorage.getItem(CHECKOUT_ERROR_STORAGE_KEY);
        if (storedError) {
            window.sessionStorage.removeItem(CHECKOUT_ERROR_STORAGE_KEY);
            showCheckoutError(storedError);
        }
    } catch (e) {
        // sessionStorage unavailable: nothing was stored
    }
}

/**
 * Fails the SFCC order created for a Checkout Session that could not be confirmed, then
 * sends the shopper back to the billing step, which creates a new session.
 * @param {Object} error - Error returned by Stripe.js
 */
function failCheckoutSessionOrder(error) {
    var errorMessage = (error && error.message) || $('#payment-element').data('errormsg');

    $.ajax({
        url: stripeConfig.get('checkout').urls.failOrder,
        method: 'POST',
        dataType: 'json',
        data: addSubmittedOrder({
            csrf_token: $('[name="csrf_token"]').val(),
            errorMessage: errorMessage
        })
    }).always(function () {
        redirectToBillingPageWithError(errorMessage);
    });
}

/**
 * Runs the callback once the DOM is ready.
 * @param {Function} callback - callback
 */
function ready(callback) {
    if (document.readyState !== 'loading') {
        callback();
    } else {
        document.addEventListener('DOMContentLoaded', callback);
    }
}

/**
 * Shows only the tab pane of the active payment method.
 */
function showSelectedPaymentTab() {
    var list = document.querySelector('.payment-form').querySelectorAll('.tab-pane');
    for (var i = 0; i < list.length; i += 1) {
        list[i].classList.remove('active');
    }

    var activePaymentMethod = document.getElementsByClassName('nav-link credit-card-tab active');
    if (activePaymentMethod.length) {
        var selectedPaymentContent = document.getElementById(activePaymentMethod[0].getAttribute('href').replace('#', ''));
        if (selectedPaymentContent) {
            selectedPaymentContent.classList.add('active');
        }
    }
}

module.exports = {
    CHECKOUT_ERROR_STORAGE_KEY: CHECKOUT_ERROR_STORAGE_KEY,
    ready: ready,
    storeOrderDetails: storeOrderDetails,
    addSubmittedOrder: addSubmittedOrder,
    redirectToCheckoutSummaryPage: redirectToCheckoutSummaryPage,
    clearStoredOrderDetails: clearStoredOrderDetails,
    getBillingDetails: getBillingDetails,
    getFormatedBillingAddress: getFormatedBillingAddress,
    getConfirmationBillingDetails: getConfirmationBillingDetails,
    isBillingDetailsCollectedByElement: isBillingDetailsCollectedByElement,
    redirectToBillingPageWithError: redirectToBillingPageWithError,
    showCheckoutError: showCheckoutError,
    showStoredCheckoutError: showStoredCheckoutError,
    showSelectedPaymentTab: showSelectedPaymentTab,
    getCustomerEmail: getCustomerEmail,
    failCheckoutSessionOrder: failCheckoutSessionOrder
};
