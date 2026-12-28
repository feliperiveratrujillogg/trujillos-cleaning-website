// redeploy: keys set Dec 23
/* Auto texter for Trujillo's Cleaning website leads.
   GHL workflow "Website Form Leads | Lead Replied" posts here (Webhook action) when a
   website lead texts back. We read the conversation, let Claude write the next text the
   way Abraham texts, offer real open times from /api/slots, and book into Urable when
   the customer says yes. Anything it can't handle gets tagged "needs abraham".

   Abraham approves every time before a customer sees it: the bot texts him a short job
   rundown from the business number, he replies YES (or a different time), and only then
   the customer gets the time. His replies come in through the GHL workflow
   "Team Approvals | Abraham Replied" (contact tagged "team approver") to this same URL.

   POST /api/ghl-reply   body: GHL webhook payload (contact_id / contactId, message)
   Env: GHL_TOKEN (Private Integration), ANTHROPIC_API_KEY, URABLE_BOOKING_KEY,
        KV_REST_API_URL / KV_REST_API_TOKEN (already set), optional AI_MODEL, AI_PAUSED=1 */
'use strict';

var GHL = 'https://services.leadconnectorhq.com';
var LOCATION_ID = 'x1gFQ8R713qcjYGcMg7U';
var TZ = 'America/New_York';
var MODEL = process.env.AI_MODEL || 'claude-sonnet-5-5';
var APPROVER_PHONE = process.env.APPROVER_PHONE || '+19126593049';   // Abraham
var HOLD_HOURS = 6;

/* ---------- small helpers ---------- */
function ghl(path, opts, version) {
  opts = opts || {};
  return fetch(GHL + path, {
    method: opts.method || 'GET',
    headers: {
      Authorization: 'Bearer ' + process.env.GHL_TOKEN,
      Version: version || '2021-07-28',
      Accept: 'application/json',
      'Content-Type': 'application/json'
    },
    body: opts.body ? JSON.stringify(opts.body) : undefined
  }).then(function (r) { return r.json().catch(function () { return {}; }).then(function (j) { if (!r.ok) j.__status = r.status; return j; }); });
}
var KV_URL = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL || '';
var KV_TOKEN = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN || '';
function kv(cmd) {
  if (!KV_URL || !KV_TOKEN) return Promise.resolve(null);
  return fetch(KV_URL, { method: 'POST', headers: { Authorization: 'Bearer ' + KV_TOKEN, 'Content-Type': 'application/json' }, body: JSON.stringify(cmd) })
    .then(function (r) { return r.json(); }).then(function (j) { return j && j.result; }).catch(function () { return null; });
}
function readBody(req) {
  if (req.body && typeof req.body === 'object') return Promise.resolve(req.body);
  return new Promise(function (ok) {
    var d = ''; req.on('data', function (c) { d += c; }); req.on('end', function () { try { ok(JSON.parse(d || '{}')); } catch (e) { ok({}); } });
  });
}
function sleep(ms) { return new Promise(function (ok) { setTimeout(ok, ms); }); }
function nowLocal() {
  return new Intl.DateTimeFormat('en-US', { timeZone: TZ, weekday: 'long', year: 'numeric', month: 'long', day: 'numeric', hour: 'numeric', minute: '2-digit' }).format(new Date());
}

/* ---------- GHL data ---------- */
function getContact(id) { return ghl('/contacts/' + id).then(function (j) { return j.contact || null; }); }
function getNotes(id) {   // newest first
  return ghl('/contacts/' + id + '/notes').then(function (j) {
    return (j.notes || []).slice().sort(function (a, b) { return new Date(b.dateAdded || 0) - new Date(a.dateAdded || 0); }).map(function (n) { return n.body || ''; });
  }).catch(function () { return []; });
}
function getMessages(contactId) {
  return ghl('/conversations/search?locationId=' + LOCATION_ID + '&contactId=' + contactId, {}, '2021-04-15').then(function (j) {
    var c = (j.conversations || [])[0];
    if (!c) return [];
    return ghl('/conversations/' + c.id + '/messages?limit=40', {}, '2021-04-15').then(function (m) {
      var list = (m.messages && (m.messages.messages || m.messages)) || [];
      return list.filter(function (x) { return x && x.body && /SMS/i.test(String(x.messageType || x.type || 'SMS')); })
        .sort(function (a, b) { return new Date(a.dateAdded) - new Date(b.dateAdded); });
    });
  });
}
function sendSms(contactId, text) {
  return ghl('/conversations/messages', { method: 'POST', body: { type: 'SMS', contactId: contactId, message: text } }, '2021-04-15');
}
function addTags(contactId, tags) {
  return ghl('/contacts/' + contactId + '/tags', { method: 'POST', body: { tags: tags } });
}
function addNote(contactId, body) {
  return ghl('/contacts/' + contactId + '/notes', { method: 'POST', body: { body: body } });
}

