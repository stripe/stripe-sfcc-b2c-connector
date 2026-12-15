/* global request, dw */
/* eslint-disable no-plusplus */

'use strict';

var PaymentMgr = require('dw/order/PaymentMgr');
var collections = require('*/cartridge/scripts/util/collections');
var base = module.superModule;

/**
 * Creates an array of objects containing applicable payment methods
 * @param {dw.util.ArrayList<dw.order.dw.order.PaymentMethod>} paymentMethods - An ArrayList of
 *      applicable payment methods that the user could use for the current basket.
 * @returns {Array} of object that contain information about the applicable payment methods for the
 *      current cart
 */
function applicablePaymentMethods(paymentMethods) {
    return collections.map(paymentMethods, function (method) {
        return {
            ID: method.ID,
            name: method.name
        };
    });
}

/**
 * Payment class that represents payment information for the current basket
 * @param {dw.order.Basket} currentBasket - the target Basket object
 * @param {dw.customer.Customer} currentCustomer - the associated Customer object
 * @param {string} countryCode - the associated Site countryCode
 * @constructor
 */
function Payment(currentBasket, currentCustomer, countryCode) {
    base.call(this, currentBasket, currentCustomer, countryCode);

    var stripeHelper = require('*/cartridge/scripts/stripe/helpers/stripeHelper');
    if (stripeHelper.isStripeEnabled()) {
        var paymentAmount = currentBasket.totalGrossPrice;
        var paymentMethods = PaymentMgr.getApplicablePaymentMethods(
            currentCustomer,
            countryCode,
            paymentAmount.value
        );

        this.applicablePaymentMethods = paymentMethods ? applicablePaymentMethods(paymentMethods) : null;
    } else {
        var applicablePaymentMethodsWithoutStripe = [];
        for (var i = 0; i < this.applicablePaymentMethods.length; i++) {
            var paymentMethod = this.applicablePaymentMethods[i];
            var currentPaymentMethod = dw.order.PaymentMgr.getPaymentMethod(paymentMethod.ID);
            var currentPaymentProcessor = currentPaymentMethod && currentPaymentMethod.paymentProcessor;
            if (!currentPaymentProcessor || currentPaymentProcessor.ID !== 'STRIPE_APM') {
                applicablePaymentMethodsWithoutStripe.push({
                    ID: paymentMethod.ID,
                    name: paymentMethod.name
                });
            }
        }

        this.applicablePaymentMethods = applicablePaymentMethodsWithoutStripe;
    }

    // Adds the saved Stripe payment method to the payment instruments
    if (this.selectedPaymentInstruments && currentBasket.paymentInstruments) {
        var paymentInstruments = currentBasket.paymentInstruments;
        for (var j = 0; j < this.selectedPaymentInstruments.length && j < paymentInstruments.length; j++) {
            var stripePaymentMethodType = paymentInstruments[j].custom.stripePaymentMethodType;
            if (stripePaymentMethodType) {
                this.selectedPaymentInstruments[j].stripePaymentMethodType = stripePaymentMethodType;
                this.selectedPaymentInstruments[j].stripeCardBrand = paymentInstruments[j].creditCardType;
                this.selectedPaymentInstruments[j].stripeCardLastFour = paymentInstruments[j].creditCardNumberLastDigits;
            }
        }
    }
}

module.exports = Payment;
