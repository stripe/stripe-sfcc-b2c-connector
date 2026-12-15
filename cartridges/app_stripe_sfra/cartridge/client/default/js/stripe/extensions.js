'use strict';

window.StripeSFCC = window.StripeSFCC || {};
var registry = window.StripeSFCC;
registry.filters = registry.filters || {};

/**
 * Registers a filter.
 * @param {string} name - Filter name
 * @param {Function} fn - fn(value, context), returns the new value
 */
registry.addFilter = function (name, fn) {
    (registry.filters[name] = registry.filters[name] || []).push(fn);
};

/**
 * Runs the registered filters; a filter that throws is skipped.
 * @param {string} name - Filter name
 * @param {*} value - Value to filter
 * @param {Object} [context] - Extra data
 * @returns {*} The filtered value
 */
function applyFilters(name, value, context) {
    return (registry.filters[name] || []).reduce(function (current, fn) {
        try {
            var result = fn(current, context || {});
            return result === undefined ? current : result;
        } catch (e) {
            console.error('StripeSFCC filter "' + name + '" failed', e); // eslint-disable-line no-console
            return current;
        }
    }, value);
}

module.exports = { applyFilters: applyFilters };