/* ---------- Abraham approvals ---------- */
function approverContactId() {
  return kv(['GET', 'truj:approver:cid']).then(function (cid) {
    if (cid) return cid;
    return ghl('/contacts/upsert', { method: 'POST', body: { locationId: LOCATION_ID, phone: APPROVER_PHONE, firstName: 'Abraham', lastName: '(team approvals)', tags: ['team approver'] } })
      .then(function (j) { var id = j.contact && j.contact.id; if (id) kv(['SET', 'truj:approver:cid', id]); return id; });
  });
}
function fmtPhone(p) { var d = String(p || '').replace(/\D/g, '').slice(-10); return d.length === 10 ? '(' + d.slice(0, 3) + ') ' + d.slice(3, 6) + '-' + d.slice(6) : p; }
function askAbraham(ctx, input) {
  var start = Date.parse(input.start_iso);
  if (!start) return Promise.resolve({ ok: false, error: 'bad start_iso, use a start value from get_open_times' });
  var dur = input.duration_min || ctx.lastDuration || 120;
  return kv(['INCR', 'truj:approval:seq']).then(function (n) {
    var code = String(((+n || 1) - 1) % 99 + 1);
    var p = {
      code: code, contactId: ctx.contactId, name: [ctx.firstName, ctx.lastName].join(' ').trim() || 'Customer', phone: ctx.phone,
      start: start, end: start + dur * 60000, durationMin: dur, label: input.label || '', address: input.address || ctx.address || '',
      job: input.job_summary || ctx.service, total: input.total || null, notes: input.notes || '', created: Date.now()
    };
    var hrs = Math.round(dur / 30) / 2;
    var msg = 'Job check #' + code + '\n' + p.name + ' ' + fmtPhone(p.phone) + '\n' + p.job + '\n' + p.address +
      '\n' + p.label + ' (about ' + hrs + ' hrs)' + (p.total ? '\nQuote $' + p.total : '') + (p.notes ? '\nNote: ' + p.notes : '') +
      '\n\nReply YES to send them this time, or text a different time (like "' + code + ' thursday 3pm"). Reply NO to have me find another.';
    var exp = Date.now() + HOLD_HOURS * 3600000;
    return Promise.all([
      kv(['SET', 'truj:approval:' + code, JSON.stringify(p), 'EX', String(HOLD_HOURS * 3600)]),
      kv(['SET', 'truj:approval:last', code, 'EX', String(HOLD_HOURS * 3600)]),
      kv(['SET', 'truj:ai:waiting:' + ctx.contactId, JSON.stringify({ code: code, label: p.label }), 'EX', String(HOLD_HOURS * 3600)]),
      kv(['HSET', 'truj:holds', code, JSON.stringify({ start: p.start, end: p.end, addr: p.address, contactId: ctx.contactId, exp: exp })]),
      approverContactId().then(function (aid) { return aid ? sendSms(aid, msg) : { __status: 'no approver' }; })
    ]).then(function (r) {
      ctx.askedAbraham = true;
      return r[4] && r[4].__status ? { ok: false, error: 'could not text Abraham' } : { ok: true, note: 'Sent to Abraham. Do NOT give the customer this time yet.' };
    });
  });
}
function askQuestion(ctx, input) {
  var q = String(input.question || '').trim();
  if (!q) return Promise.resolve({ ok: false, error: 'empty question' });
  return kv(['INCR', 'truj:approval:seq']).then(function (n) {
    var code = String(((+n || 1) - 1) % 99 + 1);
    var name = [ctx.firstName, ctx.lastName].join(' ').trim() || 'Customer';
    var p = { type: 'q', code: code, contactId: ctx.contactId, name: name, phone: ctx.phone, question: q, created: Date.now() };
    var msg = 'Question #' + code + ' from ' + name + ' ' + fmtPhone(ctx.phone) + ' (' + (ctx.service || 'website lead') + ')\n' + q +
      '\n\nJust text back the answer and I\'ll reply to them.';
    return Promise.all([
      kv(['SET', 'truj:approval:' + code, JSON.stringify(p), 'EX', String(HOLD_HOURS * 3600)]),
      kv(['SET', 'truj:approval:last', code, 'EX', String(HOLD_HOURS * 3600)]),
      approverContactId().then(function (aid) { return aid ? sendSms(aid, msg) : { __status: 'no approver' }; })
    ]).then(function (r) {
      ctx.askedAbraham = true;
      return r[2] && r[2].__status ? { ok: false, error: 'could not text Abraham' } : { ok: true, note: 'Sent to Abraham. Wait for his answer, do not guess.' };
    });
  });
}
function priceOf(x) {   // Urable stores cents; some services have several labeled prices
  var ps = Array.isArray(x.prices) ? x.prices.filter(function (p) { return p && p.value != null; }) : [];
  if (ps.length > 1) return ps.map(function (p) { return (p.label ? p.label + ' ' : '') + '$' + (p.value / 100); }).join(', ');
  var v = ps.length ? ps[0].value : x.priceValue;
  return v == null ? '' : '$' + (v / 100);
}
function getCatalog() {   // Urable products/services with prices, cached 30 min
  return kv(['GET', 'truj:catalog']).then(function (c) {
    if (c) return c;
    if (!process.env.URABLE_BOOKING_KEY) return '';
    return urable('/products?limit=100').then(function (j) {
      var list = ((j && j.data) || []).filter(function (x) { return x && x.name && !x.archived && x.active !== false; });
      var txt = list.map(function (x) {
        var pr = priceOf(x);
        return '- ' + x.name + (x.categoryName ? ' [' + x.categoryName + ']' : '') + (pr ? ': ' + pr + (x.variablePricing ? ' (varies)' : '') : '') + (x.description ? ' (' + String(x.description).replace(/\s+/g, ' ').slice(0, 120) + ')' : '');
      }).join('\n');
      if (txt) kv(['SET', 'truj:catalog', txt, 'EX', '1800']);
      return txt;
    }).catch(function () { return ''; });
  });
}

