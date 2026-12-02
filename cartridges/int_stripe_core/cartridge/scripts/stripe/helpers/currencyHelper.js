'use strict';

// Zero-decimal in ISO 4217, but Stripe expects two-decimal amounts ending in 00
var STRIPE_TWO_DECIMAL_CURRENCIES = ['ISK', 'UGX'];
// Two-decimal in ISO 4217, but zero-decimal on Stripe
var STRIPE_ZERO_DECIMAL_CURRENCIES = ['MGA'];

/**
 * Gets the factor between an SFCC money value and a Stripe amount.
 * @param {string} currencyCode - ISO currency code
 * @returns {number} - Stripe amount units per currency unit
 */
exports.getStripeAmountMultiplier = function (currencyCode) {
    var code = String(currencyCode).toUpperCase();
    if (STRIPE_TWO_DECIMAL_CURRENCIES.indexOf(code) !== -1) {
        return 100;
    }
    if (STRIPE_ZERO_DECIMAL_CURRENCIES.indexOf(code) !== -1) {
        return 1;
    }

    var currency = require('dw/util/Currency').getCurrency(code);
    return Math.pow(10, currency ? currency.getDefaultFractionDigits() : 2);
};

/**
 * Converts an amount in currency units to a Stripe amount.
 * @param {number} value - Amount, e.g. 10.99
 * @param {string} currencyCode - ISO currency code
 * @returns {number} - Stripe amount, e.g. 1099
 */
exports.toStripeAmount = function (value, currencyCode) {
    if (STRIPE_TWO_DECIMAL_CURRENCIES.indexOf(String(currencyCode).toUpperCase()) !== -1) {
        // Stripe accepts whole ISK/UGX only (amount ending in 00); BM input can be fractional
        return Math.round(value) * 100;
    }

    // Three-decimal currencies (BHD, JOD, KWD, OMR, TND) are sent unrounded on purpose: no Stripe
    // rule requiring a final 0 was found, and rounding would charge a different amount than the order
    return Math.round(value * exports.getStripeAmountMultiplier(currencyCode));
};

/**
 * Converts a Stripe amount to an amount in currency units.
 * @param {number} amount - Stripe amount, e.g. 1099
 * @param {string} currencyCode - ISO currency code
 * @returns {number} - Amount, e.g. 10.99
 */
exports.fromStripeAmount = function (amount, currencyCode) {
    return amount / exports.getStripeAmountMultiplier(currencyCode);
};
