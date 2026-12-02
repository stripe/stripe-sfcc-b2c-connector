/* eslint-env es6 */
/* eslint-disable no-plusplus */
/* global session, customer, dw, empty, request */

'use strict';

/**
 * Returns the country for Payment Request button from Site Preferences.
 *
 * @return {string} - Payment Request button country
 */
exports.getPRCountry = function () {
    return require('dw/system/Site').current.getCustomPreferenceValue('stripeAccountCountryCode');
};

exports.areStripeAlernativePaymentMethodsEnabled = function () {
    const PaymentMgr = require('dw/order/PaymentMgr');

    var activePaymentMethods = PaymentMgr.getActivePaymentMethods();

    for (let i = 0; i < activePaymentMethods.length; i++) {
        let paymentMethod = activePaymentMethods[i];
        let paymentProcessor = paymentMethod.getPaymentProcessor();

        if (paymentProcessor && 'STRIPE_APM'.equals(paymentProcessor.ID)) {
            return true;
        }
    }

    return false;
};

exports.isAnyStripePaymentMethodEnabled = function () {
    return this.areStripeAlernativePaymentMethodsEnabled();
};

/**
 * Checks whether a given payment isntrument is handled by Stripe.
 *
 * @param {dw.order.PaymentInstrument} paymentInstrument - Payment instrument to check.
 * @return {boolean} - True if a Stripe payment instrument
 */
function isStripePaymentInstrument(paymentInstrument) {
    if (!paymentInstrument || !paymentInstrument.paymentMethod) {
        return false;
    }

    const stripePaymentInstrumentRegex = /^STRIPE_.+/i;
    return stripePaymentInstrumentRegex.test(paymentInstrument.paymentMethod);
}

/**
 * Gets the Stripe payment instrument created for a given line item container.
 *
 * @param {dw.order.LineItemContainer} lineItemCtnr - Line item container
 * @return {dw.order.OrderPaymentInstruments} - Stripe payment instrument or null
 */
function getStripePaymentInstrument(lineItemCtnr) {
    const allPaymentInstruments = lineItemCtnr.paymentInstruments.toArray();
    const stripePaymentInstruments = allPaymentInstruments.filter(isStripePaymentInstrument);

    return stripePaymentInstruments.length ? stripePaymentInstruments[0] : null;
}

exports.getStripePaymentInstrument = getStripePaymentInstrument;

exports.removeStripePaymentInstruments = function (lineItemCtnr) {
    const iter = lineItemCtnr.paymentInstruments.iterator();
    var existingPI;

    // remove them
    while (iter.hasNext()) {
        existingPI = iter.next();

        if (isStripePaymentInstrument(existingPI)) {
            lineItemCtnr.removePaymentInstrument(existingPI);
        }
    }
};

exports.createStripePaymentInstrument = function (lineItemCtnr, paymentMethodId, params) {
    exports.removeStripePaymentInstruments(lineItemCtnr);

    // A leftover card instrument (another processor) would be authorized as well
    lineItemCtnr.getPaymentInstruments(dw.order.PaymentInstrument.METHOD_CREDIT_CARD).toArray().forEach(function (cardInstrument) {
        lineItemCtnr.removePaymentInstrument(cardInstrument);
    });

    const paymentInstrument = lineItemCtnr.createPaymentInstrument(paymentMethodId, this.getNonGiftCertificateAmount(lineItemCtnr));

    if (params) {
        if ('sourceId' in params) {
            paymentInstrument.custom.stripeSourceID = params.sourceId;
        }
    }

    const paymentTransaction = paymentInstrument.paymentTransaction;
    const PaymentMgr = require('dw/order/PaymentMgr');
    var processor;

    // for Stripe Payment Element, we create the order before actual confirmation the payment on stripe
    // so we need to add the Payment processor and transaction details manually
    if (!paymentTransaction.getPaymentProcessor() && paymentMethodId === 'STRIPE_PAYMENT_ELEMENT') {
        processor = PaymentMgr.getPaymentMethod('STRIPE_PAYMENT_ELEMENT').getPaymentProcessor();
        if (processor) {
            paymentTransaction.setPaymentProcessor(processor);
        }
    }

    var stripeAccountId = dw.system.Site.getCurrent().getCustomPreferenceValue('stripeAccountId');
    var stripeAccountType = dw.system.Site.getCurrent().getCustomPreferenceValue('stripeAccountType');

    if (!empty(stripeAccountId)) {
        paymentTransaction.custom.stripeAccountId = stripeAccountId;
    }

    if (!empty(stripeAccountType) && 'value' in stripeAccountType && !empty(stripeAccountType.value)) {
        paymentTransaction.custom.stripeAccountType = stripeAccountType.value;
    }

    if (session.privacy.stripeOrderNumber) {
        paymentTransaction.custom.stripeOrderNumber = session.privacy.stripeOrderNumber;
    }

    if (customer.authenticated && customer.profile && customer.profile.custom.stripeCustomerID) {
        paymentInstrument.custom.stripeCustomerID = customer.profile.custom.stripeCustomerID;
    }

    const stripeChargeCapture = dw.system.Site.getCurrent().getCustomPreferenceValue('stripeChargeCapture');
    if (lineItemCtnr.custom.stripePaymentIntentID) {
        paymentTransaction.setTransactionID(lineItemCtnr.custom.stripePaymentIntentID);
        paymentTransaction.setType(stripeChargeCapture ? dw.order.PaymentTransaction.TYPE_CAPTURE : dw.order.PaymentTransaction.TYPE_AUTH);
    }

    if (paymentInstrument) {
        delete lineItemCtnr.custom.stripeIsPaymentIntentInReview; // eslint-disable-line
    }
};