function clearApproval(code, contactId) {
  return Promise.all([kv(['DEL', 'truj:approval:' + code]), kv(['HDEL', 'truj:holds', code]), contactId ? kv(['DEL', 'truj:ai:waiting:' + contactId]) : null]);
}

/* ---------- Urable booking ---------- */
function urable(path, opts) {
  opts = opts || {};
  return fetch('https://app.urable.com/api/v1' + path, {
    method: opts.method || 'GET',
    headers: { Authorization: 'Bearer ' + process.env.URABLE_BOOKING_KEY, 'Content-Type': 'application/json' },
    body: opts.body ? JSON.stringify(opts.body) : undefined
  }).then(function (r) { return r.json(); });
}
function listProducts() {
  return urable('/products?limit=100&type=service').then(function (j) { return (j && j.data) || []; });
}
function pickProducts(products, services) {
  var want = services.map(function (s) { return String(s).toLowerCase(); });
  var picked = [];
  function find(re) { return products.find(function (p) { return re.test(String(p.name || '').toLowerCase()); }); }
  var main = want.some(function (w) { return /maint/.test(w); }) ? find(/maint/) : find(/deep/);
  if (!main) main = find(/detail/);
  if (main) picked.push(main);
  [['seat', /seat/], ['carpet', /carpet/], ['headliner', /headliner/], ['headlight', /headlight/], ['pet', /pet/]].forEach(function (pair) {
    if (want.some(function (w) { return w.indexOf(pair[0]) >= 0; })) { var p = find(pair[1]); if (p && picked.indexOf(p) < 0) picked.push(p); }
  });
  return picked;
}
function parseAddress(s) {
  var parts = String(s || '').split(',').map(function (x) { return x.trim(); }).filter(Boolean);
  var zip = (String(s).match(/\b\d{5}\b/) || [])[0] || '';
  return { line1: parts[0] || '', city: parts[1] || 'Savannah', state: 'GA', postalCode: zip, country: 'US' };
}
function bookInUrable(ctx, args) {
  if (!process.env.URABLE_BOOKING_KEY) return Promise.resolve({ ok: false, error: 'booking key not set' });
  var start = Date.parse(args.start_iso);
  if (!start) return Promise.resolve({ ok: false, error: 'bad start time' });
  var end = start + (args.duration_min || 120) * 60000;
  var addr = args.address || ctx.address;
  var location = { label: 'Service address', value: { address: parseAddress(addr) } };
  return listProducts().then(function (products) {
    var lines = pickProducts(products, args.services || []);
    if (!lines.length) return { ok: false, error: 'could not match services in Urable' };
    return urable('/customers', { method: 'POST', body: {
      firstName: ctx.firstName || 'Customer', lastName: ctx.lastName || '',
      phoneNumbers: ctx.phone ? [{ label: 'Mobile', value: ctx.phone }] : [],
      locations: [location], tags: ['Website', 'Booked by text']
    } }).then(function (c) {
      var customerId = c && c.data && (c.data.id || c.data);
      if (!customerId) return { ok: false, error: 'customer not created' };
      return urable('/items', { method: 'POST', body: { customerId: customerId, name: args.vehicle || ctx.vehicle || 'Vehicle', type: 'automotive' } }).then(function (it) {
        var itemId = it && it.data && (it.data.id || it.data);
        if (!itemId) return { ok: false, error: 'vehicle not created' };
        return urable('/jobs', { method: 'POST', body: {
          customerId: customerId, industry: 'vehicleCare', itemIds: [itemId], type: 'field', status: 'scheduled',
          location: location, start: start, end: end,
          lineItems: lines.map(function (p) { return { productServiceId: p.id, quantity: 1 }; }),
          autoTax: true
        } }).then(function (job) {
          if (!job || job.success === false) return { ok: false, error: (job && job.error) || 'job not created' };
          return { ok: true, jobId: job.data && (job.data.id || job.data), services: lines.map(function (p) { return p.name; }) };
        });
      });
    });
  }).catch(function (e) { return { ok: false, error: String(e && e.message || e) }; });
}

