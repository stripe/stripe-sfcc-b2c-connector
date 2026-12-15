/* eslint-env es6 */
/* eslint-disable no-plusplus */
/* global request, response */

'use strict';

const NOTIFICATIONS_CUSTOM_OBJECT_TYPE = 'StripeWebhookNotifications';

/**
 * Returns the type of custom objects for handling webhook notifications.
 *
 * @return {string} - Custom objects type.
 */
exports.getNotificationsCustomObjectType = function () {
    return NOTIFICATIONS_CUSTOM_OBJECT_TYPE;
};

// /* global request, response */

const Mac = require('dw/crypto/Mac');
const Encoding = require('dw/crypto/Encoding');
const Transaction = require('dw/system/Transaction');
const CustomObjectMgr = require('dw/object/CustomObjectMgr');
const Site = require('dw/system/Site');
const Logger = require('dw/system/Logger');

/**
* According to site pref setting will return status of possibility to store CO.
*
* @param {string} status - Status to check
* @returns {boolean} - True if status is valid (i.e. present in site prefs).
*/
function isWebHookStatusValid(status) {
    const webHookConfig = Site.getCurrent().getCustomPreferenceValue('stripeAllowedWebHookStatuses');

    return webHookConfig && webHookConfig.length && (webHookConfig.indexOf(status) >= 0);
}

/**
* Ignore sources that start with "card_*" along with sources that are of type "card"
*
* @param {Object} json - JSON object, payload received from Stripe
* @returns {boolean} - True if source type is valid.
*/
function isSourceHasValidType(json) {
    // charge event, but we should check source id and type for this charge to ignore card events
    if (json.data.object.object === 'charge'
        && json.data.object.source !== null
        && (json.data.object.source.id.indexOf('card_') !== -1
        || json.data.object.source.type === 'card')) {
        return false;
    } if (json.data.object.object === 'source'
        && (json.data.object.type === 'card'
        || json.data.object.id.indexOf('card_') !== -1)) {
        return false;
    }
    return true;
}

/**
 * Parse Stripe-Signature header and get an object with timestamp and key/value pairs of signatures.
 *
 * @param {string} header - Stripe-Signature header
 * @param {string} scheme - Stripe-Signature true key
 * @returns {Object} - Object with timestamp and key/value pairs of signatures
 */
function parseHeader(header, scheme) {
    if (typeof header !== 'string') {
        return null;
    }

    return header.split(',').reduce(function (accum, item) {
        var kv = item.split('=');

        if (kv[0] === 't') {
            accum.timestamp = kv[1]; // eslint-disable-line
        }

        if (kv[0] === scheme) {
            accum.signatures.push(kv[1]);
        }

        return accum;
    }, {
        timestamp: -1,
        signatures: []
    });
}

/**
 * Encrypt payload and secret key
 *
 * @param {Object} payload - Payload object
 * @param {string} secret - Sectet key
 * @returns {string} encoded string
 */
function computeSignature(payload, secret) {
    var HMAC = new Mac(Mac.HMAC_SHA_256);
    return Encoding.toHex(HMAC.digest(payload, secret));
}

/**
 * Picks the event fields the webhook job relies on.
 *
 * @param {Object} event - Stripe event
 * @returns {string} - Comparable JSON of those fields
 */
function getTrustedEventFields(event) {
    var data = (event && event.data) || {};
    var object = data.object || {};
    var metadata = object.metadata || {};
    var previous = data.previous_attributes || {};
    var outcome = object.outcome || {};
    var paymentIntent = object.payment_intent && typeof object.payment_intent === 'object'
        ? object.payment_intent.id : object.payment_intent;
    // Review events: the charge checked for a partial refund
    var charge = object.charge && typeof object.charge === 'object' ? object.charge.id : object.charge;

    // Field by field, not the whole object: the endpoint and the API may render the event in different API versions
    return JSON.stringify([
        event && event.type, event && event.livemode,
        object.object, object.id, object.status, object.payment_status, object.closed_reason,
        object.amount, object.amount_total, object.amount_refunded, object.refunded, object.currency,
        object.captured, charge, outcome.risk_level, outcome.risk_score,
        paymentIntent, metadata.order_id, metadata.site_id, previous.amount_refunded
    ].map(function (value) {
        return value === undefined ? null : value;
    }));
}

