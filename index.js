'use strict';

const native = require('./memex.' + process.platform + '-' + process.arch + '.node');

/**
 * Open a space.
 *
 *   open()                 -> in-process heap pool
 *   open(number)           -> in-process heap pool, chunk size = number
 *   open(path, size)       -> file-backed shared memory (created when new)
 *   open(path)             -> open an existing shared memory file
 *
 * @param {string|number} [path]
 * @param {number} [size]
 */
function open(path, size) {
  if (typeof path === 'number') {
    size = path;
    path = undefined;
  }
  return native.open(path === undefined ? undefined : String(path), size);
}

module.exports = { open };
module.exports.default = module.exports;