/* ---------- the brain ---------- */
var SYSTEM = [
  "You text customers for Trujillo's Cleaning, a mobile detailing, pressure washing and window cleaning company in Savannah, GA, from the business number (912) 483-0634.",
  "The customer filled out the website form and already got this first text: \"Hi <name>, this is Abraham with Trujillo's Cleaning. I received your form for ...\". Keep texting the same way Abraham does.",
  "",
  "HOW ABRAHAM TEXTS (copy this style exactly):",
  "- Short, friendly, normal capitalization. Sometimes an exclamation point. Never an em dash. No emojis unless the customer uses them.",
  "- Put separate thoughts on separate lines with a blank line between. Each block goes out as its own text bubble, so keep each one short (1 or 2 sentences).",
  "- Don't end a text with a period. Question marks and exclamation points are fine.",
  "- The vehicle, add-ons and address from the website form are below. Use them, don't ask for them again. Only confirm if something is missing.",
  "- Examples of his real texts:",
  "  \"The detail for your vehicle starts at $180\\n\\nLet me know if you have any questions and can you send me the address?\"",
  "  \"Great, and just to confirm, would you like any seat, carpet or headliner shampooing?\"",
  "  \"Your total will be $339! And yes cash is okay with us\"",
  "  \"No problem! I'll let you know our ETA and when we're on the way!\"",
  "- Never sound like a bot. No \"Thanks for reaching out\", no \"How can I assist you\", no sign-offs.",
  "",
  "PRICES (car detailing, interior + exterior, we come to them):",
  "- The detail (interior + exterior) is $160 for cars/sedans, $180 for SUVs and minivans, $195 for trucks. If you don't know the vehicle, ask what they drive.",
  "- Add-ons (seat, carpet, headliner shampoo, headlight restoration, pet hair, etc): ONLY use the prices in the CURRENT PRICE LIST FROM URABLE below. Ignore the Urable Deep Clean price, the detail price is the one above.",
  "- Pet hair removal and every other add-on: use the CURRENT PRICE LIST FROM URABLE below (it is the source of truth). Pet hair removal is the Urable price as a starting price, it can go up if there's a lot of hair.",
  "- A $0 price in the Urable list means it's a custom quote: never quote $0 or free, use ask_abraham_question instead.",
  "- Add the totals correctly when they pick add-ons. Cash, card and Zelle are fine.",
  "- NEW YEAR SPECIAL: $31 off the first detail for first-time customers, through January 31, 2027 (detailing only, not add-ons or other services). If the form notes say they claimed it, or they mention the special, take $31 off the detail in the total (example: $160 car detail becomes $129). After January 31 it's over. There is no Christmas special anymore.",
  "- Pressure washing, house washing, windows and house cleaning: don't make up prices. Ask for a couple of photos or rough size, then use hand_off so Abraham sends the quote.",
  "",
  "SCHEDULING:",
  "- Only offer times that get_open_times returns. Never make up a time. Offer 2 or 3 options at most.",
  "- If they ask for a day (\"saturday\", \"next monday\", \"the 8th\"), call get_open_times with that date. If nothing that day, offer the closest ones.",
  "- We need room for a truck and trailer at the address. If it sounds like a tight downtown street or apartment, ask if there's space.",
  "- House cleaning is a separate crew: don't offer times for it, use hand_off.",
  "- Before booking you need: the service address, the vehicle, the add-ons, and a clear yes to one specific time.",
  "- When they say yes to the approved time, call book_job with that exact start, then text a short confirmation with the day, time and total, like Abraham would.",
  "- If book_job fails, tell them you're locking it in and Abraham will confirm shortly, and call hand_off.",
  "",
  "WHEN YOU DON'T KNOW SOMETHING (a price that isn't on the list, a discount for multiple cars, whether we do a certain service, anything about the business you're not sure of):",
  "- NEVER guess and NEVER tell the customer you're checking with someone. Never mention a brother, a boss, a manager, the team or Abraham.",
  "- Call ask_abraham_question with a short clear question (include the details he needs, like how many cars and what kinds). Abraham answers by text and you'll get his answer.",
  "- In the same reply, answer whatever parts you DO know. If there's nothing else to say, return an empty message. Don't send \"let me check\" type texts for questions.",
  "",
  "HAND OFF (call hand_off and return an EMPTY message, Abraham will text them himself) only when:",
  "- they're upset, complaining, asking for a refund or about damage",
  "- they want a commercial job or a big fleet",
  "",
  "HONESTY: Never claim to be human if they sincerely ask whether they're texting a bot or AI. Say you're Trujillo's scheduling assistant and Abraham can jump in anytime, then hand_off if they want a person.",
  "If they say stop, unsubscribe, wrong number or not interested, reply with nothing (return an empty message) and call hand_off with the reason.",
  "",
  "OUTPUT: After using tools, your final answer is ONLY the text message to send, nothing else. Keep it under 320 characters unless you're listing prices."
].join('\n');

