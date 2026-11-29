'use strict';
// Employee Clock In and Out — standalone server.
// Node.js built-in http only: no npm dependencies. Serves the API and the
// mobile web app from ./public, stores data via ./lib/store (JSON file),
// and punch photos as files under DATA_DIR/photos.
const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Store } = require('./lib/store');
const { payPeriodReport, computeHours, localDateKey, round2 } = require('./lib/hours');

// ---------- config ----------
function loadDotEnv() {
  const f = path.join(__dirname, '.env');
  if (!fs.existsSync(f)) return;
  for (const line of fs.readFileSync(f, 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Z_]+)\s*=\s*(.*)\s*$/);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2];
  }
}
loadDotEnv();
const PORT = parseInt(process.env.PORT || '8080', 10);
const DATA_DIR = process.env.DATA_DIR
  ? path.resolve(process.env.DATA_DIR) : path.join(__dirname, 'data');
const PUBLIC_BASE_URL = (process.env.PUBLIC_BASE_URL || '').replace(/\/$/, '');
const TIMEZONE = process.env.APP_TIMEZONE || 'America/Los_Angeles';
const NTFY_BASE_URL = (process.env.NTFY_BASE_URL || 'https://ntfy.sh').replace(/\/$/, '');

const store = new Store(DATA_DIR);
const db = store.db;

// ---------- seed ----------
if (!db.sites.length) {
  db.sites.push({
    id: store.id(), name: 'Oakwood Club',
    address: '4000 Mount Diablo Blvd Lafayette, CA 94549 United States',
    lat: 37.8901, lng: -122.1491, radiusFt: 500,
    tagId: '53:02:59:4D:74:00:01', active: true,
  });
  store.save();
}

// ---------- helpers ----------
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
function hashSecret(secret) {
  const salt = crypto.randomBytes(12).toString('hex');
  return { salt, hash: sha(salt + ':' + secret) };
}
function checkSecret(secret, rec) {
  return !!rec && sha(rec.salt + ':' + String(secret || '')) === rec.hash;
}
const newToken = () => crypto.randomBytes(24).toString('hex');

if (process.env.MANAGER_PASSWORD && !db.managerPasswordHash) {
  db.managerPasswordHash = hashSecret(process.env.MANAGER_PASSWORD);
  store.save();
}

const managerSessions = new Map(); // token -> expiresAt ms
function managerAuthed(req) {
  const cookie = (req.headers.cookie || '').split(';').map((s) => s.trim())
    .find((s) => s.startsWith('mgr='));
  if (!cookie) return false;
  const tok = cookie.slice(4);
  const exp = managerSessions.get(tok);
  if (!exp || exp < Date.now()) { managerSessions.delete(tok); return false; }
  return true;
}
function deviceEmployee(req) {
  const m = (req.headers.authorization || '').match(/^Device (.+)$/);
  if (!m) return null;
  const hash = sha(m[1]);
  return db.employees.find((e) => e.active && e.deviceTokens.some((d) => d.hash === hash)) || null;
}

function haversineFt(lat1, lng1, lat2, lng2) {
  const R = 20902231; // earth radius, feet
  const dLat = (lat2 - lat1) * Math.PI / 180;
  const dLng = (lng2 - lng1) * Math.PI / 180;
  const a = Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) * Math.sin(dLng / 2) ** 2;
  return Math.round(2 * R * Math.asin(Math.sqrt(a)));
}

// Status derived from punches in RECORDED order (seq), never timestamp
// order — manager-corrected times must not break the state machine.
function statusOf(employeeId) {
  const mine = db.punches.filter((p) => p.employeeId === employeeId).sort((a, b) => a.seq - b.seq);
  let status = 'off', since = null, siteId = null, lastIn = null;
  for (const p of mine) {
    switch (p.type) {
      case 'in': status = 'working'; since = p.ts; siteId = p.siteId; lastIn = p; break;
      case 'lunch_start': status = 'on_lunch'; since = p.ts; break;
      case 'lunch_end': status = 'working'; since = p.ts; break;
      case 'break_start': status = 'on_break'; since = p.ts; break;
      case 'break_end': status = 'working'; since = p.ts; break;
      case 'out': status = 'off'; since = p.ts; siteId = null; lastIn = null; break;
    }
  }
  return { status, since, siteId, lastIn };
}
const TRANSITIONS = {
  off: ['in'], working: ['lunch_start', 'break_start', 'out'],
  on_lunch: ['lunch_end'], on_break: ['break_end'],
};

