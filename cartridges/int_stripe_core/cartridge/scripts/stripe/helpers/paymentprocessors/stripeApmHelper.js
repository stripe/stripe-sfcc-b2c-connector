/* eslint-env es6 */
/* global request */

'use strict';

var PaymentMgr = require('dw/order/PaymentMgr');
var Transaction = require('dw/system/Transaction');

/**
* Handle alternative payment
*
* @param {array} args with paramenters
* @returns {array} - array with result info
*/
function Handle(args) {
    const checkoutHelper = require('*/cartridge/scripts/stripe/helpers/checkoutHelper');
    const paramsMap = request.httpParameterMap;
    // SFRA passes the ID; SiteGenesis reads it from the billing form
    const selectedPaymentMethodID = args.PaymentMethodID
        || paramsMap.dwfrm_billing_paymentMethods_selectedPaymentMethodID.stringValue
        || paramsMap.dwfrm_billing_paymentMethod.stringValue;
    if (!selectedPaymentMethodID) {
        return { success: false, error: true, errorMessage: 'No payment method selected' };
    }
    const params = {
        sourceId: paramsMap.stripe_source_id.stringValue
    };

    try {
        Transaction.begin();
        checkoutHelper.createStripePaymentInstrument(args.Basket, selectedPaymentMethodID, params);
        Transaction.commit();
        return {
            success: true
        };
    } catch (e) {
        Transaction.rollback();
        return {
            success: false,
            error: true,
            errorMessage: e.message
        };
    }
}

/**
* Authorize alternative payment
*
* @param {array} args with paramenters
* @returns {Object} - object with result info
*/
function Authorize(args) {
    const paymentInstrument = args.PaymentInstrument;
    const paymentProcessor = PaymentMgr.getPaymentMethod(paymentInstrument.getPaymentMethod()).getPaymentProcessor();

    Transaction.wrap(function () {
        paymentInstrument.paymentTransaction.paymentProcessor = paymentProcessor;
    });

    return {
        authorized: true,
        error: false
    };
}

exports.Handle = Handle;
exports.Authorize = Authorize;