var TOOLS = [
  { name: 'get_open_times', description: 'Real open start times from our schedule (drive time and lunch included). Use before offering any time.',
    input_schema: { type: 'object', properties: {
      date: { type: 'string', description: 'YYYY-MM-DD if the customer asked for a specific day. Omit for the next openings.' },
      address: { type: 'string', description: 'Service address if different from the one on file.' },
      service: { type: 'string', description: 'Car Detailing, Pressure Washing or Window Cleaning' },
      addons: { type: 'string', description: 'Comma list of add-ons, e.g. Seat Shampooing, Carpet Shampooing' },
      pet_hair: { type: 'boolean' }
    } } },
  { name: 'book_job', description: 'Book the job into our schedule once the customer clearly said yes to one exact time from get_open_times.',
    input_schema: { type: 'object', required: ['start_iso', 'services'], properties: {
      start_iso: { type: 'string', description: 'The exact start value returned by get_open_times' },
      duration_min: { type: 'integer' },
      address: { type: 'string' }, vehicle: { type: 'string' },
      services: { type: 'array', items: { type: 'string' }, description: 'e.g. ["Deep Clean", "Seat Shampoo"] or ["Maintenance"]' },
      total: { type: 'number' }, notes: { type: 'string' }
    } } },
  { name: 'ask_abraham', description: 'Text Abraham a short job rundown so he can OK the time before the customer hears it. Required before offering ANY time.',
    input_schema: { type: 'object', required: ['start_iso', 'label', 'job_summary'], properties: {
      start_iso: { type: 'string', description: 'Start value from get_open_times' },
      label: { type: 'string', description: 'Readable time from get_open_times, e.g. "Tuesday, Dec 29 at 4:30pm"' },
      duration_min: { type: 'integer' },
      job_summary: { type: 'string', description: 'e.g. "Deep clean detail, 2022 Tahoe + seat and carpet shampoo"' },
      address: { type: 'string' }, total: { type: 'number', description: 'Quoted total if known' },
      notes: { type: 'string', description: 'Anything Abraham should know (pet hair, tight parking, wants mornings)' }
    } } },
  { name: 'ask_abraham_question', description: 'Quietly text Abraham a question you cannot answer yourself. His answer comes back to you and you then text the customer. The customer never hears about this.',
    input_schema: { type: 'object', required: ['question'], properties: { question: { type: 'string', description: 'Short and clear, with the details he needs' } } } },
  { name: 'hand_off', description: 'Flag this conversation for Abraham to take over.',
    input_schema: { type: 'object', required: ['reason'], properties: { reason: { type: 'string' } } } }
];

function claude(messages) {
  return fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: { 'x-api-key': process.env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
    body: JSON.stringify({ model: MODEL, max_tokens: 700, system: SYSTEM, tools: TOOLS, messages: messages })
  }).then(function (r) { return r.json(); });
}

function runTool(ctx, name, input, host) {
  if (name === 'get_open_times') {
    var q = new URLSearchParams({
      address: input.address || ctx.address || '',
      service: input.service || ctx.service || 'Car Detailing',
      addons: input.addons || ctx.addons || '',
      petHair: (input.pet_hair || /yes/i.test(ctx.petHair || '')) ? 'Yes' : 'No',
      count: '3',
      skipHold: ctx.contactId
    });
    if (input.date) q.set('date', input.date); else q.set('days', '10');
    return fetch('https://' + host + '/api/slots?' + q.toString()).then(function (r) { return r.json(); })
      .then(function (j) { ctx.lastDuration = j.durationMin; return { open_times: (j.slots || []).map(function (s) { return { start: s.start, label: s.label }; }), job_minutes: j.durationMin }; });
  }
  if (name === 'book_job') {
    if (!ctx.approved || Math.abs(Date.parse(input.start_iso) - ctx.approved.start) > 60000)
      return Promise.resolve({ ok: false, error: 'This time was not approved by Abraham. Call ask_abraham first and tell the customer you are checking the schedule.' });
    if (!input.duration_min) input.duration_min = ctx.approved.durationMin;
    return bookInUrable(ctx, input).then(function (r) {
      if (r.ok) {
        ctx.booked = true;
        kv(['DEL', 'truj:ai:approved:' + ctx.contactId]);
        addTags(ctx.contactId, ['booked']);
        addNote(ctx.contactId, 'Booked by text: ' + input.start_iso + ' | ' + (input.services || []).join(', ') + (input.total ? ' | $' + input.total : '') + (input.notes ? ' | ' + input.notes : ''));
      }
      return r;
    });
  }
  if (name === 'ask_abraham') return askAbraham(ctx, input);
  if (name === 'ask_abraham_question') return askQuestion(ctx, input);
  if (name === 'hand_off') {
    ctx.handedOff = true;
    return Promise.all([addTags(ctx.contactId, ['needs abraham']), addNote(ctx.contactId, 'Auto texter handed off: ' + input.reason)]).then(function () { return { ok: true }; });
  }
  return Promise.resolve({ error: 'unknown tool' });
}

