/* GET  -> { metrics }           (authorized: user token or service key)
   POST { ...fields } -> merge   (authorized: user token or service key)
   Metrics shape:
     { year, revenue, reach,
       revHomeCleaning, revUrable,
       reachOrganic, reachPaid,
       note, updatedAt } */
'use strict';
var lib = require('./_lib');

var FIELDS = ['year', 'revenue', 'reach', 'revHomeCleaning', 'revUrable', 'reachOrganic', 'reachPaid', 'note'];

module.exports = function (req, res) {
  if (!lib.configured()) return lib.json(res, 500, { error: 'not_configured' });
  if (!lib.authorized(req)) return lib.json(res, 401, { error: 'unauthorized' });

  if (req.method === 'GET') {
    return lib.getMetrics().then(function (m) {
      return lib.json(res, 200, { metrics: m || {} });
    }).catch(function () { return lib.json(res, 500, { error: 'server' }); });
  }

  if (req.method === 'POST') {
    return lib.readJson(req).then(function (body) {
      return lib.getMetrics().then(function (cur) {
        var m = cur || {};
        FIELDS.forEach(function (k) { if (body[k] !== undefined) m[k] = body[k]; });
        m.updatedAt = Date.now();
        return lib.putMetrics(m).then(function () { return lib.json(res, 200, { metrics: m }); });
      });
    }).catch(function () { return lib.json(res, 500, { error: 'server' }); });
  }

  return lib.json(res, 405, { error: 'method' });
};