exports.getSiteID = function () {
    return require('dw/system/Site').getCurrent().getID();
};

exports.getNewStripeOrderNumber = function () {
    const OrderMgr = require('dw/order/OrderMgr');
    var stripeOrderNumber = session.privacy.stripeOrderNumber;

    if (!stripeOrderNumber // Order number has not been created yet
        || OrderMgr.getOrder(stripeOrderNumber) // The created order number has already been used, could happen in case a payment authorization attempt fails.
    ) {
        // v1
        // eslint-disable-next-line no-multi-assign
        stripeOrderNumber = session.privacy.stripeOrderNumber = OrderMgr.createOrderNo();
    }

    return stripeOrderNumber;
};

/**
 * Returns the saved order number. First checks in Stripe's payment instrument
 * of the given line item container, then falls back to the value stored in session.
 *
 * @param {dw.order.LineItemCtnr} lineItemCtnr - Line item container to check
 * @return {string} - Saved Order number
 */
function getSavedStripeOrderNumber(lineItemCtnr) {
    var stripeOrderNumber = null;

    if (lineItemCtnr) {
        const stripePaymentInstrument = getStripePaymentInstrument(lineItemCtnr);

        if (stripePaymentInstrument) {
            const paymentTransaction = stripePaymentInstrument.paymentTransaction;
            if ('stripeOrderNumber' in paymentTransaction.custom) {
                stripeOrderNumber = paymentTransaction.custom.stripeOrderNumber;
            }
        }
    }

    if (!stripeOrderNumber) {
        stripeOrderNumber = session.privacy.stripeOrderNumber;
    }

    return stripeOrderNumber;
}

/**
 * Sums the gift certificate redemptions of a basket or order.
 * @param {dw.order.LineItemCtnr} lineItemCtnr - Basket or order
 * @returns {dw.value.Money} - Gift certificate total
 */
function getGiftCertificateTotal(lineItemCtnr) {
    const Money = require('dw/value/Money');
    var giftCertTotal = new Money(0.0, lineItemCtnr.getCurrencyCode());
    var iter = lineItemCtnr.getGiftCertificatePaymentInstruments().iterator();

    while (iter.hasNext()) {
        giftCertTotal = giftCertTotal.add(iter.next().getPaymentTransaction().getAmount());
    }

    return giftCertTotal;
}

exports.getNonGiftCertificateAmount = function (lineItemCtnr) {
    var giftCertTotal = getGiftCertificateTotal(lineItemCtnr);

    // Gets the order total.
    var orderTotal = lineItemCtnr.getTotalGrossPrice();
    if (orderTotal.value === 0) {
        orderTotal = lineItemCtnr.getAdjustedMerchandizeTotalPrice(true).add(lineItemCtnr.giftCertificateTotalPrice);
    }

    // Calculates the amount to charge for the payment instrument.
    // This is the remaining open order total that must be paid.
    var amountOpen = orderTotal.subtract(giftCertTotal);

    // Returns the open amount to be paid.
    return amountOpen;
};

/**
 * Gets the amount Stripe must charge for a basket or order.
 * @param {dw.order.LineItemCtnr} lineItemCtnr - Basket or order
 * @returns {number} - Stripe amount
 */
