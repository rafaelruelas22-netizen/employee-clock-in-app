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
const { payPeriodReport, computeHours, localDateKey, round2, splitOvertime } = require('./lib/hours');
const { buildPdf } = require('./lib/pdf');
const { buildXlsx } = require('./lib/xlsx');
const { translateText } = require('./lib/translate');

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
const TAG_TAP_WINDOW_MS = 5 * 60000; // a fresh NFC tag tap authorizes one clock-in/out at a tagged site for 5 minutes

const store = new Store(DATA_DIR);
const db = store.db;

// ---------- seed ----------
if (!db.sites.length) {
  db.sites.push({
    id: store.id(), name: 'Oakwood Club',
    address: '4000 Mount Diablo Blvd Lafayette, CA 94549 United States',
    lat: 37.8901, lng: -122.1491, radiusFt: 500,
    tagId: '53:02:59:4D:74:00:01', active: true, customerId: null,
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

// Manager sessions expire after 30 minutes of INACTIVITY (sliding):
// every authenticated manager request refreshes lastSeen, so normal
// use — tapping around, the app polling — keeps the manager signed in
// indefinitely, and only 30 truly idle minutes log him out. There is
// no absolute lifetime; the cookie carries a generous 7-day Max-Age
// so the browser never cuts a session off before this server-side
// rule does (the cookie alone grants nothing past this check).
// MGR_IDLE_MS exists only so the test suite can shrink the window.
const MGR_IDLE_MS = Number(process.env.MGR_IDLE_MS) > 0 ? Number(process.env.MGR_IDLE_MS) : 30 * 60000;
const managerSessions = new Map(); // token -> { lastSeen }
function managerAuthed(req) {
  const cookie = (req.headers.cookie || '').split(';').map((s) => s.trim())
    .find((s) => s.startsWith('mgr='));
  if (!cookie) return false;
  const tok = cookie.slice(4);
  const sess = managerSessions.get(tok);
  if (!sess) return false;
  const now = Date.now();
  if (now - sess.lastSeen > MGR_IDLE_MS) { managerSessions.delete(tok); return false; }
  sess.lastSeen = now;
  return true;
}
function deviceEmployee(req) {
  const m = (req.headers.authorization || '').match(/^Device (.+)$/);
  if (!m) return null;
  const hash = sha(m[1]);
  return db.employees.find((e) => e.active && e.deviceTokens.some((d) => d.hash === hash)) || null;
}

// Employee PIN-login sessions: a SEPARATE cookie (emp=) from the manager
// cookie (mgr=), so the two can never collide. A PIN session is an
// alternative credential for the employee APIs only — it never grants
// manager access, never creates a device binding, and never touches the
// employee's personal link token.
const employeeSessions = new Map(); // token -> {employeeId, expiresAt, fieldMode?}
function sessionRecord(req) {
  const cookie = (req.headers.cookie || '').split(';').map((s) => s.trim())
    .find((s) => s.startsWith('emp='));
  if (!cookie) return null;
  const tok = cookie.slice(4);
  const sess = employeeSessions.get(tok);
  if (!sess || sess.expiresAt < Date.now()) { employeeSessions.delete(tok); return null; }
  return sess;
}
function sessionEmployee(req) {
  const sess = sessionRecord(req);
  if (!sess) return null;
  return db.employees.find((e) => e.active && e.id === sess.employeeId) || null;
}
// Employee credential for the employee APIs: device binding OR PIN
// session. An explicit session (a PIN login, or a manager-minted
// field-work session) is the most recent deliberate sign-in, so it
// wins over a passive device binding saved on the same phone —
// otherwise a phone bound to one employee would silently shadow
// whoever actually logged in (and apply THAT employee's tap gate).
// Device-only and session-only requests are unaffected.
const currentEmployee = (req) => sessionEmployee(req) || deviceEmployee(req);
// Field-work sessions are ordinary employee sessions minted by the
// manager for his own field profile (POST /api/manager/field-session).
// They carry a mode — 'gc' or 'janitor' — that shapes THIS session's
// work-order access exactly the way a team would, without touching the
// record's team or any real employee's access.
const fieldModeOf = (req) => { const s = sessionRecord(req); return s && s.fieldMode ? s.fieldMode : null; };
// Work-order gate for the employee routes: a Janitorial-team employee
// is always blocked, and so is a field session in janitor mode (even
// when the field profile's record is GC team — the mode is the point).
const woBlocked = (req, emp) => isJanitorial(emp) || fieldModeOf(req) === 'janitor';
// Tag-tap gate for clock-in / clock-out at tagged sites: the fresh
// tap requirement binds ONLY Janitorial sessions. For a field-work
// session the MODE alone decides (GC mode = GC rules, even when the
// field record's own team is Janitorial; janitor mode = tap, even on
// a GC record) — the mode is what Rafael picked for this session.
// For ordinary sessions the record's team decides. GC sessions punch
// with photo + in-fence GPS only; the geofence applies to everyone.
const tapRequiredFor = (req, emp) => {
  const mode = fieldModeOf(req);
  if (mode) return mode === 'janitor';
  return isJanitorial(emp);
};
// PIN login lockout: after 5 consecutive wrong PINs for one employee,
// PIN login for that employee locks for 5 minutes.
const pinLoginFails = new Map(); // employeeId -> {count, lockedUntil}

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

// Teams: 'gc' has full access including work orders; 'janitorial' has
// NO work-order access at all (enforced server-side on every WO route,
// for device tokens and PIN sessions alike). Anything that isn't
// explicitly 'janitorial' is GC — the store migration guarantees the
// field, and this default means a missing value never locks anyone out.
const teamOf = (e) => (e && e.team === 'janitorial' ? 'janitorial' : 'gc');
const isJanitorial = (e) => teamOf(e) === 'janitorial';
const pubEmployee = (e) => ({ id: e.id, name: e.name, role: e.role || '', team: teamOf(e), active: e.active, hasPin: !!e.pinHash, pinViewable: !!e.pinEnc, lang: e.lang || 'en' });
// Employee-facing view of an employee record (bind, PIN login/session,
// /api/me). The team name/value NEVER leaves through here: employees
// see no team names and no team options. The client only learns whether
// work orders are available to this person (canWorkOrders) — all it
// needs to decide whether to render the Work Orders tab. Team
// enforcement stays server-side (isJanitorial above) regardless of
// what any client does with the flag. Manager endpoints keep using
// pubEmployee, which does carry the team for the manager Team tab.
const pubEmployeeSelf = (e, canWorkOrders) => ({ id: e.id, name: e.name, role: e.role || '', active: e.active, hasPin: !!e.pinHash, lang: e.lang || 'en', canWorkOrders: canWorkOrders !== undefined ? canWorkOrders : !isJanitorial(e) });
// The employee payload for THIS request. A field-work session reports
// canWorkOrders from its MODE (GC mode -> work orders shown, janitor
// mode -> hidden) and carries fieldMode so the client can render the
// field-work banner. Regular sessions (device link, PIN login) keep
// the team-derived shape with no fieldMode key at all.
function selfPayloadFor(req, e) {
  const mode = fieldModeOf(req);
  const base = mode ? { ...pubEmployeeSelf(e, mode === 'gc'), fieldMode: mode } : pubEmployeeSelf(e);
  // Whether THIS session must tap the site tag to clock in/out
  // (Janitorial sessions only — see tapRequiredFor). A boolean, never
  // a team name: employees still see no team names anywhere.
  return { ...base, tagTapRequired: tapRequiredFor(req, e) };
}
// Sites carry their customer's NAME for display (employee payloads
// included) — never the customer's contact details, which stay
// manager-only on the customer record itself.
const pubSite = (s) => ({ ...s, customerId: s.customerId ?? null, customerName: customerName(s.customerId) });
const pubPunch = (p) => ({
  ...p,
  photoUrl: p.photoFile ? `/api/photos/${p.photoFile}` : null,
  employeeName: (db.employees.find((e) => e.id === p.employeeId) || {}).name || '(removed)',
  siteName: (db.sites.find((s) => s.id === p.siteId) || {}).name || '(removed)',
});
// ---------- scheduled shifts: same-day + overnight (night) ----------
// A shift record is { date, start: 'HH:MM', end: 'HH:MM' } where date
// is always the START day. When end < start the shift is a night
// shift that ends the NEXT day (22:00 -> 06:00 = 8h); that is stored
// unambiguously as overnight: true + endDate = date + 1. end == start
// is a zero-length shift and is rejected at write time. Legacy rows
// (written before overnight support, always end > start) derive
// overnight = false from their times alone.
const hmToMin = (t) => { const [h, m] = String(t || '').split(':').map(Number); return (h || 0) * 60 + (m || 0); };
const nextDateKeyOf = (dk) => { const d = new Date(dk + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + 1); return d.toISOString().slice(0, 10); };
const shiftIsOvernight = (s) => s.overnight === true || (s.end && s.start && s.end < s.start);
const shiftEndDate = (s) => s.endDate || (shiftIsOvernight(s) ? nextDateKeyOf(s.date) : s.date);
const shiftDurationMinutes = (s) => { const d = hmToMin(s.end) - hmToMin(s.start); return d + (shiftIsOvernight(s) ? 1440 : 0); };
// Normalize a shift write: returns { overnight, endDate } or null when
// the times are unusable / zero-length.
const shiftTiming = (date, start, end) => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date || '') || !/^\d{2}:\d{2}$/.test(start || '') || !/^\d{2}:\d{2}$/.test(end || '')) return null;
  if (end === start) return null;
  const overnight = end < start;
  return { overnight, endDate: overnight ? nextDateKeyOf(date) : date };
};
const pubShift = (s) => ({
  ...s,
  overnight: shiftIsOvernight(s),
  endDate: shiftEndDate(s),
  durationMinutes: shiftDurationMinutes(s),
  durationHours: Math.round(shiftDurationMinutes(s) / 60 * 100) / 100,
  employeeName: (db.employees.find((e) => e.id === s.employeeId) || {}).name || '(removed)',
  siteName: (db.sites.find((x) => x.id === s.siteId) || {}).name || '(removed)',
});
const baseUrl = (req) => PUBLIC_BASE_URL || `http://${req.headers.host}`;

// ---------- employee payload builders ----------
// The exact shape GET /api/me returns, built for an employee record.
// opts.self overrides the employee sub-payload (a field-work session
// reports its mode there) and opts.woAccess overrides whether a running
// job session is surfaced (work-order access for this request).
function mePayloadFor(emp, opts = {}) {
  const st = statusOf(emp.id);
  const today = localDateKey(Date.now(), TIMEZONE);
  const mine = db.punches.filter((x) => x.employeeId === emp.id)
    .filter((x) => localDateKey(x.ts, TIMEZONE) === today)
    .sort((a, b) => a.seq - b.seq).map(pubPunch);
  const active = activeSessionFor(emp.id);
  const activeWo = active ? db.workOrders.find((w) => w.id === active.workOrderId) : null;
  const woAccess = opts.woAccess !== undefined ? opts.woAccess : !isJanitorial(emp);
  return {
    employee: opts.self || pubEmployeeSelf(emp),
    status: st.status, statusSince: st.since, siteId: st.siteId, todaysPunches: mine,
    // Employees without work-order access (Janitorial team, or a field
    // session in janitor mode) do not see a job session — e.g. one left
    // running from before a team switch (the manager closes it from
    // the WO view).
    activeJobSession: (woAccess && active) ? { id: active.id, workOrderId: active.workOrderId, workOrderTitle: activeWo ? activeWo.title : '(removed)', since: active.startAt } : null,
  };
}

function addPunch({ employeeId, siteId, type, ts, note, photoFile, distanceFt, withinFence, managerEntry, lat, lng }) {
  const p = {
    id: store.id(), seq: store.nextSeq(), employeeId, siteId, type,
    ts, note: note || '', photoFile: photoFile || null,
    distanceFt: distanceFt ?? null, withinFence: withinFence ?? null,
    // The phone's GPS at punch time (null on manager-entered punches,
    // which have no device location) — the manager views show it next
    // to the distance so he can see where each punch came from.
    lat: typeof lat === 'number' ? lat : null, lng: typeof lng === 'number' ? lng : null,
    managerEntry: !!managerEntry, createdAt: Date.now(),
  };
  db.punches.push(p);
  return p;
}

const PUNCH_TYPES = ['in', 'out', 'lunch_start', 'lunch_end', 'break_start', 'break_end'];
const punchSnapshot = (p) => ({
  id: p.id, seq: p.seq, employeeId: p.employeeId, siteId: p.siteId, type: p.type, ts: p.ts,
  note: p.note, photoFile: p.photoFile, managerEntry: !!p.managerEntry,
  lat: p.lat ?? null, lng: p.lng ?? null, distanceFt: p.distanceFt ?? null,
  editedByManager: !!p.editedByManager, editedAt: p.editedAt || null,
});
const punchTitle = (p) => {
  const e = db.employees.find((x) => x.id === p.employeeId);
  const s = db.sites.find((x) => x.id === p.siteId);
  return `${e ? e.name : '(removed)'} — ${p.type} @ ${s ? s.name : '(removed)'}`;
};
// Group one employee's punches into shifts for the correction views
// (Pay Period day detail + delete-whole-shift). Segmentation mirrors
// computeHours: punches in TIMESTAMP order (ties by seq); an 'in' opens
// a shift, its 'out' closes it, and a second 'in' closes the previous
// (never clocked-out) shift. Punches outside any shift form their own
// one-punch group. Group key = id of the group's first punch; group
// date = local date of the first punch (the clock-in date, matching
// how the pay-period sheet attributes days). NOTE: this grouping is
// only for display/correction — live status still derives from
// RECORDED (seq) order in statusOf, never from timestamps.
function punchShifts(employeeId) {
  const mine = db.punches.filter((p) => p.employeeId === employeeId).sort((a, b) => (a.ts - b.ts) || (a.seq - b.seq));
  const groups = [];
  let cur = null;
  const close = () => { if (cur) { groups.push(cur); cur = null; } };
  for (const p of mine) {
    if (p.type === 'in') { close(); cur = { key: p.id, employeeId, punches: [p] }; }
    else if (cur) { cur.punches.push(p); if (p.type === 'out') close(); }
    else groups.push({ key: p.id, employeeId, punches: [p] });
  }
  close();
  for (const g of groups) {
    g.date = localDateKey(g.punches[0].ts, TIMEZONE);
    g.startTs = g.punches[0].ts;
    g.endTs = g.punches[g.punches.length - 1].ts;
  }
  return groups;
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

// ---------- field reports, work orders, job clock, receipts ----------
// Monitor key: generated once and persisted in settings (same pattern as
// the ntfy topic). Manager-only — it is never exposed on employee/public
// endpoints, only in the Manager view and to Muse's scheduled checks.
function monitorKey() {
  if (!db.settings.monitorKey) {
    db.settings.monitorKey = 'monitor-' + crypto.randomBytes(12).toString('hex');
    store.save();
  }
  return db.settings.monitorKey;
}
monitorKey(); // generate + persist on first start

// ---------- viewable PINs (manager-only reveal) ----------
// Login verification uses the salted hash exactly as before. When a
// PIN is set, it is ALSO stored encrypted (pinEnc) so the manager
// can read it back to an employee who forgot it: AES-256-GCM with a
// key generated once and persisted in settings (same pattern as the
// monitor key). The plaintext PIN never lands in db.json (only
// ciphertext), logs, history entries, exports, or any payload except
// the two manager reveal endpoints (per-employee and bulk). PINs set
// before pinEnc existed
// have none and are unrecoverable — the row says so, and setting a
// fresh PIN makes it viewable.
function pinKey() {
  if (!db.settings.pinKey) {
    db.settings.pinKey = crypto.randomBytes(32).toString('hex');
    store.save();
  }
  return Buffer.from(db.settings.pinKey, 'hex');
}
function encryptPin(pin) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', pinKey(), iv);
  const data = Buffer.concat([cipher.update(String(pin), 'utf8'), cipher.final()]);
  return [iv.toString('hex'), cipher.getAuthTag().toString('hex'), data.toString('hex')].join('.');
}
function decryptPin(enc) {
  try {
    const [iv, tag, data] = String(enc || '').split('.');
    if (!iv || !tag || !data) return null;
    const decipher = crypto.createDecipheriv('aes-256-gcm', pinKey(), Buffer.from(iv, 'hex'));
    decipher.setAuthTag(Buffer.from(tag, 'hex'));
    return Buffer.concat([decipher.update(Buffer.from(data, 'hex')), decipher.final()]).toString('utf8');
  } catch { return null; }
}

// Resolve an NFC tag string to its site: exact tagId match first, then
// a case-insensitive one (in-page scan serials don't always arrive in
// the stored tag's casing). Used by /api/resolve-tag and /api/tag-tap.
function siteForTag(tag) {
  if (!tag) return null;
  return db.sites.find((s) => s.active && s.tagId && s.tagId === tag)
    || db.sites.find((s) => s.active && s.tagId && s.tagId.toUpperCase() === String(tag).toUpperCase())
    || null;
}
const empName = (id) => (db.employees.find((e) => e.id === id) || {}).name || '(removed)';
const siteName = (id) => (db.sites.find((s) => s.id === id) || {}).name || '(removed)';
const customerName = (id) => {
  if (id == null) return null;
  const c = db.customers.find((x) => x.id === id);
  return c ? c.name : null;
};
const siteCustomerName = (siteId) => {
  const s = db.sites.find((x) => x.id === siteId);
  return s ? customerName(s.customerId) : null;
};
// Validate a customerId coming from a manager form: undefined = leave
// unchanged, null/'' = unassign, otherwise it must be an existing
// ACTIVE customer.
function validCustomerId(v) {
  if (v === undefined) return { skip: true };
  if (v === null || v === '' || v === 0) return { value: null };
  const c = db.customers.find((x) => x.id === Number(v));
  if (!c || !c.active) return { error: 'That customer does not exist (or is inactive).' };
  return { value: c.id };
}
// Loose email shape check for the AP (accounts payable) email: only
// applied when a value is actually provided.
const looksLikeEmail = (v) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(v || '').trim());
// A single-site customer gets its ONE site auto-created from the
// customer info: name + office address carry over, the geofence starts
// at the standard 500 ft, and lat/lng stay NULL (location not set yet)
// until the manager sets the coordinates on the site. This is the only
// path allowed to create a site without coordinates — the manual site
// forms keep requiring real ones.
function autoSiteForSingleCustomer(c) {
  const s = {
    id: store.id(), name: c.name, address: c.officeAddress || '',
    lat: null, lng: null, radiusFt: 500, tagId: '', active: true, customerId: c.id,
  };
  db.sites.push(s);
  return s;
}
// Adoption: before auto-creating a blank site for a single-site
// customer, look for an EXISTING unassigned site whose name matches
// the customer's name (trimmed, case-insensitive) — e.g. the seeded
// Oakwood Club site. If one exists, LINK it (it keeps its tag,
// geofence, coordinates and history); only a true no-match falls
// back to the blank auto-create.
const sameSiteName = (a, b) => String(a || '').trim().toLowerCase() === String(b || '').trim().toLowerCase();
function findUnassignedSiteByName(name) {
  if (!String(name || '').trim()) return null;
  return db.sites.find((s) => !s.customerId && sameSiteName(s.name, name)) || null;
}
function ensureSingleCustomerSite(c) {
  const match = findUnassignedSiteByName(c.name);
  if (match) { match.customerId = c.id; return { site: match, adopted: true }; }
  return { site: autoSiteForSingleCustomer(c), adopted: false };
}
// A "blank" site is one whose location was never set (lat/lng null) —
// the shape the auto-create produces. A site with real coordinates is
// never auto-removed by the adoption flow.
const siteIsBlank = (s) => s.lat === null || s.lat === undefined || s.lng === null || s.lng === undefined;
// Does anything anywhere point at this site? Used to decide whether a
// replaced blank site can be deleted outright or must be deactivated.
function siteHasReferences(siteId) {
  return db.punches.some((x) => x.siteId === siteId)
    || db.shifts.some((x) => x.siteId === siteId)
    || db.reports.some((x) => x.siteId === siteId)
    || db.workOrders.some((x) => x.siteId === siteId)
    || (Array.isArray(db.attempts) && db.attempts.some((x) => x.siteId === siteId))
    || (Array.isArray(db.tagTaps) && db.tagTaps.some((x) => x.siteId === siteId));
}
// Manager-facing customer record WITH rollup counts across its sites.
function pubCustomer(c) {
  const sites = db.sites.filter((s) => s.customerId === c.id);
  const siteIds = new Set(sites.map((s) => s.id));
  return {
    id: c.id, name: c.name, contactName: c.contactName || '', phone: c.phone || '',
    email: c.email || '', officeAddress: c.officeAddress || '', apEmail: c.apEmail || '',
    siteType: c.siteType === 'single' ? 'single' : 'multi',
    notes: c.notes || '', active: c.active !== false, createdAt: c.createdAt,
    siteCount: sites.length,
    openWorkOrders: db.workOrders.filter((w) => siteIds.has(w.siteId) && (w.status === 'open' || w.status === 'in_progress')).length,
    unreviewedReports: db.reports.filter((r) => siteIds.has(r.siteId) && r.status === 'submitted').length,
  };
}
const photoUrl = (f) => (f ? `/api/photos/${f}` : null);
const money2 = (n) => Math.round(n * 100) / 100;
function savePhotoData(idTag, dataUrl) {
  if (!dataUrl) return null;
  return savePhoto(idTag, String(dataUrl).replace(/^data:image\/\w+;base64,/, ''));
}
function fmtDateTime(ts) {
  return new Intl.DateTimeFormat('en-US', {
    timeZone: TIMEZONE, year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit',
  }).format(new Date(ts));
}
function fmtClock(ts) {
  return new Intl.DateTimeFormat('en-US', { timeZone: TIMEZONE, hour: 'numeric', minute: '2-digit' }).format(new Date(ts));
}