/**
 * Confirms a signed event with the Stripe API, so a leaked signing secret cannot forge events.
 *
 * @param {Object} json - Event received
 * @returns {boolean} - True if Stripe returns the same event
 */
function isEventConfirmedByStripe(json) {
    var stripeEvent;
    try {
        stripeEvent = require('*/cartridge/scripts/stripe/services/stripeService').events.retrieve(json.id);
    } catch (e) {
        Logger.error('Stripe webhook event {0} could not be confirmed with the Stripe API, not stored: {1}', json.id, e.message);
        return false;
    }

    if (getTrustedEventFields(stripeEvent) !== getTrustedEventFields(json)) {
        Logger.error('Stripe webhook event {0} differs from the event returned by the Stripe API, not stored', json.id);
        return false;
    }

    return true;
}

exports.processIncomingNotification = function () {
    const DEFAULT_TOLERANCE = 300;
    const EXPECTED_SCHEME = 'v1';

    const endpointSecret = Site.current.preferences.custom.stripeWebhookSigningSecret;

    const payload = request.httpParameterMap.requestBodyAsString;
    const stripeSignature = request.httpHeaders['stripe-signature'];

    var tolerance = DEFAULT_TOLERANCE;

    try {
        const details = parseHeader(stripeSignature, EXPECTED_SCHEME);
        if (!details || details.timestamp === -1) {
            response.setStatus(500);
            return false;
        }

        if (!details.signatures.length) {
            response.setStatus(500);
            return false;
        }

        var expectedSignature = computeSignature(details.timestamp + '.' + payload, endpointSecret);
        var signatureFound = details.signatures.indexOf(expectedSignature);

        if (signatureFound === -1) {
            response.setStatus(500);
            return false;
        }

        var timestampAge = Math.floor(Date.now() / 1000) - details.timestamp;

        if (tolerance > 0 && timestampAge > tolerance) {
            response.setStatus(500);
            return false;
        }

        var json = JSON.parse(payload);

        // Only events that would be stored; a 500 makes Stripe redeliver after a transient API error
        if (isWebHookStatusValid(json.type)
            && isSourceHasValidType(json)
            && CustomObjectMgr.getCustomObject(NOTIFICATIONS_CUSTOM_OBJECT_TYPE, json.id) === null
            && !isEventConfirmedByStripe(json)) {
            response.setStatus(500);
            return false;
        }

        var success = Transaction.wrap(function () {
            if (CustomObjectMgr.getCustomObject(NOTIFICATIONS_CUSTOM_OBJECT_TYPE, json.id) === null) {
                if (isWebHookStatusValid(json.type) && isSourceHasValidType(json)) {
                    var stripeNotification = CustomObjectMgr.createCustomObject(NOTIFICATIONS_CUSTOM_OBJECT_TYPE, json.id);

                    stripeNotification.custom.dateCreated = json.created;
                    stripeNotification.custom.stripeObjectId = json.data.object.id;
                    stripeNotification.custom.stripeObjectType = json.data.object.object;
                    // Checkout Sessions have amount_total; review events have neither
                    var eventAmount = 'amount' in json.data.object ? json.data.object.amount : json.data.object.amount_total;
                    stripeNotification.custom.amount = eventAmount === undefined || eventAmount === null ? '' : String(eventAmount);
                    stripeNotification.custom.currency = json.data.object.currency || '';

                    switch (json.data.object.object) {
                        case 'source':
                            stripeNotification.custom.stripeSourceId = (json.data.object.source && json.data.object.source.id)
                                ? json.data.object.source.id : json.data.object.id;

                            stripeNotification.custom.siteId = (json.data.object.metadata && json.data.object.metadata.site_id)
                                ? json.data.object.metadata.site_id : '';

                            stripeNotification.custom.orderId = (json.data.object.metadata && json.data.object.metadata.order_id)
                                ? json.data.object.metadata.order_id : '';
                            break;
                        case 'charge':
                            stripeNotification.custom.stripeSourceId = (json.data.object.source && json.data.object.source.id)
                                ? json.data.object.source.id : json.data.object.id;

                            stripeNotification.custom.siteId = (json.data.object.metadata && json.data.object.metadata.site_id)
                                ? json.data.object.metadata.site_id : '';

                            stripeNotification.custom.orderId = (json.data.object.metadata && json.data.object.metadata.order_id)
                                ? json.data.object.metadata.order_id : '';

                            stripeNotification.custom.stripePaymentIntentID = json.data.object.payment_intent
                                ? json.data.object.payment_intent : '';
                            break;
                        case 'payment_intent' : 
                            stripeNotification.custom.stripeSourceId = json.data.object.id;

                            stripeNotification.custom.siteId = (json.data.object.metadata && json.data.object.metadata.site_id)
                                ? json.data.object.metadata.site_id : '';

                            stripeNotification.custom.orderId = (json.data.object.metadata && json.data.object.metadata.order_id)
                                ? json.data.object.metadata.order_id : '';

                            stripeNotification.custom.stripePaymentIntentID = json.data.object.id || '';
                            break;
                        case 'checkout.session':
                            stripeNotification.custom.stripeSourceId = json.data.object.id;

                            stripeNotification.custom.siteId = (json.data.object.metadata && json.data.object.metadata.site_id)
                                ? json.data.object.metadata.site_id : '';

                            stripeNotification.custom.orderId = (json.data.object.metadata && json.data.object.metadata.order_id)
                                ? json.data.object.metadata.order_id : '';

                            stripeNotification.custom.stripePaymentIntentID = json.data.object.payment_intent
                                ? json.data.object.payment_intent : '';
                            break;
                        default:
                            stripeNotification.custom.stripeSourceId = '';
                            break;
                    }
                    stripeNotification.custom.livemode = json.livemode;
                    stripeNotification.custom.stripeType = json.type;

                    switch (json.type) {
                        case 'source.chargeable':
                        case 'source.canceled':
                        case 'source.failed':
                        case 'charge.failed':
                        case 'charge.succeeded':
                        case 'charge.pending':
                        case 'review.opened':
                        case 'review.closed':
                        case 'charge.refunded':
                        case 'payment_intent.succeeded':
                        case 'payment_intent.payment_failed':
                        case 'checkout.session.completed':
                            stripeNotification.custom.processingStatus = 'PROCESS';
                            break;
                        case 'checkout.session.async_payment_succeeded':
                            stripeNotification.custom.processingStatus = 'PROCESS';
                            break;
                        case 'checkout.session.async_payment_failed':
                        case 'checkout.session.expired':
                            stripeNotification.custom.processingStatus = 'PROCESS';
                            break;
                        default:
                            stripeNotification.custom.processingStatus = 'UNKNOWN';
                    }

                    stripeNotification.custom.stripeWebhookData = payload;
                }

                return true;
            }

            // Event already stored: acknowledge it so Stripe stops redelivering. Returning a
            // non-2xx here makes Stripe retry for up to 3 days, which outlives the stored
            // custom object (retention / cleanup job) and leads to the event being re-processed.
            Logger.info('Stripe webhook event {0} already received, acknowledging duplicate delivery.', json.id);
            return true;
        });

        if (!success) {
            response.setStatus(500);
            return false;
        }

    } catch (e) {
        Logger.error(e);
        response.setStatus(500);
        return false;
    }

    response.setStatus(200);
    return true;
};
