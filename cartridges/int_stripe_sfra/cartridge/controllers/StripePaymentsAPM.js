/* eslint-disable new-cap */
/* global dw, session, customer */

'use strict';

var server = require('server');

var stripePaymentsHelper = require('*/cartridge/scripts/stripe/helpers/controllers/stripePaymentsHelper');
var csrfProtection = require('*/cartridge/scripts/middleware/csrf');

var Transaction = require('dw/system/Transaction');

var COHelpers = require('*/cartridge/scripts/checkout/checkoutHelpers');
var checkoutHelper = require('*/cartridge/scripts/stripe/helpers/checkoutHelper');
var submitOrderHelper = require('*/cartridge/scripts/stripe/helpers/submitOrderHelper');
var submitOrderAdapter = require('*/cartridge/scripts/stripe/submitOrderAdapter');

/**
 * An entry point to handle returns from alternative payment methods.
 */

server.get('HandleAPM', function (req, res, next) {
    var redirectUrl = stripePaymentsHelper.HandleAPM(true);
    res.redirect(redirectUrl);
    next();
});

/**
 * Get Stripe Order Items
 */
server.get('GetStripeOrderItems', function (req, res, next) {
    var BasketMgr = require('dw/order/BasketMgr');
    var basket = BasketMgr.getCurrentBasket();

    var stripeOrderDetails = basket ? require('*/cartridge/scripts/stripe/helpers/checkoutHelper').getStripeOrderDetails(basket) : null;

    res.json({
        amount: stripeOrderDetails ? stripeOrderDetails.amount : [],
        orderItems: stripeOrderDetails ? stripeOrderDetails.order_items : [],
        currency: stripeOrderDetails ? stripeOrderDetails.currency : null,
        purchase_country: stripeOrderDetails ? stripeOrderDetails.purchase_country : null,
        order_shipping: stripeOrderDetails ? stripeOrderDetails.order_shipping : [],
        shipping_first_name: stripeOrderDetails ? stripeOrderDetails.shipping_first_name : null,
        shipping_last_name: stripeOrderDetails ? stripeOrderDetails.shipping_last_name : null
    });

    next();
});

/**
 * Get Stripe Payment Element Options
 */
server.get('GetBankTransferElementOptions', function (req, res, next) {
    var basket = require('dw/order/BasketMgr').getCurrentBasket();

    // Expired session or order placed in another tab
    if (!basket) {
        res.json({ error: true });
        return next();
    }

    res.json(require('*/cartridge/scripts/stripe/helpers/elementOptionsHelper').getBankTransferElementOptions(basket, customer));

    return next();
});

/**
 * Get Stripe Payment Element Options
 */
server.get('GetPaymentElementOptions', function (req, res, next) {
    var basket = require('dw/order/BasketMgr').getCurrentBasket();

    // Expired session, order placed in another tab, or nothing to pay (no Stripe object for a $0 basket)
    if (!basket || checkoutHelper.getStripeAmount(basket) <= 0) {
        res.json({ error: true });
        return next();
    }

    res.json(require('*/cartridge/scripts/stripe/helpers/elementOptionsHelper').getPaymentElementOptions(basket, customer));

    return next();
});

/**
 * Updates the basket's Checkout Session to the basket total (Stripe.js runServerUpdate).
 */
server.post('UpdateCheckoutSession', csrfProtection.validateAjaxRequest, function (req, res, next) {
    var basket = require('dw/order/BasketMgr').getCurrentBasket();
    // Only the basket's own session; the line items always come from the basket
    var updated = !!basket && checkoutHelper.getStripeAmount(basket) > 0
        && !!req.form.checkoutSessionId
        && req.form.checkoutSessionId === basket.custom.stripeCheckoutSessionID
        && !!checkoutHelper.updateCheckoutSession(basket);

    res.json({ success: updated });
    return next();
});

/**
 * Entry point for handling writing errors to Stripe Logger called as an AJAX request
 */
server.post('LogStripeErrorMessage', csrfProtection.validateAjaxRequest, function (req, res, next) {
    var msg = req.form.msg;

    stripePaymentsHelper.LogStripeErrorMessage(msg);

    res.json({
        success: true
    });

    next();
});

/**
 * Entry point for handling writing errors to Stripe Logger called as an AJAX request
 */
