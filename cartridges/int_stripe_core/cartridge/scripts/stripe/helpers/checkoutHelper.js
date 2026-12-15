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
 * Checks whether a payment method ID is handled by Stripe (STRIPE_* name or STRIPE_APM processor).
 *
 * @param {string} paymentMethodID - Payment method ID
 * @return {boolean} - True if a Stripe payment method
 */
function isStripePaymentMethodID(paymentMethodID) {
    if (!paymentMethodID) {
        return false;
    }

    if (/^STRIPE_.+/i.test(paymentMethodID)) {
        return true;
    }

    const paymentMethod = require('dw/order/PaymentMgr').getPaymentMethod(paymentMethodID);
    return !!(paymentMethod && paymentMethod.paymentProcessor && paymentMethod.paymentProcessor.ID === 'STRIPE_APM');
}

exports.isStripePaymentMethodID = isStripePaymentMethodID;

/**
 * Checks whether a given payment instrument is handled by Stripe.
 *
 * @param {dw.order.PaymentInstrument} paymentInstrument - Payment instrument to check.
 * @return {boolean} - True if a Stripe payment instrument
 */
function isStripePaymentInstrument(paymentInstrument) {
    return !!paymentInstrument && isStripePaymentMethodID(paymentInstrument.paymentMethod);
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

/**
 * Gets the order number reserved on a basket.
 * @param {dw.order.LineItemCtnr} lineItemCtnr - Basket
 * @return {string|null} - Reserved order number
 */
function getBasketOrderNumber(lineItemCtnr) {
    // Orders and installs without the Basket attribute have none
    return (lineItemCtnr && 'stripeOrderNumber' in lineItemCtnr.custom && lineItemCtnr.custom.stripeOrderNumber) || null;
}

/**
 * Checks that the basket has the stripeOrderNumber attribute (imported metadata).
 * @param {dw.order.LineItemCtnr} lineItemCtnr - Basket
 * @return {boolean} - True if the order number can be saved on it
 */
function hasBasketOrderNumberAttribute(lineItemCtnr) {
    // Checks the definition: 'in' on .custom may be false while the attribute has no value
    return !!lineItemCtnr.describe().getCustomAttributeDefinition('stripeOrderNumber');
}
exports.hasBasketOrderNumberAttribute = hasBasketOrderNumberAttribute;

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

    // The order is created before the payment is confirmed on Stripe, so the processor is set here
    if (!paymentTransaction.getPaymentProcessor()) {
        var paymentMethod = PaymentMgr.getPaymentMethod(paymentMethodId);
        processor = paymentMethod && paymentMethod.getPaymentProcessor();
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

    var reservedOrderNumber = getBasketOrderNumber(lineItemCtnr) || session.privacy.stripeOrderNumber;
    if (reservedOrderNumber) {
        paymentTransaction.custom.stripeOrderNumber = reservedOrderNumber;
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

/**
 * Reserves the order number used when the basket's order is created.
 * @param {dw.order.Basket} [basket] - Basket; the current basket when omitted
 * @param {string} [preferredNumber] - Number to keep when unused, e.g. the replaced Checkout Session's
 * @return {string} - Order number
 */
exports.getNewStripeOrderNumber = function (basket, preferredNumber) {
    const OrderMgr = require('dw/order/OrderMgr');
    const lineItemCtnr = basket || require('dw/order/BasketMgr').getCurrentBasket();
    // A failed order leaves its used number on the reopened basket: the session may hold a newer one
    var stripeOrderNumber = [preferredNumber, getBasketOrderNumber(lineItemCtnr), session.privacy.stripeOrderNumber]
        .filter(function (number) { return number && !OrderMgr.getOrder(number); })[0];

    // Not reserved yet, or every reserved number is used by an order
    if (!stripeOrderNumber) {
        stripeOrderNumber = OrderMgr.createOrderNo();
    }

    session.privacy.stripeOrderNumber = stripeOrderNumber;

    // On the basket for sessionless (headless) requests, in the session for SiteGenesis
    if (lineItemCtnr && hasBasketOrderNumberAttribute(lineItemCtnr) && lineItemCtnr.custom.stripeOrderNumber !== stripeOrderNumber) {
        // Also called while the billing template renders: if the write is refused there, the session keeps the number
        try {
            require('dw/system/Transaction').wrap(function () {
                lineItemCtnr.custom.stripeOrderNumber = stripeOrderNumber;
            });
        } catch (e) {
            require('dw/system/Logger').getLogger('Stripe', 'stripe').warn('Order number {0} kept in the session only: {1}', stripeOrderNumber, e.message);
        }
    }

    return stripeOrderNumber;
};

/**
 * Gets the unused order number reserved for a basket: on the basket, its Stripe instrument, or the session.
 * @param {dw.order.LineItemCtnr} lineItemCtnr - Basket
 * @return {string|null} - Order number, or null to let createOrder assign one
 */
function getSavedStripeOrderNumber(lineItemCtnr) {
    const OrderMgr = require('dw/order/OrderMgr');
    const stripePaymentInstrument = lineItemCtnr ? getStripePaymentInstrument(lineItemCtnr) : null;
    const paymentTransaction = stripePaymentInstrument ? stripePaymentInstrument.paymentTransaction : null;

    // The instrument keeps its number when a failed order reopens the basket
    const candidates = [
        getBasketOrderNumber(lineItemCtnr),
        paymentTransaction && 'stripeOrderNumber' in paymentTransaction.custom ? paymentTransaction.custom.stripeOrderNumber : null,
        session.privacy.stripeOrderNumber
    ];

    for (let i = 0; i < candidates.length; i++) {
        if (candidates[i] && !OrderMgr.getOrder(candidates[i])) {
            return candidates[i];
        }
    }

    return null;
}

/**
 * Gets the Stripe customer ID of a registered customer, creating the Stripe customer when needed.
 * @param {dw.customer.Customer} shopper - Customer
 * @return {string|null} - Stripe customer ID, or null for guests
 */
exports.getStripeCustomerId = function (shopper) {
    if (!shopper || !shopper.authenticated || !shopper.profile || !shopper.profile.email) {
        return null;
    }

    const profile = shopper.profile;
    if (!profile.custom.stripeCustomerID) {
        const newStripeCustomerPayload = exports.getNewStripeCustomerPayload(profile.email, profile.firstName + ' ' + profile.lastName);
        const newStripeCustomer = exports.createStripeCustomer(newStripeCustomerPayload, 'customer', profile.customerNo);

        require('dw/system/Transaction').wrap(function () {
            profile.custom.stripeCustomerID = newStripeCustomer.id;
        });
    }

    return profile.custom.stripeCustomerID;
};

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

        // Set only when the Payment Intent was created with expand: ['latest_charge']
        var latestCharge = paymentIntent.latest_charge;
        var outcome = (latestCharge && typeof latestCharge === 'object') ? latestCharge.outcome : null;
        if (outcome && !empty(outcome.risk_level)) {
            order.custom.stripeRiskLevel = outcome.risk_level;
        }
        if (outcome && outcome.risk_score !== null && outcome.risk_score !== undefined) {
            order.custom.stripeRiskScore = String(outcome.risk_score); // string attribute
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

/**
 * Describes how a Stripe instrument was paid, e.g. 'Visa ending in 4242 (Apple Pay)' or 'Pay with iDEAL'.
 * @param {dw.order.PaymentInstrument} paymentInstrument - Payment instrument
 * @returns {string|null} - Summary, or null when no Stripe details are saved
 */
exports.getPaymentMethodSummary = function (paymentInstrument) {
    var type = paymentInstrument && paymentInstrument.custom.stripePaymentMethodType;
    if (!type) {
        return null;
    }

    var Resource = require('dw/web/Resource');
    var typeName = Resource.msg('payment.method.type.' + type, 'stripe', type);
    var lastFour = paymentInstrument.creditCardNumberLastDigits;
    if (!lastFour) {
        return Resource.msg('payment.pay.with', 'stripe', null) + ' ' + typeName;
    }

    var brand = paymentInstrument.creditCardType || '';
    var summary = (brand ? brand.charAt(0).toUpperCase() + brand.slice(1) + ' ' : '')
        + Resource.msgf('payment.card.ending', 'stripe', null, lastFour);
    return type === 'card' ? summary : summary + ' ' + Resource.msgf('payment.card.wallet', 'stripe', null, typeName);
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

/**
 * Copies the name and address chosen in the Express Checkout wallet to a basket address.
 * @param {dw.order.OrderAddress} orderAddress - Basket shipping or billing address
 * @param {Object} walletAddress - Stripe address (line1, line2, city, postal_code, state, country)
 * @param {string} fullName - Name from the wallet
 */
exports.setWalletAddress = function (orderAddress, walletAddress, fullName) {
    // First word as first name, the rest as last name, so multi-word last names are kept
    var nameParts = String(fullName || '').trim().split(/\s+/);

    orderAddress.setFirstName(nameParts.shift() || '');
    orderAddress.setLastName(nameParts.join(' '));
    orderAddress.setAddress1(walletAddress.line1);
    // Wallets such as Link leave out an empty line 2
    orderAddress.setAddress2(walletAddress.line2 || null);
    orderAddress.setCity(walletAddress.city);
    orderAddress.setPostalCode(walletAddress.postal_code);
    orderAddress.setCountryCode(walletAddress.country);
    orderAddress.setStateCode(walletAddress.state || null);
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
        var shipment = currentBasket.defaultShipment;

        // Rates follow the address selected in the wallet, also when the basket has one (rolled back below)
        Transaction.wrap(function () {
            var shippingAddress = shipment.shippingAddress;
            if (shippingAddress === null) {
                shippingAddress = shipment.createShippingAddress();
            }

            exports.setWalletAddress(shippingAddress, stripeShippingAddress, params.shippingName);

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

/**
 * Builds the payload of a new Stripe Customer.
 * @param {string} email - Customer email
 * @param {string} name - Customer name
 * @returns {Object} - Customer create payload
 */
exports.getNewStripeCustomerPayload = function (email, name) {
    var payload = { email: email, name: name };
    var locale = exports.getSiteLocale();

    // Language of the emails Stripe sends to the customer
    if (locale !== 'auto') {
        payload.preferred_locales = [locale];
    }

    return payload;
};

/**
 * Creates a Stripe Customer; created again without preferred_locales if Stripe rejects the locale.
 * @param {Object} payload - Result of getNewStripeCustomerPayload
 * @param {string} keyPrefix - Idempotency key prefix
 * @param {string} keyIdentity - Customer or order number
 * @returns {Object} - Stripe Customer
 */
exports.createStripeCustomer = function (payload, keyPrefix, keyIdentity) {
    const stripeService = require('*/cartridge/scripts/stripe/services/stripeService');
    const idempotencyHelper = require('*/cartridge/scripts/stripe/helpers/idempotencyHelper');

    try {
        return stripeService.customers.create(payload, idempotencyHelper.buildKey(keyPrefix, keyIdentity, payload));
    } catch (e) {
        // Stripe does not document which locales it accepts: the customer matters more than the email language
        if (!payload.preferred_locales || String(e.callResult && e.callResult.errorMessage).indexOf('preferred_locales') === -1) {
            throw e;
        }

        require('dw/system/Logger').getLogger('Stripe', 'stripe').warn('Stripe rejected preferred_locales {0}: {1}', payload.preferred_locales.join(','), e.message);
        const fallbackPayload = { email: payload.email, name: payload.name };
        return stripeService.customers.create(fallbackPayload, idempotencyHelper.buildKey(keyPrefix, keyIdentity, fallbackPayload));
    }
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
 * Marks an order whose fraud hook returned 'flag'; the webhook job places it as not confirmed.
 * @param {dw.order.Order} order - Created order
 */
exports.flagOrderForFraudReview = function (order) {
    require('dw/system/Transaction').wrap(function () {
        order.addNote('Fraud Detection', 'app.fraud.detection returned flag: the order will be placed as not confirmed');
        try {
            order.custom.stripeFraudFlagged = true; // eslint-disable-line no-param-reassign
        } catch (e) {
            require('dw/system/Logger').getLogger('Stripe', 'stripe').warn('Could not set stripeFraudFlagged on order {0} (is the metadata imported?): {1}', order.orderNo, e.message);
        }
    });
};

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

// A reused session must stay open long enough for the shopper to pay
var CHECKOUT_SESSION_MIN_LIFETIME = 30 * 60 * 1000;

/**
 * Builds the return_url of a Checkout Session.
 * @param {string} [returnUrl] - Return page; defaults to StripePaymentsAPM-HandleAPM
 * @return {string} - return_url with the session ID placeholder
 */
function getCheckoutSessionReturnUrl(returnUrl) {
    const returnPage = returnUrl || dw.web.URLUtils.https('StripePaymentsAPM-HandleAPM').toString();
    // The query string must come before a #fragment, which browsers don't send
    const hashIndex = returnPage.indexOf('#');
    const page = hashIndex === -1 ? returnPage : returnPage.substring(0, hashIndex);
    const fragment = hashIndex === -1 ? '' : returnPage.substring(hashIndex);
    // Stripe fills in the session ID so the return page can check the session status
    return page + (page.indexOf('?') === -1 ? '?' : '&') + 'session_id={CHECKOUT_SESSION_ID}' + fragment;
}

/**
 * Gets the Stripe customer of the current shopper's Checkout Session.
 * @return {string|null} - Stripe customer ID of a registered shopper, or null
 */
function getCheckoutSessionCustomerId() {
    return customer.authenticated && customer.profile && customer.profile.custom.stripeCustomerID
        ? customer.profile.custom.stripeCustomerID : null;
}

/**
 * Updates the basket's open Checkout Session to the basket's current line items.
 * @param {dw.order.Basket} basket - Current basket
 * @param {string} [returnUrl] - Return page of the session
 * @return {Object|null} - Updated Checkout Session, or null when a new session is needed
 */
exports.updateCheckoutSession = function (basket, returnUrl) {
    const sessionId = basket.custom.stripeCheckoutSessionID;
    if (!sessionId) {
        return null;
    }

    const stripeService = require('*/cartridge/scripts/stripe/services/stripeService');
    var checkoutSession;
    try {
        checkoutSession = stripeService.checkoutSessions.retrieve(sessionId);
    } catch (e) {
        return null;
    }

    const basketDetails = exports.getStripeOrderDetails(basket);
    const conversion = checkoutSession.currency_conversion;
    const sessionCurrency = String(conversion ? conversion.source_currency : checkoutSession.currency).toLowerCase();
    const orderNumber = checkoutSession.metadata ? checkoutSession.metadata.order_id : null;

    // Currency, customer and return_url can't be updated; a failed order used the session's number
    if (checkoutSession.status !== 'open'
        || sessionCurrency !== basketDetails.currency
        || (checkoutSession.customer || null) !== getCheckoutSessionCustomerId()
        || checkoutSession.return_url !== getCheckoutSessionReturnUrl(returnUrl)
        || (checkoutSession.expires_at * 1000) - Date.now() < CHECKOUT_SESSION_MIN_LIFETIME
        || !orderNumber || require('dw/order/OrderMgr').getOrder(orderNumber)) {
        return null;
    }

    try {
        // The whole list is sent: items not listed are removed from the session
        checkoutSession = stripeService.checkoutSessions.update(sessionId, {
            line_items: getCheckoutSessionLineItems(basketDetails)
        });
    } catch (e) {
        // e.g. an API version without line item updates
        require('dw/system/Logger').getLogger('Stripe', 'stripe').warn('Checkout Session {0} not updated, a new one is created: {1}', sessionId, e.message);
        return null;
    }

    // Keeps the session's number on the basket and in the session for createOrder
    exports.getNewStripeOrderNumber(basket, orderNumber);
    return checkoutSession;
};

/**
 * Gets the basket's Checkout Session: its open session updated to the basket, or a new one.
 * @param {dw.order.Basket} basket - Current basket
 * @param {string} [returnUrl] - Return page; defaults to StripePaymentsAPM-HandleAPM
 * @return {string} - Checkout Session client secret
 */
exports.createCheckoutSession = function (basket, returnUrl) {
    // Same session: the order number and the shopper's input are kept, and no session is expired
    var openSession = exports.updateCheckoutSession(basket, returnUrl);
    if (openSession && openSession.client_secret) {
        return openSession.client_secret;
    }

    const Transaction = require('dw/system/Transaction');
    const stripeService = require('*/cartridge/scripts/stripe/services/stripeService');
    const site = dw.system.Site.getCurrent();
    const stripeChargeCapture = site.getCustomPreferenceValue('stripeChargeCapture');

    var basketDetails = exports.getStripeOrderDetails(basket);

    // The basket's previous session can no longer be submitted (the basket points to the new one): expire it
    // and keep its order number, which Stripe already carries
    var previousSession = null;
    if (basket.custom.stripeCheckoutSessionID) {
        try {
            previousSession = stripeService.checkoutSessions.expire(basket.custom.stripeCheckoutSessionID);
        } catch (e) {
            // Already complete or expired (e.g. by a failed order)
        }
    }
    const previousOrderNumber = previousSession && previousSession.metadata ? previousSession.metadata.order_id : null;

    // Order number reserved on the billing page, used when the order is created
    const orderMetadata = { order_id: exports.getNewStripeOrderNumber(basket, previousOrderNumber), site_id: site.getID() };

    var createCheckoutSessionPayload = {
        ui_mode: 'elements',
        mode: 'payment',
        line_items: getCheckoutSessionLineItems(basketDetails),
        return_url: getCheckoutSessionReturnUrl(returnUrl),
        payment_intent_data: {
            capture_method: stripeChargeCapture ? 'automatic' : 'manual',
            metadata: orderMetadata
        },
        metadata: orderMetadata,
        adaptive_pricing: { enabled: true }
    };

    const stripeCustomerId = getCheckoutSessionCustomerId();
    if (stripeCustomerId) {
        createCheckoutSessionPayload.customer = stripeCustomerId;
    }

    var checkoutSession;
    try {
        checkoutSession = stripeService.checkoutSessions.create(createCheckoutSessionPayload);
    } catch (e) {
        // The previous session was expired above: the basket stops accepting it (session_changed, no order)
        if (basket.custom.stripeCheckoutSessionID) {
            Transaction.wrap(function () {
                basket.custom.stripeCheckoutSessionID = null; // eslint-disable-line no-param-reassign
            });
        }
        throw e;
    }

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