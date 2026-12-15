/* eslint-env es6 */

'use strict';

var server = require('server');
var csrfProtection = require('*/cartridge/scripts/middleware/csrf');
var checkoutServicesMiddleware = require('./middleware/checkoutServices');

var page = module.superModule;
server.extend(page);

// CSRF checked here too: prepended middleware runs before the base route's own check
server.prepend('SubmitPayment', server.middleware.https, csrfProtection.validateAjaxRequest, checkoutServicesMiddleware.submitPayment);

server.prepend('PlaceOrder', server.middleware.https, checkoutServicesMiddleware.placeOrder);

module.exports = server.exports();