exports.getStripeAmount = function (lineItemCtnr) {
    // Gross total only, without getNonGiftCertificateAmount's merchandise-only fallback: a total
    // missing tax or shipping gives 0, which Stripe rejects, so the order fails instead of being undercharged
    const total = lineItemCtnr.getTotalGrossPrice();
    if (!total.available) {
        return 0;
    }

    const amountOpen = total.subtract(getGiftCertificateTotal(lineItemCtnr));
    return require('*/cartridge/scripts/stripe/helpers/currencyHelper')
        .toStripeAmount(amountOpen.getValue(), lineItemCtnr.getCurrencyCode());
};

/* eslint-disable no-param-reassign */
/**
 * Links a Payment Intent created for an order to that order, and expires the billing page's Checkout Session.
 * @param {dw.order.Order} order - Order paid by the Payment Intent
 * @param {Object} paymentIntent - Stripe Payment Intent
 * @param {dw.order.OrderPaymentInstrument} paymentInstrument - Stripe payment instrument of the order
 */
exports.linkPaymentIntentToOrder = function (order, paymentIntent, paymentInstrument) {
    const stripeChargeCapture = dw.system.Site.getCurrent().getCustomPreferenceValue('stripeChargeCapture');
    const paymentTransaction = paymentInstrument.paymentTransaction;
    const checkoutSessionId = order.custom.stripeCheckoutSessionID;

    // The session carries the same order number: expire it so it cannot be paid as well
    if (checkoutSessionId) {
        try {
            require('*/cartridge/scripts/stripe/services/stripeService').checkoutSessions.expire(checkoutSessionId);
        } catch (e) {
            // Already complete or expired
            require('dw/system/Logger').getLogger('Stripe', 'stripe').info('Checkout Session {0} not expired: {1}', checkoutSessionId, e.message);
        }
    }

    require('dw/system/Transaction').wrap(function () {
        order.custom.stripePaymentIntentID = paymentIntent.id;
        order.custom.stripePaymentSourceID = '';
        // Paid by this Payment Intent, not by the billing page's Checkout Session. Only written when set:
        // installs that never used Checkout Sessions may not have the attribute
        if (checkoutSessionId) {
            order.custom.stripeCheckoutSessionID = '';
        }

        if (paymentIntent.charges && paymentIntent.charges.data && paymentIntent.charges.data.length > 0 && paymentIntent.charges.data[0].outcome) {
            order.custom.stripeRiskLevel = paymentIntent.charges.data[0].outcome.risk_level;
            order.custom.stripeRiskScore = paymentIntent.charges.data[0].outcome.risk_score;
        }

        paymentTransaction.setTransactionID(paymentIntent.id);
        paymentTransaction.setType(stripeChargeCapture ? dw.order.PaymentTransaction.TYPE_CAPTURE : dw.order.PaymentTransaction.TYPE_AUTH);
    });
};
/* eslint-enable no-param-reassign */

/**
 * Attempts to create an order from the current basket
 * @param {dw.order.Basket} currentBasket - The current basket
 * @returns {dw.order.Order} The order object created from the current basket
 */
exports.createOrder = function (currentBasket) {
    const OrderMgr = require('dw/order/OrderMgr');
    const Transaction = require('dw/system/Transaction');
    const stripeOrderNumber = getSavedStripeOrderNumber(currentBasket);

    var order;
    try {
        order = Transaction.wrap(function () {
            if (stripeOrderNumber) {
                return OrderMgr.createOrder(currentBasket, stripeOrderNumber);
            }

            return OrderMgr.createOrder(currentBasket);
        });
    } catch (error) {
        if (order) {
            Transaction.wrap(function () {
                order.addNote('Error Create Order', error.message);
            });
        }
        require('*/cartridge/scripts/stripe/helpers/controllers/stripePaymentsHelper').LogStripeErrorMessage(error.message);
    }

    return order;
};

/**
 * Checks if order is APM
 * @param {dw.order.Order} order object
 * @returns {bool} true if AMP order
 */
exports.isAPMOrder = function (order) {
    for (let i = 0; i < order.paymentInstruments.length; i++) {
        let paymentInstrument = order.paymentInstruments[i];
        let paymentTransaction = paymentInstrument.paymentTransaction;
        let paymentProcessor = paymentTransaction && paymentTransaction.paymentProcessor;

        if (paymentProcessor && 'STRIPE_APM'.equals(paymentProcessor.ID)) {
            return true;
        }
    }

    return false;
};

/**
 * Saves the payment method type and card details on the payment instrument.
 * @param {dw.order.OrderPaymentInstrument} paymentInstrument - Stripe payment instrument
 * @param {Object} paymentMethodDetails - PaymentMethod or charge payment_method_details
 * @param {string} [holderName] - billing name
 */