const pubEmployee = (e) => ({ id: e.id, name: e.name, role: e.role || '', active: e.active, hasPin: !!e.pinHash });
const pubSite = (s) => ({ ...s });
const pubPunch = (p) => ({
  ...p,
  photoUrl: p.photoFile ? `/api/photos/${p.photoFile}` : null,
  employeeName: (db.employees.find((e) => e.id === p.employeeId) || {}).name || '(removed)',
  siteName: (db.sites.find((s) => s.id === p.siteId) || {}).name || '(removed)',
});
const pubShift = (s) => ({
  ...s,
  employeeName: (db.employees.find((e) => e.id === s.employeeId) || {}).name || '(removed)',
  siteName: (db.sites.find((x) => x.id === s.siteId) || {}).name || '(removed)',
});
const baseUrl = (req) => PUBLIC_BASE_URL || `http://${req.headers.host}`;

function addPunch({ employeeId, siteId, type, ts, note, photoFile, distanceFt, withinFence, managerEntry }) {
  const p = {
    id: store.id(), seq: store.nextSeq(), employeeId, siteId, type,
    ts, note: note || '', photoFile: photoFile || null,
    distanceFt: distanceFt ?? null, withinFence: withinFence ?? null,
    managerEntry: !!managerEntry, createdAt: Date.now(),
  };
  db.punches.push(p);
  return p;
}
function savePhoto(punchId, base64) {
  const buf = Buffer.from(base64, 'base64');
  if (buf.length < 100 || buf.length > 6 * 1024 * 1024) return null;
  const isJpeg = buf[0] === 0xff && buf[1] === 0xd8;
  const isPng = buf[0] === 0x89 && buf[1] === 0x50;
  if (!isJpeg && !isPng) return null;
  const name = `punch-${punchId}.${isJpeg ? 'jpg' : 'png'}`;
  fs.writeFileSync(path.join(store.photosDir, name), buf);
  return name;
}

// ---------- outside-fence attempts + phone alerts (ntfy) ----------
// Topic: NTFY_TOPIC env override, else generated once and persisted in
// settings so it is stable across restarts. Manager-only information —
// it is never exposed on employee/public endpoints.
function alertTopic() {
  if (process.env.NTFY_TOPIC) return process.env.NTFY_TOPIC;
  if (!db.settings.alertTopic) {
    db.settings.alertTopic = 'clockin-alerts-' + crypto.randomBytes(8).toString('hex');
    store.save();
  }
  return db.settings.alertTopic;
}
alertTopic(); // generate + persist on first start

function fmtLocalTime(ts) {
  return new Intl.DateTimeFormat('en-US', {
    timeZone: TIMEZONE, month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit',
  }).format(new Date(ts));
}

// POST a plain-text message to the ntfy topic. Resolves true/false; never
// rejects. Short timeout so a dead network can never stall a punch.
function postNtfy(bodyText, title) {
  return new Promise((resolve) => {
    let u;
    try { u = new URL(NTFY_BASE_URL + '/' + encodeURIComponent(alertTopic())); }
    catch { return resolve(false); }
    const lib = u.protocol === 'http:' ? http : https;
    const req = lib.request({
      method: 'POST', hostname: u.hostname,
      port: u.port || (u.protocol === 'http:' ? 80 : 443),
      path: u.pathname + u.search,
      headers: { 'Content-Type': 'text/plain', Title: title },
      timeout: 4000,
    }, (r) => {
      r.resume();
      r.on('end', () => resolve(r.statusCode >= 200 && r.statusCode < 300));
    });
    req.on('timeout', () => { req.destroy(); resolve(false); });
    req.on('error', () => resolve(false));
    req.end(bodyText);
  });
}