const pubReport = (r) => ({
  id: r.id, employeeId: r.employeeId, employeeName: r.employeeName,
  siteId: r.siteId, siteName: r.siteName, customerName: siteCustomerName(r.siteId), title: r.title, body: r.body,
  lang: r.lang || 'en', titleEn: r.titleEn || null, bodyEn: r.bodyEn || null,
  translationPending: !!r.translationPending,
  photoUrls: (r.photoFiles || []).map(photoUrl), status: r.status,
  createdAt: r.createdAt, reviewedAt: r.reviewedAt || null, editedAt: r.editedAt || null,
});

function sessionsFor(woId) {
  return db.jobSessions.filter((s) => s.workOrderId === woId).sort((a, b) => a.startAt - b.startAt);
}
// Total job time for invoicing: closed sessions, plus the live elapsed
// time of a still-running session (flagged via hasActive).
function woTimeTotals(woId, now = Date.now()) {
  let closedMs = 0, active = null;
  for (const s of sessionsFor(woId)) {
    if (s.endAt) closedMs += Math.max(0, s.endAt - s.startAt); else active = s;
  }
  const activeMs = active ? Math.max(0, now - active.startAt) : 0;
  return {
    closedMinutes: Math.round(closedMs / 60000),
    totalMinutes: Math.round((closedMs + activeMs) / 60000),
    totalHours: round2((closedMs + activeMs) / 3600000),
    hasActive: !!active, activeSessionId: active ? active.id : null,
  };
}
function receiptsFor(woId) {
  return db.receipts.filter((r) => r.workOrderId === woId).sort((a, b) => a.date - b.date);
}
function materialsSubtotal(woId) {
  return money2(receiptsFor(woId).reduce((a, r) => a + r.amount, 0));
}
function isOverdue(wo) {
  return !!wo.dueDate && wo.dueDate < localDateKey(Date.now(), TIMEZONE)
    && wo.status !== 'completed' && wo.status !== 'cancelled';
}
const pubSession = (s) => ({
  id: s.id, workOrderId: s.workOrderId, employeeId: s.employeeId, employeeName: empName(s.employeeId),
  startAt: s.startAt, endAt: s.endAt || null, note: s.note || '',
  startLat: s.startLat ?? null, startLng: s.startLng ?? null,
  endLat: s.endLat ?? null, endLng: s.endLng ?? null,
  autoClosed: !!s.autoClosed, managerClosed: !!s.managerClosed,
  durationMinutes: s.endAt ? Math.round((s.endAt - s.startAt) / 60000) : null,
});
const pubReceipt = (r) => ({
  id: r.id, workOrderId: r.workOrderId, employeeId: r.employeeId, creatorName: r.byManager ? 'Manager' : empName(r.employeeId),
  amount: r.amount, vendor: r.vendor || '', note: r.note || '',
  noteEn: r.noteEn || null, notePending: !!r.notePending, date: r.date,
  photoUrl: photoUrl(r.photoFile), createdAt: r.createdAt,
});
function pubWorkOrder(wo, detail = false, lang = 'en') {
  const totals = woTimeTotals(wo.id);
  const es = lang === 'es';
  const out = {
    id: wo.id, siteId: wo.siteId, siteName: siteName(wo.siteId), customerName: siteCustomerName(wo.siteId),
    // ES viewers get the cached Spanish title/description (generated on
    // create/edit — never translated per view); English originals ride
    // along as titleEn/descriptionEn.
    title: es ? (wo.titleEs || wo.title) : wo.title,
    titleEn: wo.title, titleEs: wo.titleEs || null,
    description: es ? (wo.descriptionEs || wo.description || '') : (wo.description || ''),
    descriptionEn: wo.description || '', descriptionEs: wo.descriptionEs || null,
    translationPending: !!wo.translationPending,
    assignedEmployeeId: woAssignees(wo)[0] || null, assignedEmployeeIds: woAssignees(wo),
    assigneeName: assigneeLabel(wo), assigneeNames: assigneeNames(wo),
    // Per-assignee team info so the manager UI can mark an assignee who
    // was switched to the Janitorial team: the assignment stays on the
    // record, but that employee has no access (noAccess: true).
    assignees: woAssignees(wo).map((id) => {
      const e = db.employees.find((x) => x.id === id);
      return { id, name: empName(id), team: e ? teamOf(e) : 'gc', noAccess: !!e && isJanitorial(e) };
    }),
    dueDate: wo.dueDate || null, priority: wo.priority, status: wo.status,
    createdAt: wo.createdAt, completedAt: wo.completedAt || null,
    completedBy: wo.completedBy ? empName(wo.completedBy) : null,
    closedByManager: !!wo.closedByManager,
    completionNote: wo.completionNote || '',
    completionNoteEn: wo.completionNoteEn || null,
    completionPhotoUrl: photoUrl(wo.completionPhotoFile),
    overdue: isOverdue(wo),
    totalMinutes: totals.totalMinutes, closedMinutes: totals.closedMinutes,
    totalHours: totals.totalHours, hasActiveSession: totals.hasActive,
    activeSessionId: totals.activeSessionId,
    perTechTotals: perTechTotals(wo.id),
    materialsSubtotal: materialsSubtotal(wo.id),
  };
  out.refPhotoCount = refPhotosFor(wo).length;
  if (detail) {
    out.sessions = sessionsFor(wo.id).map(pubSession);
    out.receipts = receiptsFor(wo.id).map(pubReceipt);
    out.photos = woPhotosFor(wo.id).map(pubWoPhoto);
    out.refPhotos = refPhotosFor(wo).map(pubRefPhoto);
  }
  return out;
}
function activeSessionFor(employeeId) {
  return db.jobSessions.find((s) => s.employeeId === employeeId && !s.endAt) || null;
}
// Work orders have 1+ assignees (assignedEmployeeIds). Older records
// may carry a single assignedEmployeeId — normalize on read.
function woAssignees(wo) {
  if (Array.isArray(wo.assignedEmployeeIds) && wo.assignedEmployeeIds.length) return wo.assignedEmployeeIds;
  return wo.assignedEmployeeId ? [wo.assignedEmployeeId] : [];
}
function isAssigned(wo, employeeId) { return woAssignees(wo).includes(employeeId); }
function assigneeNames(wo) { return woAssignees(wo).map(empName); }
function assigneeLabel(wo) { return assigneeNames(wo).join(' + '); }
// Per-tech job-time breakdown for a work order (feeds invoicing).
function perTechTotals(woId, now = Date.now()) {
  const byEmp = new Map();
  for (const s of sessionsFor(woId)) {
    const ms = Math.max(0, (s.endAt || now) - s.startAt);
    const cur = byEmp.get(s.employeeId) || { closedMs: 0, totalMs: 0 };
    cur.totalMs += ms;
    if (s.endAt) cur.closedMs += ms;
    byEmp.set(s.employeeId, cur);
  }
  return [...byEmp.entries()].map(([employeeId, v]) => ({
    employeeId, name: empName(employeeId),
    closedMinutes: Math.round(v.closedMs / 60000),
    totalMinutes: Math.round(v.totalMs / 60000),
    totalHours: round2(v.totalMs / 3600000),
  })).sort((a, b) => a.name.localeCompare(b.name));
}
// ----- work order photos (gallery: multiple, attachable any time) -----
const pubWoPhoto = (p) => ({
  id: p.id, workOrderId: p.workOrderId, employeeId: p.employeeId,
  uploaderName: p.byManager ? 'Manager' : empName(p.employeeId),
  caption: p.caption || '', photoUrl: photoUrl(p.photoFile), createdAt: p.createdAt,
});
function woPhotosFor(woId) {
  return db.woPhotos.filter((p) => p.workOrderId === woId).sort((a, b) => a.createdAt - b.createdAt || a.id - b.id);
}
// Adds 1..10 photos to a work order and logs ONE photo_added history
// entry carrying the count. Returns {photos} or {error}.
function addWoPhotos(wo, uploaderId, byManager, actorFields, b) {
  const list = Array.isArray(b.photos) ? b.photos.slice(0, 10) : (b.photo ? [b.photo] : []);
  if (!list.length) return { error: 'Add at least one photo.' };
  const made = [];
  for (const data of list) {
    const rec = {
      id: store.id(), workOrderId: wo.id, employeeId: uploaderId, byManager: !!byManager,
      caption: String(b.caption || ''), photoFile: null, createdAt: Date.now(),
    };
    rec.photoFile = savePhotoData('wo-photo-' + rec.id, data);
    if (rec.photoFile) { db.woPhotos.push(rec); made.push(rec); }
  }
  if (!made.length) return { error: "Those photos couldn't be read — please retake them." };
  logHistory({ ...actorFields, entityType: 'wo_photo', entityId: made[0].id, workOrderId: wo.id, entityTitle: wo.title, action: 'photo_added', changes: { count: { from: null, to: made.length } } });
  return { photos: made };
}
function removeWoPhoto(photo, actorFields) {
  const snap = { ...photo };
  if (photo.photoFile) { try { fs.unlinkSync(path.join(store.photosDir, photo.photoFile)); } catch {} }
  db.woPhotos = db.woPhotos.filter((x) => x.id !== photo.id);
  const wo = db.workOrders.find((w) => w.id === photo.workOrderId);
  logHistory({ ...actorFields, entityType: 'wo_photo', entityId: snap.id, workOrderId: snap.workOrderId, entityTitle: wo ? wo.title : '', action: 'photo_deleted', snapshot: snap });
}
// ----- reference photos (from the client, attached by the manager) -----
// Stored on the work order itself (wo.refPhotos) so the crew sees what
// to look for. Visually and structurally distinct from worker job
// photos (db.woPhotos). Manager-only to add/remove.
const pubRefPhoto = (rp) => ({
  id: rp.id, caption: rp.caption || '', addedBy: rp.addedBy || 'Manager',
  at: rp.at, photoUrl: photoUrl(rp.file),
});
function refPhotosFor(wo) { return Array.isArray(wo.refPhotos) ? wo.refPhotos : []; }
// Adds 1..10 reference photos to a work order and logs ONE
// ref_photo_added history entry carrying the count. Returns {photos} or {error}.
function addRefPhotos(wo, actorFields, b) {
  const list = Array.isArray(b.refPhotos) ? b.refPhotos.slice(0, 10)
    : Array.isArray(b.photos) ? b.photos.slice(0, 10)
    : (b.photo ? [b.photo] : []);
  if (!list.length) return { photos: [] };
  if (!Array.isArray(wo.refPhotos)) wo.refPhotos = [];
  const captions = Array.isArray(b.refPhotoCaptions) ? b.refPhotoCaptions : [];
  const made = [];
  list.forEach((data, i) => {
    const rec = {
      id: store.id(), file: null,
      caption: String(captions[i] ?? b.caption ?? ''),
      addedBy: 'Manager', at: Date.now(),
    };
    rec.file = savePhotoData('wo-ref-' + rec.id, data);
    if (rec.file) { wo.refPhotos.push(rec); made.push(rec); }
  });
  if (!made.length && list.length) return { error: "Those photos couldn't be read — please retake them." };
  if (made.length) {
    logHistory({ ...actorFields, entityType: 'wo_ref_photo', entityId: made[0].id, workOrderId: wo.id, entityTitle: wo.title, action: 'ref_photo_added', changes: { count: { from: null, to: made.length } } });
  }
  return { photos: made };
}
function removeRefPhoto(wo, refPhoto, actorFields) {
  const snap = { ...refPhoto };
  if (refPhoto.file) { try { fs.unlinkSync(path.join(store.photosDir, refPhoto.file)); } catch {} }
  wo.refPhotos = refPhotosFor(wo).filter((x) => x.id !== refPhoto.id);
  logHistory({ ...actorFields, entityType: 'wo_ref_photo', entityId: snap.id, workOrderId: wo.id, entityTitle: wo.title, action: 'ref_photo_deleted', snapshot: snap });
}
// Shared by the employee and manager receipt routes. Returns {receipt}
// or {error}. Amount must be a number > 0; the photo is required.
// creatorId is the employee id, or null when the manager adds it.
function addReceipt(wo, creatorId, b) {
  const amount = Number(b.amount);
  if (!Number.isFinite(amount) || amount <= 0) return { error: 'Receipt amount must be a number greater than zero.' };
  if (!b.photo) return { error: 'A photo of the receipt is required.' };
  const receipt = {
    id: store.id(), workOrderId: wo.id, employeeId: creatorId, byManager: creatorId == null,
    amount: money2(amount), vendor: String(b.vendor || ''), note: String(b.note || ''),
    noteEn: null, notePending: false,
    date: b.date ? Number(b.date) : Date.now(), photoFile: null, createdAt: Date.now(),
  };
  if (!Number.isFinite(receipt.date)) receipt.date = Date.now();
  receipt.photoFile = savePhotoData('rcpt-' + receipt.id, b.photo);
  if (!receipt.photoFile) return { error: "That receipt photo couldn't be read — please retake it." };
  db.receipts.push(receipt);
  return { receipt };
}
// Receipt notes written in Spanish get an English translation stored
// alongside (original preserved). Failure marks notePending for retry.
async function maybeTranslateReceiptNote(receipt, b) {
  if (b && b.lang === 'es' && receipt.note) {
    const en = await translateCached(receipt.note, 'es', 'en');
    if (en) receipt.noteEn = en; else receipt.notePending = true;
  }
}
function deleteReceipt(receipt) {
  if (receipt.photoFile) { try { fs.unlinkSync(path.join(store.photosDir, receipt.photoFile)); } catch {} }
  db.receipts = db.receipts.filter((r) => r.id !== receipt.id);
}

// ---------- drafts (autosaved, unsubmitted form data) ----------
// A draft never changes any status; it is cleared only when the item it
// belongs to is actually submitted.
const pubDraft = (d) => ({ id: d.id, workOrderId: d.workOrderId, kind: d.kind, fields: d.fields, updatedAt: d.updatedAt });
function clearDraft(employeeId, workOrderId, kind) {
  db.drafts = db.drafts.filter((d) => !(d.employeeId === employeeId && d.workOrderId === workOrderId && d.kind === kind));
}

// ---------- history / audit log (manager-only, append-only) ----------
// Every mutation to work orders, reports, job sessions, receipts and
// punches (corrections included) is recorded. Draft saves are deliberately NOT logged (too noisy). There
// is no API route that edits or deletes history entries.
function logHistory({ actorType, actorId, actorName, entityType, entityId, workOrderId = null, entityTitle = '', action, changes = null, snapshot = null }) {
  db.history.push({
    id: store.id(), seq: store.nextSeq(), at: Date.now(),
    actorType, actorId, actorName, entityType, entityId,
    workOrderId, entityTitle, action, changes, snapshot,
  });
}
const mgrActor = { actorType: 'manager', actorId: null, actorName: 'Manager' };
const empActor = (emp) => ({ actorType: 'employee', actorId: emp.id, actorName: emp.name });

// ---------- translation (EN<->ES), cached in the store ----------
// Translations persist on the records themselves (titleEs, bodyEn, …)
// plus a bounded shared cache in settings, so the free translation
// service is called once per text, never per view. A null result means
// "service unavailable": the caller keeps the original text and marks
// the record translationPending for a lazy retry.
async function translateCached(text, from, to) {
  const clean = String(text || '').trim();
  if (!clean) return '';
  if (from === to) return clean;
  const key = sha(from + '|' + to + '|' + clean);
  const cache = db.settings.trCache || (db.settings.trCache = {});
  if (cache[key]) return cache[key];
  const out = await translateText(clean, from, to);
  if (out) {
    cache[key] = out;
    const keys = Object.keys(cache);
    if (keys.length > 300) delete cache[keys[0]];
    store.save();
  }
  return out;
}
// Work order title/description EN->ES, generated on create/edit.
async function translateWorkOrder(wo) {
  const [t, d] = await Promise.all([
    translateCached(wo.title, 'en', 'es'),
    wo.description ? translateCached(wo.description, 'en', 'es') : Promise.resolve(''),
  ]);
  if (t) { wo.titleEs = t; wo.descriptionEs = d || ''; wo.translationPending = false; }
  else { wo.translationPending = true; }
  store.save();
}
const woTrInFlight = new Set();
function retryWorkOrderTranslation(wo) {
  if (!wo.translationPending || woTrInFlight.has(wo.id)) return;
  woTrInFlight.add(wo.id);
  translateWorkOrder(wo).catch(() => {}).finally(() => woTrInFlight.delete(wo.id));
}
// Report title/body ES->EN (canonical text for the manager).
async function translateReport(r) {
  const [te, be] = await Promise.all([
    translateCached(r.title, 'es', 'en'),
    r.body ? translateCached(r.body, 'es', 'en') : Promise.resolve(''),
  ]);
  if (te) { r.titleEn = te; r.bodyEn = be || ''; r.translationPending = false; }
  else { r.translationPending = true; }
  store.save();
}
const repTrInFlight = new Set();
function retryReportTranslation(r) {
  if (r.lang !== 'es' || !r.translationPending || repTrInFlight.has(r.id)) return;
  repTrInFlight.add(r.id);
  translateReport(r).catch(() => {}).finally(() => repTrInFlight.delete(r.id));
}
// Completion-note / receipt-note ES->EN retries, run on manager views.
function retryNoteTranslations(wo) {
  if (wo.completionNotePending && wo.completionNote) {
    translateCached(wo.completionNote, 'es', 'en').then((out) => {
      if (out) { wo.completionNoteEn = out; wo.completionNotePending = false; store.save(); }
    }).catch(() => {});
  }
  for (const r of receiptsFor(wo.id)) {
    if (r.notePending && r.note) {
      translateCached(r.note, 'es', 'en').then((out) => {
        if (out) { r.noteEn = out; r.notePending = false; store.save(); }
      }).catch(() => {});
    }
  }
}

