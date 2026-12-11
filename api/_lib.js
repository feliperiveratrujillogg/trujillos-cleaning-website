/* Shared helpers for the Trujillo's numbers dashboard API (CommonJS, no npm deps).
   Storage: Upstash Redis via the Vercel KV REST API.
   Auth: HMAC-signed bearer tokens derived from a shared password. */
'use strict';
var crypto = require('crypto');

// Accept either the Vercel KV names or the Upstash integration names.
var KV_URL = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL || process.env.REDIS_REST_API_URL || '';
var KV_TOKEN = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN || process.env.REDIS_REST_API_TOKEN || '';
var PASSWORD = process.env.DASH_PASSWORD || process.env.TRACKER_PASSWORD || '';
var SECRET = process.env.AUTH_SECRET || '';
var SERVICE_KEY = process.env.SERVICE_KEY || '';

var METRICS_KEY = 'truj:metrics';  // Redis string: JSON object

function configured() { return !!(KV_URL && KV_TOKEN && PASSWORD && SECRET); }

/* ---- Upstash REST ---- */
function kv(command) {
  return fetch(KV_URL, {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + KV_TOKEN, 'Content-Type': 'application/json' },
    body: JSON.stringify(command)
  }).then(function (r) {
    return r.json().then(function (j) {
      if (!r.ok || (j && j.error)) throw new Error('KV error: ' + (j && j.error ? j.error : r.status));
      return j.result;
    });
  });
}

/* ---- base64url ---- */
function b64url(buf) {
  return Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function fromB64url(s) {
  s = String(s).replace(/-/g, '+').replace(/_/g, '/');
  while (s.length % 4) s += '=';
  return Buffer.from(s, 'base64');
}

/* ---- tokens ---- */
function sign(payloadObj) {
  var data = b64url(JSON.stringify(payloadObj));
  var sig = b64url(crypto.createHmac('sha256', SECRET).update(data).digest());
  return data + '.' + sig;
}
function verifyToken(token) {
  if (!token || typeof token !== 'string' || token.indexOf('.') < 0) return null;
  var parts = token.split('.');
  var data = parts[0], sig = parts[1];
  var expect = b64url(crypto.createHmac('sha256', SECRET).update(data).digest());
  var a = Buffer.from(sig || ''), b = Buffer.from(expect);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  var payload;
  try { payload = JSON.parse(fromB64url(data).toString('utf8')); } catch (e) { return null; }
  if (!payload || !payload.exp || Date.now() > payload.exp) return null;
  return payload;
}

/* ---- auth checks ---- */
function checkPassword(pw) {
  if (!pw || !PASSWORD) return false;
  var a = Buffer.from(String(pw)), b = Buffer.from(PASSWORD);
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}
function bearer(req) {
  var h = req.headers['authorization'] || req.headers['Authorization'] || '';
  var m = /^Bearer\s+(.+)$/i.exec(h);
  return m ? m[1].trim() : '';
}
function authorized(req) {
  var sk = req.headers['x-service-key'] || '';
  if (SERVICE_KEY && sk && sk === SERVICE_KEY) return true;
  return !!verifyToken(bearer(req));
}

/* ---- request body ---- */
function readJson(req) {
  return new Promise(function (resolve) {
    if (req.body && typeof req.body === 'object') return resolve(req.body);
    var raw = '';
    req.on('data', function (c) { raw += c; if (raw.length > 1e6) req.destroy(); });
    req.on('end', function () { try { resolve(raw ? JSON.parse(raw) : {}); } catch (e) { resolve({}); } });
    req.on('error', function () { resolve({}); });
  });
}

/* ---- data access ---- */
function getMetrics() {
  return kv(['GET', METRICS_KEY]).then(function (v) {
    if (!v) return null;
    try { return JSON.parse(v); } catch (e) { return null; }
  });
}
function putMetrics(obj) { return kv(['SET', METRICS_KEY, JSON.stringify(obj)]); }

/* ---- response helpers ---- */
function json(res, code, obj) {
  res.statusCode = code;
  res.setHeader('Content-Type', 'application/json');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(obj));
}

module.exports = {
  configured: configured, PASSWORD: PASSWORD,
  sign: sign, verifyToken: verifyToken, checkPassword: checkPassword, bearer: bearer, authorized: authorized,
  readJson: readJson, json: json,
  getMetrics: getMetrics, putMetrics: putMetrics
};