exports.savePaymentMethodDetails = function (paymentInstrument, paymentMethodDetails, holderName) {
    if (!paymentInstrument || !paymentMethodDetails || !paymentMethodDetails.type) {
        return;
    }

    const stripePaymentsHelper = require('*/cartridge/scripts/stripe/helpers/controllers/stripePaymentsHelper');
    var card = paymentMethodDetails.card;
    var type = (card && card.wallet && card.wallet.type) || paymentMethodDetails.type;

    try {
        if (card && card.last4) {
            paymentInstrument.setCreditCardNumber('************' + card.last4);
            if (card.brand) {
                paymentInstrument.setCreditCardType(card.brand);
            }
            if (card.exp_month) {
                paymentInstrument.setCreditCardExpirationMonth(Number(card.exp_month));
            }
            if (card.exp_year) {
                paymentInstrument.setCreditCardExpirationYear(Number(card.exp_year));
            }
        }
        if (holderName) {
            paymentInstrument.setCreditCardHolder(holderName);
        }
    } catch (e) {
        stripePaymentsHelper.LogStripeErrorMessage('savePaymentMethodDetails: could not save card details: ' + e.message);
    }

    // Separate guard: fails if the stripePaymentMethodType metadata is not imported yet
    try {
        paymentInstrument.custom.stripePaymentMethodType = type;
    } catch (e) {
        stripePaymentsHelper.LogStripeErrorMessage('savePaymentMethodDetails: could not save stripePaymentMethodType (is the metadata imported?): ' + e.message);
    }
};

exports.getStripeOrderDetails = function (basket) {
    var stripeOrderAmount = exports.getNonGiftCertificateAmount(basket);
    var currencyHelper = require('*/cartridge/scripts/stripe/helpers/currencyHelper');
    var currencyCode = stripeOrderAmount.getCurrencyCode() || basket.getCurrencyCode();
    // Merchandise-only estimate only for Express Checkout display before tax and shipping are known
    var stripeOrderAmountCalculated = basket.getTotalGrossPrice().available
        ? exports.getStripeAmount(basket)
        : currencyHelper.toStripeAmount(stripeOrderAmount.getValue(), currencyCode);

    var billingAddress = basket.billingAddress;
    var billingAddressCountryCode = billingAddress ? billingAddress.countryCode.value : '';

    var shippingAddress = null;
    var shipments = basket.getShipments();
    var iter = shipments.iterator();
    while (iter != null && iter.hasNext()) {
        var shipment = iter.next();
        shippingAddress = shipment.getShippingAddress();

        if (shippingAddress) {
            break;
        }
    }

    var orderShipping = {
        phone: shippingAddress ? shippingAddress.getPhone() : '',
        address: {
            line1: shippingAddress ? shippingAddress.getAddress1() : '',
            line2: shippingAddress ? shippingAddress.getAddress2() : '',
            city: shippingAddress ? shippingAddress.getCity() : '',
            postal_code: shippingAddress ? shippingAddress.getPostalCode() : '',
            country: shippingAddress && shippingAddress.getCountryCode() ? shippingAddress.getCountryCode().value.toUpperCase() : '',
            state: shippingAddress ? shippingAddress.getStateCode() : ''
        }
    };

    var shippingFirstName = shippingAddress ? shippingAddress.getFirstName() : '';
    var shippingLastName = shippingAddress ? shippingAddress.getLastName() : '';

    var orderItems = [];

    var subTotal = new dw.value.Money(0, stripeOrderAmount.getCurrencyCode());

    var productLineItems = basket.getAllProductLineItems().iterator();
    while (productLineItems.hasNext()) {
        var productLineItem = productLineItems.next();

        if (productLineItem.price.available) {
            var product = productLineItem.getProduct();
            var productName = (product) ? product.getName() : '';

            var productItem = {
                type: 'sku',
                description: productName,
                quantity: productLineItem.quantity.value,
                currency: productLineItem.price.currencyCode,
                amount: currencyHelper.toStripeAmount(productLineItem.getAdjustedPrice().getValue(), currencyCode)
            };
            var productID = (product) ? product.getID() : '';
            if (productID) {
                productItem.parent = productID;
            }

            orderItems.push(productItem);

            subTotal = subTotal.add(productLineItem.getAdjustedPrice());
        }
    }

    // add shipping
    var shippingTotalPrice = basket.getAdjustedShippingTotalPrice();
    if (shippingTotalPrice.available) {
        var shippingItem = {
            type: 'shipping',
            description: 'Shipping',
            currency: shippingTotalPrice.currencyCode,
            amount: currencyHelper.toStripeAmount(shippingTotalPrice.getValue(), currencyCode)
        };
        orderItems.push(shippingItem);

        subTotal = subTotal.add(shippingTotalPrice);
    }

    // add tax
    var totalTax = stripeOrderAmount.subtract(subTotal);
    if (totalTax.value > 0) {
        var taxItem = {
            type: 'tax',
            description: 'Taxes',
            currency: basket.totalTax.currencyCode,
            amount: currencyHelper.toStripeAmount(totalTax.getValue(), currencyCode)
        };
        orderItems.push(taxItem);
    }

    return {
        amount: stripeOrderAmountCalculated,
        currency: stripeOrderAmount.getCurrencyCode().toLowerCase(),
        purchase_country: billingAddressCountryCode,
        order_items: JSON.stringify(orderItems),
        order_shipping: JSON.stringify(orderShipping),
        shipping_first_name: shippingFirstName,
        shipping_last_name: shippingLastName
    };
};

