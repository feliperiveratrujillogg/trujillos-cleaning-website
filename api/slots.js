/* Open-slot finder for Trujillo's Cleaning (1 crew).
   Reads the Urable schedule, then finds start times for a new job that fit
   the work hours below, leaving drive time + buffer between jobs.

   GET /api/slots?address=...&service=Car%20Detailing&addons=Seat%20Shampooing,Carpet%20Shampooing&petHair=Yes
                 [&date=2026-12-28] [&days=7] [&count=3]
   Env: URABLE_API_KEY (read-only key: jobs:read, events:read)
   Returns { slots: [{ start, end, label, late }], text, durationMin }  (times only, no customer data) */
'use strict';

var TZ = 'America/New_York';

/* ---------- business rules (edit here) ---------- */
var EARLIEST_START = 6 * 60 + 30;         // 6:30am at the earliest
var PREFERRED_START = 7 * 60;             // but aim for 7:00 or later
var SKIP_DATES = ['12-25', '01-01'];      // Christmas, New Year's Day (every year)
var LUNCH_FROM = 10 * 60 + 30, LUNCH_TO = 14 * 60 + 30;  // a break has to land in here
var LUNCH_FREE = 15;                      // minutes to sit down and eat, on top of the drive
var LATEST_END = {                        // minutes after midnight, by weekday (0 = Sunday)
  0: { soft: 15 * 60, hard: 15 * 60 },    // Sunday: done by 3pm
  1: { soft: 18 * 60, hard: 18 * 60 + 45 },
  2: { soft: 18 * 60, hard: 18 * 60 + 45 },
  3: { soft: 18 * 60, hard: 18 * 60 + 45 },
  4: { soft: 18 * 60, hard: 18 * 60 + 45 },
  5: { soft: 18 * 60, hard: 18 * 60 + 45 },
  6: { soft: 21 * 60, hard: 21 * 60 }     // Saturday: up to 9pm
};
var WORK_DAYS_FROM = [                    // [from date, allowed weekdays]
  ['2000-01-01', [0, 1, 2, 3, 4, 5, 6]],
  ['2027-01-11', [0, 2, 4, 5, 6]]         // from Jan 11 2027: Tue, Thu, Fri, Sat, Sun
];
var MIN_GAP = 30;                         // minutes between jobs, at least
var GAP_PAD = 15;                         // added on top of drive time
var MIN_NOTICE = 3 * 60;                  // don't offer anything sooner than 3h from now
var STEP = 30;                            // offer times on the hour / half hour

function jobMinutes(service, addons, petHair) {
  var s = String(service || '').toLowerCase();
  var a = String(addons || '').toLowerCase();
  if (s.indexOf('window') >= 0) return 180;
  if (s.indexOf('interior') >= 0 || s.indexOf('home') >= 0) return 180;
  if (s.indexOf('pressure') >= 0) return 120;
  var m = 120;                                         // car detail
  if (/seat|carpet|headliner/.test(a)) m += 30;
  if (/headlight/.test(a)) m += 30;
  if (String(petHair).toLowerCase() === 'yes') m += 30;
  return m;
}

/* ---------- time helpers (America/New_York) ---------- */
function tzOffsetMin(utcMs) {
  var d = new Date(utcMs);
  var parts = new Intl.DateTimeFormat('en-US', { timeZone: TZ, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }).formatToParts(d);
  var o = {}; parts.forEach(function (p) { o[p.type] = p.value; });
  var asUtc = Date.UTC(+o.year, +o.month - 1, +o.day, +o.hour % 24, +o.minute);
  return Math.round((asUtc - Math.floor(utcMs / 60000) * 60000) / 60000);
}
function localDayStart(ymd) {               // UTC ms of local midnight for 'YYYY-MM-DD'
  var p = ymd.split('-').map(Number);
  var guess = Date.UTC(p[0], p[1] - 1, p[2], 12);
  var off = tzOffsetMin(guess);
  return Date.UTC(p[0], p[1] - 1, p[2]) - off * 60000;
}
function ymdOf(utcMs) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(utcMs));
}
function addDays(ymd, n) {
  var p = ymd.split('-').map(Number);
  var d = new Date(Date.UTC(p[0], p[1] - 1, p[2] + n));
  return d.toISOString().slice(0, 10);
}
function weekday(ymd) { var p = ymd.split('-').map(Number); return new Date(Date.UTC(p[0], p[1] - 1, p[2])).getUTCDay(); }
function workDays(ymd) {
  var days = WORK_DAYS_FROM[0][1];
  WORK_DAYS_FROM.forEach(function (r) { if (ymd >= r[0]) days = r[1]; });
  return days;
}
function label(utcMs) {
  var d = new Date(utcMs);
  var day = new Intl.DateTimeFormat('en-US', { timeZone: TZ, weekday: 'long', month: 'short', day: 'numeric' }).format(d);
  var t = new Intl.DateTimeFormat('en-US', { timeZone: TZ, hour: 'numeric', minute: '2-digit' }).format(d).replace(':00', '').replace(' AM', 'am').replace(' PM', 'pm');
  return { day: day, time: t, full: day + ' at ' + t };
}

