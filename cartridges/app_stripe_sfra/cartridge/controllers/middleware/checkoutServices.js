'use strict';

/* global session */

var BasketMgr = require('dw/order/BasketMgr');
var CSRFProtection = require('dw/web/CSRFProtection');
var Resource = require('dw/web/Resource');
var Transaction = require('dw/system/Transaction');
var URLUtils = require('dw/web/URLUtils');
var basketCalculationHelpers = require('*/cartridge/scripts/helpers/basketCalculationHelpers');
var hooksHelper = require('*/cartridge/scripts/helpers/hooks');
var COHelpers = require('*/cartridge/scripts/checkout/checkoutHelpers');
var validationHelpers = require('*/cartridge/scripts/helpers/basketValidationHelpers');
var checkoutHelper = require('*/cartridge/scripts/stripe/helpers/checkoutHelper');
var stripePaymentsHelper = require('*/cartridge/scripts/stripe/helpers/controllers/stripePaymentsHelper');
var submitOrderHelper = require('*/cartridge/scripts/stripe/helpers/submitOrderHelper');
var submitOrderAdapter = require('*/cartridge/scripts/stripe/submitOrderAdapter');

var LOG_PREFIX = 'CheckoutServices.PlaceOrder: ';

/**
 * Checks whether base checkout would authorize a basket instrument through the Stripe processor.
 * @param {dw.order.Basket} basket - Current basket
 * @returns {boolean} - True if the basket has a Stripe payment instrument
 */
function hasStripeInstrument(basket) {
    // Also matches methods not named STRIPE_* that use the STRIPE_APM processor
    return !!checkoutHelper.getStripePaymentInstrument(basket);
}

/**
 * Saves the shipping addresses and resets multi-ship after a successful submit.
 * @param {Object} req - Request
 * @param {dw.order.Order} order - Submitted order
 */
function completeSubmit(req, order) {
    req.session.privacyCache.set('usingMultiShipping', false);

    // Saved at submit, on purpose: 3D Secure and Checkout Sessions are confirmed later in the browser, and no
    // server request follows a successful confirm in every flow. A failed payment can leave the address saved.
    // An address book error must not hide the clientSecret from the browser
    try {
        if (req.currentCustomer.addressBook) {
            var addressHelpers = require('*/cartridge/scripts/helpers/addressHelpers');
            addressHelpers.gatherShippingAddresses(order).forEach(function (address) {
                if (!addressHelpers.checkIfAddressStored(address, req.currentCustomer.addressBook.addresses)) {
                    addressHelpers.saveAddress(address, req.currentCustomer, addressHelpers.generateAddressName(address));
                }
            });
        }
    } catch (e) {
        stripePaymentsHelper.LogStripeErrorMessage(LOG_PREFIX + 'shipping address not saved to the address book for order ' + order.orderNo + ': ' + e.message);
    }
}

/**
 * Sends the JSON response and ends the route without running base PlaceOrder.
 * @param {Object} route - Route (this)
 * @param {Object} req - Request
 * @param {Object} res - Response
 * @param {Object} payload - JSON response
 * @param {dw.order.Order} [order] - Order, once created
 * @returns {null} - Nothing to pass on
 */
function sendAndComplete(route, req, res, payload, order) {
    // PlaceOrder appends don't run for Stripe orders; this hook lets merchants add response data
    var stripeHooks = require('*/cartridge/scripts/stripe/helpers/stripeHooks');
    res.json(stripeHooks.filter('app.stripe.submitorder.response', 'modifyResponse', payload, { req: req, order: order || null }));
    route.emit('route:Complete', req, res);
    return null;
}

/**
 * SubmitPayment prepend: removes Stripe payment instruments when another payment method is submitted.
 * @param {Object} req - Request
 * @param {Object} res - Response
 * @param {Function} next - Next step
 * @returns {void}
 */
function submitPayment(req, res, next) {
    // Other processors remove only their own instruments; a leftover Stripe one would take over Place Order
    var paymentMethodID = require('server').forms.getForm('billing').paymentMethod.value;
    var currentBasket = BasketMgr.getCurrentBasket();

    if (currentBasket && paymentMethodID && !checkoutHelper.isStripePaymentMethodID(paymentMethodID)) {
        Transaction.wrap(function () {
            checkoutHelper.removeStripePaymentInstruments(currentBasket);
        });
    }

    return next();
}

/**
 * PlaceOrder prepend: validates the basket the SFRA way, then runs the shared Stripe submit flow.
 * @param {Object} req - Request
 * @param {Object} res - Response
 * @param {Function} next - Next step
 * @returns {void}
 */
