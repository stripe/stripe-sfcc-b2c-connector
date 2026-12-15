'use strict';

/* global $ */

var baseDetail = require('base/product/detail');
var stripeConfig = require('./stripe/config');
var expressCheckoutElement = require('./stripe/expressCheckoutElement');
var expressCheckoutConfig = stripeConfig.get('expressCheckout');

/**
 * Estimtes The amount to be displayed when initialising the ECE
 * @param {Object} product - Product Data
 * @param {string} shippingCost - Shipping cost
 * @returns {number} The initial estimated basket value
 */
function getAmountToDisplay(product, shippingCost) {
    if ($('#express-checkout-element').hasClass('isProductPage')) {
        var shippingAmount = shippingCost || 0;
        var quantitySelected = parseInt($('button.add-to-cart').closest('.product-detail').find('.quantity-select').val(), 10);
        var price = !product ? $('#express-checkout-element').data('product-price') : product.price.sales.value;
        var productTotalPrice = Math.round(price * (expressCheckoutConfig.order.amountMultiplier || 100));

        return productTotalPrice * quantitySelected + shippingAmount;
    }

    var basketValue = parseInt(expressCheckoutConfig.order.amount, 10);

    return basketValue;
}

/**
 * Retrieve product options
 *
 * @param {jQuery} $productContainer - DOM element for current product
 * @return {string} - Product options and their selected values
 */
function getOptions($productContainer) {
    var options = $productContainer
        .find('.product-option')
        .map(function () {
            var $elOption = $(this).find('.options-select');
            var urlValue = $elOption.val();
            var selectedValueId = $elOption.find('option[value="' + urlValue + '"]')
                .data('value-id');
            return {
                optionId: $(this).data('option-id'),
                selectedValueId: selectedValueId
            };
        }).toArray();

    return JSON.stringify(options);
}

/**
 * Retrieves the bundle product item ID's for the Controller to replace bundle master product
 * items with their selected variants
 *
 * @return {string[]} - List of selected bundle product item ID's
 */
function getChildProducts() {
    var childProducts = [];
    $('.bundle-item').each(function () {
        childProducts.push({
            pid: $(this).find('.product-id').text(),
            quantity: parseInt($(this).find('label.quantity').data('quantity'), 10)
        });
    });

    return childProducts.length ? JSON.stringify(childProducts) : [];
}

/**
 * Updates Express Checkout Element Visibility
 * @param {Object} product - Product data
 */
function updateExpressCheckoutElement(product) {
    if (product) {
        if (product.readyToOrder && product.available) {
            $('#express-checkout-element').removeClass('d-none');
        } else {
            $('#express-checkout-element').addClass('d-none');
        }
    }
}

/**
 * Populates an object with add to cart details of the product
 * @param {Object} payload - Payload object to be populater or null
 * @returns {Object} The populated objec
 */
function getProductData(payload) {
    var returnObj = payload || {};

    if ($('.product-detail').length > 0) {
        returnObj.pid = $('button.add-to-cart').closest('.product-detail').find('.product-id').text();
        returnObj.quantity = $('button.add-to-cart').closest('.product-detail').find('.quantity-select').val();
        returnObj.childProducts = getChildProducts();
        var $productContainer = $('button.add-to-cart').closest('.product-detail');
        returnObj.options = getOptions($productContainer);
    }

    return returnObj;
}

/**
 * Updates Add To Cart Button and ECE
 */
function updateAddToCart() {
    $('body').on('product:updateAddToCart', function (e, response) {
        // update local add to cart (for sets)
        $('button.add-to-cart', response.$productContainer).attr('disabled',
            (!response.product.readyToOrder || !response.product.available));

        var enable = $('.product-availability').toArray().every(function (item) {
            return $(item).data('available') && $(item).data('ready-to-order');
        });

        updateExpressCheckoutElement(response.product);

        baseDetail.methods.updateAddToCartEnableDisableOtherElements(!enable);
    });
}

var ready = function (callback) {
    if (document.readyState !== 'loading') {
        callback();
    } else {
        document.addEventListener('DOMContentLoaded', callback);
    }
};

ready(function () {
    // The template loads this script also when the button is not shown
    if (document.getElementById('express-checkout-element')) {
        expressCheckoutElement.mount({
            selector: '#express-checkout-element',
            baseConfig: stripeConfig.get('base'),
            config: expressCheckoutConfig,
            getAmount: getAmountToDisplay,
            getProductData: getProductData
        });
    }
    updateAddToCart();
});
