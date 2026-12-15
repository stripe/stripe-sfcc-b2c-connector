'use strict';

/* global request, response */

/**
 * Stripe webhook endpoint for headless sites without int_stripe_sfra / int_stripe_controllers.
 * A controller, not a Custom API: Stripe cannot send a SLAS token.
 */

/**
 * StripeWebhook-Notify: verifies, confirms and stores the event for the webhook job.
 */
function notify() {
    response.setContentType('application/json');

    if (request.getHttpMethod() !== 'POST') {
        response.setStatus(405);
        response.writer.print(JSON.stringify({ success: false }));
        return;
    }

    // Sets the response status (200 / 500)
    var success = require('*/cartridge/scripts/stripe/helpers/webhooksHelper').processIncomingNotification();
    response.writer.print(JSON.stringify({ success: !!success }));
}

exports.Notify = notify;
exports.Notify.public = true;