function placeOrder(req, res, next) {
    var currentBasket = BasketMgr.getCurrentBasket();
    // No basket: base returns the cart error; other payment processors go through base PlaceOrder
    if (!currentBasket || !hasStripeInstrument(currentBasket)) {
        return next();
    }

    // Only the Stripe checkout script sends the token. Without it (SFRA's own Place Order script after the
    // client lost the selected method), or with Stripe disabled, no order is created: back to the payment step
    if (!CSRFProtection.validateRequest()
        || !require('*/cartridge/scripts/stripe/helpers/stripeHelper').isStripeEnabled()) {
        return sendAndComplete(this, req, res, {
            error: true,
            errorStage: {
                stage: 'payment',
                step: 'paymentInstrument'
            },
            errorMessage: Resource.msg('error.payment.not.valid', 'checkout', null)
        });
    }

    session.privacy.stripeOrderNumber = null;
    delete session.privacy.stripeOrderNumber;
    submitOrderHelper.resetSubmitState(currentBasket);

    var validatedProducts = validationHelpers.validateProducts(currentBasket);
    if (validatedProducts.error) {
        stripePaymentsHelper.LogStripeErrorMessage(LOG_PREFIX + 'Error on validationHelpers.validateProducts');
        return sendAndComplete(this, req, res, {
            error: true,
            cartError: true,
            fieldErrors: [],
            serverErrors: [],
            redirectUrl: URLUtils.url('Cart-Show').toString()
        });
    }

    if (req.session.privacyCache.get('fraudDetectionStatus')) {
        stripePaymentsHelper.LogStripeErrorMessage(LOG_PREFIX + 'Error on fraudDetectionStatus (earlier fraud failure in this session)');
        return sendAndComplete(this, req, res, {
            error: true,
            cartError: true,
            redirectUrl: URLUtils.url('Error-ErrorCode', 'err', '01').toString(),
            errorMessage: Resource.msg('error.technical', 'checkout', null)
        });
    }

    var validationOrderStatus = hooksHelper('app.validate.order', 'validateOrder', currentBasket, require('*/cartridge/scripts/hooks/validateOrder').validateOrder);
    if (validationOrderStatus.error) {
        stripePaymentsHelper.LogStripeErrorMessage(LOG_PREFIX + 'Error on app.validate.order');
        return sendAndComplete(this, req, res, {
            error: true,
            errorMessage: validationOrderStatus.message
        });
    }

    // Check to make sure there is a shipping address
    if (currentBasket.defaultShipment.shippingAddress === null) {
        return sendAndComplete(this, req, res, {
            error: true,
            errorStage: {
                stage: 'shipping',
                step: 'address'
            },
            errorMessage: Resource.msg('error.no.shipping.address', 'checkout', null)
        });
    }

    // Check to make sure billing address exists
    if (!currentBasket.billingAddress) {
        return sendAndComplete(this, req, res, {
            error: true,
            errorStage: {
                stage: 'payment',
                step: 'billingAddress'
            },
            errorMessage: Resource.msg('error.no.billing.address', 'checkout', null)
        });
    }

    // Calculate the basket
    Transaction.wrap(function () {
        basketCalculationHelpers.calculateTotals(currentBasket);
    });

    // As in 24.1: the Stripe override passes Stripe baskets, merchant overrides of validatePayment still run
    var validPayment = COHelpers.validatePayment(req, currentBasket);
    if (validPayment.error) {
        stripePaymentsHelper.LogStripeErrorMessage(LOG_PREFIX + 'Error on COHelpers.validatePayment');
        return sendAndComplete(this, req, res, {
            error: true,
            errorStage: {
                stage: 'payment',
                step: 'paymentInstrument'
            },
            errorMessage: Resource.msg('error.payment.not.valid', 'checkout', null)
        });
    }

    // Re-calculate the payments.
    var calculatedPaymentTransactionTotal = COHelpers.calculatePaymentTransaction(currentBasket);
    if (calculatedPaymentTransactionTotal.error) {
        stripePaymentsHelper.LogStripeErrorMessage(LOG_PREFIX + 'Error on calculatedPaymentTransactionTotal.error');
        return sendAndComplete(this, req, res, {
            error: true,
            errorMessage: Resource.msg('error.technical', 'checkout', null)
        });
    }

    var result = submitOrderHelper.submit(currentBasket, {
        confirmationToken: req.form.confirmationToken,
        bankTransferPaymentMethod: req.form.bankTransferPaymentMethod,
        checkoutSessionId: req.form.checkoutSessionId,
        request: req
    }, submitOrderAdapter.getAdapter(req, res, { logPrefix: LOG_PREFIX }));

    if (!result.error && !result.response) {
        completeSubmit(req, result.order);
    }

    return sendAndComplete(this, req, res, submitOrderAdapter.toResponse(req, result), result.order);
}

module.exports = {
    submitPayment: submitPayment,
    placeOrder: placeOrder
};
