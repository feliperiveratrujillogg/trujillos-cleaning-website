/* Trujillo's tracker API (one function, routed by ?r=).
     auth       POST {password} -> {token}           30-day token
     state      GET  -> {leads, marketing}           signed in
     lead       POST {op: upsert|patch|addNote|delete, id, data}
     marketing  POST {data}
     revenue    GET  -> daily Urable totals          signed in, cached 10 min
     intake     POST website form copy               public, only creates a New lead
     ghl        POST GoHighLevel workflow webhook    public, only creates a New lead (keeps the last 10 payloads for 7 days)
   Env: CREW_TRACKER_PASSWORD (its own password, separate from /numbers), URABLE_API_KEY,
        KV_REST_API_URL / KV_REST_API_TOKEN, optional AUTH_SECRET. Never commit the password. */
'use strict';
var crypto = require('crypto');
var KV_URL = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL || '';
var KV_TOKEN = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN || '';
var PASSWORD = process.env.CREW_TRACKER_PASSWORD || '';
var URABLE = process.env.URABLE_BASE || 'https://app.urable.com/api/v1';
// Tied to the password, so changing the password signs everyone out, and /numbers tokens don't work here.
var SECRET = KV_TOKEN && PASSWORD ? crypto.createHash('sha256').update(['truj-tracker', process.env.AUTH_SECRET || '', KV_TOKEN, PASSWORD].join('|')).digest() : null;
var TZ = 'America/New_York';
var LEADS = 'truj:trk:leads', MKT = 'truj:trk:marketing', REV = 'truj:trk:revenue';
var REV_FRESH = 10 * 60000, REV_V = 3;
var STATUSES = { New: 1, Contacted: 1, Quoted: 1, Won: 1, Lost: 1 };
var FIELDS = ['name', 'status', 'phone', 'service', 'budgetLabel', 'budgetValue', 'city', 'timeline', 'source', 'email', 'address', 'scope', 'nextStep', 'dateIn', 'createdAt', 'statusAt'];
var NUMERIC = { budgetValue: 1, createdAt: 1, statusAt: 1 };

function kv(cmd) {
  return fetch(KV_URL, { method: 'POST', headers: { Authorization: 'Bearer ' + KV_TOKEN, 'Content-Type': 'application/json' }, body: JSON.stringify(cmd) })
    .then(function (r) { return r.json().then(function (j) { if (!r.ok || (j && j.error)) throw new Error('kv'); return j.result; }); });
}
function out(res, code, obj) { res.statusCode = code; res.setHeader('Content-Type', 'application/json'); res.setHeader('Cache-Control', 'no-store'); res.end(JSON.stringify(obj)); }
function body(req) {
  if (req.body && typeof req.body === 'object') return Promise.resolve(req.body);
  return new Promise(function (ok) { var d = ''; req.on('data', function (c) { d += c; if (d.length > 1e6) req.destroy(); }); req.on('end', function () { try { ok(JSON.parse(d || '{}')); } catch (e) { ok({}); } }); req.on('error', function () { ok({}); }); });
}
function clean(v, max) { return (v == null ? '' : String(v)).slice(0, max || 400); }
function digits(s) { return String(s || '').replace(/\D/g, '').slice(-10); }
function ymd(ms) { return new Date(ms).toLocaleDateString('en-CA', { timeZone: TZ }); }
function num(v) { return Number(String(v == null ? '' : v).replace(/[^\d.]/g, '')) || 0; }

/* ---- auth ---- */
function mac(s) { return crypto.createHmac('sha256', SECRET).update(s).digest('base64url'); }
function same(a, b) { a = Buffer.from(String(a)); b = Buffer.from(String(b)); return a.length === b.length && crypto.timingSafeEqual(a, b); }
function signedIn(req) {
  var t = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '').split('.');
  return t.length === 2 && same(t[1], mac(t[0])) && Number(t[0]) > Date.now();
}
async function limited(req, name, max, secs) {
  var ip = clean(req.headers['x-real-ip'] || req.headers['x-forwarded-for'] || 'unknown').split(',')[0].trim(), key = 'truj:trk:rl:' + name + ':' + ip;
  await kv(['SET', key, '0', 'EX', String(secs), 'NX']);
  return Number(await kv(['INCR', key])) > max;
}

