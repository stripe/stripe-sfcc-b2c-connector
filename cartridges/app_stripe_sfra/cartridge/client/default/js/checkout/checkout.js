/* global $ */

'use strict';

var base = require('base/checkout/checkout');

var billingHelpers = require('./billing');
var shippingHelpers = require('base/checkout/shipping');
var summaryHelpers = require('base/checkout/summary');

/**
 * Updates the customer summary email (base SFRA 6+ customer.js; no-op without the customer step).
 * @param {Object} customerData - Customer model
 * @param {Object} orderData - Order model
 */
function updateCustomerInformation(customerData, orderData) {
    // Copied, not required: base/checkout/customer doesn't exist before SFRA 6
    var $container = $('.customer-summary');
    var email = customerData.profile && customerData.profile.email ? customerData.profile.email : orderData.orderEmail;
    $container.find('.summary-details .customer-summary-email').text(email);
    if (customerData.registeredUser) {
        $container.find('.edit-button').hide();
    } else {
        $container.find('.edit-button').show();
    }
}

var baseHandleCreditCardNumber = base.handleCreditCardNumber;
base.handleCreditCardNumber = function () {
    // The SFRA card form is not rendered: cards go through the Payment Element
    if ($('.cardNumber').length && baseHandleCreditCardNumber) {
        baseHandleCreditCardNumber();
    }
};

// Base SFRA handler, with the Stripe billing helpers
base.updateCheckoutView = function () {
    $('body').on('checkout:updateCheckoutView', function (e, data) {
        if (data.csrfToken) {
            $("input[name*='csrf_token']").val(data.csrfToken);
        }
        updateCustomerInformation(data.customer, data.order);
        shippingHelpers.methods.updateMultiShipInformation(data.order);
        summaryHelpers.updateTotals(data.order.totals);

        data.order.shipping.forEach(function (shipping) {
            shippingHelpers.methods.updateShippingInformation(
                shipping,
                data.order,
                data.customer,
                data.options
            );
        });

        billingHelpers.methods.updateBillingInformation(
            data.order,
            data.customer,
            data.options
        );

        billingHelpers.methods.updatePaymentInformation(data.order, data.options);
        summaryHelpers.updateOrderProductSummaryInformation(data.order, data.options);
    });
};

module.exports = base;