exports.getShippingOptionsSFRA = function (params) {
    var Transaction = require('dw/system/Transaction');
    var BasketMgr = require('dw/order/BasketMgr');
    var cartHelper = require('*/cartridge/scripts/cart/cartHelpers');
    var basketCalculationHelpers = require('*/cartridge/scripts/helpers/basketCalculationHelpers');

    var returnObj = {};
    
    var currentBasket = params.pid ? BasketMgr.createTemporaryBasket() : BasketMgr.getCurrentBasket();

    Transaction.begin();

    if (params.shippingAddress) {

        var stripeShippingAddress = JSON.parse(params.shippingAddress);
        var shippingName = params.shippingName.split(' ');
        var shippingFirstName = shippingName[0];
        var shippingLastname = shippingName[1];
        var shipment = currentBasket.defaultShipment;

        // Rates follow the address selected in the wallet, also when the basket has one (rolled back below)
        Transaction.wrap(function () {
            var shippingAddress = shipment.shippingAddress;
            if (shippingAddress === null) {
                shippingAddress = shipment.createShippingAddress();
            }

            shippingAddress.setFirstName(shippingFirstName);
            shippingAddress.setLastName(shippingLastname);
            shippingAddress.setAddress1(stripeShippingAddress.line1);
            shippingAddress.setAddress2(stripeShippingAddress.line2);
            shippingAddress.setCity(stripeShippingAddress.city);
            shippingAddress.setPostalCode(stripeShippingAddress.postal_code);
            shippingAddress.setCountryCode(stripeShippingAddress.country);
            shippingAddress.setStateCode(stripeShippingAddress.state || null);

            if (!shippingAddress.phone) {
                shippingAddress.setPhone(params.phone);
            }
        });
    }

    if (params.pid) {
        var addToCartResult = cartHelper.addProductToCart(
            currentBasket,
            params.pid,
            parseInt(params.quantity, 10),
            Object.hasOwnProperty.call(params, 'childProducts') ? JSON.parse(params.childProducts) : [],
            params.options ? JSON.parse(params.options) : []
        );

        if (!addToCartResult.error) {
            cartHelper.ensureAllShipmentsHaveMethods(currentBasket);
            basketCalculationHelpers.calculateTotals(currentBasket);
        }
    }

    var shipments = currentBasket.getShipments();

    var currencyHelper = require('*/cartridge/scripts/stripe/helpers/currencyHelper');

    var shipmentShippingModel = dw.order.ShippingMgr.getShipmentShippingModel(shipments[0]);
    var shippingMethods = shipmentShippingModel.getApplicableShippingMethods();

    if (params.selectedShippingRateId) {
        require('*/cartridge/scripts/checkout/shippingHelpers').selectShippingMethod(shipments[0], params.selectedShippingRateId, shippingMethods);
        basketCalculationHelpers.calculateTotals(currentBasket);
    } else {
        // Filter out whatever the method associated with in store pickup
        returnObj.shippingMethods = [];
        for (let i = 0; i < shippingMethods.length; i++) {
            var shippingMethod = shippingMethods[i];
            if (!shippingMethod.custom.storePickupEnabled) {
                returnObj.shippingMethods.push({
                    id: shippingMethod.ID,
                    displayName: shippingMethod.displayName,
                    amount: currencyHelper.toStripeAmount(shipmentShippingModel.getShippingCost(shippingMethod).amount.value, currentBasket.getCurrencyCode())
                });
            }
        }
    }

    returnObj.cartTotal = exports.getStripeOrderDetails(currentBasket).amount;

    Transaction.rollback();

    // Temporary baskets are limited per customer; this one is not used again
    if (params.pid) {
        try {
            Transaction.wrap(function () {
                BasketMgr.deleteTemporaryBasket(currentBasket);
            });
        } catch (e) {
            // Expires on its own
        }
    }

    return returnObj;
};