/* ---- leads ---- */
async function getLeads() {
  var a = (await kv(['HGETALL', LEADS])) || [], o = [];
  for (var i = 0; i + 1 < a.length; i += 2) try { var l = JSON.parse(a[i + 1]); l.id = a[i]; o.push(l); } catch (e) {}
  return o;
}
async function getLead(id) { var v = await kv(['HGET', LEADS, id]); return v ? JSON.parse(v) : null; }
function putLead(id, l) { var c = Object.assign({}, l); delete c.id; return kv(['HSET', LEADS, id, JSON.stringify(c)]); }
function newId(name) { return (clean(name).toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 16) || 'lead') + '-' + crypto.randomBytes(3).toString('hex'); }
function apply(lead, d) {
  FIELDS.forEach(function (k) { if (d[k] !== undefined) lead[k] = NUMERIC[k] ? num(d[k]) : clean(d[k], k === 'scope' ? 4000 : 400); });
  if (!STATUSES[lead.status]) lead.status = 'New';
  return lead;
}
async function leadRoute(b, res) {
  var id = clean(b.id, 40).replace(/[^\w-]/g, '');
  if (b.op === 'upsert') {
    var l = apply({}, b.data || {});
    l.notes = (Array.isArray((b.data || {}).notes) ? b.data.notes : []).slice(0, 200).map(function (n) { return { t: num(n.t) || Date.now(), text: clean(n.text, 4000) }; });
    l.createdAt = l.createdAt || Date.now(); l.dateIn = l.dateIn || ymd(Date.now());
    id = id || newId(l.name); await putLead(id, l);
    return out(res, 200, { ok: true, id: id });
  }
  if (!id) return out(res, 400, { error: 'missing_id' });
  if (b.op === 'delete') { await kv(['HDEL', LEADS, id]); return out(res, 200, { ok: true }); }
  var cur = await getLead(id);
  if (!cur) return out(res, 404, { error: 'not_found' });
  if (b.op === 'addNote') {
    var text = clean(b.text, 4000).trim(); if (!text) return out(res, 400, { error: 'empty_note' });
    cur.notes = (cur.notes || []).concat([{ t: Date.now(), text: text }]);
  } else if (b.op === 'patch') apply(cur, b.data || {});
  else return out(res, 400, { error: 'bad_op' });
  await putLead(id, cur);
  return out(res, 200, { ok: true });
}
async function intake(req, b, res) {
  if (clean(b._gotcha)) return out(res, 200, { ok: true });
  var name = clean(b.name, 200).trim(), pd = digits(b.phone);
  if (!name || pd.length < 10) return out(res, 400, { error: 'missing_fields' });
  if (await limited(req, 'intake', 20, 3600)) return out(res, 429, { error: 'slow_down' });
  var service = clean(b.service, 100), now = Date.now();
  var twin = (await getLeads()).some(function (l) { return digits(l.phone) === pd && l.service === service && now - l.createdAt < 3 * 864e5; });
  if (twin) return out(res, 200, { ok: true, dedup: true });
  var page = clean(b.page, 800), q; try { q = new URL(page).searchParams; } catch (e) { q = new URLSearchParams(); }
  var us = clean(q.get('utm_source'), 60).toLowerCase(), src = 'Website';
  if (q.get('gclid') || q.get('gad_source') || /google/.test(us)) src = 'Google Ads';
  else if (q.get('fbclid') || /facebook|instagram|meta|^fb$|^ig$/.test(us)) src = 'Facebook ad';
  else if (us) src = us.charAt(0).toUpperCase() + us.slice(1);
  await putLead(newId(name), apply({ notes: [] }, { name: name, status: 'New', phone: pd.replace(/(\d{3})(\d{3})(\d{4})/, '$1-$2-$3'), service: service, address: b.address, scope: b.scope, source: src, dateIn: ymd(now), createdAt: now }));
  return out(res, 200, { ok: true });
}

