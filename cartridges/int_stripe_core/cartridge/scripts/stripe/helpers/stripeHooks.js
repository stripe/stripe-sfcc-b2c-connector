'use strict';

var HookMgr = require('dw/system/HookMgr');
var Logger = require('dw/system/Logger');

/**
 * Calls a registered hook; errors are logged, never thrown.
 * @param {string} name - Hook name
 * @param {string} fn - Function name
 * @param {Array} args - Hook arguments
 * @returns {{ok: boolean, result: *}} - Call outcome
 */
function safeCall(name, fn, args) {
    try {
        return { ok: true, result: HookMgr.callHook.apply(HookMgr, [name, fn].concat(args)) };
    } catch (e) {
        Logger.getLogger('stripe_hooks', 'stripe').error('Hook {0}.{1} failed, default behaviour applies: {2}\n{3}', name, fn, e.message, e.stack);
        return { ok: false, result: null };
    }
}

/**
 * Lets a merchant hook decide; returns {} when none is registered or it fails.
 * @param {string} name - Hook name
 * @param {string} fn - Function name
 * @returns {Object} - Hook result
 */
exports.decide = function (name, fn) {
    if (!HookMgr.hasHook(name)) {
        return {};
    }
    var outcome = safeCall(name, fn, Array.prototype.slice.call(arguments, 2));
    return (outcome.ok && outcome.result) || {};
};

/**
 * Passes a value through a merchant hook; returns it unchanged when none is registered or it fails.
 * @param {string} name - Hook name
 * @param {string} fn - Function name
 * @param {*} value - Value to filter
 * @param {Object} context - Extra data for the hook
 * @returns {*} - Filtered value
 */
exports.filter = function (name, fn, value, context) {
    if (!HookMgr.hasHook(name)) {
        return value;
    }
    var outcome = safeCall(name, fn, [value, context]);
    return (outcome.ok && outcome.result !== null && typeof outcome.result !== 'undefined') ? outcome.result : value;
};

/**
 * Tells merchant hooks about an event; their result and errors are ignored.
 * @param {string} name - Hook name
 * @param {string} fn - Function name
 */
exports.notify = function (name, fn) {
    if (HookMgr.hasHook(name)) {
        safeCall(name, fn, Array.prototype.slice.call(arguments, 2));
    }
};