// ---------- work order report exports (PDF / Excel) ----------
function wrapText(text, width) {
  const out = [];
  for (const para of String(text || '').split('\n')) {
    let line = '';
    for (const word of para.split(/\s+/)) {
      if (!word) continue;
      if ((line + ' ' + word).trim().length > width) { if (line) out.push(line); line = word; }
      else line = line ? line + ' ' + word : word;
    }
    out.push(line);
  }
  return out.length ? out : [''];
}
function buildWorkOrderPdf(wo) {
  const totals = woTimeTotals(wo.id);
  const subtotal = materialsSubtotal(wo.id);
  const L = [];
  const add = (text, font = 'F1', size = 11) => L.push({ text, font, size });
  add(`Work Order #${wo.id}`, 'F1', 17);
  add(wo.title, 'F1', 14);
  add('');
  add(`Site: ${siteName(wo.siteId)}`);
  add(`Status: ${wo.status}    Priority: ${wo.priority}`);
  add(`Assigned to: ${assigneeLabel(wo)}`);
  add(`Created: ${fmtDateTime(wo.createdAt)}`);
  add(`Due: ${wo.dueDate || '(none)'}`);
  if (wo.completedAt) add(`Completed: ${fmtDateTime(wo.completedAt)} by ${wo.closedByManager ? 'Closed by manager' : (wo.completedBy ? empName(wo.completedBy) : '')}`);
  add('');
  add('DESCRIPTION', 'F1', 12);
  for (const line of wrapText(wo.description || '(none)', 88)) add(line);
  if (wo.completionNote) {
    add('');
    add('COMPLETION NOTE', 'F1', 12);
    for (const line of wrapText(wo.completionNoteEn || wo.completionNote, 88)) add(line);
  }
  add('');
  add('TIME LOG (job clock, grouped by technician)', 'F1', 12);
  add(`${'Date'.padEnd(12)}${'In'.padEnd(10)}${'Out'.padEnd(10)}${'Duration'.padEnd(11)}Notes`, 'F2', 9.5);
  for (const tech of perTechTotals(wo.id)) {
    add(`${tech.name}:`, 'F1', 10.5);
    for (const s of sessionsFor(wo.id).filter((x) => x.employeeId === tech.employeeId)) {
      const dur = s.endAt ? (round2((s.endAt - s.startAt) / 3600000)).toFixed(2) + ' h'
        : (round2((Date.now() - s.startAt) / 3600000)).toFixed(2) + ' h*';
      const flags = [s.autoClosed ? 'auto-closed' : '', s.managerClosed ? 'manager-closed' : '', s.note || ''].filter(Boolean).join(' ');
      add(`${localDateKey(s.startAt, TIMEZONE).padEnd(12)}${fmtClock(s.startAt).padEnd(10)}${(s.endAt ? fmtClock(s.endAt) : 'active').padEnd(10)}${dur.padEnd(11)}${flags}`, 'F2', 9.5);
    }
    add(`Subtotal — ${tech.name}: ${tech.totalHours.toFixed(2)} hours`, 'F1', 10.5);
  }
  if (totals.hasActive) add('* includes a session still running, counted up to now', 'F1', 9);
  add(`TOTAL JOB TIME: ${totals.totalHours.toFixed(2)} hours (${totals.totalMinutes} minutes)`, 'F1', 12);
  add('');
  add('RECEIPTS / MATERIALS', 'F1', 12);
  add(`${'Date'.padEnd(12)}${'Vendor'.padEnd(24)}${'Amount'.padEnd(11)}Note`, 'F2', 9.5);
  for (const r of receiptsFor(wo.id)) {
    add(`${localDateKey(r.date, TIMEZONE).padEnd(12)}${(r.vendor || '').slice(0, 22).padEnd(24)}$${r.amount.toFixed(2).padEnd(10)}${r.noteEn || r.note || ''}`, 'F2', 9.5);
  }
  add(`MATERIALS SUBTOTAL: $${subtotal.toFixed(2)}`, 'F1', 12);
  add('');
  add('REFERENCE PHOTOS (FROM CLIENT)', 'F1', 12);
  add(refPhotosFor(wo).length
    ? `${refPhotosFor(wo).length} reference photo(s) from the client — see the photo pages at the end.`
    : 'None attached.');
  const images = [];
  for (const rp of refPhotosFor(wo)) {
    if (rp.file && rp.file.endsWith('.jpg')) {
      const f = path.join(store.photosDir, rp.file);
      if (fs.existsSync(f)) images.push({ buf: fs.readFileSync(f), caption: `Reference photo (from client)${rp.caption ? ' — ' + rp.caption : ''} (${localDateKey(rp.at, TIMEZONE)})` });
    }
  }
  for (const r of receiptsFor(wo.id)) {
    if (r.photoFile && r.photoFile.endsWith('.jpg')) {
      const f = path.join(store.photosDir, r.photoFile);
      if (fs.existsSync(f)) images.push({ buf: fs.readFileSync(f), caption: `Receipt — ${r.vendor || 'materials'} $${r.amount.toFixed(2)} (${localDateKey(r.date, TIMEZONE)})` });
    }
  }
  for (const p of woPhotosFor(wo.id)) {
    if (p.photoFile && p.photoFile.endsWith('.jpg')) {
      const f = path.join(store.photosDir, p.photoFile);
      if (fs.existsSync(f)) images.push({ buf: fs.readFileSync(f), caption: `Work order photo${p.caption ? ' — ' + p.caption : ''} (${p.byManager ? 'Manager' : empName(p.employeeId)}, ${localDateKey(p.createdAt, TIMEZONE)})` });
    }
  }
  if (wo.completionPhotoFile && wo.completionPhotoFile.endsWith('.jpg')) {
    const f = path.join(store.photosDir, wo.completionPhotoFile);
    if (fs.existsSync(f)) images.push({ buf: fs.readFileSync(f), caption: 'Completion photo' });
  }
  return buildPdf(L, images);
}
function buildWorkOrderXlsx(wo) {
  const totals = woTimeTotals(wo.id);
  const subtotal = materialsSubtotal(wo.id);
  const summary = [
    ['Work Order', `#${wo.id}`],
    ['Title', wo.title],
    ['Site', siteName(wo.siteId)],
    ['Status', wo.status],
    ['Priority', wo.priority],
    ['Assigned To', assigneeLabel(wo)],
    ['Created', fmtDateTime(wo.createdAt)],
    ['Due Date', wo.dueDate || ''],
    ['Completed', wo.completedAt ? fmtDateTime(wo.completedAt) : ''],
    ['Completed By', wo.closedByManager ? 'Closed by manager' : (wo.completedBy ? empName(wo.completedBy) : '')],
    ['Description', wo.description || ''],
    ['Completion Note', wo.completionNoteEn || wo.completionNote || ''],
    ['Total Job Hours', totals.totalHours],
    ['Total Job Minutes', totals.totalMinutes],
    ['Materials Subtotal ($)', subtotal],
    ['Photos', woPhotosFor(wo.id).length],
    ['Photo Files', woPhotosFor(wo.id).map((p) => p.photoFile).join(', ')],
    ['Reference Photos', refPhotosFor(wo).length],
    ['Reference Photo Files', refPhotosFor(wo).map((rp) => rp.file).join(', ')],
  ];
  const timeLog = [['Technician', 'Date', 'Clock In', 'Clock Out', 'Duration (hours)', 'Auto-closed', 'Manager-closed', 'Note']];
  for (const tech of perTechTotals(wo.id)) {
    for (const s of sessionsFor(wo.id).filter((x) => x.employeeId === tech.employeeId)) {
      timeLog.push([
        tech.name, localDateKey(s.startAt, TIMEZONE), fmtClock(s.startAt),
        s.endAt ? fmtClock(s.endAt) : '(still running)',
        round2(((s.endAt || Date.now()) - s.startAt) / 3600000),
        s.autoClosed ? 'yes' : '', s.managerClosed ? 'yes' : '', s.note || '',
      ]);
    }
    timeLog.push([`Subtotal — ${tech.name}`, '', '', '', tech.totalHours, '', '', '']);
  }
  timeLog.push(['GRAND TOTAL', '', '', '', totals.totalHours, '', '', totals.hasActive ? 'includes a session still running' : '']);
  const receipts = [['Date', 'Vendor', 'Amount ($)', 'Note', 'Added By']];
  for (const r of receiptsFor(wo.id)) {
    receipts.push([localDateKey(r.date, TIMEZONE), r.vendor || '', r.amount, r.noteEn || r.note || '', r.byManager ? 'Manager' : empName(r.employeeId)]);
  }
  receipts.push(['', 'SUBTOTAL', subtotal, '', '']);
  return buildXlsx([
    { name: 'Summary', rows: summary },
    { name: 'Time Log', rows: timeLog },
    { name: 'Receipts', rows: receipts },
  ]);
}

// ---------- individual employee hours report (custom date range) ----------
// One crew member, any date range, as CSV or PDF. The day numbers come
// from the SAME engine as the Pay Period tab — computeHours +
// splitOvertime over the employee's FULL punch history — so a
// custom-range report always agrees with the pay-period sheet:
// overtime is classified over whole workweeks even when the range
// starts or ends mid-week, and only in-range days are summed.
function usDate(key) { // YYYY-MM-DD -> M/D/YYYY
  const [y, m, d] = key.split('-').map(Number);
  return `${m}/${d}/${y}`;
}
function validDateKey(key) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(key || '')) return false;
  const [y, m, d] = key.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}