/* ---- GoHighLevel form leads (workflow "Webhook" action posts the contact + form answers here) ---- */
var GHL_SERVICES = [[/window/i, 'Window Cleaning'], [/pressure|house wash|soft wash|driveway/i, 'Pressure Washing'], [/housekeep|home clean|house clean|interior home|bathroom|bedroom/i, 'Interior Home Cleaning'], [/detail|vehicle/i, 'Car Detailing']];
var GHL_SKIP = /^(contact_id|id|location|workflow|triggerdata|contact|attributionsource|lastattributionsource|customdata|user|tags|date_created|timezone|ip|terms and conditions|sms service consent|full_name|first_name|last_name|name|email|phone|address1|city|state|postal_code|country|contact_source|contact_type|company_name|full_address)$/i;
function flat(o, out, depth) {
  out = out || {}; if (!o || typeof o !== 'object' || depth > 2) return out;
  Object.keys(o).forEach(function (k) {
    if (!depth && /^(location|workflow|user|company)$/i.test(k)) return;   // the business's own details, not the customer's
    var v = o[k], list = v && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).length && Object.keys(v).every(function (x) { return /^\d+$/.test(x); });
    if (list) v = Object.keys(v).map(function (x) { return v[x]; });   // GHL sends multi-choice answers as {"0": .., "1": ..}
    if (v && typeof v === 'object' && !Array.isArray(v)) flat(v, out, (depth || 0) + 1); else if (out[k] === undefined) out[k] = Array.isArray(v) ? v.join(', ') : v;
  });
  return out;
}
async function ghl(req, b, res) {
  try { await kv(['LPUSH', 'truj:trk:ghlraw', JSON.stringify({ at: Date.now(), b: b })]); await kv(['LTRIM', 'truj:trk:ghlraw', '0', '9']); await kv(['EXPIRE', 'truj:trk:ghlraw', String(7 * 86400)]); } catch (e) {}
  if (await limited(req, 'ghl', 60, 3600)) return out(res, 429, { error: 'slow_down' });
  var f = flat(b), name = clean(f.full_name || [f.first_name, f.last_name].filter(Boolean).join(' ') || f.name, 200).trim(), pd = digits(f.phone);
  if (!name || pd.length < 10) return out(res, 400, { error: 'missing_fields' });
  if (/^(felipe|abraham)( test| rivera)?$/i.test(name)) return out(res, 200, { ok: true, skipped: 'test' });
  // GHL sends every custom field in the account, mostly empty, so only answered questions count; then the form the contact came from.
  var answered = Object.keys(f).filter(function (k) { return /\s|\?/.test(k) && f[k] != null && String(f[k]).trim() !== ''; });
  var hint = clean(f.form_name || f.formName || f.service, 200) || [answered.join(' | '), clean(f.contact_source, 200)].join(' | '), service = 'Other';
  for (var i = 0; i < GHL_SERVICES.length; i++) if (GHL_SERVICES[i][0].test(hint)) { service = GHL_SERVICES[i][1]; break; }
  var answers = Object.keys(f).filter(function (k) { return !GHL_SKIP.test(k) && /\s|\?/.test(k) && f[k] != null && String(f[k]).trim() && !/^(none|n\/a|no)$/i.test(String(f[k]).trim()); })
    .map(function (k) { return k.replace(/\?$/, '') + ': ' + clean(f[k], 600); });
  var now = Date.now();
  var twin = (await getLeads()).some(function (l) { return digits(l.phone) === pd && (l.service === service || service === 'Other') && now - l.createdAt < 3 * 864e5; });
  if (twin) return out(res, 200, { ok: true, dedup: true });
  await putLead(newId(name), apply({ notes: [{ t: now, text: 'Came in through the GoHighLevel website form.' }] }, { name: name, status: 'New', phone: pd.replace(/(\d{3})(\d{3})(\d{4})/, '$1-$2-$3'), service: service,
    address: [f.address1, f.city, f.state].filter(Boolean).join(', '), city: f.city, email: f.email, scope: answers.join('\n'), source: 'Website', dateIn: ymd(now), createdAt: now }));
  return out(res, 200, { ok: true });
}