server.post('FailOrder', csrfProtection.validateAjaxRequest, function (req, res, next) {
    var order = submitOrderAdapter.getSubmittedOrder(req);
    var result;

    try {
        result = order ? submitOrderHelper.failOrderIfUnpaid(order, req.form.errorMessage) : { kept: false };
    } catch (e) {
        // Stripe could not be reached: the order is left for the webhook job, as in the SCAPI fail endpoint
        stripePaymentsHelper.LogStripeErrorMessage('StripePaymentsAPM.FailOrder: ' + e.message);
        result = { kept: false, error: true };
    }

    if (result.kept) {
        if (result.linkPersistentToken) {
            var stripeCookie = new dw.web.Cookie('stripe.link.persistent_token', result.linkPersistentToken);
            stripeCookie.setSecure(true);
            stripeCookie.setHttpOnly(true);
            stripeCookie.setMaxAge(90 * 24 * 3600);

            res.addHttpCookie(stripeCookie);
        }

        res.json({
            success: false,
            redirectUrl: require('dw/web/URLUtils').url('Stripe-PaymentElementOrderPlaced').toString()
        });
        return next();
    }

    session.privacy.stripeOrderNumber = null;
    delete session.privacy.stripeOrderNumber;

    // The clients show the payment error for both
    res.json(result.error ? { error: true } : { success: true });

    return next();
});