// Per-shift detail for one employee, paired exactly like computeHours
// (timestamp order, ties by seq; an 'in' opens a shift, its 'out' — or
// the next 'in' — closes it; an open lunch is only counted when the
// 'out' closes it; a still-open shift contributes nothing). Returns
// closed shifts: {date, siteId, inTs, outTs, lunchMin, paidH} with
// date = the local date of the clock-in, matching how the pay-period
// sheet attributes days.
function employeeShiftDetail(employeeId) {
  const sorted = db.punches.filter((p) => p.employeeId === employeeId)
    .sort((a, b) => (a.ts - b.ts) || (a.seq - b.seq));
  const shifts = [];
  let start = null, lunchStart = null, lunchMs = 0, siteId = null;
  const flush = (endTs) => {
    if (start == null) return;
    shifts.push({
      date: localDateKey(start, TIMEZONE), siteId, inTs: start, outTs: endTs,
      lunchMin: Math.round(lunchMs / 60000),
      paidH: round2((endTs - start - lunchMs) / 3600000),
    });
    start = null; lunchStart = null; lunchMs = 0; siteId = null;
  };
  for (const p of sorted) {
    switch (p.type) {
      case 'in':
        flush(p.ts);
        start = p.ts; siteId = p.siteId; lunchMs = 0; lunchStart = null;
        break;
      case 'lunch_start': if (start != null && lunchStart == null) lunchStart = p.ts; break;
      case 'lunch_end': if (lunchStart != null) { lunchMs += p.ts - lunchStart; lunchStart = null; } break;
      case 'out':
        if (start != null) {
          if (lunchStart != null) { lunchMs += p.ts - lunchStart; lunchStart = null; }
          flush(p.ts);
        }
        break;
    }
  }
  return shifts;
}
function employeeHoursReport(emp, from, to, weekStartDow) {
  const allDays = computeHours(db.punches.filter((p) => p.employeeId === emp.id), TIMEZONE);
  const split = splitOvertime(allDays, weekStartDow);
  const shifts = employeeShiftDetail(emp.id).filter((s) => s.date >= from && s.date <= to);
  const days = allDays.filter((d) => d.date >= from && d.date <= to).map((d) => {
    const dayShifts = shifts.filter((s) => s.date === d.date);
    return {
      ...d, ...(split.get(d.date) || { regularH: 0, overtimeH: 0, doubleTimeH: 0 }),
      sites: [...new Set(dayShifts.map((s) => siteName(s.siteId)))],
      firstIn: dayShifts.length ? Math.min(...dayShifts.map((s) => s.inTs)) : null,
      lastOut: dayShifts.length ? Math.max(...dayShifts.map((s) => s.outTs)) : null,
      lunchMin: Math.round(d.lunchH * 60),
      shifts: dayShifts,
    };
  });
  const totals = days.reduce((a, d) => ({
    paidH: round2(a.paidH + d.paidH), regularH: round2(a.regularH + d.regularH),
    overtimeH: round2(a.overtimeH + d.overtimeH), doubleTimeH: round2(a.doubleTimeH + d.doubleTimeH),
    lunchMin: a.lunchMin + d.lunchMin,
  }), { paidH: 0, regularH: 0, overtimeH: 0, doubleTimeH: 0, lunchMin: 0 });
  return { employee: emp, from, to, weekStartDow, days, shifts, totals };
}
const DOW_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
// Clock-out label with an honest marker when the shift ran past
// midnight (the row still belongs to the clock-in day).
const outLabel = (ts, dayKey) => fmtClock(ts) + (localDateKey(ts, TIMEZONE) !== dayKey ? ' (next day)' : '');
const csvCell = (v) => { const s = String(v ?? ''); return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };
// CSV layout mirrors the PDF: a Daily Summary table (one row per day,
// carrying that day's Reg/OT/DT split) with a TOTAL row, then a Shift
// Detail section with one row per shift.
function buildEmployeeHoursCsv(rep) {
  const lines = [];
  lines.push('Employee Hours Report');
  lines.push(`Employee,${csvCell(rep.employee.name)}`);
  lines.push(`Range,${usDate(rep.from)} to ${usDate(rep.to)}`);
  lines.push(`Workweek Starts,${DOW_NAMES[rep.weekStartDow]}`);
  lines.push('');
  if (!rep.days.length) { lines.push('No hours recorded in this range.'); return lines.join('\n'); }
  lines.push('Daily Summary');
  lines.push('Date,Site(s),First Clock In,Last Clock Out,Lunch (min),Paid Hours,Regular Hours,Overtime Hours,Double-Time Hours');
  for (const d of rep.days) {
    lines.push([d.date, csvCell(d.sites.join(' + ')), fmtClock(d.firstIn), outLabel(d.lastOut, d.date), d.lunchMin, d.paidH, d.regularH, d.overtimeH, d.doubleTimeH].join(','));
  }
  const t = rep.totals;
  lines.push(['TOTAL', '', '', '', t.lunchMin, t.paidH, t.regularH, t.overtimeH, t.doubleTimeH].join(','));
  lines.push('');
  lines.push('Shift Detail');
  lines.push('Date,Site,Clock In,Clock Out,Lunch (min),Paid Hours');
  for (const s of rep.shifts) {
    lines.push([s.date, csvCell(siteName(s.siteId)), fmtClock(s.inTs), outLabel(s.outTs, s.date), s.lunchMin, s.paidH].join(','));
  }
  return lines.join('\n');
}
function buildEmployeeHoursPdf(rep) {
  const L = [];
  const add = (text, font = 'F1', size = 11) => L.push({ text, font, size });
  add('Employee Hours Report', 'F1', 17);
  add(`Employee: ${rep.employee.name}`, 'F1', 13);
  add(`Range: ${usDate(rep.from)} to ${usDate(rep.to)}`);
  add(`Workweek starts: ${DOW_NAMES[rep.weekStartDow]}`);
  add('Paid hours = shift - lunch (breaks are paid). Overtime per California Labor Code 510.');
  add('');
  if (!rep.days.length) { add('No hours recorded in this range.'); return buildPdf(L); }
  add('DAILY SUMMARY', 'F1', 12);
  add(`${'Date'.padEnd(12)}${'Site'.padEnd(20)}${'In'.padEnd(10)}${'Out'.padEnd(10)}${'Lunch'.padEnd(7)}${'Paid'.padEnd(7)}${'Reg'.padEnd(7)}${'OT'.padEnd(7)}DT`, 'F2', 9.5);
  for (const d of rep.days) {
    add(`${d.date.padEnd(12)}${d.sites.join(' + ').slice(0, 18).padEnd(20)}${fmtClock(d.firstIn).padEnd(10)}${outLabel(d.lastOut, d.date).padEnd(10)}${String(d.lunchMin).padEnd(7)}${d.paidH.toFixed(2).padEnd(7)}${d.regularH.toFixed(2).padEnd(7)}${d.overtimeH.toFixed(2).padEnd(7)}${d.doubleTimeH.toFixed(2)}`, 'F2', 9.5);
  }
  const t = rep.totals;
  add(`${'TOTAL'.padEnd(12)}${''.padEnd(20)}${''.padEnd(10)}${''.padEnd(10)}${String(t.lunchMin).padEnd(7)}${t.paidH.toFixed(2).padEnd(7)}${t.regularH.toFixed(2).padEnd(7)}${t.overtimeH.toFixed(2).padEnd(7)}${t.doubleTimeH.toFixed(2)}`, 'F2', 9.5);
  add('');
  add(`Total paid: ${t.paidH.toFixed(2)} hrs | Regular: ${t.regularH.toFixed(2)} | Overtime: ${t.overtimeH.toFixed(2)} | Double time: ${t.doubleTimeH.toFixed(2)}`, 'F1', 11);
  add('');
  add('SHIFT DETAIL', 'F1', 12);
  add(`${'Date'.padEnd(12)}${'Site'.padEnd(26)}${'In'.padEnd(10)}${'Out'.padEnd(18)}${'Lunch'.padEnd(7)}Paid`, 'F2', 9.5);
  for (const s of rep.shifts) {
    add(`${s.date.padEnd(12)}${siteName(s.siteId).slice(0, 24).padEnd(26)}${fmtClock(s.inTs).padEnd(10)}${outLabel(s.outTs, s.date).padEnd(18)}${String(s.lunchMin).padEnd(7)}${s.paidH.toFixed(2)}`, 'F2', 9.5);
  }
  return buildPdf(L);
}
// Filename stem: the employee's last name when they have one
// ("Report Rita" -> "Rita"), else their whole name, sanitized.
function reportFileStem(name) {
  const parts = String(name || 'employee').trim().split(/\s+/).filter(Boolean);
  const last = parts.length > 1 ? parts[parts.length - 1] : (parts[0] || 'employee');
  return last.replace(/[^A-Za-z0-9-]+/g, '-') || 'employee';
}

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
    // Login accepts the in-app password OR the MANAGER_PASSWORD env var.
    // The env var is a standing recovery credential: if the in-app
    // password is forgotten, change MANAGER_PASSWORD on the host and
    // redeploy — that value logs the manager in so they can set a new
    // in-app password (Setup → Manager password).
    const okHash = checkSecret(b.password, db.managerPasswordHash);
    const okEnv = !!process.env.MANAGER_PASSWORD && String(b.password || '') === process.env.MANAGER_PASSWORD;
    if (!okHash && !okEnv) return err(res, 401, 'Wrong password.');
    return startManagerSession(res);
  }
  if (p === '/api/manager/session') return ok(res, { authed: managerAuthed(req), setupNeeded: !db.managerPasswordHash });
  function startManagerSession(r) {
    const tok = newToken();
    managerSessions.set(tok, { lastSeen: Date.now() });
    return send(r, 200, { ok: true }, { 'Set-Cookie': `mgr=${tok}; HttpOnly; Path=/; SameSite=Lax; Max-Age=604800` });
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
    return ok(res, { employee: pubEmployeeSelf(emp), deviceToken });
  }

  // ----- employee PIN login (alongside the personal-link binding) -----
  // The employee TYPES their name + PIN — there is deliberately no
  // public employee list anywhere (the roster is not exposed). The
  // name is matched leniently (trim, collapse internal whitespace,
  // case-insensitive) against active employees; among the matches, the
  // one whose PIN verifies is the login, so two employees who share a
  // name are disambiguated by their PINs. Every failure returns the
  // same generic 401 — it never reveals whether the name or the PIN
  // was wrong. (There is no GET /api/employees route.)
  if (p === '/api/employee/login' && method === 'POST') {
    const b = await readBody(req);
    const normName = (s) => String(s || '').trim().replace(/\s+/g, ' ').toLowerCase();
    const wanted = normName(b.name);
    const matches = wanted ? db.employees.filter((e) => e.active && normName(e.name) === wanted) : [];
    if (!matches.length) return err(res, 401, 'Wrong name or PIN.');
    const withPin = matches.filter((e) => e.pinHash);
    if (!withPin.length) return err(res, 400, 'No PIN is set for your account yet — your manager must set a PIN first.');
    let lockedMatch = false;
    for (const emp of withPin) {
      const rec = pinLoginFails.get(emp.id) || { count: 0, lockedUntil: 0 };
      if (rec.lockedUntil > Date.now()) { if (checkSecret(b.pin, emp.pinHash)) lockedMatch = true; continue; }
      if (checkSecret(b.pin, emp.pinHash)) {
        pinLoginFails.delete(emp.id);
        const tok = newToken();
        employeeSessions.set(tok, { employeeId: emp.id, expiresAt: Date.now() + 12 * 3600000 });
        return send(res, 200, { employee: pubEmployeeSelf(emp) }, { 'Set-Cookie': `emp=${tok}; HttpOnly; Path=/; SameSite=Lax; Max-Age=43200` });
      }
    }
    if (lockedMatch) return err(res, 429, 'Too many wrong PIN tries — PIN login is locked for a few minutes. Try again shortly.');
    // Wrong PIN for every match: the failure counts against each
    // matched employee (5 consecutive failures lock that employee's
    // PIN login for 5 minutes, as before).
    for (const emp of withPin) {
      const rec = pinLoginFails.get(emp.id) || { count: 0, lockedUntil: 0 };
      if (rec.lockedUntil > Date.now()) continue;
      rec.count += 1;
      if (rec.count >= 5) { rec.lockedUntil = Date.now() + 5 * 60000; rec.count = 0; }
      pinLoginFails.set(emp.id, rec);
    }
    return err(res, 401, 'Wrong name or PIN.');
  }
  if (p === '/api/employee/logout' && method === 'POST') {
    const cookie = (req.headers.cookie || '').split(';').map((s) => s.trim())
      .find((s) => s.startsWith('emp='));
    if (cookie) employeeSessions.delete(cookie.slice(4));
    return send(res, 200, { ok: true }, { 'Set-Cookie': 'emp=; HttpOnly; Path=/; SameSite=Lax; Max-Age=0' });
  }
  if (p === '/api/employee/session' && method === 'GET') {
    const emp = sessionEmployee(req);
    return ok(res, { authed: !!emp, employee: emp ? selfPayloadFor(req, emp) : null });
  }

  // ----- employee endpoints (device token OR PIN-login session) -----
  if (p.startsWith('/api/me') || p === '/api/punch' || p === '/api/sites' || p === '/api/resolve-tag' || p === '/api/tag-tap' || p === '/api/reports') {
    const emp = currentEmployee(req);
    if (!emp) return err(res, 401, 'This phone is not linked yet.');
    if (p === '/api/sites') return ok(res, { sites: db.sites.filter((s) => s.active).map(pubSite) });
    if (p === '/api/resolve-tag') {
      const site = siteForTag(url.searchParams.get('tag'));
      return site ? ok(res, { site: pubSite(site) }) : err(res, 404, 'That tag does not match a job site.');
    }
    // Register an NFC tag tap for this employee. The client calls this
    // whenever a tag event happens (the ?tag= page load that the tap
    // itself opens, an in-page Android scan, or the pending tag after a
    // PIN login). The server resolves the tag — a client-supplied site
    // is never trusted on its own. A fresh unused tap is what authorizes
    // one clock-in / clock-out at that tagged site (see /api/punch).
    if (p === '/api/tag-tap' && method === 'POST') {
      const b = await readBody(req);
      const site = siteForTag(b.tag);
      if (!site) return err(res, 404, 'That tag does not match a job site.');
      if (!Array.isArray(db.tagTaps)) db.tagTaps = [];
      const cutoff = Date.now() - 60 * 60000; // prune stale taps opportunistically
      db.tagTaps = db.tagTaps.filter((t) => t.at >= cutoff);
      const tap = { id: store.id(), employeeId: emp.id, siteId: site.id, at: Date.now(), usedAt: null };
      db.tagTaps.push(tap);
      store.save();
      return ok(res, { site: pubSite(site), tapAt: tap.at });
    }
    if (p === '/api/me') {
      return ok(res, mePayloadFor(emp, { self: selfPayloadFor(req, emp), woAccess: !woBlocked(req, emp) }));
    }
    if (p === '/api/me/lang' && method === 'PUT') {
      const b = await readBody(req);
      if (!['en', 'es'].includes(b.lang)) return err(res, 400, 'Language must be "en" or "es".');
      emp.lang = b.lang; // persisted on the employee record (per device/employee)
      store.save();
      return ok(res, { lang: emp.lang });
    }
    if (p === '/api/me/schedule') {
      const from = url.searchParams.get('from'), to = url.searchParams.get('to');
      const rows = db.shifts.filter((s) => s.employeeId === emp.id && s.date >= from && s.date <= to)
        .sort((a, b) => (a.date + a.start).localeCompare(b.date + b.start)).map(pubShift);
      return ok(res, { shifts: rows });
    }
    if (p === '/api/me/payperiod' && method === 'GET') {
      // The employee's own current pay period (1st–15th / 16th–end, in
      // the app timezone), with the same CA overtime split the manager
      // sees. Only this employee's row is ever returned.
      const parts = {};
      for (const part of new Intl.DateTimeFormat('en-CA', { timeZone: TIMEZONE, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date())) parts[part.type] = part.value;
      const y = Number(parts.year), m = Number(parts.month), d = Number(parts.day);
      const mm = String(m).padStart(2, '0');
      const lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate();
      const startDate = d <= 15 ? `${y}-${mm}-01` : `${y}-${mm}-16`;
      const endDate = d <= 15 ? `${y}-${mm}-15` : `${y}-${mm}-${lastDay}`;
      const weekStartDow = Number.isInteger(db.settings.workweekStart) ? db.settings.workweekStart : 0;
      const report = payPeriodReport(db, startDate, endDate, TIMEZONE, weekStartDow);
      const mine = report.employees.find((e) => e.employeeId === emp.id) || null;
      return ok(res, { startDate, endDate, weekStartDay: weekStartDow, me: mine });
    }
    if (p === '/api/punch' && method === 'POST') {
      const b = await readBody(req);
      const site = db.sites.find((s) => s.id === b.siteId && s.active);
      if (!site) return err(res, 400, 'Pick a job site first.');
      // A site whose location was never set (the auto-created site of
      // a single-site customer) has null coordinates — never compute a
      // distance against them (null would silently behave like 0,0).
      // Fail cleanly until the manager sets the site's location.
      if (site.lat == null || site.lng == null) return err(res, 400, "This site's location isn't set up yet — ask your manager.");
      const st = statusOf(emp.id);
      if (!TRANSITIONS[st.status].includes(b.type)) {
        return err(res, 409, `Can't do that punch right now — you're currently ${st.status.replace('_', ' ')}.`);
      }
      // The PIN is a LOGIN credential only — it never gates a punch (or
      // any other in-app action). A valid device token or PIN session,
      // a photo, and an in-fence GPS fix are what a punch requires.
      if (!b.photo) return err(res, 400, 'A photo is required for every punch.');
      if (typeof b.lat !== 'number' || typeof b.lng !== 'number') return err(res, 400, 'Location is required — allow GPS and try again.');
      const dist = haversineFt(b.lat, b.lng, site.lat, site.lng);
      if (dist > site.radiusFt) {
        logAttempt(emp, site, b, dist); // record + alert before refusing
        return err(res, 403, `Outside the geofence for ${site.name}: you're ${dist.toLocaleString()} ft away (limit ${site.radiusFt} ft). Punch refused.`);
      }
      // Clock-in / clock-out at a TAGGED site also require a fresh NFC
      // tag tap by THIS employee at THIS site (registered via
      // /api/tag-tap when the tag opened the app or was scanned in
      // page) — the tap proves the employee is physically at the tag.
      // One tap authorizes one punch, and it is consumed only once the
      // punch actually succeeds: every rejection above (transition,
      // photo, GPS, fence) leaves the tap untouched. Lunch/break
      // punches never need a tap, and neither do untagged sites.
      // Manager-entered punches never pass through this endpoint
      // (they use /api/manager/*), so they are exempt by construction.
      // TEAM RULE: the tap binds Janitorial sessions only (tapRequired
      // For) — GC sessions punch at tagged sites with photo + in-fence
      // GPS alone. The fence above applies to everyone either way.
      let freshTap = null;
      if ((b.type === 'in' || b.type === 'out') && site.tagId && tapRequiredFor(req, emp)) {
        const cutoff = Date.now() - TAG_TAP_WINDOW_MS;
        freshTap = (Array.isArray(db.tagTaps) ? db.tagTaps : [])
          .filter((t) => t.employeeId === emp.id && t.siteId === site.id && !t.usedAt && t.at >= cutoff)
          .sort((a, z) => z.at - a.at)[0] || null;
        if (!freshTap) {
          return send(res, 403, {
            error: `Tap the site's NFC tag to ${b.type === 'in' ? 'clock in' : 'clock out'} — the tap proves you're on site.`,
            code: 'tag_tap_required',
          });
        }
      }
      const punch = addPunch({
        employeeId: emp.id, siteId: site.id, type: b.type, ts: Date.now(),
        note: '', photoFile: null, distanceFt: dist, withinFence: true, managerEntry: false,
        lat: b.lat, lng: b.lng,
      });
      const photoFile = savePhoto(punch.id, String(b.photo).replace(/^data:image\/\w+;base64,/, ''));
      if (!photoFile) { db.punches = db.punches.filter((x) => x.id !== punch.id); store.save(); return err(res, 400, "That photo couldn't be read — please retake it."); }
      punch.photoFile = photoFile;
      if (freshTap) freshTap.usedAt = Date.now(); // one tap = one punch, consumed on success only
      store.save();
      return ok(res, { punch: pubPunch(punch), status: statusOf(emp.id).status });
    }
    // ----- field reports (employee) -----
    if (p === '/api/reports' && method === 'POST') {
      const b = await readBody(req);
      const site = db.sites.find((s) => s.id === Number(b.siteId) && s.active);
      if (!site) return err(res, 400, 'Pick a job site for the report.');
      if (!b.title || !String(b.title).trim()) return err(res, 400, 'Give the report a title.');
      const report = {
        id: store.id(), seq: store.nextSeq(), employeeId: emp.id, employeeName: emp.name,
        siteId: site.id, siteName: site.name, title: String(b.title).trim(),
        body: String(b.body || ''), photoFiles: [], status: 'submitted',
        lang: b.lang === 'es' ? 'es' : 'en', titleEn: null, bodyEn: null, translationPending: false,
        createdAt: Date.now(), reviewedAt: null,
      };
      const photos = Array.isArray(b.photos) ? b.photos.slice(0, 6) : [];
      photos.forEach((ph, i) => {
        const f = savePhotoData(`${report.id}-${i}`, ph);
        if (f) report.photoFiles.push(f);
      });
      if (report.lang === 'es') {
        // The Spanish original is preserved as-is; the English
        // translation becomes the canonical text the manager reads.
        // A translation outage never blocks the submit — the report is
        // saved with translationPending and retried lazily.
        const [te, be] = await Promise.all([
          translateCached(report.title, 'es', 'en'),
          report.body ? translateCached(report.body, 'es', 'en') : Promise.resolve(''),
        ]);
        if (te) { report.titleEn = te; report.bodyEn = be || ''; }
        else report.translationPending = true;
      }
      db.reports.push(report);
      clearDraft(emp.id, null, 'report'); // submitting clears the autosaved report draft
      logHistory({ ...empActor(emp), entityType: 'report', entityId: report.id, entityTitle: report.title, action: 'report_submitted' });
      store.save();
      postNtfy(`${emp.name} filed a report at ${site.name}: ${report.title}`, 'New field report').catch(() => {});
      return ok(res, { report: pubReport(report) });
    }
    if (p === '/api/me/reports' && method === 'GET') {
      const mine = db.reports.filter((r) => r.employeeId === emp.id)
        .sort((a, b) => b.seq - a.seq).map(pubReport);
      return ok(res, { reports: mine });
    }
    // ----- drafts (employee): autosaved unsubmitted form data -----
    if (p === '/api/me/drafts' && method === 'GET') {
      const woId = url.searchParams.get('workOrderId');
      const kind = url.searchParams.get('kind');
      // Janitorial: work-order drafts are work-order access — refused.
      // Report drafts (workOrderId null) stay available to everyone.
      if (woBlocked(req, emp) && woId) return err(res, 403, 'Work orders are not available for the Janitorial team.');
      let rows = db.drafts.filter((d) => d.employeeId === emp.id);
      if (woBlocked(req, emp)) rows = rows.filter((d) => d.workOrderId == null);
      if (woId) rows = rows.filter((d) => d.workOrderId === Number(woId));
      if (kind) rows = rows.filter((d) => d.kind === kind);
      return ok(res, { drafts: rows.map(pubDraft) });
    }
    if (p === '/api/me/drafts' && method === 'PUT') {
      const b = await readBody(req);
      if (woBlocked(req, emp) && b.workOrderId) return err(res, 403, 'Work orders are not available for the Janitorial team.');
      if (!['completion', 'receipt', 'report'].includes(b.kind)) return err(res, 400, 'Bad draft kind.');
      if (!b.fields || typeof b.fields !== 'object' || Array.isArray(b.fields)) return err(res, 400, 'Draft fields must be an object.');
      if (JSON.stringify(b.fields).length > 20000) return err(res, 400, 'Draft is too large.');
      const woId = b.workOrderId ? Number(b.workOrderId) : null;
      if (woId) {
        const wo = db.workOrders.find((w) => w.id === woId);
        if (!wo || !isAssigned(wo, emp.id)) return err(res, 404, 'No such work order.');
      }
      let d = db.drafts.find((x) => x.employeeId === emp.id && x.workOrderId === woId && x.kind === b.kind);
      if (!d) { d = { id: store.id(), employeeId: emp.id, workOrderId: woId, kind: b.kind, fields: {}, updatedAt: 0 }; db.drafts.push(d); }
      d.fields = b.fields;
      d.updatedAt = Date.now();
      store.save(); // NOTE: draft saves are deliberately NOT written to history
      return ok(res, { draft: pubDraft(d) });
    }
    if (p === '/api/me/drafts' && method === 'DELETE') {
      const woId = url.searchParams.get('workOrderId') ? Number(url.searchParams.get('workOrderId')) : null;
      if (woBlocked(req, emp) && woId) return err(res, 403, 'Work orders are not available for the Janitorial team.');
      const kind = url.searchParams.get('kind');
      db.drafts = db.drafts.filter((d) => !(d.employeeId === emp.id && d.workOrderId === woId && d.kind === kind));
      store.save();
      return ok(res, { ok: true });
    }
    // ----- work orders (employee) -----
    // Janitorial team: NO work-order access at all. The list is empty,
    // the detail reads as not-found (same as an unassigned WO), and
    // every WO action is refused 403 — for device tokens and PIN
    // sessions alike, since both resolve through currentEmployee().
    if (p === '/api/me/work-orders' && method === 'GET') {
      if (woBlocked(req, emp)) return ok(res, { workOrders: [] });
      const mine = db.workOrders.filter((w) => isAssigned(w, emp.id))
        .sort((a, b) => b.seq - a.seq).map((w) => pubWorkOrder(w, false, emp.lang));
      return ok(res, { workOrders: mine });
    }
    const myWoRcpt = p.match(/^\/api\/me\/work-orders\/(\d+)\/receipts\/(\d+)$/);
    if (myWoRcpt && method === 'DELETE') {
      if (woBlocked(req, emp)) return err(res, 403, 'Work orders are not available for the Janitorial team.');
      const receipt = db.receipts.find((r) => r.id === Number(myWoRcpt[2]) && r.workOrderId === Number(myWoRcpt[1]));
      if (!receipt) return err(res, 404, 'No such receipt.');
      if (receipt.employeeId !== emp.id) return err(res, 403, 'You can only delete receipts you added.');
      const snap = { ...receipt };
      deleteReceipt(receipt);
      const woForSnap = db.workOrders.find((w) => w.id === snap.workOrderId);
      logHistory({ ...empActor(emp), entityType: 'receipt', entityId: snap.id, workOrderId: snap.workOrderId, entityTitle: woForSnap ? woForSnap.title : '', action: 'receipt_deleted', snapshot: snap });
      store.save();
      const wo = db.workOrders.find((w) => w.id === Number(myWoRcpt[1]));
      return ok(res, { ok: true, workOrder: wo ? pubWorkOrder(wo, true, emp.lang) : null });
    }
    const myWoNewRcpt = p.match(/^\/api\/me\/work-orders\/(\d+)\/receipts$/);
    if (myWoNewRcpt && method === 'POST') {
      if (woBlocked(req, emp)) return err(res, 403, 'Work orders are not available for the Janitorial team.');
      const wo = db.workOrders.find((w) => w.id === Number(myWoNewRcpt[1]));
      if (!wo || !isAssigned(wo, emp.id)) return err(res, 404, 'No such work order.');
      const b = await readBody(req);
      const { receipt, error } = addReceipt(wo, emp.id, b);
      if (error) return err(res, 400, error);
      await maybeTranslateReceiptNote(receipt, b);
      clearDraft(emp.id, wo.id, 'receipt'); // submitting clears the autosaved receipt draft
      logHistory({ ...empActor(emp), entityType: 'receipt', entityId: receipt.id, workOrderId: wo.id, entityTitle: wo.title, action: 'receipt_added', changes: { amount: { from: null, to: receipt.amount }, vendor: { from: null, to: receipt.vendor } } });
      store.save();
      return ok(res, { receipt: pubReceipt(receipt), workOrder: pubWorkOrder(wo, true, emp.lang) });
    }
    const myWoAction = p.match(/^\/api\/me\/work-orders\/(\d+)\/(start|complete|job-in|job-out)$/);
    if (myWoAction && method === 'POST') {
      if (woBlocked(req, emp)) return err(res, 403, 'Work orders are not available for the Janitorial team.');
      const wo = db.workOrders.find((w) => w.id === Number(myWoAction[1]));
      if (!wo || !isAssigned(wo, emp.id)) return err(res, 404, 'No such work order.');
      const action = myWoAction[2];
      const b = await readBody(req);
      if (action === 'start') {
        if (wo.status === 'completed' || wo.status === 'cancelled') return err(res, 409, `That work order is ${wo.status}.`);
        const fromStatus = wo.status;
        wo.status = 'in_progress';
        if (fromStatus !== 'in_progress') {
          logHistory({ ...empActor(emp), entityType: 'work_order', entityId: wo.id, workOrderId: wo.id, entityTitle: wo.title, action: 'status_changed', changes: { status: { from: fromStatus, to: 'in_progress' } } });
        }
        store.save();
        return ok(res, { workOrder: pubWorkOrder(wo, true, emp.lang) });
      }
      if (action === 'job-in') {
        // Job clock is deliberately NOT geofence-blocked: travel time
        // counts. GPS is recorded when the phone provides it.
        if (wo.status !== 'open' && wo.status !== 'in_progress') return err(res, 409, `That work order is ${wo.status} — the job clock is closed for it.`);
        const now = Date.now();
        const prev = activeSessionFor(emp.id);
        if (prev) { // one active job session per employee — auto-close the previous one
          prev.endAt = now; prev.autoClosed = true;
          const prevWo = db.workOrders.find((w) => w.id === prev.workOrderId);
          logHistory({ ...empActor(emp), entityType: 'job_session', entityId: prev.id, workOrderId: prev.workOrderId, entityTitle: prevWo ? prevWo.title : '', action: 'session_ended', changes: { endAt: { from: null, to: now }, autoClosed: { from: false, to: true } } });
        }
        const s = {
          id: store.id(), workOrderId: wo.id, employeeId: emp.id,
          startAt: now, endAt: null, note: '',
          startLat: typeof b.lat === 'number' ? b.lat : null,
          startLng: typeof b.lng === 'number' ? b.lng : null,
          endLat: null, endLng: null, autoClosed: false, managerClosed: false,
        };
        db.jobSessions.push(s);
        logHistory({ ...empActor(emp), entityType: 'job_session', entityId: s.id, workOrderId: wo.id, entityTitle: wo.title, action: 'session_started' });
        if (wo.status === 'open') {
          wo.status = 'in_progress';
          logHistory({ ...empActor(emp), entityType: 'work_order', entityId: wo.id, workOrderId: wo.id, entityTitle: wo.title, action: 'status_changed', changes: { status: { from: 'open', to: 'in_progress' } } });
        }
        store.save();
        return ok(res, { session: pubSession(s), autoClosedSessionId: prev ? prev.id : null, workOrder: pubWorkOrder(wo, true, emp.lang) });
      }
      if (action === 'job-out') {
        const s = db.jobSessions.find((x) => x.workOrderId === wo.id && x.employeeId === emp.id && !x.endAt);
        if (!s) return err(res, 409, 'You have no running job clock on this work order.');
        s.endAt = Date.now();
        if (b.note) s.note = String(b.note);
        if (typeof b.lat === 'number') s.endLat = b.lat;
        if (typeof b.lng === 'number') s.endLng = b.lng;
        // NOTE: job clock-out ends the session ONLY — it never completes
        // the work order. Completion is the explicit Mark completed action.
        logHistory({ ...empActor(emp), entityType: 'job_session', entityId: s.id, workOrderId: wo.id, entityTitle: wo.title, action: 'session_ended', changes: { endAt: { from: null, to: s.endAt } } });
        store.save();
        return ok(res, { session: pubSession(s), workOrder: pubWorkOrder(wo, true, emp.lang) });
      }
      if (action === 'complete') {
        if (wo.status !== 'open' && wo.status !== 'in_progress') return err(res, 409, `That work order is already ${wo.status}.`);
        if (!b.note || !String(b.note).trim()) return err(res, 400, 'A completion note is required.');
        let photoFile = null;
        if (b.photo) {
          photoFile = savePhotoData('wo-' + wo.id, b.photo);
          if (!photoFile) return err(res, 400, "That completion photo couldn't be read — please retake it.");
        }
        if (Array.isArray(b.photos) && b.photos.length) {
          // Several completion photos at once → they join the WO gallery.
          const added = addWoPhotos(wo, emp.id, false, empActor(emp), { photos: b.photos, caption: b.photoCaption || 'Completion photo' });
          if (added.error) return err(res, 400, added.error);
        }
        const running = db.jobSessions.find((x) => x.workOrderId === wo.id && x.employeeId === emp.id && !x.endAt);
        if (running) { // completing the job stops its job clock
          running.endAt = Date.now();
          logHistory({ ...empActor(emp), entityType: 'job_session', entityId: running.id, workOrderId: wo.id, entityTitle: wo.title, action: 'session_ended', changes: { endAt: { from: null, to: running.endAt } } });
        }
        const fromStatus = wo.status;
        wo.status = 'completed';
        wo.completedAt = Date.now();
        wo.completedBy = emp.id;
        wo.closedByManager = false;
        wo.completionNote = String(b.note).trim();
        wo.completionPhotoFile = photoFile;
        wo.completionNoteEn = null;
        wo.completionNotePending = false;
        if (b.lang === 'es') { // original preserved; English stored alongside for the manager
          const en = await translateCached(wo.completionNote, 'es', 'en');
          if (en) wo.completionNoteEn = en; else wo.completionNotePending = true;
        }
        clearDraft(emp.id, wo.id, 'completion'); // submitting clears the autosaved completion draft
        logHistory({ ...empActor(emp), entityType: 'work_order', entityId: wo.id, workOrderId: wo.id, entityTitle: wo.title, action: 'completed', changes: { status: { from: fromStatus, to: 'completed' } } });
        store.save();
        postNtfy(`Work order completed: ${wo.title} (${siteName(wo.siteId)}) — finished by ${emp.name}`, 'Work order completed').catch(() => {});
        return ok(res, { workOrder: pubWorkOrder(wo, true, emp.lang) });
      }
    }
    const myWoPhotos = p.match(/^\/api\/me\/work-orders\/(\d+)\/photos$/);
    if (myWoPhotos && method === 'POST') {
      if (woBlocked(req, emp)) return err(res, 403, 'Work orders are not available for the Janitorial team.');
      const wo = db.workOrders.find((w) => w.id === Number(myWoPhotos[1]));
      if (!wo || !isAssigned(wo, emp.id)) return err(res, 404, 'No such work order.');
      const b = await readBody(req);
      const added = addWoPhotos(wo, emp.id, false, empActor(emp), b);
      if (added.error) return err(res, 400, added.error);
      store.save();
      return ok(res, { photos: added.photos.map(pubWoPhoto), workOrder: pubWorkOrder(wo, true, emp.lang) });
    }
    const myWoPhotoDel = p.match(/^\/api\/me\/work-orders\/(\d+)\/photos\/(\d+)$/);
    if (myWoPhotoDel && method === 'DELETE') {
      if (woBlocked(req, emp)) return err(res, 403, 'Work orders are not available for the Janitorial team.');
      const photo = db.woPhotos.find((x) => x.id === Number(myWoPhotoDel[2]) && x.workOrderId === Number(myWoPhotoDel[1]));
      if (!photo) return err(res, 404, 'No such photo.');
      if (photo.employeeId !== emp.id) return err(res, 403, 'You can only delete photos you added.');
      removeWoPhoto(photo, empActor(emp));
      store.save();
      const wo = db.workOrders.find((w) => w.id === Number(myWoPhotoDel[1]));
      return ok(res, { ok: true, workOrder: wo ? pubWorkOrder(wo, true, emp.lang) : null });
    }
    const myWoDetail = p.match(/^\/api\/me\/work-orders\/(\d+)$/);
    if (myWoDetail && method === 'GET') {
      if (woBlocked(req, emp)) return err(res, 404, 'No such work order.');
      const wo = db.workOrders.find((w) => w.id === Number(myWoDetail[1]));
      if (!wo || !isAssigned(wo, emp.id)) return err(res, 404, 'No such work order.');
      return ok(res, { workOrder: pubWorkOrder(wo, true, emp.lang) });
    }
    return err(res, 404, 'Not found.');
  }

  // ----- photos (manager cookie, or the owning employee's device) -----
  if (p.startsWith('/api/photos/')) {
    const name = path.basename(p);
    const punch = db.punches.find((x) => x.photoFile === name);
    const attempt = punch ? null : db.attempts.find((x) => x.photoFile === name);
    const report = (!punch && !attempt) ? db.reports.find((x) => (x.photoFiles || []).includes(name)) : null;
    const receipt = (!punch && !attempt && !report) ? db.receipts.find((x) => x.photoFile === name) : null;
    const woGallery = (!punch && !attempt && !report && !receipt) ? db.woPhotos.find((x) => x.photoFile === name) : null;
    const woPhoto = (!punch && !attempt && !report && !receipt && !woGallery) ? db.workOrders.find((x) => x.completionPhotoFile === name) : null;
    const woRef = (!punch && !attempt && !report && !receipt && !woGallery && !woPhoto) ? db.workOrders.find((x) => refPhotosFor(x).some((rp) => rp.file === name)) : null;
    if (!punch && !attempt && !report && !receipt && !woGallery && !woPhoto && !woRef) return err(res, 404, 'No such photo.');
    const ownerId = punch ? punch.employeeId
      : attempt ? attempt.employeeId
      : report ? report.employeeId
      : receipt ? receipt.employeeId
      : woGallery ? woGallery.employeeId
      : woPhoto ? woAssignees(woPhoto)[0]
      : null; // reference photo: authorized per-assignee below, no single owner
    const emp = currentEmployee(req);
    // Work-order photos (receipts, gallery, completion, reference) are
    // work-order access: a Janitorial employee never reaches them, even
    // for records they created before a team switch. Punch, attempt and
    // field-report photos are unaffected.
    const woRelated = !!(receipt || woGallery || woPhoto || woRef);
    const empWoBlocked = !!emp && woRelated && woBlocked(req, emp);
    const isOwner = !!emp && !empWoBlocked && ownerId != null && emp.id === ownerId;
    const isRefAssignee = !!emp && !empWoBlocked && !!woRef && isAssigned(woRef, emp.id);
    if (!managerAuthed(req) && !isOwner && !isRefAssignee) return err(res, 401, 'Not authorized.');
    const file = path.join(store.photosDir, name);
    if (!fs.existsSync(file)) return err(res, 404, 'Photo file missing.');
    res.writeHead(200, { 'Content-Type': name.endsWith('.png') ? 'image/png' : 'image/jpeg', 'Cache-Control': 'private, max-age=3600' });
    return res.end(fs.readFileSync(file));
  }

  // ----- Muse monitor feed (read-only summary, monitor-key auth) -----
  if (p === '/api/monitor/summary') {
    const key = req.headers['x-monitor-key'] || url.searchParams.get('key');
    if (!key || key !== monitorKey()) return err(res, 401, 'Valid monitor key required.');
    const now = Date.now();
    const brief = (w) => ({
      id: w.id, title: w.title, siteName: siteName(w.siteId), customerName: siteCustomerName(w.siteId),
      assigneeName: assigneeLabel(w), dueDate: w.dueDate || null,
      priority: w.priority, overdue: isOverdue(w),
    });
    return ok(res, {
      generatedAt: now,
      unreviewedReports: db.reports.filter((r) => r.status === 'submitted')
        .sort((a, b) => b.seq - a.seq)
        .map((r) => ({ id: r.id, employeeName: r.employeeName, siteName: r.siteName, customerName: siteCustomerName(r.siteId), title: r.title, at: r.createdAt })),
      workOrders: {
        open: db.workOrders.filter((w) => w.status === 'open').map(brief),
        inProgress: db.workOrders.filter((w) => w.status === 'in_progress').map(brief),
        completedLast24h: db.workOrders.filter((w) => w.status === 'completed' && w.completedAt && w.completedAt >= now - 86400000)
          .map((w) => ({ id: w.id, title: w.title, assigneeName: assigneeLabel(w), completedAt: w.completedAt })),
      },
      activeJobSessions: db.jobSessions.filter((s) => !s.endAt).map((s) => ({
        workOrderTitle: (db.workOrders.find((w) => w.id === s.workOrderId) || {}).title || '(removed)',
        employeeName: empName(s.employeeId), since: s.startAt,
      })),
    });
  }

  // ----- manager endpoints -----
  if (p.startsWith('/api/manager/')) {
    if (!managerAuthed(req)) return err(res, 401, 'Manager login required.');
    const b = method === 'GET' ? {} : await readBody(req).catch(() => ({}));

    // manager password change (current session survives; all OTHER
    // manager sessions are invalidated). The current password may be
    // the in-app password or the MANAGER_PASSWORD env recovery value.
    if (p === '/api/manager/change-password' && method === 'POST') {
      const curOk = checkSecret(b.currentPassword, db.managerPasswordHash)
        || (!!process.env.MANAGER_PASSWORD && String(b.currentPassword || '') === process.env.MANAGER_PASSWORD);
      if (!curOk) return err(res, 401, 'Current password is wrong.');
      if (!b.newPassword || String(b.newPassword).length < 8) return err(res, 400, 'New password must be at least 8 characters.');
      db.managerPasswordHash = hashSecret(String(b.newPassword));
      const cookie = (req.headers.cookie || '').split(';').map((s) => s.trim()).find((s) => s.startsWith('mgr='));
      const myTok = cookie ? cookie.slice(4) : null;
      for (const tok of [...managerSessions.keys()]) if (tok !== myTok) managerSessions.delete(tok);
      logHistory({ ...mgrActor, entityType: 'manager', entityId: null, entityTitle: 'Manager password', action: 'password_changed' });
      store.save();
      return ok(res, { ok: true });
    }
    // app settings (workweek start drives all California overtime math)
    if (p === '/api/manager/settings' && method === 'GET') {
      return ok(res, { workweekStart: Number.isInteger(db.settings.workweekStart) ? db.settings.workweekStart : 0 });
    }
    if (p === '/api/manager/settings' && method === 'PUT') {
      const w = Number(b.workweekStart);
      if (!Number.isInteger(w) || w < 0 || w > 6) return err(res, 400, 'Workweek start must be a day of the week (0 = Sunday … 6 = Saturday).');
      db.settings.workweekStart = w;
      store.save();
      return ok(res, { workweekStart: w });
    }
    // ----- field work: always the manager's OWN profile -----
    // Field work runs under Rafael's own name, tied to his manager
    // identity — never through another employee's record, and there
    // is no way to pick one. His field record is a single employee
    // record (both modes land on it — punches, reports, job time and
    // hours, never split), stored as settings.fieldEmployeeId and
    // AUTO-CREATED on the GC team the first time he enters a field
    // tab. settings.fieldName is the name on it (default "Rafael").
    const fieldName = () => String(db.settings.fieldName || '').trim() || 'Rafael';
    // A record counts as HIS OWN when it was created as a field
    // profile (stamped fieldSelf) or it carries his field name. A
    // record matching neither that the pointer sits on is someone
    // else's (possible from the brief window a picker existed) —
    // field work must never run through it.
    const isOwnFieldRecord = (e) => !!e && (e.fieldSelf === true || e.name === fieldName());
    const createOwnFieldRecord = () => {
      const emp = { id: store.id(), name: fieldName(), role: '', team: 'gc', active: true, lang: 'en', pinHash: null, linkToken: newToken(), deviceTokens: [], fieldSelf: true };
      db.employees.push(emp);
      db.settings.fieldEmployeeId = emp.id;
      return emp;
    };
    // The record field sessions run as: his own — auto-created when
    // the pointer is unset, and re-created as his own (the other
    // record left untouched as a normal employee) when the pointer
    // sits on someone else's record.
    const ownFieldRecord = () => {
      const emp = db.employees.find((e) => e.id === db.settings.fieldEmployeeId) || null;
      if (isOwnFieldRecord(emp)) { emp.fieldSelf = true; if (!emp.active) emp.active = true; return emp; }
      return createOwnFieldRecord();
    };
    const fieldProfilePayload = () => {
      const emp = db.employees.find((e) => e.id === db.settings.fieldEmployeeId) || null;
      return { fieldEmployee: emp ? pubEmployee(emp) : null, ownProfile: isOwnFieldRecord(emp), fieldName: fieldName() };
    };
    if (p === '/api/manager/field-profile' && method === 'GET') {
      return ok(res, fieldProfilePayload());
    }
    if (p === '/api/manager/field-profile' && method === 'POST') {
      if (b.employeeId) return err(res, 400, 'Field work always runs under your own name — picking another employee is not an option.');
      const cur = db.employees.find((e) => e.id === db.settings.fieldEmployeeId) || null;
      const own = isOwnFieldRecord(cur);
      if (own) cur.fieldSelf = true; // pin the identity down for good
      if (b.name !== undefined) {
        const nm = String(b.name || '').trim();
        if (!nm) return err(res, 400, 'Your field name cannot be empty.');
        db.settings.fieldName = nm;
        if (own) cur.name = nm; // rename HIS record only — never someone else's
      }
      // "Switch to my own profile": abandon someone else's record as
      // the field pointer and create his own fresh GC record.
      if (b.switchToOwn && !own) createOwnFieldRecord();
      store.save();
      return ok(res, fieldProfilePayload());
    }
    // Mint a field-work session: a NORMAL employee session (emp=
    // cookie, same store as PIN-login sessions) bound to the field
    // profile and stamped with the mode. From here the regular
    // employee endpoints do everything — punches under the real rules
    // (photo, GPS fence, tag tap; managerEntry stays false), reports,
    // schedule, hours, and work orders per the mode (woBlocked treats
    // a janitor-mode field session exactly like a Janitorial employee).
    if (p === '/api/manager/field-session' && method === 'POST') {
      if (!['gc', 'janitor'].includes(b.mode)) return err(res, 400, 'Mode must be "gc" or "janitor".');
      // His own record — auto-created on first entry (never a 400,
      // never someone else's record).
      const emp = ownFieldRecord();
      const tok = newToken();
      employeeSessions.set(tok, { employeeId: emp.id, expiresAt: Date.now() + 12 * 3600000, fieldMode: b.mode });
      logHistory({ ...mgrActor, entityType: 'manager', entityId: emp.id, entityTitle: emp.name, action: 'field_session_started', changes: { mode: { from: null, to: b.mode } } });
      store.save();
      return send(res, 200, { employee: { ...pubEmployeeSelf(emp, b.mode === 'gc'), fieldMode: b.mode, tagTapRequired: b.mode === 'janitor' }, mode: b.mode }, { 'Set-Cookie': `emp=${tok}; HttpOnly; Path=/; SameSite=Lax; Max-Age=43200` });
    }
    // employees
    if (p === '/api/manager/employees' && method === 'GET') return ok(res, { employees: db.employees.map(pubEmployee) });
    if (p === '/api/manager/employees' && method === 'POST') {
      if (!b.name) return err(res, 400, 'Name is required.');
      if (b.team !== undefined && !['gc', 'janitorial'].includes(b.team)) return err(res, 400, 'Team must be "gc" or "janitorial".');
      const e = { id: store.id(), name: String(b.name), role: String(b.role || ''), team: b.team || 'gc', active: true, lang: 'en', pinHash: b.pin ? hashSecret(String(b.pin)) : null, pinEnc: b.pin ? encryptPin(String(b.pin)) : null, linkToken: newToken(), deviceTokens: [] };
      db.employees.push(e); store.save(); return ok(res, { employee: pubEmployee(e) });
    }
    // Bulk PIN reveal ("Show all PINs" in the Team tab) — manager-only
    // like everything in this section. Returns {id, pin} pairs ONLY
    // for employees whose PIN is viewable (pinEnc present and
    // decryptable); employees with no PIN or a legacy hash-only PIN
    // are simply absent, so their rows keep showing the no-PIN /
    // not-viewable states. Together with the per-employee reveal
    // below, these are the only two places a plaintext PIN ever
    // leaves the server — PINs never appear in any list payload.
    if (p === '/api/manager/employees/pins' && method === 'GET') {
      const pins = [];
      for (const e of db.employees) {
        if (!e.pinEnc) continue;
        const pin = decryptPin(e.pinEnc);
        if (pin !== null) pins.push({ id: e.id, pin });
      }
      return ok(res, { pins });
    }
    const empMatch = p.match(/^\/api\/manager\/employees\/(\d+)(\/link|\/link\/reset|\/active|\/pin)?$/);
    if (empMatch) {
      const e = db.employees.find((x) => x.id === Number(empMatch[1]));
      if (!e) return err(res, 404, 'No such employee.');
      const sub = empMatch[2];
      // PIN reveal — one of only two places a plaintext PIN ever
      // leaves the server (the other is the bulk reveal above), and
      // this whole section is behind the manager session.
      // Legacy PINs (hash only, set before pinEnc) are unrecoverable.
      if (sub === '/pin' && method === 'GET') {
        if (!e.pinHash) return ok(res, { hasPin: false, pin: null, viewable: false });
        const pin = e.pinEnc ? decryptPin(e.pinEnc) : null;
        if (pin === null) return ok(res, { hasPin: true, pin: null, viewable: false, legacy: true });
        return ok(res, { hasPin: true, pin, viewable: true });
      }
      if (sub === '/link' && method === 'GET') {
        if (!e.linkToken) { e.linkToken = newToken(); store.save(); }
        return ok(res, { link: `${baseUrl(req)}/?me=${e.linkToken}` });
      }
      if (sub === '/link/reset' && method === 'POST') { e.linkToken = newToken(); store.save(); return ok(res, { link: `${baseUrl(req)}/?me=${e.linkToken}` }); }
      if (sub === '/active' && method === 'POST') { e.active = !!b.active; store.save(); return ok(res, { employee: pubEmployee(e) }); }
      if (!sub && method === 'PUT') {
        if (b.name) e.name = String(b.name);
        if (b.role !== undefined) e.role = String(b.role);
        if (b.team !== undefined) {
          if (!['gc', 'janitorial'].includes(b.team)) return err(res, 400, 'Team must be "gc" or "janitorial".');
          e.team = b.team; // takes effect on the employee's next request
        }
        if (b.active !== undefined) e.active = !!b.active;
        if (b.clearPin) { e.pinHash = null; e.pinEnc = null; }
        else if (b.pin) { e.pinHash = hashSecret(String(b.pin)); e.pinEnc = encryptPin(String(b.pin)); }
        store.save(); return ok(res, { employee: pubEmployee(e) });
      }
    }
    // customers (a customer owns sites; sites may also be unassigned)
    if (p === '/api/manager/customers' && method === 'GET') {
      return ok(res, {
        customers: db.customers.map(pubCustomer),
        unassignedSiteCount: db.sites.filter((s) => !s.customerId).length,
      });
    }
    if (p === '/api/manager/customers' && method === 'POST') {
      if (!b.name || !String(b.name).trim()) return err(res, 400, 'Customer name is required.');
      const siteType = b.siteType === undefined ? 'multi' : String(b.siteType);
      if (siteType !== 'multi' && siteType !== 'single') return err(res, 400, 'Customer type must be "multi" or "single".');
      const apEmail = String(b.apEmail || '').trim();
      if (apEmail && !looksLikeEmail(apEmail)) return err(res, 400, "The AP email doesn't look like an email address.");
      const c = {
        id: store.id(), name: String(b.name).trim(),
        contactName: String(b.contactName || ''), phone: String(b.phone || ''),
        email: String(b.email || ''), officeAddress: String(b.officeAddress || ''), apEmail,
        siteType, notes: String(b.notes || ''),
        active: true, createdAt: Date.now(),
      };
      db.customers.push(c);
      // A single-site customer is born with its one site: an existing
      // unassigned site with the same name is ADOPTED (linked) when
      // there is one; otherwise a blank site is auto-created (location
      // not set yet — the manager adds coordinates afterwards).
      let adoptedSite = null;
      if (c.siteType === 'single') {
        const ensured = ensureSingleCustomerSite(c);
        if (ensured.adopted) adoptedSite = ensured.site;
      }
      logHistory({ ...mgrActor, entityType: 'customer', entityId: c.id, entityTitle: c.name, action: 'created', changes: { name: { from: null, to: c.name }, siteType: { from: null, to: c.siteType }, ...(adoptedSite ? { adoptedSite: { from: null, to: adoptedSite.name } } : {}) } });
      store.save(); return ok(res, { customer: pubCustomer(c) });
    }
    const custDetail = p.match(/^\/api\/manager\/customers\/(\d+)\/detail$/);
    if (custDetail && method === 'GET') {
      const c = db.customers.find((x) => x.id === Number(custDetail[1]));
      if (!c) return err(res, 404, 'No such customer.');
      const sites = db.sites.filter((s) => s.customerId === c.id);
      const siteIds = new Set(sites.map((s) => s.id));
      const wos = db.workOrders.filter((w) => siteIds.has(w.siteId)).sort((a, b) => b.seq - a.seq);
      const reps = db.reports.filter((r) => siteIds.has(r.siteId)).sort((a, b) => b.seq - a.seq);
      const siteDetails = sites.map((s) => {
        const sWos = wos.filter((w) => w.siteId === s.id);
        return {
          site: pubSite(s),
          totalHours: round2(sWos.reduce((a, w) => a + woTimeTotals(w.id).totalHours, 0)),
          materialsSubtotal: money2(sWos.reduce((a, w) => a + materialsSubtotal(w.id), 0)),
          workOrderCount: sWos.length,
          reportCount: reps.filter((r) => r.siteId === s.id).length,
        };
      });
      return ok(res, {
        customer: pubCustomer(c),
        sites: sites.map(pubSite),
        unassignedSites: db.sites.filter((s) => !s.customerId).map(pubSite),
        siteDetails,
        reports: reps.map(pubReport),
        workOrders: wos.map((w) => pubWorkOrder(w)),
        totals: {
          totalHours: round2(wos.reduce((a, w) => a + woTimeTotals(w.id).totalHours, 0)),
          materialsSubtotal: money2(wos.reduce((a, w) => a + materialsSubtotal(w.id), 0)),
          reportCount: reps.length,
          workOrderCount: wos.length,
        },
      });
    }
    const custMatch = p.match(/^\/api\/manager\/customers\/(\d+)$/);
    if (custMatch && method === 'PUT') {
      const c = db.customers.find((x) => x.id === Number(custMatch[1]));
      if (!c) return err(res, 404, 'No such customer.');
      if (b.name !== undefined && !String(b.name).trim()) return err(res, 400, 'Customer name cannot be empty.');
      if (b.siteType !== undefined && b.siteType !== 'multi' && b.siteType !== 'single') return err(res, 400, 'Customer type must be "multi" or "single".');
      if (b.apEmail !== undefined && String(b.apEmail).trim() && !looksLikeEmail(b.apEmail)) return err(res, 400, "The AP email doesn't look like an email address.");
      const before = { name: c.name, contactName: c.contactName || '', phone: c.phone || '', email: c.email || '', officeAddress: c.officeAddress || '', apEmail: c.apEmail || '', siteType: c.siteType === 'single' ? 'single' : 'multi', notes: c.notes || '', active: c.active !== false };
      if (b.name !== undefined) c.name = String(b.name).trim();
      if (b.contactName !== undefined) c.contactName = String(b.contactName);
      if (b.phone !== undefined) c.phone = String(b.phone);
      if (b.email !== undefined) c.email = String(b.email);
      if (b.officeAddress !== undefined) c.officeAddress = String(b.officeAddress);
      if (b.apEmail !== undefined) c.apEmail = String(b.apEmail).trim();
      if (b.siteType !== undefined) c.siteType = b.siteType;
      if (b.notes !== undefined) c.notes = String(b.notes);
      if (b.active !== undefined) c.active = !!b.active;
      // Switching a customer TO single-site while it has no sites at
      // all gives it its one site: an existing unassigned site with
      // the same name is adopted (linked) when there is one, else a
      // blank site is auto-created from the customer info. With sites
      // already present, the switch only records the type — nothing
      // is created and nothing is deleted. Switching back to multi
      // never touches sites either.
      if (b.siteType === 'single' && !db.sites.some((s) => s.customerId === c.id)) {
        ensureSingleCustomerSite(c);
      }
      const changes = {};
      for (const k of Object.keys(before)) {
        const av = k === 'active' ? c.active !== false : (c[k] || '');
        if (before[k] !== av) changes[k] = { from: before[k], to: av };
      }
      if (Object.keys(changes).length) {
        logHistory({ ...mgrActor, entityType: 'customer', entityId: c.id, entityTitle: c.name, action: 'updated', changes });
      }
      store.save(); return ok(res, { customer: pubCustomer(c) });
    }
    if (custMatch && method === 'DELETE') {
      const c = db.customers.find((x) => x.id === Number(custMatch[1]));
      if (!c) return err(res, 404, 'No such customer.');
      if (db.sites.some((s) => s.customerId === c.id)) {
        return err(res, 400, 'This customer still has sites assigned. Reassign its sites to another customer (or to No customer) before deleting it — or deactivate it instead, which keeps its history.');
      }
      const snap = { ...c };
      db.customers = db.customers.filter((x) => x.id !== c.id);
      logHistory({ ...mgrActor, entityType: 'customer', entityId: snap.id, entityTitle: snap.name, action: 'deleted', snapshot: snap });
      store.save(); return ok(res, { ok: true });
    }
    // Manual adoption: a single-site customer takes an EXISTING
    // unassigned site as its one site (instead of a blank auto-created
    // one). A replaced blank site is deleted when nothing references
    // it, deactivated when it has history; a site with real
    // coordinates is never removed or replaced by this flow.
    const adoptMatch = p.match(/^\/api\/manager\/customers\/(\d+)\/adopt-site$/);
    if (adoptMatch && method === 'POST') {
      const c = db.customers.find((x) => x.id === Number(adoptMatch[1]));
      if (!c) return err(res, 404, 'No such customer.');
      if (c.siteType !== 'single') return err(res, 400, 'Only a single-site customer can adopt an existing site as its one site.');
      const site = db.sites.find((x) => x.id === Number(b.siteId));
      if (!site) return err(res, 404, 'No such site.');
      if (site.customerId === c.id) return ok(res, { customer: pubCustomer(c), site: pubSite(site), removedBlankSite: false, deactivatedBlankSite: false });
      if (site.customerId) return err(res, 400, 'That site already belongs to another customer.');
      const mine = db.sites.filter((s) => s.customerId === c.id);
      if (mine.some((s) => !siteIsBlank(s))) return err(res, 400, 'This customer already has a site with its location set — a site with real coordinates is never replaced here. Reassign sites from the site page instead.');
      site.customerId = c.id;
      let removedBlankSite = false, deactivatedBlankSite = false;
      for (const blank of mine.filter(siteIsBlank)) {
        if (siteHasReferences(blank.id)) { blank.active = false; deactivatedBlankSite = true; }
        else { db.sites = db.sites.filter((x) => x.id !== blank.id); removedBlankSite = true; }
      }
      logHistory({ ...mgrActor, entityType: 'customer', entityId: c.id, entityTitle: c.name, action: 'site_adopted', changes: { adoptedSite: { from: null, to: site.name }, ...(removedBlankSite ? { blankSiteRemoved: { from: mine.filter(siteIsBlank).map((s) => s.name).join(', '), to: null } } : {}), ...(deactivatedBlankSite ? { blankSiteDeactivated: { from: 'active', to: 'inactive' } } : {}) } });
      store.save(); return ok(res, { customer: pubCustomer(c), site: pubSite(site), removedBlankSite, deactivatedBlankSite });
    }
    // sites
    if (p === '/api/manager/sites' && method === 'GET') return ok(res, { sites: db.sites.map(pubSite) });
    if (p === '/api/manager/sites' && method === 'POST') {
      if (!b.name) return err(res, 400, 'Name is required.');
      const cv = validCustomerId(b.customerId);
      if (cv.error) return err(res, 400, cv.error);
      const s = { id: store.id(), name: String(b.name), address: String(b.address || ''), lat: Number(b.lat) || 0, lng: Number(b.lng) || 0, radiusFt: Number(b.radiusFt) || 400, tagId: String(b.tagId || ''), active: true, customerId: cv.skip ? null : cv.value };
      db.sites.push(s); store.save(); return ok(res, { site: pubSite(s) });
    }
    const siteMatch = p.match(/^\/api\/manager\/sites\/(\d+)$/);
    if (siteMatch && method === 'PUT') {
      const s = db.sites.find((x) => x.id === Number(siteMatch[1]));
      if (!s) return err(res, 404, 'No such site.');
      const custFrom = s.customerId ?? null;
      if (b.customerId !== undefined) {
        const cv = validCustomerId(b.customerId);
        if (cv.error) return err(res, 400, cv.error);
        s.customerId = cv.value;
      }
      Object.assign(s, {
        name: b.name !== undefined ? String(b.name) : s.name,
        address: b.address !== undefined ? String(b.address) : s.address,
        lat: b.lat !== undefined ? Number(b.lat) : s.lat,
        lng: b.lng !== undefined ? Number(b.lng) : s.lng,
        radiusFt: b.radiusFt !== undefined ? Number(b.radiusFt) : s.radiusFt,
        tagId: b.tagId !== undefined ? String(b.tagId) : s.tagId,
        active: b.active !== undefined ? !!b.active : s.active,
      });
      const custTo = s.customerId ?? null;
      if (custTo !== custFrom) {
        logHistory({
          ...mgrActor, entityType: 'site', entityId: s.id, entityTitle: s.name, action: 'updated',
          changes: { customer: { from: customerName(custFrom), to: customerName(custTo) } },
        });
      }
      store.save(); return ok(res, { site: pubSite(s) });
    }
    // board + punches
    if (p === '/api/manager/board' && method === 'GET') {
      const onSite = db.employees.filter((e) => e.active).map((e) => {
        const st = statusOf(e.id);
        return st.status !== 'off' ? { employee: pubEmployee(e), status: st.status, since: st.since, shiftStart: st.lastIn ? st.lastIn.ts : null, siteId: st.siteId, clockInPhotoUrl: st.lastIn && st.lastIn.photoFile ? `/api/photos/${st.lastIn.photoFile}` : null } : null;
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
    // ----- field reports (manager) -----
    if (p === '/api/manager/reports' && method === 'GET') {
      db.reports.forEach(retryReportTranslation); // lazy retry of pending translations
      let rows = [...db.reports].sort((a, b) => b.seq - a.seq);
      if (url.searchParams.get('unreviewed') === '1') rows = rows.filter((r) => r.status === 'submitted');
      return ok(res, { reports: rows.map(pubReport), unreviewedCount: db.reports.filter((r) => r.status === 'submitted').length });
    }
    const repReview = p.match(/^\/api\/manager\/reports\/(\d+)\/review$/);
    if (repReview && method === 'POST') {
      const r = db.reports.find((x) => x.id === Number(repReview[1]));
      if (!r) return err(res, 404, 'No such report.');
      const fromStatus = r.status;
      r.status = 'reviewed';
      r.reviewedAt = Date.now();
      logHistory({ ...mgrActor, entityType: 'report', entityId: r.id, entityTitle: r.title, action: 'report_reviewed', changes: { status: { from: fromStatus, to: 'reviewed' } } });
      store.save();
      return ok(res, { report: pubReport(r) });
    }
    // Manager report corrections: edit the content (title / details /
    // site) or delete the report outright. Employees can never do
    // either to their own reports — these routes are manager-only.
    const repEdit = p.match(/^\/api\/manager\/reports\/(\d+)$/);
    if (repEdit && method === 'PUT') {
      const r = db.reports.find((x) => x.id === Number(repEdit[1]));
      if (!r) return err(res, 404, 'No such report.');
      // Validate everything before touching the record.
      let newTitle, newBody, newSite;
      if (b.title !== undefined) {
        newTitle = String(b.title).trim();
        if (!newTitle) return err(res, 400, 'Give the report a title.');
      }
      if (b.body !== undefined) newBody = String(b.body);
      if (b.siteId !== undefined) {
        newSite = db.sites.find((s) => s.id === Number(b.siteId) && s.active);
        if (!newSite) return err(res, 400, 'That site does not exist (or is inactive).');
      }
      const changes = {};
      if (newTitle !== undefined && newTitle !== r.title) { changes.title = { from: r.title, to: newTitle }; r.title = newTitle; }
      if (newBody !== undefined && newBody !== r.body) { changes.body = { from: r.body, to: newBody }; r.body = newBody; }
      if (newSite && newSite.id !== r.siteId) { changes.siteId = { from: r.siteId, to: newSite.id }; r.siteId = newSite.id; r.siteName = newSite.name; }
      if (Object.keys(changes).length) {
        // The manager's edited text becomes the canonical text. For
        // a Spanish report, the stored English translation is
        // replaced with the same edited text, so no stale
        // translation survives and every view shows the correction.
        if (r.lang === 'es') {
          if (changes.title) r.titleEn = r.title;
          if (changes.body) r.bodyEn = r.body;
        }
        r.translationPending = false;
        r.editedAt = Date.now();
        logHistory({ ...mgrActor, entityType: 'report', entityId: r.id, entityTitle: r.title, action: 'report_edited', changes });
        store.save();
      }
      return ok(res, { report: pubReport(r) });
    }
    if (repEdit && method === 'DELETE') {
      const r = db.reports.find((x) => x.id === Number(repEdit[1]));
      if (!r) return err(res, 404, 'No such report.');
      const snap = { ...r, photoFiles: [...(r.photoFiles || [])] };
      for (const f of (r.photoFiles || [])) { try { fs.unlinkSync(path.join(store.photosDir, f)); } catch {} }
      db.reports = db.reports.filter((x) => x.id !== r.id);
      logHistory({ ...mgrActor, entityType: 'report', entityId: r.id, entityTitle: r.title, action: 'report_deleted', snapshot: snap });
      store.save();
      return ok(res, { deleted: r.id });
    }
    // ----- Muse monitoring (key is manager-only) -----
    if (p === '/api/manager/monitor' && method === 'GET') {
      return ok(res, { monitorKey: monitorKey() });
    }
    // ----- work orders (manager) -----
    if (p === '/api/manager/work-orders' && method === 'GET') {
      db.workOrders.forEach(retryWorkOrderTranslation); // lazy retry of pending translations
      const rows = [...db.workOrders].sort((a, b) => b.seq - a.seq).map((w) => pubWorkOrder(w));
      return ok(res, { workOrders: rows });
    }
    if (p === '/api/manager/work-orders' && method === 'POST') {
      if (!b.title || !String(b.title).trim()) return err(res, 400, 'Give the work order a title.');
      const site = db.sites.find((s) => s.id === Number(b.siteId));
      if (!site) return err(res, 400, 'Pick a job site.');
      const idsRaw = Array.isArray(b.assignedEmployeeIds) ? b.assignedEmployeeIds : (b.assignedEmployeeId ? [b.assignedEmployeeId] : []);
      const ids = [...new Set(idsRaw.map(Number).filter((n) => Number.isFinite(n)))];
      if (!ids.length) return err(res, 400, 'Assign at least one employee.');
      if (ids.some((id) => !db.employees.find((e) => e.id === id))) return err(res, 400, 'One of the assignees does not exist.');
      const wo = {
        id: store.id(), seq: store.nextSeq(), siteId: site.id, title: String(b.title).trim(),
        description: String(b.description || ''), assignedEmployeeIds: ids,
        dueDate: b.dueDate ? String(b.dueDate) : null,
        priority: ['low', 'normal', 'high', 'urgent'].includes(b.priority) ? b.priority : 'normal',
        status: 'open', createdAt: Date.now(),
        completedAt: null, completedBy: null, completionNote: '', completionPhotoFile: null,
        closedByManager: false,
      };
      wo.refPhotos = [];
      db.workOrders.push(wo);
      logHistory({ ...mgrActor, entityType: 'work_order', entityId: wo.id, workOrderId: wo.id, entityTitle: wo.title, action: 'created', changes: { assignedEmployeeIds: { from: null, to: ids }, siteId: { from: null, to: wo.siteId } } });
      // Client reference photos attached at creation (optional, multiple).
      if (Array.isArray(b.refPhotos) && b.refPhotos.length) {
        const added = addRefPhotos(wo, mgrActor, b);
        if (added.error) { // nothing has been saved to disk yet — roll back cleanly
          db.workOrders = db.workOrders.filter((w) => w.id !== wo.id);
          db.history = db.history.filter((h) => h.workOrderId !== wo.id);
          return err(res, 400, added.error);
        }
      }
      store.save();
      await translateWorkOrder(wo); // generate + cache the Spanish version now (failure → translationPending, retried lazily)
      return ok(res, { workOrder: pubWorkOrder(wo, true) });
    }
    const woExport = p.match(/^\/api\/manager\/work-orders\/(\d+)\/report\.(pdf|xlsx)$/);
    if (woExport && method === 'GET') {
      const wo = db.workOrders.find((x) => x.id === Number(woExport[1]));
      if (!wo) return err(res, 404, 'No such work order.');
      if (woExport[2] === 'pdf') {
        return send(res, 200, buildWorkOrderPdf(wo), {
          'Content-Type': 'application/pdf',
          'Content-Disposition': `attachment; filename="work-order-${wo.id}.pdf"`,
        });
      }
      return send(res, 200, buildWorkOrderXlsx(wo), {
        'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        'Content-Disposition': `attachment; filename="work-order-${wo.id}.xlsx"`,
      });
    }
    const woMgrPhotos = p.match(/^\/api\/manager\/work-orders\/(\d+)\/photos$/);
    if (woMgrPhotos && method === 'POST') {
      const wo = db.workOrders.find((w) => w.id === Number(woMgrPhotos[1]));
      if (!wo) return err(res, 404, 'No such work order.');
      const added = addWoPhotos(wo, null, true, mgrActor, b);
      if (added.error) return err(res, 400, added.error);
      store.save();
      return ok(res, { photos: added.photos.map(pubWoPhoto), workOrder: pubWorkOrder(wo, true) });
    }
    const woMgrPhotoDel = p.match(/^\/api\/manager\/work-orders\/(\d+)\/photos\/(\d+)$/);
    if (woMgrPhotoDel && method === 'DELETE') {
      const photo = db.woPhotos.find((x) => x.id === Number(woMgrPhotoDel[2]) && x.workOrderId === Number(woMgrPhotoDel[1]));
      if (!photo) return err(res, 404, 'No such photo.');
      removeWoPhoto(photo, mgrActor);
      store.save();
      const wo = db.workOrders.find((w) => w.id === Number(woMgrPhotoDel[1]));
      return ok(res, { ok: true, workOrder: wo ? pubWorkOrder(wo, true) : null });
    }
    const woMgrRefPhotos = p.match(/^\/api\/manager\/work-orders\/(\d+)\/ref-photos$/);
    if (woMgrRefPhotos && method === 'POST') {
      const wo = db.workOrders.find((w) => w.id === Number(woMgrRefPhotos[1]));
      if (!wo) return err(res, 404, 'No such work order.');
      const added = addRefPhotos(wo, mgrActor, b);
      if (added.error) return err(res, 400, added.error);
      if (!added.photos.length) return err(res, 400, 'Add at least one photo.');
      store.save();
      return ok(res, { photos: added.photos.map(pubRefPhoto), workOrder: pubWorkOrder(wo, true) });
    }
    const woMgrRefPhotoDel = p.match(/^\/api\/manager\/work-orders\/(\d+)\/ref-photos\/(\d+)$/);
    if (woMgrRefPhotoDel && method === 'DELETE') {
      const wo = db.workOrders.find((w) => w.id === Number(woMgrRefPhotoDel[1]));
      if (!wo) return err(res, 404, 'No such work order.');
      const rp = refPhotosFor(wo).find((x) => x.id === Number(woMgrRefPhotoDel[2]));
      if (!rp) return err(res, 404, 'No such reference photo.');
      removeRefPhoto(wo, rp, mgrActor);
      store.save();
      return ok(res, { ok: true, workOrder: pubWorkOrder(wo, true) });
    }
    const woMgrRcptDel = p.match(/^\/api\/manager\/work-orders\/(\d+)\/receipts\/(\d+)$/);
    if (woMgrRcptDel && method === 'DELETE') {
      const receipt = db.receipts.find((r) => r.id === Number(woMgrRcptDel[2]) && r.workOrderId === Number(woMgrRcptDel[1]));
      if (!receipt) return err(res, 404, 'No such receipt.');
      const snap = { ...receipt };
      deleteReceipt(receipt);
      const woForSnap = db.workOrders.find((w) => w.id === snap.workOrderId);
      logHistory({ ...mgrActor, entityType: 'receipt', entityId: snap.id, workOrderId: snap.workOrderId, entityTitle: woForSnap ? woForSnap.title : '', action: 'receipt_deleted', snapshot: snap });
      store.save();
      const wo = db.workOrders.find((w) => w.id === Number(woMgrRcptDel[1]));
      return ok(res, { ok: true, workOrder: wo ? pubWorkOrder(wo, true) : null });
    }
    const woMgrRcpt = p.match(/^\/api\/manager\/work-orders\/(\d+)\/receipts$/);
    if (woMgrRcpt && method === 'POST') {
      const wo = db.workOrders.find((w) => w.id === Number(woMgrRcpt[1]));
      if (!wo) return err(res, 404, 'No such work order.');
      const { receipt, error } = addReceipt(wo, null, b);
      if (error) return err(res, 400, error);
      await maybeTranslateReceiptNote(receipt, b);
      logHistory({ ...mgrActor, entityType: 'receipt', entityId: receipt.id, workOrderId: wo.id, entityTitle: wo.title, action: 'receipt_added', changes: { amount: { from: null, to: receipt.amount }, vendor: { from: null, to: receipt.vendor } } });
      store.save();
      return ok(res, { receipt: pubReceipt(receipt), workOrder: pubWorkOrder(wo, true) });
    }
    const woSessClose = p.match(/^\/api\/manager\/work-orders\/(\d+)\/sessions\/(\d+)\/close$/);
    if (woSessClose && method === 'POST') {
      const wo = db.workOrders.find((w) => w.id === Number(woSessClose[1]));
      const s = db.jobSessions.find((x) => x.id === Number(woSessClose[2]) && x.workOrderId === Number(woSessClose[1]));
      if (!wo || !s) return err(res, 404, 'No such job session.');
      if (s.endAt) return err(res, 409, 'That session is already closed.');
      const endAt = Number(b.endAt);
      if (!Number.isFinite(endAt) || endAt <= s.startAt) return err(res, 400, 'End time must be after the session start time.');
      s.endAt = endAt;
      s.managerClosed = true;
      if (b.note) s.note = String(b.note);
      logHistory({ ...mgrActor, entityType: 'job_session', entityId: s.id, workOrderId: wo.id, entityTitle: wo.title, action: 'session_ended', changes: { endAt: { from: null, to: endAt }, managerClosed: { from: false, to: true } } });
      store.save();
      return ok(res, { session: pubSession(s), workOrder: pubWorkOrder(wo, true) });
    }
    const woSessDel = p.match(/^\/api\/manager\/work-orders\/(\d+)\/sessions\/(\d+)$/);
    if (woSessDel && method === 'DELETE') {
      const s = db.jobSessions.find((x) => x.id === Number(woSessDel[2]) && x.workOrderId === Number(woSessDel[1]));
      if (!s) return err(res, 404, 'No such job session.');
      const snap = { ...s };
      db.jobSessions = db.jobSessions.filter((x) => x.id !== s.id);
      const woForSnap = db.workOrders.find((w) => w.id === snap.workOrderId);
      logHistory({ ...mgrActor, entityType: 'job_session', entityId: snap.id, workOrderId: snap.workOrderId, entityTitle: woForSnap ? woForSnap.title : '', action: 'session_deleted', snapshot: snap });
      store.save();
      const wo = db.workOrders.find((w) => w.id === Number(woSessDel[1]));
      return ok(res, { ok: true, workOrder: wo ? pubWorkOrder(wo, true) : null });
    }
    const woMgrClose = p.match(/^\/api\/manager\/work-orders\/(\d+)\/close$/);
    if (woMgrClose && method === 'POST') {
      const wo = db.workOrders.find((w) => w.id === Number(woMgrClose[1]));
      if (!wo) return err(res, 404, 'No such work order.');
      // Close is the manager's own way to finish a job ("wrap it up"):
      // distinct from employee Mark completed and from Cancel ("the
      // job won't happen"). Only open / in_progress orders can close.
      if (wo.status !== 'open' && wo.status !== 'in_progress') return err(res, 400, `That work order is already ${wo.status}.`);
      const fromStatus = wo.status;
      const closedAt = Date.now();
      const note = b.note && String(b.note).trim() ? String(b.note).trim() : 'Closed by manager';
      // A job session still running on this order is ended at the
      // close moment, marked manager-closed. Unlike delete, the
      // session record STAYS — ended normally, its time still counts.
      for (const s of db.jobSessions) {
        if (s.workOrderId === wo.id && !s.endAt) {
          s.endAt = closedAt; s.managerClosed = true;
          logHistory({ ...mgrActor, entityType: 'job_session', entityId: s.id, workOrderId: wo.id, entityTitle: wo.title, action: 'session_ended', changes: { endAt: { from: null, to: closedAt }, managerClosed: { from: false, to: true } } });
        }
      }
      wo.status = 'completed';
      wo.completedAt = closedAt;
      wo.completedBy = null;
      wo.closedByManager = true;
      wo.completionNote = note;
      wo.completionNoteEn = null;
      wo.completionNotePending = false;
      logHistory({ ...mgrActor, entityType: 'work_order', entityId: wo.id, workOrderId: wo.id, entityTitle: wo.title, action: 'work_order_closed', changes: { status: { from: fromStatus, to: 'completed' }, closedByManager: { from: false, to: true }, completionNote: { from: null, to: note } } });
      store.save();
      return ok(res, { workOrder: pubWorkOrder(wo, true) });
    }
    const woMgr = p.match(/^\/api\/manager\/work-orders\/(\d+)$/);
    if (woMgr && method === 'GET') {
      const wo = db.workOrders.find((w) => w.id === Number(woMgr[1]));
      if (!wo) return err(res, 404, 'No such work order.');
      retryWorkOrderTranslation(wo); // lazy retries (background, non-blocking)
      retryNoteTranslations(wo);
      return ok(res, { workOrder: pubWorkOrder(wo, true) });
    }
    if (woMgr && method === 'PUT') {
      const wo = db.workOrders.find((w) => w.id === Number(woMgr[1]));
      if (!wo) return err(res, 404, 'No such work order.');
      // A work order reaches 'completed' only two ways: the assigned
      // employee's Mark completed action, or the manager's Close work
      // order action (POST .../close). The edit path refuses it outright.
      if (b.status === 'completed') return err(res, 400, 'A work order cannot be completed here — the assigned employee completes it with Mark completed, or close it with the Close work order button.');
      if (b.status !== undefined && !['open', 'in_progress', 'cancelled'].includes(b.status)) return err(res, 400, 'Bad status.');
      wo.assignedEmployeeIds = woAssignees(wo); // normalize legacy single-assignee records
      delete wo.assignedEmployeeId;
      const before = {
        title: wo.title, description: wo.description, siteId: wo.siteId,
        assignedEmployeeIds: [...wo.assignedEmployeeIds], dueDate: wo.dueDate,
        priority: wo.priority, status: wo.status,
      };
      if (b.title !== undefined && String(b.title).trim()) wo.title = String(b.title).trim();
      if (b.description !== undefined) wo.description = String(b.description);
      if (b.siteId !== undefined) {
        const s = db.sites.find((x) => x.id === Number(b.siteId));
        if (!s) return err(res, 400, 'No such site.');
        wo.siteId = s.id;
      }
      if (b.assignedEmployeeIds !== undefined || b.assignedEmployeeId !== undefined) {
        const idsRaw = Array.isArray(b.assignedEmployeeIds) ? b.assignedEmployeeIds : [b.assignedEmployeeId];
        const ids = [...new Set(idsRaw.map(Number).filter((n) => Number.isFinite(n)))];
        if (!ids.length) return err(res, 400, 'Assign at least one employee.');
        if (ids.some((id) => !db.employees.find((e) => e.id === id))) return err(res, 400, 'One of the assignees does not exist.');
        wo.assignedEmployeeIds = ids;
      }
      if (b.dueDate !== undefined) wo.dueDate = b.dueDate ? String(b.dueDate) : null;
      if (b.priority !== undefined && ['low', 'normal', 'high', 'urgent'].includes(b.priority)) wo.priority = b.priority;
      if (b.status !== undefined) {
        wo.status = b.status;
        if (b.status === 'open') { wo.completedAt = null; wo.completedBy = null; wo.closedByManager = false; } // reopen clears completion stamp
        if (b.status === 'cancelled') {
          for (const s of db.jobSessions) {
            if (s.workOrderId === wo.id && !s.endAt) {
              s.endAt = Date.now(); s.autoClosed = true;
              logHistory({ ...mgrActor, entityType: 'job_session', entityId: s.id, workOrderId: wo.id, entityTitle: wo.title, action: 'session_ended', changes: { endAt: { from: null, to: s.endAt }, autoClosed: { from: false, to: true } } });
            }
          }
        }
      }
      const changes = {};
      for (const k of Object.keys(before)) {
        const bv = before[k], av = wo[k];
        const same = Array.isArray(bv) ? JSON.stringify(bv) === JSON.stringify(av) : bv === av;
        if (!same) changes[k] = { from: bv, to: av };
      }
      if (Object.keys(changes).length) {
        logHistory({
          ...mgrActor, entityType: 'work_order', entityId: wo.id, workOrderId: wo.id,
          entityTitle: wo.title, action: changes.status ? 'status_changed' : 'updated', changes,
        });
      }
      store.save();
      if (changes.title || changes.description) await translateWorkOrder(wo); // content edited → regenerate the cached Spanish
      return ok(res, { workOrder: pubWorkOrder(wo, true) });
    }
    if (woMgr && method === 'DELETE') {
      const wo = db.workOrders.find((w) => w.id === Number(woMgr[1]));
      if (!wo) return err(res, 404, 'No such work order.');
      const deletedAt = Date.now();
      // A job session still running on this order is closed at the
      // deletion moment (manager-closed) INSIDE the snapshot, so the
      // audit copy shows a finished session and no live session is
      // left pointing at a deleted work order.
      const sessions = sessionsFor(wo.id).map((s) => ({ ...s }));
      for (const s of sessions) {
        if (!s.endAt) { s.endAt = deletedAt; s.managerClosed = true; }
      }
      const receipts = receiptsFor(wo.id).map((r) => ({ ...r }));
      const photos = woPhotosFor(wo.id).map((p) => ({ ...p }));
      const snapshot = {
        workOrder: { ...wo, refPhotos: refPhotosFor(wo).map((rp) => ({ ...rp })) },
        sessions, receipts, photos,
      };
      // Photo files on disk: receipt photos, gallery photos,
      // reference photos, and the completion photo. A missing file
      // never fails the delete.
      const files = new Set();
      for (const r of receipts) if (r.photoFile) files.add(r.photoFile);
      for (const p of photos) if (p.photoFile) files.add(p.photoFile);
      for (const rp of snapshot.workOrder.refPhotos) if (rp.file) files.add(rp.file);
      if (wo.completionPhotoFile) files.add(wo.completionPhotoFile);
      for (const f of files) { try { fs.unlinkSync(path.join(store.photosDir, f)); } catch {} }
      db.workOrders = db.workOrders.filter((w) => w.id !== wo.id);
      db.jobSessions = db.jobSessions.filter((s) => s.workOrderId !== wo.id);
      db.receipts = db.receipts.filter((r) => r.workOrderId !== wo.id);
      db.woPhotos = db.woPhotos.filter((p) => p.workOrderId !== wo.id);
      db.drafts = db.drafts.filter((d) => d.workOrderId !== wo.id);
      logHistory({ ...mgrActor, entityType: 'work_order', entityId: wo.id, workOrderId: wo.id, entityTitle: wo.title, action: 'work_order_deleted', snapshot });
      store.save();
      return ok(res, { deleted: wo.id });
    }
    // ----- history / audit log (manager-only, read-only) -----
    if (p === '/api/manager/history' && method === 'GET') {
      let rows = [...db.history].sort((a, b) => b.seq - a.seq);
      const woId = url.searchParams.get('workOrderId');
      if (woId) rows = rows.filter((h) => h.workOrderId === Number(woId));
      const et = url.searchParams.get('entityType');
      if (et) rows = rows.filter((h) => h.entityType === et);
      const since = Number(url.searchParams.get('since') || 0);
      if (since) rows = rows.filter((h) => h.at >= since);
      const q = (url.searchParams.get('q') || '').toLowerCase();
      if (q) {
        rows = rows.filter((h) => [h.actorName, h.entityTitle, JSON.stringify(h.changes || {}), JSON.stringify(h.snapshot || {})]
          .join(' ').toLowerCase().includes(q));
      }
      return ok(res, { history: rows.slice(0, 200) });
    }
    // ----- punch corrections (manager-only; every action history-logged) -----
    // Close an open shift ("forgot to clock out"): appends an 'out'
    // punch at the END of the recorded (seq) order, flagged as a
    // manager correction, no photo. Works while the employee is on
    // lunch/break too — the pay math closes an open lunch/break at
    // the out punch (see lib/hours.js).
    if (p === '/api/manager/clock-out' && method === 'POST') {
      const e = db.employees.find((x) => x.id === b.employeeId);
      if (!e) return err(res, 404, 'No such employee.');
      const st = statusOf(e.id);
      if (st.status === 'off') return err(res, 409, `${e.name} isn't clocked in right now.`);
      const ts = b.ts ? Number(b.ts) : Date.now();
      if (!Number.isFinite(ts) || ts <= 0) return err(res, 400, 'Bad clock-out time.');
      if (st.lastIn && ts <= st.lastIn.ts) return err(res, 400, 'Clock-out time must be after the clock-in time.');
      const punch = addPunch({ employeeId: e.id, siteId: st.siteId || st.lastIn?.siteId, type: 'out', ts, note: b.note || 'Manager clock-out (forgot to clock out)', photoFile: null, distanceFt: null, withinFence: null, managerEntry: true });
      logHistory({ ...mgrActor, entityType: 'punch', entityId: punch.id, entityTitle: punchTitle(punch), action: 'shift_closed', snapshot: punchSnapshot(punch) });
      store.save(); return ok(res, { punch: pubPunch(punch) });
    }
    // Add a missed punch (appended in recorded order, manager-flagged).
    if (p === '/api/manager/punches' && method === 'POST') {
      if (!PUNCH_TYPES.includes(b.type)) return err(res, 400, 'Bad punch type.');
      const emp = db.employees.find((x) => x.id === Number(b.employeeId));
      if (!emp) return err(res, 400, 'Pick an employee.');
      const site = db.sites.find((x) => x.id === Number(b.siteId));
      if (!site) return err(res, 400, 'Pick a job site.');
      const ts = Number(b.ts);
      if (!Number.isFinite(ts) || ts <= 0) return err(res, 400, 'Pick the date & time.');
      const punch = addPunch({ employeeId: emp.id, siteId: site.id, type: b.type, ts, note: b.note || 'Manager entry (missed punch)', photoFile: null, distanceFt: null, withinFence: null, managerEntry: true });
      logHistory({ ...mgrActor, entityType: 'punch', entityId: punch.id, entityTitle: punchTitle(punch), action: 'punch_added', snapshot: punchSnapshot(punch) });
      store.save(); return ok(res, { punch: pubPunch(punch) });
    }
    // One employee's shifts for one local date (Pay Period drill-down).
    if (p === '/api/manager/day-detail' && method === 'GET') {
      const emp = db.employees.find((x) => x.id === Number(url.searchParams.get('employeeId')));
      if (!emp) return err(res, 404, 'No such employee.');
      const date = url.searchParams.get('date') || '';
      const shifts = punchShifts(emp.id).filter((g) => g.date === date)
        .map((g) => ({ key: g.key, date: g.date, startTs: g.startTs, endTs: g.endTs, punches: g.punches.map(pubPunch) }));
      return ok(res, { employee: pubEmployee(emp), date, shifts });
    }
    // Delete a WHOLE shift (every punch of one shift, photos included).
    const shiftDel = p.match(/^\/api\/manager\/punches\/shift\/(\d+)$/);
    if (shiftDel && method === 'DELETE') {
      const first = db.punches.find((q) => q.id === Number(shiftDel[1]));
      if (!first) return err(res, 404, 'No such shift.');
      const group = punchShifts(first.employeeId).find((g) => g.key === first.id);
      if (!group) return err(res, 404, 'No such shift.');
      const snaps = group.punches.map(punchSnapshot);
      for (const q of group.punches) if (q.photoFile) { try { fs.unlinkSync(path.join(store.photosDir, q.photoFile)); } catch {} }
      const ids = new Set(group.punches.map((q) => q.id));
      db.punches = db.punches.filter((q) => !ids.has(q.id));
      logHistory({ ...mgrActor, entityType: 'punch', entityId: group.key, entityTitle: `${punchTitle(group.punches[0])} — whole shift (${group.punches.length} punches)`, action: 'shift_deleted', snapshot: { punches: snaps } });
      store.save(); return ok(res, { ok: true, deleted: snaps.length });
    }
    const punchMatch = p.match(/^\/api\/manager\/punches\/(\d+)$/);
    if (punchMatch && method === 'PUT') {
      const x = db.punches.find((q) => q.id === Number(punchMatch[1]));
      if (!x) return err(res, 404, 'No such punch.');
      const changes = {};
      const apply = (field, val) => { if (x[field] !== val) { changes[field] = { from: x[field], to: val }; x[field] = val; } };
      if (b.employeeId !== undefined) {
        const eid = Number(b.employeeId);
        if (!db.employees.find((e) => e.id === eid)) return err(res, 400, 'No such employee.');
        apply('employeeId', eid);
      }
      if (b.siteId !== undefined) {
        const sid = Number(b.siteId);
        if (!db.sites.find((s) => s.id === sid)) return err(res, 400, 'No such site.');
        apply('siteId', sid);
      }
      if (b.type !== undefined) {
        if (!PUNCH_TYPES.includes(b.type)) return err(res, 400, 'Bad punch type.');
        apply('type', b.type);
      }
      if (b.ts !== undefined) {
        const ts = Number(b.ts);
        if (!Number.isFinite(ts) || ts <= 0) return err(res, 400, 'Bad date/time.');
        apply('ts', ts);
      }
      if (b.note !== undefined) apply('note', String(b.note));
      // The punch keeps its original seq: recorded-order status
      // derivation is untouched by a corrected timestamp.
      x.editedAt = Date.now();
      x.editedByManager = true;
      logHistory({ ...mgrActor, entityType: 'punch', entityId: x.id, entityTitle: punchTitle(x), action: 'punch_edited', changes });
      store.save(); return ok(res, { punch: pubPunch(x) });
    }
    if (punchMatch && method === 'DELETE') {
      const x = db.punches.find((q) => q.id === Number(punchMatch[1]));
      if (!x) return err(res, 404, 'No such punch.');
      const snap = punchSnapshot(x);
      const title = punchTitle(x);
      if (x.photoFile) { try { fs.unlinkSync(path.join(store.photosDir, x.photoFile)); } catch {} }
      db.punches = db.punches.filter((q) => q.id !== x.id);
      logHistory({ ...mgrActor, entityType: 'punch', entityId: x.id, entityTitle: title, action: 'punch_deleted', snapshot: snap });
      store.save(); return ok(res, { ok: true });
    }
    // schedule
    if (p === '/api/manager/shifts' && method === 'GET') {
      const from = url.searchParams.get('from'), to = url.searchParams.get('to');
      // Shifts are listed under their START day; a night shift that
      // started the day before the range but spills into it is
      // included too, so the day detail can show its early-morning
      // continuation line.
      const rows = db.shifts.filter((s) => (s.date >= from && s.date <= to)
        || (shiftIsOvernight(s) && shiftEndDate(s) >= from && shiftEndDate(s) <= to && s.date < from))
        .sort((a, b) => (a.date + a.start).localeCompare(b.date + b.start)).map(pubShift);
      // Call-off coverage, per day in range: the active crew with NO
      // shift that day, so the manager sees at a tap who can be called
      // in to cover. Manager-only payload — /api/me/schedule never
      // carries this; employees never see who else is off.
      const notScheduled = {};
      if (/^\d{4}-\d{2}-\d{2}$/.test(from || '') && /^\d{4}-\d{2}-\d{2}$/.test(to || '') && from <= to) {
        const active = db.employees.filter((e) => e.active);
        const d = new Date(from + 'T00:00:00Z');
        for (let i = 0; i < 62; i++) {
          const dk = d.toISOString().slice(0, 10);
          if (dk > to) break;
          // Busy that day: a shift STARTING that day, or a night
          // shift from the day before that runs into this day's
          // early hours (they are working day 2, not free to call).
          const busy = new Set(db.shifts.filter((s) => s.date === dk || (shiftIsOvernight(s) && shiftEndDate(s) === dk)).map((s) => s.employeeId));
          notScheduled[dk] = active.filter((e) => !busy.has(e.id))
            .map((e) => ({ id: e.id, name: e.name, team: teamOf(e) }))
            .sort((a, b) => a.name.localeCompare(b.name));
          d.setUTCDate(d.getUTCDate() + 1);
        }
      }
      return ok(res, { shifts: rows, notScheduled });
    }
    if (p === '/api/manager/shifts' && method === 'POST') {
      const timing = shiftTiming(b.date, b.start, b.end);
      if (!timing) return err(res, 400, b.end === b.start && b.start ? 'A shift cannot end at the same time it starts.' : 'Shift needs a date, a start time, and an end time (an end earlier than the start means a night shift ending the next day).');
      const s = { id: store.id(), employeeId: Number(b.employeeId), siteId: Number(b.siteId), date: b.date, start: b.start, end: b.end, note: b.note || '', ...timing };
      db.shifts.push(s); store.save(); return ok(res, { shift: pubShift(s) });
    }
    // Bulk assign (the schedule tabs' "Assign shifts" panel): the
    // Cartesian product of employees × dates at one site with one
    // start/end. Each combination becomes a normal individual shift
    // record — overnight derived per shift, exactly like a single
    // create — so every other view treats them identically. Exact
    // duplicates (same employee + date + site + start + end) are
    // skipped and counted instead of erroring, which makes
    // re-submitting a panel safe. Capped at 200 new combinations
    // per call so one tap can't flood the store.
    if (p === '/api/manager/shifts/bulk' && method === 'POST') {
      const employeeIds = [...new Set((Array.isArray(b.employeeIds) ? b.employeeIds : []).map(Number).filter((n) => Number.isInteger(n) && n > 0))];
      const dates = [...new Set((Array.isArray(b.dates) ? b.dates : []).filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d || '')))];
      const start = b.startTime || b.start, end = b.endTime || b.end;
      if (!employeeIds.length) return err(res, 400, 'Pick at least one employee.');
      if (!dates.length) return err(res, 400, 'Pick at least one day.');
      const site = db.sites.find((s) => s.id === Number(b.siteId));
      if (!site) return err(res, 400, 'Pick a valid site.');
      const picked = employeeIds.map((id) => db.employees.find((e) => e.id === id));
      if (picked.some((e) => !e)) return err(res, 400, 'One of the picked employees no longer exists.');
      if (picked.some((e) => !e.active)) return err(res, 400, 'One of the picked employees is inactive — reactivate them in the Team tab first.');
      if (employeeIds.length * dates.length > 200) return err(res, 400, `That is ${employeeIds.length * dates.length} shifts at once — the limit is 200 per assignment. Pick fewer employees or days.`);
      if (!shiftTiming(dates[0], start, end)) return err(res, 400, end === start && start ? 'A shift cannot end at the same time it starts.' : 'Shifts need a start time and an end time (an end earlier than the start means a night shift ending the next day).');
      let created = 0, skipped = 0; const made = [];
      for (const eid of employeeIds) for (const date of dates) {
        if (db.shifts.some((s) => s.employeeId === eid && s.date === date && s.siteId === site.id && s.start === start && s.end === end)) { skipped++; continue; }
        const s = { id: store.id(), employeeId: eid, siteId: site.id, date, start, end, note: b.note || '', ...shiftTiming(date, start, end) };
        db.shifts.push(s); made.push(s); created++;
      }
      if (created) store.save();
      return ok(res, { created, skipped, shifts: made.map(pubShift) });
    }
    const shiftMatch = p.match(/^\/api\/manager\/shifts\/(\d+)$/);
    if (shiftMatch && method === 'PUT') {
      const s = db.shifts.find((x) => x.id === Number(shiftMatch[1]));
      if (!s) return err(res, 404, 'No such shift.');
      const merged = { ...s, ...b };
      const timing = shiftTiming(merged.date, merged.start, merged.end);
      if (!timing) return err(res, 400, merged.end === merged.start ? 'A shift cannot end at the same time it starts.' : 'Shift needs a date, a start time, and an end time (an end earlier than the start means a night shift ending the next day).');
      Object.assign(s, { employeeId: Number(merged.employeeId), siteId: Number(merged.siteId), date: merged.date, start: merged.start, end: merged.end, note: merged.note || '', ...timing });
      store.save(); return ok(res, { shift: pubShift(s) });
    }
    if (shiftMatch && method === 'DELETE') {
      db.shifts = db.shifts.filter((x) => x.id !== Number(shiftMatch[1]));
      store.save(); return ok(res, { ok: true });
    }
    // pay period (the GC Hours / Janitor Hours tabs)
    if (p === '/api/manager/payperiod' && method === 'GET') {
      const weekStartDow = Number.isInteger(db.settings.workweekStart) ? db.settings.workweekStart : 0;
      const report = payPeriodReport(db, url.searchParams.get('start'), url.searchParams.get('end'), TIMEZONE, weekStartDow);
      // Team scoping: GC and Janitorial are two different companies
      // in one app, so their hours never share a table, a total, or
      // an export. Every row carries its team; ?team=gc|janitorial
      // filters the rows AND recomputes the totals from just those
      // rows (the CSV below is generated from the filtered report,
      // so it is scoped too). No ?team= = the whole crew, as before.
      for (const row of report.employees) {
        const emp = db.employees.find((e) => e.id === row.employeeId);
        row.team = emp ? teamOf(emp) : 'gc';
      }
      const teamParam = url.searchParams.get('team');
      if (teamParam === 'gc' || teamParam === 'janitorial') {
        report.employees = report.employees.filter((e) => e.team === teamParam);
        const t = { grossH: 0, lunchH: 0, breakH: 0, paidH: 0, regularH: 0, overtimeH: 0, doubleTimeH: 0 };
        for (const e of report.employees) for (const k of Object.keys(t)) t[k] = round2(t[k] + e[k]);
        report.totals = t;
        report.team = teamParam;
      }
      if (url.searchParams.get('format') === 'csv') {
        const lines = ['Employee,Date,Gross Hours,Lunch Hours,Break Hours,Paid Hours,Regular Hours,Overtime Hours,Double-Time Hours'];
        for (const e of report.employees) for (const d of e.days) lines.push(`"${e.name}",${d.date},${d.grossH},${d.lunchH},${d.breakH},${d.paidH},${d.regularH},${d.overtimeH},${d.doubleTimeH}`);
        for (const e of report.employees) for (const w of e.weeks) lines.push(`"${e.name} WEEK ${w.weekStart} to ${w.weekEnd}",,,,,,${w.regularH},${w.overtimeH},${w.doubleTimeH}`);
        for (const e of report.employees) lines.push(`"${e.name} TOTAL",${report.startDate} to ${report.endDate},${e.grossH},${e.lunchH},${e.breakH},${e.paidH},${e.regularH},${e.overtimeH},${e.doubleTimeH}`);
        lines.push(`${report.team === 'gc' ? 'GC TOTAL' : report.team === 'janitorial' ? 'JANITORIAL TOTAL' : 'CREW TOTAL'},,${report.totals.grossH},${report.totals.lunchH},${report.totals.breakH},${report.totals.paidH},${report.totals.regularH},${report.totals.overtimeH},${report.totals.doubleTimeH}`);
        return send(res, 200, lines.join('\n'), { 'Content-Type': 'text/csv', 'Content-Disposition': `attachment; filename="payperiod-${report.startDate}.csv"` });
      }
      return ok(res, report);
    }
    // Individual report: ONE crew member's hours over a CUSTOM date
    // range, as CSV or PDF (the "Individual report" card on the GC
    // Hours / Janitor Hours tabs; the endpoint itself is team-agnostic
    // — each tab's dropdown only ever offers its own team). Same
    // engine as the sheet above, so the numbers always match it —
    // including when the range starts mid-workweek.
    if (p === '/api/manager/reports/employee-hours' && method === 'GET') {
      const emp = db.employees.find((e) => e.id === Number(url.searchParams.get('employeeId')));
      if (!emp) return err(res, 404, 'No such employee.');
      const from = url.searchParams.get('from'), to = url.searchParams.get('to');
      if (!validDateKey(from) || !validDateKey(to)) return err(res, 400, 'Pick a valid From and To date.');
      if (from > to) return err(res, 400, 'The From date must be on or before the To date.');
      const spanDays = Math.round((Date.parse(to + 'T00:00:00Z') - Date.parse(from + 'T00:00:00Z')) / 86400000) + 1;
      if (spanDays > 366) return err(res, 400, 'That range is over a year — pick 366 days or fewer.');
      const format = url.searchParams.get('format');
      if (format !== 'csv' && format !== 'pdf') return err(res, 400, 'Format must be csv or pdf.');
      const weekStartDow = Number.isInteger(db.settings.workweekStart) ? db.settings.workweekStart : 0;
      const rep = employeeHoursReport(emp, from, to, weekStartDow);
      const fileBase = `${reportFileStem(emp.name)}-hours-${from}-to-${to}`;
      if (format === 'csv') {
        return send(res, 200, buildEmployeeHoursCsv(rep), { 'Content-Type': 'text/csv', 'Content-Disposition': `attachment; filename="${fileBase}.csv"` });
      }
      return send(res, 200, buildEmployeeHoursPdf(rep), { 'Content-Type': 'application/pdf', 'Content-Disposition': `attachment; filename="${fileBase}.pdf"` });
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
  // Unmatched /api/ paths are a real 404 — the SPA fallback below is
  // only for page URLs (it keeps ?tag= / ?me= links working). This is
  // also what makes the removed GET /api/employees a clean 404.
  if (p.startsWith('/api/')) return err(res, 404, 'Not found.');
  const pub = path.join(__dirname, 'public');
  // '/manager' is the manager's private entrance: it serves the same
  // SPA, and the client boots straight into the Manager gate there.
  // The default entry ('/', personal links, ?tag= links) is
  // employee-only and shows no Manager option anywhere.
  let file = (p === '/' || p === '/manager' || p === '/manager/') ? path.join(pub, 'index.html') : path.join(pub, path.normalize(p).replace(/^\/+/, ''));
  if (!file.startsWith(pub) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
    file = path.join(pub, 'index.html'); // SPA fallback (keeps ?tag= / ?me= URLs working)
  }
  // App code must never sit stale on a phone: no-cache forces the
  // browser / service worker to revalidate the shell, JS and CSS on
  // every load, so a deployed fix actually reaches devices.
  res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
  res.end(fs.readFileSync(file));
}

const server = http.createServer((req, res) => {
  handle(req, res).catch((e) => { console.error(e); if (!res.headersSent) err(res, 500, 'Server error: ' + e.message); });
});
server.listen(PORT, () => console.log(`Employee Clock In listening on port ${PORT} (data: ${DATA_DIR})`));