/* ---------- geo ---------- */
var geoCache = {};
/* Geocodes are saved in the site's Upstash Redis (hash truj:geo) so each address is only looked up once. */
var KV_URL = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL || '';
var KV_TOKEN = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN || '';
function kv(cmd) {
  if (!KV_URL || !KV_TOKEN) return Promise.resolve(null);
  return fetch(KV_URL, { method: 'POST', headers: { Authorization: 'Bearer ' + KV_TOKEN, 'Content-Type': 'application/json' }, body: JSON.stringify(cmd) })
    .then(function (r) { return r.json(); }).then(function (j) { return j && j.result; }).catch(function () { return null; });
}
function loadGeoCache(addrs) {
  if (!addrs.length) return Promise.resolve();
  return kv(['HMGET', 'truj:geo'].concat(addrs)).then(function (vals) {
    (vals || []).forEach(function (v, i) { if (v) { try { geoCache[addrs[i]] = JSON.parse(v); } catch (e) {} } });
  });
}
function geocode(q) {
  q = String(q || '').trim();
  if (!q) return Promise.resolve(null);
  if (geoCache[q]) return Promise.resolve(geoCache[q]);
  return geocodeRemote(q).then(function (g) {
    if (g) kv(['HSET', 'truj:geo', q, JSON.stringify(g)]);
    return g;
  });
}
function geocodeRemote(q) {
  var url = 'https://nominatim.openstreetmap.org/search?format=json&limit=1&countrycodes=us&q=' + encodeURIComponent(q);
  return fetch(url, { headers: { 'User-Agent': 'TrujillosCleaning-SlotFinder/1.0 (trujilloscleaning.com)' } })
    .then(function (r) { return r.json(); })
    .then(function (j) {
      var g = j && j[0] ? { lat: +j[0].lat, lon: +j[0].lon } : null;
      if (!g && /,/.test(q)) {                         // retry with just city/zip part
        return geocodeRemote(q.split(',').slice(1).join(','));
      }
      geoCache[q] = g; return g;
    }).catch(function () { return null; });
}
function haversineMin(a, b) {                          // fallback: ~35 mph straight-line estimate
  var R = 3958.8, toR = Math.PI / 180;
  var dLat = (b.lat - a.lat) * toR, dLon = (b.lon - a.lon) * toR;
  var h = Math.sin(dLat / 2) * Math.sin(dLat / 2) + Math.cos(a.lat * toR) * Math.cos(b.lat * toR) * Math.sin(dLon / 2) * Math.sin(dLon / 2);
  var miles = 2 * R * Math.asin(Math.sqrt(h)) * 1.3;
  return Math.ceil(miles / 35 * 60);
}
var driveCache = {};
function driveMin(a, b) {
  if (!a || !b) return Promise.resolve(25);              // unknown address: assume 25 min
  var key = [a.lat, a.lon, b.lat, b.lon].map(function (x) { return x.toFixed(4); }).join(',');
  if (driveCache[key] != null) return Promise.resolve(driveCache[key]);
  var url = 'https://router.project-osrm.org/route/v1/driving/' + a.lon + ',' + a.lat + ';' + b.lon + ',' + b.lat + '?overview=false';
  return fetch(url).then(function (r) { return r.json(); }).then(function (j) {
    var m = j && j.routes && j.routes[0] ? Math.ceil(j.routes[0].duration / 60) : haversineMin(a, b);
    driveCache[key] = m; return m;
  }).catch(function () { return haversineMin(a, b); });
}
function gapAfterDrive(m) { return Math.max(MIN_GAP, Math.ceil((m + GAP_PAD) / 15) * 15); }