exports.getShippingOptionsSiteGenesis = function (params) {
    var app = require('*/cartridge/scripts/app');
    var Transaction = require('dw/system/Transaction');
    var BasketMgr = require('dw/order/BasketMgr');
    
    var returnObj = {};
    
    var currentBasket = !empty(params.pid) && !empty(params.pid.stringValue) ? BasketMgr.createTemporaryBasket() : BasketMgr.getCurrentBasket();
    var cart = app.getModel('Cart').get(currentBasket);

    Transaction.begin();

    if (!empty(params.pid) && !empty(params.pid.stringValue)) {
        var productToAdd = app.getModel('Product').get(params.pid.stringValue);
        var productOptionModel = productToAdd.updateOptionSelection(params);
        cart.addProductItem(productToAdd.object, params.Quantity.doubleValue, productOptionModel);
    }

    var shipments = currentBasket.getShipments();

    var currencyHelper = require('*/cartridge/scripts/stripe/helpers/currencyHelper');

    var shipmentShippingModel = dw.order.ShippingMgr.getShipmentShippingModel(shipments[0]);
    var shippingMethods = shipmentShippingModel.getApplicableShippingMethods();

    if (!empty(params.selectedShippingRateId) && !empty(params.selectedShippingRateId.stringValue)) {
        cart.updateShipmentShippingMethod(shipments[0].ID, params.selectedShippingRateId.stringValue);
        cart.calculate();
    } else {
        // Filter out whatever the method associated with in store pickup
        returnObj.shippingMethods = [];
        for (let i = 0; i < shippingMethods.length; i++) {
            var shippingMethod = shippingMethods[i];
            if (!shippingMethod.custom.storePickupEnabled) {
                returnObj.shippingMethods.push({
                    id: shippingMethod.ID,
                    displayName: shippingMethod.displayName,
                    amount: currencyHelper.toStripeAmount(shipmentShippingModel.getShippingCost(shippingMethod).amount.value, currentBasket.getCurrencyCode())
                });
            }
        }
    }

    returnObj.cartTotal = exports.getStripeOrderDetails(currentBasket).amount;

    Transaction.rollback();

    // Temporary baskets are limited per customer; this one is not used again
    if (!empty(params.pid) && !empty(params.pid.stringValue)) {
        try {
            Transaction.wrap(function () {
                BasketMgr.deleteTemporaryBasket(currentBasket);
            });
        } catch (e) {
            // Expires on its own
        }
    }

    return returnObj;
};

/**
 * Gets the Stripe.js locale for the current SFCC locale.
 * @returns {string} Stripe locale, e.g. 'fr', 'en-GB' or 'auto'
 */
exports.getSiteLocale = function () {
    var locale = request.getLocale();

    if (!locale || locale === 'default') {
        return 'auto';
    }

    var stripeLocale = String(locale).replace('_', '-');
    var supportedRegionLocales = ['en-GB', 'es-419', 'fr-CA', 'pt-BR', 'zh-HK', 'zh-TW'];

    return supportedRegionLocales.indexOf(stripeLocale) !== -1
        ? stripeLocale
        : stripeLocale.split('-')[0].toLowerCase();
};

exports.isBasketPaymentIntentValid = function () {
    const BasketMgr = require('dw/order/BasketMgr');
    const currentBasket = BasketMgr.getCurrentBasket();
    if (!currentBasket || !currentBasket.custom.stripePaymentIntentID) {
        return false;
    }

    const stripeService = require('*/cartridge/scripts/stripe/services/stripeService');
    const paymentIntent = stripeService.paymentIntents.retrieve(currentBasket.custom.stripePaymentIntentID);
    if (!paymentIntent) {
        return false;
    }

    /*
     * validate basket currency code and amount are same as currency code and amount from payment intent
     */
    const basketCurrencyCode = currentBasket.getCurrencyCode();
    const amount = exports.getStripeAmount(currentBasket);

    if (amount !== paymentIntent.amount || basketCurrencyCode.toLowerCase() !== paymentIntent.currency.toLowerCase()) {
        /*
         * unlink current payment intent from Basket to be able to place a new order
         */
        const Transaction = require('dw/system/Transaction');
        Transaction.wrap(function () {
            currentBasket.custom.stripePaymentIntentID = '';
        });

        return false;
    }

    return true;
};