server.post('StripeQuickCheckout', csrfProtection.validateAjaxRequest, function (req, res, next) {
    // Updates the basket with the wallet's details, then submitOrderHelper creates the order and an unconfirmed Payment Intent
    var BasketMgr = require('dw/order/BasketMgr');
    var Resource = require('dw/web/Resource');
    var URLUtils = require('dw/web/URLUtils');
    var basketCalculationHelpers = require('*/cartridge/scripts/helpers/basketCalculationHelpers');
    var hooksHelper = require('*/cartridge/scripts/helpers/hooks');
    var validationHelpers = require('*/cartridge/scripts/helpers/basketValidationHelpers');
    var cartHelper = require('*/cartridge/scripts/cart/cartHelpers');

    // The Stripe COHelpers (Payment Intent payload builders) exist only while Stripe is enabled
    if (!require('*/cartridge/scripts/stripe/helpers/stripeHelper').isStripeEnabled()) {
        res.json({ error: true, errorMessage: Resource.msg('error.technical', 'checkout', null) });
        return next();
    }

    session.privacy.stripeOrderNumber = null;
    delete session.privacy.stripeOrderNumber;

    var currentBasket = BasketMgr.getCurrentOrNewBasket();

    if (!currentBasket) {
        res.json({
            error: true,
            cartError: true,
            fieldErrors: [],
            serverErrors: [],
            redirectUrl: URLUtils.url('Cart-Show').toString()
        });
        stripePaymentsHelper.LogStripeErrorMessage('StripePaymentsAPM.StripeQuickCheckout: Empty Basket');
        return next();
    }

    if (req.form.pid) {
        currentBasket = checkoutHelper.retrieveTemporaryOrCurrentBasket(currentBasket);

        Transaction.wrap(function () {
            var addToCartResult = cartHelper.addProductToCart(
                currentBasket,
                req.form.pid,
                parseInt(req.form.quantity, 10),
                Object.hasOwnProperty.call(req.form, 'childProducts') ? JSON.parse(req.form.childProducts) : [],
                req.form.options ? JSON.parse(req.form.options) : []
            );

            if (!addToCartResult.error) {
                cartHelper.ensureAllShipmentsHaveMethods(currentBasket);
                basketCalculationHelpers.calculateTotals(currentBasket);
            }
        });
    }

    submitOrderHelper.resetSubmitState(currentBasket);

    var cardPaymentInstrument = checkoutHelper.getStripePaymentInstrument(currentBasket);
    if (cardPaymentInstrument && cardPaymentInstrument.paymentTransaction && cardPaymentInstrument.paymentTransaction.getTransactionID()) {
        Transaction.wrap(function () {
            cardPaymentInstrument.paymentTransaction.setTransactionID(null);
        });
    }

    var validatedProducts = validationHelpers.validateProducts(currentBasket);
    if (validatedProducts.error) {
        res.json({
            error: true,
            cartError: true,
            fieldErrors: [],
            serverErrors: [],
            redirectUrl: URLUtils.url('Cart-Show').toString()
        });
        stripePaymentsHelper.LogStripeErrorMessage('StripePaymentsAPM.StripeQuickCheckout: Error validationHelpers.validateProducts');
        return next();
    }

    if (req.session.privacyCache.get('fraudDetectionStatus')) {
        res.json({
            error: true,
            cartError: true,
            redirectUrl: URLUtils.url('Error-ErrorCode', 'err', '01').toString(),
            errorMessage: Resource.msg('error.technical', 'checkout', null)
        });
        stripePaymentsHelper.LogStripeErrorMessage('StripePaymentsAPM.StripeQuickCheckout: Error on fraudDetectionStatus');
        return next();
    }

    var stripeShippingAddress = JSON.parse(req.form.shippingAddress);
    var selectedShippingRateId = req.form.selectedShippingRateId;
    var shipment = currentBasket.defaultShipment;

    // The address confirmed in the wallet replaces one already on the basket
    Transaction.wrap(function () {
        var shippingAddress = shipment.shippingAddress;
        if (shippingAddress === null) {
            shippingAddress = shipment.createShippingAddress();
        }

        checkoutHelper.setWalletAddress(shippingAddress, stripeShippingAddress, req.form.shippingName);

        if (req.form.phone) {
            shippingAddress.setPhone(req.form.phone);
        }
    });

    Transaction.wrap(function() {
        var shipmentShippingModel = dw.order.ShippingMgr.getShipmentShippingModel(shipment);
        var shippingMethods = shipmentShippingModel.getApplicableShippingMethods();
        require('*/cartridge/scripts/checkout/shippingHelpers').selectShippingMethod(shipment, selectedShippingRateId, shippingMethods);
    })

    var stripeBillingAddress = JSON.parse(req.form.billingAddress);
    Transaction.wrap(function() {
        basketCalculationHelpers.calculateTotals(currentBasket);
    })
    // The wallet's billing details replace a billing address already on the basket
    var billingAddress = currentBasket.billingAddress;

    Transaction.wrap(function () {
        if (!billingAddress) {
            billingAddress = currentBasket.createBillingAddress();
        }

        checkoutHelper.setWalletAddress(billingAddress, stripeBillingAddress, req.form.billingName);

        if (req.form.phone) {
            billingAddress.setPhone(req.form.phone);
        }
    });

    Transaction.wrap(function () {
        if (req.currentCustomer.authenticated && req.currentCustomer.registered) {
            currentBasket.customerEmail = req.currentCustomer.profile.email;
            currentBasket.customerNo = req.currentCustomer.profile.customerNo;
        } else {
            currentBasket.customerEmail = req.form.email;
        }
    });

    var validationOrderStatus = hooksHelper('app.validate.order', 'validateOrder', currentBasket, require('*/cartridge/scripts/hooks/validateOrder').validateOrder);
    if (validationOrderStatus.error) {
        res.json({
            error: true,
            errorMessage: validationOrderStatus.message
        });
        stripePaymentsHelper.LogStripeErrorMessage('StripePaymentsAPM.StripeQuickCheckout: Error on app.validate.order');
        return next();
    }

    // Calculate the basket
    Transaction.wrap(function () {
        basketCalculationHelpers.calculateTotals(currentBasket);
    });

    // Re-validates existing payment instruments
    var validPayment = COHelpers.validatePayment(req, currentBasket, true);
    if (validPayment.error) {
        res.json({
            error: true,
            errorStage: {
                stage: 'payment',
                step: 'paymentInstrument'
            },
            errorMessage: Resource.msg('error.payment.not.valid', 'checkout', null)
        });
        stripePaymentsHelper.LogStripeErrorMessage('StripePaymentsAPM.StripeQuickCheckout: Error on COHelpers.validatePayment');
        return next();
    }

    // Re-calculate the payments.
    var calculatedPaymentTransactionTotal = COHelpers.calculatePaymentTransaction(currentBasket);
    if (calculatedPaymentTransactionTotal.error) {
        res.json({
            error: true,
            errorMessage: Resource.msg('error.technical', 'checkout', null)
        });
        stripePaymentsHelper.LogStripeErrorMessage('StripePaymentsAPM.StripeQuickCheckout: Error on calculatedPaymentTransactionTotal.error');
        return next();
    }

    var result = submitOrderHelper.submit(currentBasket, {
        expressCheckout: true,
        request: req
    }, submitOrderAdapter.getAdapter(req, res, { expressCheckout: true, logPrefix: 'StripePaymentsAPM.StripeQuickCheckout: ' }));

    res.json(submitOrderAdapter.toResponse(req, result));

    return next();
});

module.exports = server.exports();