/* ---------- Urable ---------- */
function urable(path) {
  return fetch('https://app.urable.com/api/v1' + path, { headers: { Authorization: 'Bearer ' + process.env.URABLE_API_KEY } })
    .then(function (r) { return r.json(); });
}
function listByStart(kind, fromMs, toMs) {             // newest-first by start; page until we pass fromMs
  var out = [];
  function page(after, n) {
    var q = '/' + kind + '?limit=100&orderBy=start' + (after ? '&startAfter=' + encodeURIComponent(after) : '');
    return urable(q).then(function (j) {
      var data = (j && j.data) || [];
      var done = !data.length || n > 10;
      data.forEach(function (d) {
        if (d.start && d.end && d.end > fromMs && d.start < toMs) out.push(d);
        if (d.start && d.start < fromMs - 7 * 86400000) done = true;
      });
      if (done || data.length < 100) return out;
      return page(data[data.length - 1].id, n + 1);
    });
  }
  return page(null, 0);
}
function addressOf(job) {
  var v = job && job.location && job.location.value;
  if (!v) return '';
  if (v.formattedAddress) return v.formattedAddress;
  var a = v.address || {};
  return [a.line1, a.city, a.state, a.postalCode].filter(Boolean).join(', ');
}

/* ---------- main ---------- */
/* Lunch: if the day's work runs through midday, there must be one gap between
   jobs (starting 10:30am-2:30pm) with at least 15 free minutes after the drive. */
function lunchOk(items, d0) {
  var seq = items.filter(function (b) { return !b.block; }).sort(function (a, b) { return a.start - b.start; });
  if (!seq.length) return Promise.resolve(true);
  var from = d0 + LUNCH_FROM * 60000, to = d0 + LUNCH_TO * 60000;
  if (seq[0].start >= d0 + 11 * 60 * 60000) return Promise.resolve(true);         // can eat before the first job
  if (seq[seq.length - 1].end <= d0 + 13 * 60 * 60000) return Promise.resolve(true); // day is done by 1pm
  var checks = [];
  for (var i = 0; i + 1 < seq.length; i++) {
    (function (a, b) {
      if (a.end < from || a.end > to) return;
      checks.push(driveMin(a.geo, b.geo).then(function (m) { return (b.start - a.end) / 60000 - m >= LUNCH_FREE; }));
    })(seq[i], seq[i + 1]);
  }
  return Promise.all(checks).then(function (r) { return r.some(Boolean); });
}