/**
 * Creates the shipping payload for the Payment Intent
 * @param {dw.order.Order} order object
 * @returns {Object} shipment details payload
 */
exports.getPaymentIntentShipmentPayload = function (shipments) {
    var shippingAddress = null;
    var iter = shipments.iterator();
    while (iter != null && iter.hasNext()) {
        var shipment = iter.next();
        shippingAddress = shipment.getShippingAddress();
        if (shippingAddress) {
            break;
        }
    }

    var paymentIntentShippingPayload = {};

    if (shippingAddress) {
        paymentIntentShippingPayload = {
            address: {
                city: shippingAddress.city,
                country: shippingAddress.countryCode.value,
                line1: shippingAddress.address1,
                line2: !empty(shippingAddress.address2) ? shippingAddress.address2 : '',
                postal_code: shippingAddress.postalCode,
                state: shippingAddress.stateCode
            },
            name: shippingAddress.fullName,
            phone: shippingAddress.phone,
            tracking_number: !empty(shipment) && !empty(shipment.trackingNumber) ? shipment.trackingNumber : '',
            carrier: !empty(shipment) && !empty(shipment.shippingMethod) ? shipment.shippingMethod.displayName : ''
        };
    }

    return paymentIntentShippingPayload;
}

/**
 * Returns temporary basket if there are already products in the shopping cart
 * @param {dw.order.Basket} basket 
 * @returns {dw.order.Basket} basket 
 */
exports.retrieveTemporaryOrCurrentBasket = function (basket) {
    var productLineItems = basket.getAllProductLineItems();

    return productLineItems.length ? require('dw/order/BasketMgr').createTemporaryBasket() : basket;
}

exports.getBankTransferPaymentMethodOptions =  function(billingAddress) {
        var countryCode = billingAddress.countryCode.value;

        if (empty(countryCode)) {
            return null;
        }

        var bankTransfer;

        switch (countryCode)
        {
            case "US":
                bankTransfer = { 'type': 'us_bank_transfer' };
                break;

            case "GB":
                bankTransfer = { 'type': 'gb_bank_transfer' };
                break;

            case "JP":
                bankTransfer = { 'type': 'jp_bank_transfer' };
                break;

            case "MX": 
                bankTransfer = { 'type': 'mx_bank_transfer' };
                break;
            case "BE": // Belgium
            case "DE": // Germany
            case "FR": // France
            case "IE": // Ireland
            case "NL": // Netherlands
            case "AT": // Austria
            case "BG": // Bulgaria
            case "HR": // Croatia
            case "CY": // Cyprus
            case "CZ": // Czech Republic
            case "DK": // Denmark
            case "EE": // Estonia
            case "ES": // Spain
            case "FI": // Finland
            case "GR": // Greece
            case "HU": // Hungary
            case "IT": // Italy
            case "LV": // Latvia
            case "LT": // Lithuania
            case "LU": // Luxembourg
            case "MT": // Malta
            case "PL": // Poland
            case "PT": // Portugal
            case "RO": // Romania
            case "SI": // Slovenia
            case "SK": // Slovakia
            case "SE": // Sweden
            default:
                bankTransfer = {
                    'type': 'eu_bank_transfer',
                    'eu_bank_transfer': {
                        'country': countryCode
                    }
                };
               
                break;
        }

        return {
            "customer_balance": {
                'funding_type': 'bank_transfer',
                'bank_transfer': bankTransfer
            }
        };
}

/**
 * Cancels the open Payment Intent of a Bank Transfer order.
 * @param {dw.order.Order} order - Failed or cancelled order
 * @param {string} [paymentIntentId] - Defaults to the Payment Intent stored on the order
 */
exports.cancelBankTransferPaymentIntent = function (order, paymentIntentId) {
    const stripePaymentInstrument = getStripePaymentInstrument(order);
    const id = paymentIntentId || order.custom.stripePaymentIntentID;

    if (!id || !stripePaymentInstrument || stripePaymentInstrument.paymentMethod !== 'STRIPE_BANK_TRANSFER') {
        return;
    }

    // Funds already applied go back to the customer's cash balance, and later transfers
    // can no longer be reconciled to this order
    try {
        require('*/cartridge/scripts/stripe/services/stripeService').paymentIntents.cancel(id, 'abandoned');
    } catch (e) {
        // Rejected when the Payment Intent already succeeded or was cancelled
        require('dw/system/Logger').getLogger('Stripe', 'stripe').warn('Could not cancel Bank Transfer Payment Intent {0} for order {1}: {2}', id, order.orderNo, e.message);
    }
};