// Record a geofence-rejected punch attempt, then fire the phone alert
// WITHOUT awaiting it — the rejection response must not wait on ntfy.
function logAttempt(emp, site, b, dist) {
  const attempt = {
    id: store.id(), seq: store.nextSeq(),
    employeeId: emp.id, employeeName: emp.name,
    siteId: site.id, siteName: site.name,
    type: b.type, at: Date.now(), lat: b.lat, lng: b.lng,
    distanceFt: dist, radiusFt: site.radiusFt, photoFile: null,
  };
  if (b.photo) {
    attempt.photoFile = savePhoto(attempt.id, String(b.photo).replace(/^data:image\/\w+;base64,/, ''));
  }
  db.attempts.push(attempt);
  store.save();
  const label = attempt.type === 'in' ? 'clock-in' : attempt.type.replace(/_/g, ' ');
  postNtfy(
    `Outside-fence ${label} attempt: ${attempt.employeeName} at ${attempt.siteName} — ${attempt.distanceFt.toLocaleString()} ft away (fence ${attempt.radiusFt} ft), ${fmtLocalTime(attempt.at)}`,
    'Clock-in alert: outside geofence',
  ).catch(() => {});
  return attempt;
}
const pubAttempt = (a) => ({
  ...a,
  photoUrl: a.photoFile ? `/api/photos/${a.photoFile}` : null,
});

// ---------- http plumbing ----------
function send(res, code, obj, headers = {}) {
  const body = typeof obj === 'string' || Buffer.isBuffer(obj) ? obj : JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': typeof obj === 'object' && !Buffer.isBuffer(obj) ? 'application/json' : (headers['Content-Type'] || 'text/plain'), ...headers });
  res.end(body);
}
const ok = (res, obj) => send(res, 200, obj);
const err = (res, code, msg) => send(res, code, { error: msg });
function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (c) => { data += c; if (data.length > 12 * 1024 * 1024) reject(new Error('too large')); });
    req.on('end', () => { try { resolve(data ? JSON.parse(data) : {}); } catch { reject(new Error('bad json')); } });
    req.on('error', reject);
  });
}

const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.png': 'image/png', '.svg': 'image/svg+xml' };

