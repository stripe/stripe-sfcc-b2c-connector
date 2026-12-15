'use strict';

/**
 * Mini-cart Express Checkout: mounts the button each time SFRA renders the mini-cart popover.
 * Loaded on every page by the app.template.htmlHead hook when stripeExpressCheckoutMinicartEnabled is on.
 */

var stripeConfig = require('./stripe/config');
var expressCheckoutElement = require('./stripe/expressCheckoutElement');

var CONTAINER_ID = 'express-checkout-element-minicart';
var CONFIG_ID = 'stripe-minicartExpressCheckout-config';

var mountedElement = null;

/**
 * Reads the config rendered with the popover; not cached: the popover is re-rendered after each cart change.
 * @returns {Object|null} - Mini-cart Express Checkout config
 */
function readPopoverConfig() {
    var el = document.getElementById(CONFIG_ID);
    try {
        return el ? JSON.parse(el.textContent) : null;
    } catch (e) {
        return null;
    }
}

/**
 * Mounts the button in a newly rendered popover.
 */
function mountMinicartButton() {
    var container = document.getElementById(CONTAINER_ID);
    // Already mounted, or not rendered (preference off, empty basket)
    if (!container || container.getAttribute('data-stripe-mounted')) {
        return;
    }

    var config = readPopoverConfig();
    var baseConfig = stripeConfig.get('base');
    var amount = config && config.order ? parseInt(config.order.amount, 10) : 0;
    if (!amount || !baseConfig.publicKey || !window.Stripe) {
        return;
    }

    // The previous popover's Element was removed from the page with its content
    if (mountedElement) {
        try {
            mountedElement.destroy();
        } catch (e) {
            // already destroyed
        }
    }

    container.setAttribute('data-stripe-mounted', 'true');
    mountedElement = expressCheckoutElement.mount({
        selector: '#' + CONTAINER_ID,
        baseConfig: baseConfig,
        config: config,
        getAmount: function () {
            return amount;
        },
        // The mini-cart pays for the basket, also on a product page
        getProductData: function () {
            return {};
        }
    });
}

document.addEventListener('DOMContentLoaded', function () {
    var minicart = document.querySelector('.minicart');
    if (!minicart || !window.MutationObserver) {
        return;
    }

    // SFRA's miniCart.js replaces the popover content with each Cart-MiniCartShow response
    new MutationObserver(mountMinicartButton).observe(minicart, { childList: true, subtree: true });
    mountMinicartButton();
});