/**
 * Builds Checkout Session line items, or a single line when they don't add up to the amount owed.
 * @param {Object} basketDetails - Result of getStripeOrderDetails
 * @return {Array} - Checkout Session line_items
 */
function getCheckoutSessionLineItems(basketDetails) {
    const Resource = require('dw/web/Resource');
    const currency = basketDetails.currency;
    var itemsTotal = 0;

    var lineItems = JSON.parse(basketDetails.order_items).map(function (item) {
        var name = item.description || item.type;
        if (item.quantity > 1) {
            name += ' x ' + item.quantity;
        }
        itemsTotal += item.amount;

        return {
            price_data: {
                currency: currency,
                unit_amount: item.amount,
                product_data: { name: name }
            },
            quantity: 1
        };
    });

    if (itemsTotal === basketDetails.amount) {
        return lineItems;
    }

    return [{
        price_data: {
            currency: currency,
            unit_amount: basketDetails.amount,
            product_data: { name: Resource.msg('checkoutsession.ordertotal', 'stripe', null) }
        },
        quantity: 1
    }];
}

/**
 * Creates a Checkout Session for the basket.
 * @param {dw.order.Basket} basket - Current basket
 * @return {string} - Checkout Session client secret
 */
exports.createCheckoutSession = function (basket) {
    const Transaction = require('dw/system/Transaction');
    const stripeService = require('*/cartridge/scripts/stripe/services/stripeService');
    const site = dw.system.Site.getCurrent();
    const stripeChargeCapture = site.getCustomPreferenceValue('stripeChargeCapture');

    var basketDetails = exports.getStripeOrderDetails(basket);

    // Order number reserved on the billing page, used when the order is created
    const orderMetadata = { order_id: exports.getNewStripeOrderNumber(), site_id: site.getID() };

    var createCheckoutSessionPayload = {
        ui_mode: 'elements',
        mode: 'payment',
        line_items: getCheckoutSessionLineItems(basketDetails),
        // Stripe fills in the session ID so HandleAPM can check the session status
        return_url: dw.web.URLUtils.https('StripePaymentsAPM-HandleAPM').toString() + '?session_id={CHECKOUT_SESSION_ID}',
        payment_intent_data: {
            capture_method: stripeChargeCapture ? 'automatic' : 'manual',
            metadata: orderMetadata
        },
        metadata: orderMetadata,
        adaptive_pricing: { enabled: true }
    };

    if (customer.authenticated && customer.profile && customer.profile.custom.stripeCustomerID) {
        createCheckoutSessionPayload.customer = customer.profile.custom.stripeCustomerID;
    }

    const checkoutSession = stripeService.checkoutSessions.create(createCheckoutSessionPayload);

    Transaction.wrap(function () {
        basket.custom.stripeCheckoutSessionID = checkoutSession.id;
    });

    return checkoutSession.client_secret;
};

/**
 * Checks that a Checkout Session charges the amount owed.
 * @param {Object} checkoutSession - Stripe Checkout Session
 * @param {dw.order.LineItemCtnr} lineItemCtnr - Basket or order
 * @return {boolean} - True if amount and currency match
 */
exports.isCheckoutSessionAmountValid = function (checkoutSession, lineItemCtnr) {
    const conversion = checkoutSession.currency_conversion;
    const sessionAmount = conversion ? conversion.amount_total : checkoutSession.amount_total;
    const sessionCurrency = conversion ? conversion.source_currency : checkoutSession.currency;

    return sessionAmount === exports.getStripeAmount(lineItemCtnr)
        && String(sessionCurrency).toLowerCase() === String(lineItemCtnr.getCurrencyCode()).toLowerCase();
};

/**
 * Converts an order address to the Checkout Session confirm() format.
 * @param {dw.order.OrderAddress} orderAddress - Billing or shipping address
 * @returns {Object|null} - { name, address }, or null without a country
 */
exports.getCheckoutSessionAddress = function (orderAddress) {
    if (!orderAddress || !orderAddress.countryCode || !orderAddress.countryCode.value) {
        return null;
    }

    const address = {
        country: orderAddress.countryCode.value.toUpperCase(),
        line1: orderAddress.address1,
        line2: orderAddress.address2,
        city: orderAddress.city,
        postal_code: orderAddress.postalCode,
        state: orderAddress.stateCode
    };

    // Leave out empty values instead of sending blanks
    Object.keys(address).forEach(function (key) {
        if (empty(address[key])) {
            delete address[key];
        }
    });

    return { name: orderAddress.fullName, address: address };
};