async function handle(req, res) {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;
  const method = req.method;

  // ----- config / public -----
  if (p === '/api/config') return ok(res, { publicBaseUrl: PUBLIC_BASE_URL, timezone: TIMEZONE });

  // ----- manager auth -----
  if (p === '/api/manager/setup' && method === 'POST') {
    if (db.managerPasswordHash) return err(res, 403, 'Manager password is already set.');
    const b = await readBody(req);
    if (!b.password || String(b.password).length < 6) return err(res, 400, 'Pick a password of at least 6 characters.');
    db.managerPasswordHash = hashSecret(String(b.password)); store.save();
    return startManagerSession(res);
  }
  if (p === '/api/manager/login' && method === 'POST') {
    const b = await readBody(req);
    if (!db.managerPasswordHash) return err(res, 409, 'No manager password set yet — use first-run setup.');
    if (!checkSecret(b.password, db.managerPasswordHash)) return err(res, 401, 'Wrong password.');
    return startManagerSession(res);
  }
  if (p === '/api/manager/session') return ok(res, { authed: managerAuthed(req), setupNeeded: !db.managerPasswordHash });
  function startManagerSession(r) {
    const tok = newToken();
    managerSessions.set(tok, Date.now() + 12 * 3600000);
    return send(r, 200, { ok: true }, { 'Set-Cookie': `mgr=${tok}; HttpOnly; Path=/; SameSite=Lax; Max-Age=43200` });
  }

  // ----- employee binding (single-use personal link) -----
  if (p === '/api/bind' && method === 'POST') {
    const b = await readBody(req);
    const emp = db.employees.find((e) => e.active && e.linkToken && e.linkToken === b.token);
    if (!emp) return err(res, 404, 'That personal link is no longer valid. Ask your manager for a new one.');
    emp.linkToken = newToken(); // single-use: the link that was just used dies
    const deviceToken = newToken();
    emp.deviceTokens.push({ hash: sha(deviceToken), createdAt: Date.now() });
    store.save();
    return ok(res, { employee: { id: emp.id, name: emp.name, role: emp.role || '', hasPin: !!emp.pinHash }, deviceToken });
  }

  // ----- employee endpoints (device token) -----
  if (p.startsWith('/api/me') || p === '/api/punch' || p === '/api/sites' || p === '/api/resolve-tag') {
    const emp = deviceEmployee(req);
    if (!emp) return err(res, 401, 'This phone is not linked yet.');
    if (p === '/api/sites') return ok(res, { sites: db.sites.filter((s) => s.active).map(pubSite) });
    if (p === '/api/resolve-tag') {
      const site = db.sites.find((s) => s.active && s.tagId && s.tagId === url.searchParams.get('tag'));
      return site ? ok(res, { site: pubSite(site) }) : err(res, 404, 'That tag does not match a job site.');
    }
    if (p === '/api/me') {
      const st = statusOf(emp.id);
      const today = localDateKey(Date.now(), TIMEZONE);
      const mine = db.punches.filter((x) => x.employeeId === emp.id)
        .filter((x) => localDateKey(x.ts, TIMEZONE) === today)
        .sort((a, b) => a.seq - b.seq).map(pubPunch);
      return ok(res, { employee: { id: emp.id, name: emp.name, role: emp.role || '', hasPin: !!emp.pinHash }, status: st.status, statusSince: st.since, siteId: st.siteId, todaysPunches: mine });
    }
    if (p === '/api/me/schedule') {
      const from = url.searchParams.get('from'), to = url.searchParams.get('to');
      const rows = db.shifts.filter((s) => s.employeeId === emp.id && s.date >= from && s.date <= to)
        .sort((a, b) => (a.date + a.start).localeCompare(b.date + b.start)).map(pubShift);
      return ok(res, { shifts: rows });
    }
    if (p === '/api/punch' && method === 'POST') {
      const b = await readBody(req);
      const site = db.sites.find((s) => s.id === b.siteId && s.active);
      if (!site) return err(res, 400, 'Pick a job site first (tap the site tag).');
      const st = statusOf(emp.id);
      if (!TRANSITIONS[st.status].includes(b.type)) {
        return err(res, 409, `Can't do that punch right now — you're currently ${st.status.replace('_', ' ')}.`);
      }
      if (emp.pinHash && !checkSecret(b.pin, emp.pinHash)) return err(res, 401, 'Wrong PIN.');
      if (!b.photo) return err(res, 400, 'A photo is required for every punch.');
      if (typeof b.lat !== 'number' || typeof b.lng !== 'number') return err(res, 400, 'Location is required — allow GPS and try again.');
      const dist = haversineFt(b.lat, b.lng, site.lat, site.lng);
      if (dist > site.radiusFt) {
        logAttempt(emp, site, b, dist); // record + alert before refusing
        return err(res, 403, `Outside the geofence for ${site.name}: you're ${dist.toLocaleString()} ft away (limit ${site.radiusFt} ft). Punch refused.`);
      }
      const punch = addPunch({
        employeeId: emp.id, siteId: site.id, type: b.type, ts: Date.now(),
        note: '', photoFile: null, distanceFt: dist, withinFence: true, managerEntry: false,
      });
      const photoFile = savePhoto(punch.id, String(b.photo).replace(/^data:image\/\w+;base64,/, ''));
      if (!photoFile) { db.punches = db.punches.filter((x) => x.id !== punch.id); store.save(); return err(res, 400, "That photo couldn't be read — please retake it."); }
      punch.photoFile = photoFile;
      store.save();
      return ok(res, { punch: pubPunch(punch), status: statusOf(emp.id).status });
    }
    return err(res, 404, 'Not found.');
  }

  // ----- photos (manager cookie, or the owning employee's device) -----
  if (p.startsWith('/api/photos/')) {
    const name = path.basename(p);
    const punch = db.punches.find((x) => x.photoFile === name);
    const attempt = punch ? null : db.attempts.find((x) => x.photoFile === name);
    if (!punch && !attempt) return err(res, 404, 'No such photo.');
    const ownerId = punch ? punch.employeeId : attempt.employeeId;
    const emp = deviceEmployee(req);
    if (!managerAuthed(req) && !(emp && emp.id === ownerId)) return err(res, 401, 'Not authorized.');
    const file = path.join(store.photosDir, name);
    if (!fs.existsSync(file)) return err(res, 404, 'Photo file missing.');
    res.writeHead(200, { 'Content-Type': name.endsWith('.png') ? 'image/png' : 'image/jpeg', 'Cache-Control': 'private, max-age=3600' });
    return res.end(fs.readFileSync(file));
  }

  // ----- manager endpoints -----
  if (p.startsWith('/api/manager/')) {
    if (!managerAuthed(req)) return err(res, 401, 'Manager login required.');
    const b = method === 'GET' ? {} : await readBody(req).catch(() => ({}));

    // employees
    if (p === '/api/manager/employees' && method === 'GET') return ok(res, { employees: db.employees.map(pubEmployee) });
    if (p === '/api/manager/employees' && method === 'POST') {
      if (!b.name) return err(res, 400, 'Name is required.');
      const e = { id: store.id(), name: String(b.name), role: String(b.role || ''), active: true, pinHash: b.pin ? hashSecret(String(b.pin)) : null, linkToken: newToken(), deviceTokens: [] };
      db.employees.push(e); store.save(); return ok(res, { employee: pubEmployee(e) });
    }
    const empMatch = p.match(/^\/api\/manager\/employees\/(\d+)(\/link|\/link\/reset|\/active)?$/);
    if (empMatch) {
      const e = db.employees.find((x) => x.id === Number(empMatch[1]));
      if (!e) return err(res, 404, 'No such employee.');
      const sub = empMatch[2];
      if (sub === '/link' && method === 'GET') {
        if (!e.linkToken) { e.linkToken = newToken(); store.save(); }
        return ok(res, { link: `${baseUrl(req)}/?me=${e.linkToken}` });
      }
      if (sub === '/link/reset' && method === 'POST') { e.linkToken = newToken(); store.save(); return ok(res, { link: `${baseUrl(req)}/?me=${e.linkToken}` }); }
      if (sub === '/active' && method === 'POST') { e.active = !!b.active; store.save(); return ok(res, { employee: pubEmployee(e) }); }
      if (!sub && method === 'PUT') {
        if (b.name) e.name = String(b.name);
        if (b.role !== undefined) e.role = String(b.role);
        if (b.active !== undefined) e.active = !!b.active;
        if (b.clearPin) e.pinHash = null; else if (b.pin) e.pinHash = hashSecret(String(b.pin));
        store.save(); return ok(res, { employee: pubEmployee(e) });
      }
    }
    // sites
    if (p === '/api/manager/sites' && method === 'GET') return ok(res, { sites: db.sites.map(pubSite) });
    if (p === '/api/manager/sites' && method === 'POST') {
      if (!b.name) return err(res, 400, 'Name is required.');
      const s = { id: store.id(), name: String(b.name), address: String(b.address || ''), lat: Number(b.lat) || 0, lng: Number(b.lng) || 0, radiusFt: Number(b.radiusFt) || 400, tagId: String(b.tagId || ''), active: true };
      db.sites.push(s); store.save(); return ok(res, { site: pubSite(s) });
    }
    const siteMatch = p.match(/^\/api\/manager\/sites\/(\d+)$/);
    if (siteMatch && method === 'PUT') {
      const s = db.sites.find((x) => x.id === Number(siteMatch[1]));
      if (!s) return err(res, 404, 'No such site.');
      Object.assign(s, {
        name: b.name !== undefined ? String(b.name) : s.name,
        address: b.address !== undefined ? String(b.address) : s.address,
        lat: b.lat !== undefined ? Number(b.lat) : s.lat,
        lng: b.lng !== undefined ? Number(b.lng) : s.lng,
        radiusFt: b.radiusFt !== undefined ? Number(b.radiusFt) : s.radiusFt,
        tagId: b.tagId !== undefined ? String(b.tagId) : s.tagId,
        active: b.active !== undefined ? !!b.active : s.active,
      });
      store.save(); return ok(res, { site: pubSite(s) });
    }
    // board + punches
    if (p === '/api/manager/board' && method === 'GET') {
      const onSite = db.employees.filter((e) => e.active).map((e) => {
        const st = statusOf(e.id);
        return st.status !== 'off' ? { employee: pubEmployee(e), status: st.status, since: st.since, siteId: st.siteId, clockInPhotoUrl: st.lastIn && st.lastIn.photoFile ? `/api/photos/${st.lastIn.photoFile}` : null } : null;
      }).filter(Boolean);
      const recent = [...db.punches].sort((a, b) => b.seq - a.seq).slice(0, 60).map(pubPunch);
      return ok(res, { onSite, recent });
    }
    // outside-fence attempts + phone alerts (topic is manager-only)
    if (p === '/api/manager/attempts' && method === 'GET') {
      const attempts = [...db.attempts].sort((a, b) => b.seq - a.seq).slice(0, 100).map(pubAttempt);
      return ok(res, { attempts, alertTopic: alertTopic(), ntfyBaseUrl: NTFY_BASE_URL });
    }
    if (p === '/api/manager/test-alert' && method === 'POST') {
      const sent = await postNtfy('Test alert from your Clock In app', 'Clock-in alert: test');
      if (!sent) return err(res, 502, 'Could not reach the alert service. Check the connection and try again.');
      return ok(res, { ok: true, topic: alertTopic() });
    }
    if (p === '/api/manager/clock-out' && method === 'POST') {
      const e = db.employees.find((x) => x.id === b.employeeId);
      if (!e) return err(res, 404, 'No such employee.');
      const st = statusOf(e.id);
      if (st.status === 'off') return err(res, 409, `${e.name} isn't clocked in right now.`);
      const ts = b.ts ? Number(b.ts) : Date.now();
      if (st.lastIn && ts <= st.lastIn.ts) return err(res, 400, 'Clock-out time must be after the clock-in time.');
      const punch = addPunch({ employeeId: e.id, siteId: st.siteId || st.lastIn?.siteId, type: 'out', ts, note: b.note || 'Manager clock-out (forgot to clock out)', photoFile: null, distanceFt: null, withinFence: null, managerEntry: true });
      store.save(); return ok(res, { punch: pubPunch(punch) });
    }
    if (p === '/api/manager/punches' && method === 'POST') {
      const types = ['in', 'out', 'lunch_start', 'lunch_end', 'break_start', 'break_end'];
      if (!types.includes(b.type)) return err(res, 400, 'Bad punch type.');
      const punch = addPunch({ employeeId: Number(b.employeeId), siteId: Number(b.siteId), type: b.type, ts: Number(b.ts), note: b.note || 'Manager entry (missed punch)', photoFile: null, distanceFt: null, withinFence: null, managerEntry: true });
      store.save(); return ok(res, { punch: pubPunch(punch) });
    }
    const punchMatch = p.match(/^\/api\/manager\/punches\/(\d+)$/);
    if (punchMatch && method === 'PUT') {
      const x = db.punches.find((q) => q.id === Number(punchMatch[1]));
      if (!x) return err(res, 404, 'No such punch.');
      if (b.employeeId !== undefined) x.employeeId = Number(b.employeeId);
      if (b.siteId !== undefined) x.siteId = Number(b.siteId);
      if (b.type) x.type = b.type;
      if (b.ts !== undefined) x.ts = Number(b.ts);
      if (b.note !== undefined) x.note = String(b.note);
      store.save(); return ok(res, { punch: pubPunch(x) });
    }
    if (punchMatch && method === 'DELETE') {
      const x = db.punches.find((q) => q.id === Number(punchMatch[1]));
      if (x && x.photoFile) { try { fs.unlinkSync(path.join(store.photosDir, x.photoFile)); } catch {} }
      db.punches = db.punches.filter((q) => q.id !== Number(punchMatch[1]));
      store.save(); return ok(res, { ok: true });
    }
    // schedule
    if (p === '/api/manager/shifts' && method === 'GET') {
      const rows = db.shifts.filter((s) => s.date >= url.searchParams.get('from') && s.date <= url.searchParams.get('to'))
        .sort((a, b) => (a.date + a.start).localeCompare(b.date + b.start)).map(pubShift);
      return ok(res, { shifts: rows });
    }
    if (p === '/api/manager/shifts' && method === 'POST') {
      if (!(b.end > b.start)) return err(res, 400, 'Shift end time must be after its start time.');
      const s = { id: store.id(), employeeId: Number(b.employeeId), siteId: Number(b.siteId), date: b.date, start: b.start, end: b.end, note: b.note || '' };
      db.shifts.push(s); store.save(); return ok(res, { shift: pubShift(s) });
    }
    const shiftMatch = p.match(/^\/api\/manager\/shifts\/(\d+)$/);
    if (shiftMatch && method === 'PUT') {
      const s = db.shifts.find((x) => x.id === Number(shiftMatch[1]));
      if (!s) return err(res, 404, 'No such shift.');
      const merged = { ...s, ...b };
      if (!(merged.end > merged.start)) return err(res, 400, 'Shift end time must be after its start time.');
      Object.assign(s, { employeeId: Number(merged.employeeId), siteId: Number(merged.siteId), date: merged.date, start: merged.start, end: merged.end, note: merged.note || '' });
      store.save(); return ok(res, { shift: pubShift(s) });
    }
    if (shiftMatch && method === 'DELETE') {
      db.shifts = db.shifts.filter((x) => x.id !== Number(shiftMatch[1]));
      store.save(); return ok(res, { ok: true });
    }
    // pay period
    if (p === '/api/manager/payperiod' && method === 'GET') {
      const report = payPeriodReport(db, url.searchParams.get('start'), url.searchParams.get('end'), TIMEZONE);
      if (url.searchParams.get('format') === 'csv') {
        const lines = ['Employee,Date,Gross Hours,Lunch Hours,Break Hours,Paid Hours'];
        for (const e of report.employees) for (const d of e.days) lines.push(`"${e.name}",${d.date},${d.grossH},${d.lunchH},${d.breakH},${d.paidH}`);
        for (const e of report.employees) lines.push(`"${e.name} TOTAL",${report.startDate} to ${report.endDate},${e.grossH},${e.lunchH},${e.breakH},${e.paidH}`);
        lines.push(`CREW TOTAL,,${report.totals.grossH},${report.totals.lunchH},${report.totals.breakH},${report.totals.paidH}`);
        return send(res, 200, lines.join('\n'), { 'Content-Type': 'text/csv', 'Content-Disposition': `attachment; filename="payperiod-${report.startDate}.csv"` });
      }
      return ok(res, report);
    }
    if (p === '/api/manager/timesheet' && method === 'GET') {
      const days = Number(url.searchParams.get('days') || 14);
      const cutoff = localDateKey(Date.now() - (days - 1) * 86400000, TIMEZONE);
      const rows = db.employees.map((e) => {
        const d = computeHours(db.punches.filter((x) => x.employeeId === e.id), TIMEZONE).filter((x) => x.date >= cutoff);
        const paid = round2(d.reduce((a, x) => a + x.paidH, 0));
        return { employee: pubEmployee(e), paidHours: paid, days: d };
      });
      return ok(res, { rows });
    }
    return err(res, 404, 'Not found.');
  }

  // ----- static frontend -----
  const pub = path.join(__dirname, 'public');
  let file = p === '/' ? path.join(pub, 'index.html') : path.join(pub, path.normalize(p).replace(/^\/+/, ''));
  if (!file.startsWith(pub) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
    file = path.join(pub, 'index.html'); // SPA fallback (keeps ?tag= / ?me= URLs working)
  }
  res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' });
  res.end(fs.readFileSync(file));
}

const server = http.createServer((req, res) => {
  handle(req, res).catch((e) => { console.error(e); if (!res.headersSent) err(res, 500, 'Server error: ' + e.message); });
});
server.listen(PORT, () => console.log(`Employee Clock In listening on port ${PORT} (data: ${DATA_DIR})`));
