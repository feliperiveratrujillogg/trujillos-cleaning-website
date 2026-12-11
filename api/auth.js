/* POST { password } -> { token } (30-day HMAC token). */
'use strict';
var lib = require('./_lib');

module.exports = function (req, res) {
  if (req.method !== 'POST') return lib.json(res, 405, { error: 'method' });
  if (!lib.configured()) return lib.json(res, 500, { error: 'not_configured' });
  return lib.readJson(req).then(function (body) {
    if (!lib.checkPassword(body && body.password)) return lib.json(res, 401, { error: 'bad_password' });
    var exp = Date.now() + 30 * 24 * 60 * 60 * 1000;
    return lib.json(res, 200, { token: lib.sign({ exp: exp }), exp: exp });
  }).catch(function () { return lib.json(res, 500, { error: 'server' }); });
};