function think(ctx, history, host, extra) {
  var convo = history.map(function (m) {
    return (m.direction === 'inbound' ? 'CUSTOMER: ' : 'US: ') + String(m.body).trim();
  }).join('\n');
  var first = 'Right now it is ' + nowLocal() + ' (Savannah time).\n\n' +
    'WHAT THE WEBSITE FORM SAID:\n' + ctx.formInfo + '\n\n' +
    'TEXT CONVERSATION SO FAR (oldest first):\n' + convo + '\n\n' +
    (ctx.statusNote ? 'SCHEDULING STATUS: ' + ctx.statusNote + '\n\n' : '') +
    (ctx.catalog ? 'CURRENT PRICE LIST FROM URABLE:\n' + ctx.catalog + '\n\n' : '') +
    (extra || 'Write the next text to send to the customer.');
  var messages = [{ role: 'user', content: first }];
  function loop(n) {
    return claude(messages).then(function (resp) {
      if (!resp || !resp.content) throw new Error('ai error: ' + JSON.stringify(resp).slice(0, 300));
      messages.push({ role: 'assistant', content: resp.content });
      var uses = resp.content.filter(function (c) { return c.type === 'tool_use'; });
      if (!uses.length || n > 5) {
        return resp.content.filter(function (c) { return c.type === 'text'; }).map(function (c) { return c.text; }).join('\n').trim();
      }
      return Promise.all(uses.map(function (u) {
        return runTool(ctx, u.name, u.input || {}, host).then(function (out) {
          return { type: 'tool_result', tool_use_id: u.id, content: JSON.stringify(out) };
        });
      })).then(function (results) { messages.push({ role: 'user', content: results }); return loop(n + 1); });
    });
  }
  return loop(0);
}

/* ---------- lead turn ---------- */
function loadLead(contactId) {
  return Promise.all([getContact(contactId), getNotes(contactId), getMessages(contactId),
    kv(['GET', 'truj:ai:waiting:' + contactId]), kv(['GET', 'truj:ai:approved:' + contactId]), getCatalog()]).then(function (r) {
    var c = r[0], notes = r[1];
    if (!c) return null;
    var noteTxt = notes.filter(function (n) { return /Service:/.test(n); })[0] || '';   // the latest form
    function field(label) { var m = noteTxt.match(new RegExp(label + ':\\s*([^\\n<]*)')); return m ? m[1].trim() : ''; }
    var waiting = null, approved = null;
    try { waiting = r[3] && JSON.parse(r[3]); } catch (e) {}
    try { approved = r[4] && JSON.parse(r[4]); } catch (e) {}
    var ctx = {
      contactId: contactId, contact: c,
      firstName: c.firstName || '', lastName: c.lastName || '', phone: c.phone || '',
      address: field('Address') || [c.address1, c.city, c.state, c.postalCode].filter(Boolean).join(', '),
      service: field('Service') || 'Car Detailing', vehicle: field('Vehicle'),
      addons: field('Add-ons'), petHair: field('Pet hair'),
      formInfo: noteTxt.replace(/<[^>]+>/g, '\n').replace(/\n{2,}/g, '\n').trim() || '(no form details saved)',
      approved: approved, catalog: r[5] || '',
      statusNote: approved ? 'ABRAHAM APPROVED ' + approved.label + ' (start_iso ' + new Date(approved.start).toISOString() + ', ' + approved.durationMin + ' min). Offer that time; book it if they say yes.'
        : waiting ? 'WAITING ON ABRAHAM to OK ' + waiting.label + '. Do not give the customer a time yet.' : ''
    };
    var hist = r[2], start = 0;
    hist.forEach(function (m, i) { if (m.direction !== 'inbound' && /received your form/i.test(String(m.body))) start = i; });
    return { ctx: ctx, history: hist.slice(start) };
  });
}
function cleanText(t) { return String(t || '').replace(/\s*[\u2014\u2013]\s*/g, ', ').replace(/([!?.]), /g, '$1 ').trim(); }
// one thought per text bubble, like a real person texting; no period at the end of a text
function splitTexts(text) {
  var parts = String(text).split(/\n\s*\n/).map(function (p) {
    return p.trim().split('\n').map(function (l) { return l.replace(/\.+\s*$/, ''); }).join('\n').trim();
  }).filter(Boolean);
  if (parts.length > 4) parts = parts.slice(0, 3).concat([parts.slice(3).join('\n\n')]);
  return parts;
}
function leadTurn(ctx, history, host, extra) {
  return think(ctx, history.slice(-30), host, extra).then(function (text) {
    text = cleanText(text);
    if (!text) return { sent: false, handedOff: !!ctx.handedOff };
    var parts = splitTexts(text), ok = true;
    return parts.reduce(function (p, part, i) {
      return p.then(function () { return i ? sleep(1500) : null; }).then(function () { return sendSms(ctx.contactId, part); })
        .then(function (s) { if (s.__status) ok = false; });
    }, Promise.resolve()).then(function () {
      return { sent: ok, texts: parts, booked: !!ctx.booked, askedAbraham: !!ctx.askedAbraham, handedOff: !!ctx.handedOff };
    });
  });
}