/* ---- marketing ---- */
async function marketing(b, res) {
  var cur = JSON.parse((await kv(['GET', MKT])) || '{}'), d = b.data || {};
  ['period', 'metaStatus', 'googStatus'].forEach(function (k) { if (d[k] !== undefined) cur[k] = clean(d[k], 120); });
  ['metaBudget', 'metaSpend', 'metaLeads', 'metaSpendAll', 'googBudget', 'googSpend', 'googClicks', 'googLeads', 'googSpendAll'].forEach(function (k) { if (d[k] !== undefined && d[k] !== null) cur[k] = num(d[k]); });
  cur.updatedAt = Date.now(); await kv(['SET', MKT, JSON.stringify(cur)]);
  return out(res, 200, { ok: true, marketing: cur });
}

/* ---- revenue, straight from Urable (amounts there are in cents) ---- */
async function urablePages(query, stop, kind, key) {
  var all = [], after = '';
  for (var n = 0; n < 80; n++) {
    var r = await fetch(URABLE + '/' + (kind || 'jobs') + '?limit=100&' + query + (after ? '&startAfter=' + encodeURIComponent(after) : ''), { headers: { Authorization: 'Bearer ' + (key || process.env.URABLE_API_KEY) } });
    var j = await r.json(); if (!r.ok || !j.success) throw new Error('urable ' + r.status);
    var d = j.data || []; all = all.concat(d);
    if (d.length < 100 || (stop && stop(d[d.length - 1]))) return all;
    after = d[d.length - 1].id;
  }
  return all;
}
async function buildRevenue() {
  var now = Date.now(), r = await Promise.all([
    urablePages('status=completed'), urablePages('status=archived'),
    urablePages('orderBy=start&status=scheduled', function (j) { return j.start < now - 2 * 864e5; }), urablePages('status=in%20progress')]);
  var done = {}, ahead = {}, skipped = 0, seen = {};
  function add(map, t, job) {
    var k = ymd(t), i = job.invoice || {}, x = map[k] || (map[k] = [0, 0, 0, 0]);   // price, paid, jobs, tips
    x[0] += Math.round(Number(i.total) || 0); x[1] += Math.round(Number(i.amountPaid) || 0); x[2]++;
    // Urable's API has no tip field; anything paid over the job price is the tip (adds up to the Tip line in its report).
    if (map === done) x[3] += Math.max(0, Math.round((Number(i.amountPaid) || 0) - (Number(i.total) || 0)));
  }
  // Archived jobs only count if they were actually finished first.
  r[0].concat(r[1].filter(function (j) { return j.completedAt; })).forEach(function (j) {
    if (seen[j.id]) return; seen[j.id] = 1;
    var t = Number(j.completedAt) || Number(j.start);   // same date Urable's own report uses
    if (!t) { skipped++; return; } add(done, t, j);
  });
  r[2].concat(r[3]).forEach(function (j) { if (!seen[j.id] && j.start) { seen[j.id] = 1; if (ymd(j.start) >= ymd(now)) add(ahead, j.start, j); } });
  var matched = null;
  try { matched = await matchLeads(r[0].concat(r[1].filter(function (j) { return j.completedAt; }), r[2], r[3])); } catch (e) { /* revenue still works without it */ }
  return { done: done, ahead: ahead, v: REV_V, skipped: skipped, matched: matched, at: now };
}
/* A lead whose phone has a Urable job on or after the day they reached out is marked Won, once.
   If someone changes the status afterwards, it stays the way they left it. */
