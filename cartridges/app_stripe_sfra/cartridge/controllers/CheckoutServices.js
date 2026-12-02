/* eslint-env es6 */

'use strict';

var server = require('server');
var csrfProtection = require('*/cartridge/scripts/middleware/csrf');

var page = module.superModule;
server.extend(page);

// CSRF checked here too: prepended middleware runs before the base route's own check
server.prepend('SubmitPayment', server.middleware.https, csrfProtection.validateAjaxRequest, function (req, res, next) {
    // Other processors remove only their own instruments; a leftover Stripe one would take over Place Order
    var paymentMethodID = server.forms.getForm('billing').paymentMethod.value;
    var currentBasket = require('dw/order/BasketMgr').getCurrentBasket();

    if (currentBasket && paymentMethodID && !/^STRIPE_/i.test(paymentMethodID)) {
        require('dw/system/Transaction').wrap(function () {
            require('*/cartridge/scripts/stripe/helpers/checkoutHelper').removeStripePaymentInstruments(currentBasket);
        });
    }

    return next();
});

/**
 * Checks whether base checkout would authorize a basket instrument through the Stripe processor.
 * @param {dw.order.Basket} basket - Current basket
 * @returns {boolean} - True if the basket has a Stripe payment instrument
 */
function hasStripeInstrument(basket) {
    if (require('*/cartridge/scripts/stripe/helpers/checkoutHelper').getStripePaymentInstrument(basket)) {
        return true;
    }

    // Methods not named STRIPE_* (e.g. a legacy BANK_TRANSFER) can still use the Stripe processor
    var PaymentMgr = require('dw/order/PaymentMgr');
    return basket.paymentInstruments.toArray().some(function (paymentInstrument) {
        var paymentMethod = PaymentMgr.getPaymentMethod(paymentInstrument.paymentMethod);
        return !!(paymentMethod && paymentMethod.paymentProcessor && paymentMethod.paymentProcessor.ID === 'STRIPE_APM');
    });
}

server.prepend('PlaceOrder', server.middleware.https, function (req, res, next) {
    // Also when Stripe is disabled: base PlaceOrder would authorize the instrument without any payment
    var currentBasket = require('dw/order/BasketMgr').getCurrentBasket();
    if (!currentBasket || !hasStripeInstrument(currentBasket)) {
        return next();
    }

    var Resource = require('dw/web/Resource');

    // Stripe payments are submitted to StripePaymentsAPM-PaymentElementSubmitOrder, which
    // creates the payment and checks the Checkout Session. An order created here has neither.
    // Reaching this means the client lost the selected method: send the shopper back to the payment step.
    res.json({
        error: true,
        errorStage: {
            stage: 'payment',
            step: 'paymentInstrument'
        },
        errorMessage: Resource.msg('error.payment.not.valid', 'checkout', null)
    });
    this.emit('route:Complete', req, res);
    return null;
});

module.exports = server.exports();