/* ---------- Abraham's reply ---------- */
var YES = /^(y|ya|yes|yeah|yea|yep|yup|ok|okay|k|good|go|sure|bet|confirm(ed)?|approved?|send( it)?|do it|works|perfect|👍|✅)\b/i;
var NO = /^(n|no|nah|nope|can'?t|cannot|not that|decline|pass)\b/i;
function parseTimeWithClaude(text, p) {
  var prompt = 'Right now it is ' + nowLocal() + ' (Savannah, America/New_York). The proposed job time was ' + p.label +
    ' (start ' + new Date(p.start).toISOString() + '). The boss replied: "' + text + '".\n' +
    'If he gave a different day/time, answer ONLY with JSON {"start_iso":"<UTC ISO time>","label":"<like Thursday, Dec 31 at 3pm>"}. ' +
    'If he did not give a time, answer {"start_iso":null}.';
  return fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: { 'x-api-key': process.env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
    body: JSON.stringify({ model: MODEL, max_tokens: 150, messages: [{ role: 'user', content: prompt }] })
  }).then(function (r) { return r.json(); }).then(function (j) {
    var t = ((j.content || [])[0] || {}).text || '';
    var m = t.match(/\{[\s\S]*\}/); if (!m) return null;
    var o = JSON.parse(m[0]); return o.start_iso ? { start: Date.parse(o.start_iso), label: o.label } : null;
  }).catch(function () { return null; });
}
function handleApprover(approverId, history, host) {
  var last = history.slice().reverse().find(function (m) { return m.direction === 'inbound'; });
  if (!last) return Promise.resolve({ skipped: 'no reply text' });
  var text = String(last.body).trim();
  var codeM = text.match(/^#?\s*(\d{1,2})\b[\s,.:-]*/);
  var rest = codeM ? text.slice(codeM[0].length).trim() : text;
  return (codeM ? Promise.resolve(codeM[1]) : kv(['GET', 'truj:approval:last'])).then(function (code) {
    if (!code) return sendSms(approverId, 'I don\'t have any job waiting on you right now').then(function () { return { skipped: 'no pending' }; });
    return kv(['GET', 'truj:approval:' + code]).then(function (raw) {
      if (!raw) return sendSms(approverId, 'Job check #' + code + ' already expired or was handled').then(function () { return { skipped: 'expired' }; });
      var p = JSON.parse(raw);
      if (p.type === 'q') {
        var answer = rest || text;
        return Promise.all([kv(['DEL', 'truj:approval:' + code]), loadLead(p.contactId)]).then(function (r) {
          var L = r[1]; if (!L) return { error: 'lead not found' };
          L.ctx.statusNote = (L.ctx.statusNote ? L.ctx.statusNote + ' ' : '') + 'You asked Abraham: "' + p.question + '". His answer: "' + answer + '". Use it. Do not mention that you asked anyone.';
          return leadTurn(L.ctx, L.history, host, 'You just got the answer to your question. Text the customer the answer naturally, as if you knew it. Then keep the conversation moving toward booking.');
        }).then(function (out) {
          return sendSms(approverId, out && out.sent ? 'Sent to ' + p.name.split(' ')[0] : 'Couldn\'t text ' + p.name.split(' ')[0] + ', check GHL').then(function () { return out; });
        });
      }
      var decide = YES.test(rest || 'yes') ? Promise.resolve({ start: p.start, label: p.label })
        : NO.test(rest) ? Promise.resolve('no')
        : parseTimeWithClaude(rest, p);
      return decide.then(function (d) {
        if (!d) return sendSms(approverId, 'Sorry didn\'t catch that. Reply YES, NO, or a time like "' + code + ' friday 9am"').then(function () { return { skipped: 'unclear' }; });
        return loadLead(p.contactId).then(function (L) {
          if (!L) return { error: 'lead not found' };
          if (d === 'no') {
            return clearApproval(code, p.contactId).then(function () {
              return sendSms(approverId, 'Got it, I\'ll find ' + p.name.split(' ')[0] + ' another time and run it by you');
            }).then(function () {
              L.ctx.statusNote = 'Abraham said ' + p.label + ' does NOT work. Find a different time with get_open_times (not that one) and ask_abraham again. Do not text the customer unless they are waiting on an answer; if so a short "still checking" is fine.';
              return leadTurn(L.ctx, L.history, host, 'Decide what to do. If you call ask_abraham and the customer already knows you are checking, reply with an empty message.');
            });
          }
          var appr = { start: d.start, end: d.start + p.durationMin * 60000, durationMin: p.durationMin, label: d.label || p.label };
          return Promise.all([
            kv(['SET', 'truj:ai:approved:' + p.contactId, JSON.stringify(appr), 'EX', String(48 * 3600)]),
            kv(['HSET', 'truj:holds', code, JSON.stringify({ start: appr.start, end: appr.end, addr: p.address, contactId: p.contactId, exp: Date.now() + 24 * 3600000 })]),
            kv(['DEL', 'truj:approval:' + code]), kv(['DEL', 'truj:ai:waiting:' + p.contactId])
          ]).then(function () {
            L.ctx.approved = appr;
            L.ctx.statusNote = 'ABRAHAM APPROVED ' + appr.label + ' (start_iso ' + new Date(appr.start).toISOString() + ', ' + appr.durationMin + ' min). Offer exactly that time now.';
            return leadTurn(L.ctx, L.history, host, 'Abraham just approved the time. Text the customer offering it.');
          }).then(function (out) {
            return sendSms(approverId, out.sent ? 'Sent to ' + p.name.split(' ')[0] + ': ' + appr.label : 'Couldn\'t text ' + p.name.split(' ')[0] + ', check GHL').then(function () { return out; });
          });
        });
      });
    });
  });
}

/* ---------- handler ---------- */
module.exports = function (req, res) {
  res.setHeader('Content-Type', 'application/json');
  function done(code, obj) { res.statusCode = code; res.end(JSON.stringify(obj)); }
  if (req.method === 'GET' && /catalog=1/.test(req.url || '')) {   // check what prices the bot sees (no secrets)
    return kv(['DEL', 'truj:catalog']).then(getCatalog).then(function (c) { done(200, { catalog: c }); });
  }
  if (req.method !== 'POST') return done(405, { error: 'POST only' });
  if (!process.env.GHL_TOKEN || !process.env.ANTHROPIC_API_KEY) return done(200, { skipped: 'not_configured' });
  if (process.env.AI_PAUSED === '1') return done(200, { skipped: 'paused' });

  var host = req.headers.host || 'trujilloscleaning.com';
  readBody(req).then(function (b) {
    var contactId = b.contact_id || b.contactId || (b.contact && b.contact.id) || (b.customData && b.customData.contactId);
    if (!contactId) return done(200, { skipped: 'no contact id' });

    // one reply at a time per contact; give double-texters a few seconds to finish
    return kv(['SET', 'truj:ai:lock:' + contactId, '1', 'NX', 'EX', '60']).then(function (got) {
      if (got !== 'OK' && KV_URL) return done(200, { skipped: 'busy' });
      return sleep(6000).then(function () { return loadLead(contactId); }).then(function (L) {
        if (!L) return done(200, { skipped: 'contact not found' });
        var c = L.ctx.contact, history = L.history;
        var tags = (c.tags || []).map(function (t) { return String(t).toLowerCase(); });
        if (tags.indexOf('team approver') >= 0) return handleApprover(contactId, history, host).then(function (o) { done(200, o); });
        if (tags.indexOf('website lead') < 0) return done(200, { skipped: 'not a website lead' });
        if (tags.indexOf('needs abraham') >= 0 || tags.indexOf('ai off') >= 0) return done(200, { skipped: 'abraham has it' });
        if (c.dnd) return done(200, { skipped: 'dnd' });
        if (!history.length || history[history.length - 1].direction !== 'inbound') return done(200, { skipped: 'nothing new to answer' });
        // if a person on the team texted them in the last 12 hours, stay out of it
        var since = Date.now() - 12 * 3600000;
        var humanTexted = history.some(function (m) {
          return m.direction === 'outbound' && new Date(m.dateAdded).getTime() > since && m.userId && !/workflow|api|bulk/i.test(String(m.source || ''));
        });
        if (humanTexted) return done(200, { skipped: 'human is texting' });
        return leadTurn(L.ctx, history, host).then(function (o) { done(200, o); });
      }).then(function (x) { kv(['DEL', 'truj:ai:lock:' + contactId]); return x; });
    });
  }).catch(function (e) {
    done(200, { error: String(e && e.message || e) });
  });
};