async function matchLeads(jobs) {
  var leads = (await getLeads()).filter(function (l) { return !l.urableJob && l.status !== 'Won' && digits(l.phone).length === 10; });
  if (!leads.length) return { won: 0 };
  var people = await urablePages('', null, 'customers', process.env.URABLE_BOOKING_KEY), phone = {}, byPhone = {}, n = 0, linked = 0;
  people.forEach(function (c) { phone[c.id] = (c.phoneNumbers || []).map(function (p) { return digits(p && (p.value || p)); }); });
  jobs.forEach(function (j) {
    var ref = String((j.customerRef && j.customerRef.id) || j.customerRef || j.customerId || '').split('/').pop();
    if (phone[ref] && phone[ref].length) linked++;
    if (j.start) (phone[ref] || []).forEach(function (p) { if (p.length === 10) (byPhone[p] = byPhone[p] || []).push(j); });
  });
  for (var i = 0; i < leads.length; i++) {
    var l = leads[i], from = l.createdAt - 864e5;
    var j = (byPhone[digits(l.phone)] || []).filter(function (x) { return x.start >= from; }).sort(function (a, b) { return a.start - b.start; })[0];
    if (!j) continue;
    var fresh = await getLead(l.id); if (!fresh || fresh.urableJob || fresh.status === 'Won') continue;
    var price = Math.round(((j.invoice || {}).total || 0) / 100);
    fresh.urableJob = String(j.id); fresh.status = 'Won'; fresh.statusAt = Date.now();
    if (price) { fresh.budgetValue = price; fresh.budgetLabel = '$' + price.toLocaleString('en-US'); }
    fresh.notes = (fresh.notes || []).concat([{ t: Date.now(), text: 'Matched to a Urable job on ' + new Date(j.start).toLocaleDateString('en-US', { timeZone: TZ, month: 'short', day: 'numeric', year: 'numeric' }) + '.' }]);
    await putLead(l.id, fresh); n++;
  }
  var known = {}; Object.keys(phone).forEach(function (k) { phone[k].forEach(function (p) { known[p] = 1; }); });
  // Counts only, to see how well leads line up with Urable customers.
  return { won: n, checked: leads.length, customers: people.length, customersWithPhone: Object.keys(phone).filter(function (k) { return phone[k].some(function (p) { return p.length === 10; }); }).length,
    jobs: jobs.length, jobsLinked: linked, leadsInUrable: leads.filter(function (l) { return known[digits(l.phone)]; }).length, leadsWithAnyJob: leads.filter(function (l) { return byPhone[digits(l.phone)]; }).length };
}
async function revenue(req, res) {
  if (!process.env.URABLE_API_KEY) return out(res, 503, { error: 'no_urable_key' });
  var c = null; try { c = JSON.parse((await kv(['GET', REV])) || 'null'); } catch (e) {}
  if (c && c.v === REV_V && Date.now() - c.at < REV_FRESH) return out(res, 200, c);
  try { var f = await buildRevenue(); await kv(['SET', REV, JSON.stringify(f)]); return out(res, 200, f); }
  catch (e) { if (c) { c.stale = true; return out(res, 200, c); } return out(res, 502, { error: 'urable_unavailable' }); }
}

module.exports = async function (req, res) {
  var r = new URL(req.url, 'http://x').searchParams.get('r') || '', get = r === 'state' || r === 'revenue' || r === 'ghlraw';
  if (!KV_URL || !SECRET) return out(res, 503, { error: 'not_configured' });
  if (req.method !== (get ? 'GET' : 'POST')) return out(res, 405, { error: 'method' });
  try {
    var b = get ? {} : await body(req);
    if (r === 'intake') return await intake(req, b, res);
    if (r === 'ghl') return await ghl(req, b, res);
    if (r === 'auth') {
      if (await limited(req, 'auth', 10, 900)) return out(res, 429, { error: 'too_many_tries' });
      if (!same(clean(b.password), PASSWORD)) return out(res, 401, { error: 'bad_password' });
      var exp = String(Date.now() + 30 * 864e5); return out(res, 200, { token: exp + '.' + mac(exp) });
    }
    if (!signedIn(req)) return out(res, 401, { error: 'unauthorized' });
    if (r === 'state') return out(res, 200, { leads: await getLeads(), marketing: JSON.parse((await kv(['GET', MKT])) || 'null') });
    if (r === 'revenue') return await revenue(req, res);
    if (r === 'ghlraw') return out(res, 200, { items: ((await kv(['LRANGE', 'truj:trk:ghlraw', '0', '9'])) || []).map(function (x) { try { return JSON.parse(x); } catch (e) { return null; } }) });
    if (r === 'lead') return await leadRoute(b, res);
    if (r === 'marketing') return await marketing(b, res);
    return out(res, 404, { error: 'not_found' });
  } catch (e) { return out(res, 500, { error: 'server' }); }
};