module.exports = function (req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Content-Type', 'application/json');
  res.setHeader('Cache-Control', 'no-store');
  if (!process.env.URABLE_API_KEY) { res.statusCode = 500; return res.end(JSON.stringify({ error: 'not_configured' })); }

  var q = req.query || {};
  var address = q.address || '';
  var dur = jobMinutes(q.service, q.addons, q.petHair);
  var count = Math.min(+q.count || 3, 10);
  var now = Date.now();
  var firstDay = q.date && /^\d{4}-\d{2}-\d{2}$/.test(q.date) ? q.date : ymdOf(now);
  var nDays = q.date ? (+q.days || 1) : Math.min(+q.days || 10, 30);
  var lastDay = addDays(firstDay, nDays - 1);
  var winFrom = localDayStart(firstDay), winTo = localDayStart(addDays(lastDay, 1));

  Promise.all([
    geocode(address),
    listByStart('jobs', winFrom, winTo),
    listByStart('events', winFrom, winTo).catch(function () { return []; }),
    kv(['HGETALL', 'truj:holds'])
  ]).then(function (r) {
    var here = r[0];
    var busy = r[1].filter(function (j) { return ['canceled', 'archived', 'quote'].indexOf(String(j.status)) < 0; })
      .map(function (j) { return { start: j.start, end: j.end, addr: addressOf(j) }; });
    var blocks = r[2].filter(function (e) { return ['time off', 'closed', 'meeting', 'other'].indexOf(String(e.type)) >= 0 || e.allDay; })
      .map(function (e) { return { start: e.start, end: e.end, addr: '', block: true }; });
    // times waiting on Abraham's OK (set by /api/ghl-reply), so two leads don't get the same slot
    var hv = r[3] || [], skip = q.skipHold || '';
    for (var hi = 0; hi + 1 < hv.length; hi += 2) {
      try { var h = JSON.parse(hv[hi + 1]); if (h.exp > now && hv[hi] !== skip && h.contactId !== skip) busy.push({ start: h.start, end: h.end, addr: h.addr || '' }); } catch (e) {}
    }
    var all = busy.concat(blocks).sort(function (a, b) { return a.start - b.start; });

    // geocode job addresses (deduped)
    var addrs = {}; busy.forEach(function (b) { if (b.addr) addrs[b.addr] = 1; });
    var list = Object.keys(addrs);
    return loadGeoCache(list).then(function () { return list.reduce(function (p, a) {   // sequential: Nominatim asks for 1 req/sec
      return p.then(function () {
        if (geoCache[a]) { addrs[a] = geoCache[a]; return; }
        return geocode(a).then(function (g) { addrs[a] = g; return new Promise(function (ok) { setTimeout(ok, 1100); }); });
      });
    }, Promise.resolve()); }).then(function () {
      all.forEach(function (b) { b.geo = b.addr ? addrs[b.addr] : null; });
      return findSlots(here, all);
    });
  }).then(function (slots) {
    var text = slots.map(function (s) { return s.label; }).join(', ');
    res.end(JSON.stringify({ slots: slots, text: text, durationMin: dur, address: address }));
  }).catch(function (e) {
    res.statusCode = 500; res.end(JSON.stringify({ error: 'server', detail: String(e && e.message || e) }));
  });

  function findSlots(here, all) {
    var out = [];
    var day = firstDay;
    function nextDay(i) {
      if (i >= nDays || out.length >= count) return Promise.resolve(out);
      var ymd = addDays(firstDay, i);
      var wd = weekday(ymd);
      if (workDays(ymd).indexOf(wd) < 0 || SKIP_DATES.indexOf(ymd.slice(5)) >= 0) return nextDay(i + 1);
      var d0 = localDayStart(ymd);
      var dayOpen = d0 + EARLIEST_START * 60000;
      var soft = d0 + LATEST_END[wd].soft * 60000, hard = d0 + LATEST_END[wd].hard * 60000;
      var todays = all.filter(function (b) { return b.end > d0 && b.start < d0 + 86400000; });
      if (todays.some(function (b) { return b.block && b.end - b.start >= 20 * 3600000; })) return nextDay(i + 1);

      // gaps: before first job, between jobs, after last job
      var edges = [{ end: dayOpen, geo: null, first: true }].concat(todays);
      var tasks = [];
      for (var k = 0; k < edges.length; k++) {
        (function (prev, next) {
          tasks.push(Promise.all([
            prev.first ? Promise.resolve(0) : (prev.block ? Promise.resolve(0) : driveMin(prev.geo, here)),
            next ? (next.block ? Promise.resolve(0) : driveMin(here, next.geo)) : Promise.resolve(0)
          ]).then(function (m) {
            var earliest = Math.max(dayOpen, prev.end + (prev.first ? 0 : (prev.block ? 0 : gapAfterDrive(m[0])) * 60000), now + MIN_NOTICE * 60000);
            var stepMs = STEP * 60000;
            var start = Math.ceil((earliest - d0) / (15 * 60000)) * 15 * 60000 + d0;   // allow quarter hours right after a job
            var limit = next ? next.start - (next.block ? 0 : gapAfterDrive(m[1])) * 60000 : hard;
            limit = Math.min(limit, hard);
            var pref = d0 + PREFERRED_START * 60000;
            var starts = start < pref ? [pref, start] : [start];   // try 7am first, 6:30 only if needed
            function tryAt(j) {
              if (j >= starts.length) return null;
              var st = starts[j];
              if (st + dur * 60000 > limit) return tryAt(j + 1);
              var cand = { start: st, end: st + dur * 60000, geo: here, late: st + dur * 60000 > soft, early: st < pref };
              return lunchOk(todays.concat([cand]), d0).then(function (ok) { return ok ? cand : tryAt(j + 1); });
            }
            return tryAt(0);
          }));
        })(edges[k], todays[k] || null);
      }
      return Promise.all(tasks).then(function (found) {
        found.filter(Boolean).sort(function (a, b) { return (a.late - b.late) || (a.early - b.early) || (a.start - b.start); }).slice(0, q.date ? count : 1).forEach(function (s) {
          var l = label(s.start);
          out.push({ start: new Date(s.start).toISOString(), end: new Date(s.end).toISOString(), day: l.day, time: l.time, label: l.full, late: s.late });
        });
        return nextDay(i + 1);
      });
    }
    return nextDay(0);
  }
};
