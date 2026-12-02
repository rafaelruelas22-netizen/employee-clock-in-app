'use strict';
// HTTP-level verification for the standalone clock-in app.
// Spawns the real server on a test port with a throwaway DATA_DIR,
// then drives it exactly the way phones and the manager browser would.
const { spawn, execFileSync } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const zlib = require('zlib');

// Minimal unzip for validating the generated .xlsx in tests: walks the
// local file headers and inflates each entry.
function unzip(buf) {
  const out = {};
  let i = 0;
  while (i + 30 <= buf.length && buf.readUInt32LE(i) === 0x04034b50) {
    const method = buf.readUInt16LE(i + 8);
    const compSize = buf.readUInt32LE(i + 18);
    const nameLen = buf.readUInt16LE(i + 26);
    const extraLen = buf.readUInt16LE(i + 28);
    const name = buf.slice(i + 30, i + 30 + nameLen).toString();
    const dataStart = i + 30 + nameLen + extraLen;
    const comp = buf.slice(dataStart, dataStart + compSize);
    out[name] = (method === 8 ? zlib.inflateRawSync(comp) : comp).toString('utf8');
    i = dataStart + compSize;
  }
  return out;
}

const PORT = 18741;
const BASE = `http://127.0.0.1:${PORT}`;
const NTFY_PORT = 18742;
const NTFY_BASE = `http://127.0.0.1:${NTFY_PORT}`;
const TRANSLATE_PORT = 18743;
const TRANSLATE_BASE = `http://127.0.0.1:${TRANSLATE_PORT}`;
const JPEG = '/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////2wBDAf//////////////////////////////////////////////////////////////////////////////////////wAARCAABAAEDASIAAhEBAxEB/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/xAAUAQEAAAAAAAAAAAAAAAAAAAAA/8QAFBEBAAAAAAAAAAAAAAAAAAAAAP/aAAwDAQACEQMRAD8AvwH/2Q==';
const INSIDE = { lat: 37.8901, lng: -122.1491 };   // Oakwood Club center
const OUTSIDE = { lat: 37.7749, lng: -122.4194 };  // San Francisco — miles away

let passed = 0, failed = 0;
function check(name, cond, extra = '') {
  if (cond) { passed++; console.log('  PASS', name); }
  else { failed++; console.log('  FAIL', name, extra); }
}

async function req(pathname, { method = 'GET', body, cookie, device } = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (cookie) headers.Cookie = cookie;
  if (device) headers.Authorization = 'Device ' + device;
  const r = await fetch(BASE + pathname, { method, headers, body: body ? JSON.stringify(body) : undefined });
  const text = await r.text();
  let data; try { data = JSON.parse(text); } catch { data = text; }
  return { status: r.status, data, headers: r.headers };
}

async function waitFor(cond, ms = 3000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) { if (cond()) return true; await new Promise((r) => setTimeout(r, 50)); }
  return cond();
}

async function main() {
  // Local ntfy stub: records every POST the app makes to it.
  const ntfyPosts = [];
  const ntfyStub = http.createServer((rq, rs) => {
    let body = '';
    rq.on('data', (c) => { body += c; });
    rq.on('end', () => { ntfyPosts.push({ url: rq.url, title: rq.headers.title, body }); rs.writeHead(200, { 'Content-Type': 'application/json' }); rs.end('{}'); });
  });
  await new Promise((r) => ntfyStub.listen(NTFY_PORT, r));

  // Local translation stub: mimics the Google gtx response shape and
  // returns deterministic pseudo-translations, EN(x) / ES(x). Tests can
  // take it "down" to prove graceful failure. No real network is used.
  const translateHits = [];
  let translateDown = false;
  const translateStub = http.createServer((rq, rs) => {
    const u = new URL(rq.url, 'http://x');
    const q = u.searchParams.get('q') || '';
    translateHits.push({ sl: u.searchParams.get('sl'), tl: u.searchParams.get('tl'), q });
    if (translateDown) { rs.writeHead(500); rs.end('down'); return; }
    const out = u.searchParams.get('sl') === 'es' ? `EN(${q})` : `ES(${q})`;
    rs.writeHead(200, { 'Content-Type': 'application/json' });
    rs.end(JSON.stringify([[[out, q, null, null, 1]], null, u.searchParams.get('sl') || 'en']));
  });
  await new Promise((r) => translateStub.listen(TRANSLATE_PORT, r));

  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'clockin-test-'));
  const child = spawn('node', [path.join(__dirname, '..', 'server.js')], {
    env: { ...process.env, PORT: String(PORT), DATA_DIR: dataDir, MANAGER_PASSWORD: 'test-pass-123', PUBLIC_BASE_URL: BASE, APP_TIMEZONE: 'America/Los_Angeles', NTFY_BASE_URL: NTFY_BASE, TRANSLATE_BASE_URL: TRANSLATE_BASE },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stderr.on('data', (d) => process.stderr.write('[server] ' + d));
  try {
    // wait for server
    let up = false;
    for (let i = 0; i < 50 && !up; i++) {
      try { const r = await fetch(BASE + '/api/config'); up = r.ok; } catch { await new Promise((r) => setTimeout(r, 200)); }
    }
    if (!up) throw new Error('server did not start');
    console.log('Server up. DATA_DIR =', dataDir);

    console.log('\n— Manager auth & seed —');
    let r = await req('/api/manager/login', { method: 'POST', body: { password: 'wrong' } });
    check('wrong manager password rejected', r.status === 401);
    r = await req('/api/manager/login', { method: 'POST', body: { password: 'test-pass-123' } });
    const cookie = (r.headers.get('set-cookie') || '').split(';')[0];
    check('manager login works (env password)', r.status === 200 && cookie.startsWith('mgr='));
    r = await req('/api/manager/sites', { cookie });
    const oakwood = r.data.sites.find((s) => s.name === 'Oakwood Club');
    check('Oakwood Club seeded', !!oakwood);
    check('Oakwood longitude is NEGATIVE', oakwood && oakwood.lng === -122.1491, JSON.stringify(oakwood));
    check('Oakwood tag + radius', oakwood && oakwood.tagId === '53:02:59:4D:74:00:01' && oakwood.radiusFt === 500);

    console.log('\n— Employee + personal link binding —');
    r = await req('/api/manager/employees', { method: 'POST', cookie, body: { name: 'Test Worker', role: 'Guard' } });
    const emp = r.data.employee;
    check('employee created', r.status === 200 && emp.id > 0);
    r = await req(`/api/manager/employees/${emp.id}/link`, { cookie });
    const token = new URL(r.data.link).searchParams.get('me');
    check('personal link uses PUBLIC_BASE_URL + ?me=', r.data.link.startsWith(BASE + '/?me=') && !!token);
    r = await req('/api/bind', { method: 'POST', body: { token } });
    const device = r.data.deviceToken;
    check('bind via personal link succeeds', r.status === 200 && !!device && r.data.employee.name === 'Test Worker');
    r = await req('/api/bind', { method: 'POST', body: { token } });
    check('personal link is single-use (second bind fails)', r.status === 404);
    r = await req('/api/resolve-tag?tag=' + encodeURIComponent(oakwood.tagId), { device });
    check('resolveTag finds Oakwood by Tag ID', r.status === 200 && r.data.site.id === oakwood.id);
    r = await req('/api/resolve-tag?tag=NOPE', { device });
    check('unknown tag rejected', r.status === 404);

    console.log('\n— Punch rules: photo, geofence, sequence —');
    const punch = (body) => req('/api/punch', { method: 'POST', device, body });
    // Oakwood is a TAGGED site: clock-in/out need a fresh registered tap
    // (POST /api/tag-tap, what the client sends on a tag event). The
    // rejection checks below run BEFORE any tap exists — they still get
    // their own errors because the tap gate is checked last.
    const tap = () => req('/api/tag-tap', { method: 'POST', device, body: { tag: oakwood.tagId } });
    r = await punch({ type: 'in', siteId: oakwood.id, ...INSIDE });
    check('punch without photo rejected', r.status === 400 && /photo/i.test(r.data.error));
    r = await punch({ type: 'in', siteId: oakwood.id, ...OUTSIDE, photo: JPEG });
    check('clock-in OUTSIDE geofence rejected', r.status === 403 && /Outside the geofence/.test(r.data.error), JSON.stringify(r.data));
    r = await punch({ type: 'in', siteId: oakwood.id, photo: JPEG });
    check('punch without GPS rejected', r.status === 400);
    r = await tap();
    check('tag tap registers for Oakwood', r.status === 200 && r.data.site.id === oakwood.id, JSON.stringify(r.data));
    r = await punch({ type: 'in', siteId: oakwood.id, ...INSIDE, photo: JPEG });
    check('clock-in inside fence with photo succeeds', r.status === 200 && r.data.punch.withinFence === true && !!r.data.punch.photoUrl, JSON.stringify(r.data));
    r = await punch({ type: 'in', siteId: oakwood.id, ...INSIDE, photo: JPEG });
    check('double clock-in rejected by state machine', r.status === 409);
    await tap(); // the clock-out below needs its own fresh tap
    for (const t of ['lunch_start', 'lunch_end', 'break_start', 'break_end', 'out']) {
      r = await punch({ type: t, siteId: oakwood.id, ...INSIDE, photo: JPEG });
      check(`punch ${t} succeeds`, r.status === 200, JSON.stringify(r.data));
    }
    r = await req('/api/me', { device });
    check('status is off after clock-out', r.data.status === 'off');
    check("today's punches recorded (6)", r.data.todaysPunches.length === 6, 'got ' + r.data.todaysPunches.length);

    console.log('\n— Outside-fence attempts & phone alerts —');
    // So far in this run: 1 geofence rejection (SF clock-in, with photo),
    // 1 missing-photo rejection, 1 missing-GPS rejection, and several
    // successful inside-fence punches. Exactly ONE attempt may exist.
    r = await req('/api/manager/attempts');
    check('attempts endpoint requires manager login', r.status === 401);
    r = await req('/api/manager/attempts', { cookie });
    const attempts = r.data.attempts || [];
    check('exactly one attempt logged (geofence only — none for no-photo, no-GPS, or inside punches)', attempts.length === 1, 'got ' + attempts.length);
    const att = attempts[0] || {};
    check('attempt names the employee and site', att.employeeName === 'Test Worker' && att.siteName === 'Oakwood Club', JSON.stringify(att));
    check('attempt records type + distance vs radius', att.type === 'in' && att.radiusFt === 500 && att.distanceFt > 500, JSON.stringify(att));
    check('attempt kept the supplied photo', !!att.photoUrl);
    if (att.photoUrl) {
      const ag = await fetch(BASE + att.photoUrl, { headers: { Cookie: cookie } });
      check('manager can fetch the attempt photo', ag.status === 200 && (ag.headers.get('content-type') || '').includes('image'));
    }
    const topic = r.data.alertTopic;
    check('manager payload carries a generated alert topic', typeof topic === 'string' && topic.startsWith('clockin-alerts-'), String(topic));
    check('manager payload carries the ntfy base URL', r.data.ntfyBaseUrl === NTFY_BASE);
    const cfgText = await (await fetch(BASE + '/api/config')).text();
    check('alert topic is NOT exposed on the public config endpoint', !cfgText.includes(topic));
    check('ntfy alert POST arrived for the attempt', await waitFor(() => ntfyPosts.length >= 1), 'posts: ' + ntfyPosts.length);
    const alertPost = ntfyPosts.find((x) => x.url === '/' + topic);
    check('alert POST went to /<topic>', !!alertPost, JSON.stringify(ntfyPosts.map((x) => x.url)));
    check('alert body names employee, site, distance, fence', !!alertPost && alertPost.body.includes('Outside-fence clock-in attempt: Test Worker at Oakwood Club') && /ft away \(fence 500 ft\)/.test(alertPost.body), alertPost && alertPost.body);
    check('alert Title header is set', !!alertPost && alertPost.title === 'Clock-in alert: outside geofence', alertPost && alertPost.title);
    r = await req('/api/manager/test-alert', { method: 'POST' });
    check('test-alert endpoint requires manager login', r.status === 401);
    const before = ntfyPosts.length;
    r = await req('/api/manager/test-alert', { method: 'POST', cookie });
    check('test alert reports success', r.status === 200 && r.data.ok === true, JSON.stringify(r.data));
    check('test alert POSTed to the topic', await waitFor(() => ntfyPosts.some((x, i) => i >= before && x.url === '/' + topic && x.body === 'Test alert from your Clock In app')));
    await tap();
    r = await punch({ type: 'in', siteId: oakwood.id, ...INSIDE, photo: JPEG });
    check('inside-fence clock-in still succeeds after alerts checks', r.status === 200);
    r = await req('/api/manager/attempts', { cookie });
    check('inside-fence punch created NO new attempt', r.data.attempts.length === 1, 'got ' + r.data.attempts.length);
    r = await req('/api/manager/clock-out', { method: 'POST', cookie, body: { employeeId: emp.id, ts: Date.now() + 60000 } });
    check('cleanup manager clock-out succeeds', r.status === 200);

    console.log('\n— Manager clock-out (forgot to clock out) —');
    await tap();
    r = await punch({ type: 'in', siteId: oakwood.id, ...INSIDE, photo: JPEG });
    check('clock-in again succeeds', r.status === 200);
    r = await req('/api/manager/board', { cookie });
    const onSite = r.data.onSite.find((o) => o.employee.id === emp.id);
    check('board shows employee on site with clock-in photo', !!onSite && !!onSite.clockInPhotoUrl);
    const photoGet = await fetch(BASE + onSite.clockInPhotoUrl, { headers: { Cookie: cookie } });
    check('manager can fetch the punch photo', photoGet.status === 200 && (photoGet.headers.get('content-type') || '').includes('image'));
    r = await req('/api/manager/clock-out', { method: 'POST', cookie, body: { employeeId: emp.id, ts: Date.now() + 60000, note: 'Forgot — manager closed' } });
    check('manager clock-out succeeds', r.status === 200 && r.data.punch.managerEntry === true && !r.data.punch.photoUrl);
    r = await req('/api/manager/clock-out', { method: 'POST', cookie, body: { employeeId: emp.id } });
    check('second manager clock-out refused (not clocked in)', r.status === 409);

    console.log('\n— PIN is login-only (never gates a punch) —');
    r = await req('/api/manager/employees', { method: 'POST', cookie, body: { name: 'Pin Worker', pin: '1234' } });
    const pinEmp = r.data.employee;
    check('PIN not exposed in employee record', pinEmp.hasPin === true && !('pinHash' in pinEmp) && !('pin' in pinEmp));
    r = await req(`/api/manager/employees/${pinEmp.id}/link`, { cookie });
    const pinToken = new URL(r.data.link).searchParams.get('me');
    r = await req('/api/bind', { method: 'POST', body: { token: pinToken } });
    const pinDevice = r.data.deviceToken;
    const pinTap = () => req('/api/tag-tap', { method: 'POST', device: pinDevice, body: { tag: oakwood.tagId } });
    await pinTap();
    r = await req('/api/punch', { method: 'POST', device: pinDevice, body: { type: 'in', siteId: oakwood.id, ...INSIDE, photo: JPEG } });
    check('punch with NO pin field succeeds for a PIN-having employee (device token)', r.status === 200, JSON.stringify(r.data));
    await pinTap();
    r = await req('/api/punch', { method: 'POST', device: pinDevice, body: { type: 'out', siteId: oakwood.id, ...INSIDE, photo: JPEG, pin: '9999' } });
    check('punch with a WRONG pin value in the body still succeeds (field ignored)', r.status === 200, JSON.stringify(r.data));
    await pinTap();
    r = await req('/api/punch', { method: 'POST', device: pinDevice, body: { type: 'in', siteId: oakwood.id, ...INSIDE, photo: JPEG } });
    check('PIN employee can clock back in (setup for manager clock-out check)', r.status === 200);
    r = await req('/api/manager/clock-out', { method: 'POST', cookie, body: { employeeId: pinEmp.id, ts: Date.now() + 60000 } });
    check('manager clock-out for PIN employee succeeds', r.status === 200);

    console.log('\n— Scheduler CRUD + validation —');
    const today = new Date().toLocaleDateString('en-CA');
    r = await req('/api/manager/shifts', { method: 'POST', cookie, body: { employeeId: emp.id, siteId: oakwood.id, date: today, start: '08:00', end: '08:00' } });
    check('shift with end EQUAL to start rejected (zero-length)', r.status === 400);
    r = await req('/api/manager/shifts', { method: 'POST', cookie, body: { employeeId: emp.id, siteId: oakwood.id, date: today, start: '17:00', end: '08:00' } });
    check('shift with end before start is a NIGHT shift, not a rejection', r.status === 200 && r.data.shift.overnight === true && r.data.shift.durationMinutes === 900, JSON.stringify(r.data.shift));
    await req(`/api/manager/shifts/${r.data.shift.id}`, { method: 'DELETE', cookie });
    r = await req('/api/manager/shifts', { method: 'POST', cookie, body: { employeeId: emp.id, siteId: oakwood.id, date: today, start: '08:00', end: '17:00', note: 'Gate duty' } });
    const shift = r.data.shift;
    check('shift created with names resolved', r.status === 200 && shift.employeeName === 'Test Worker' && shift.siteName === 'Oakwood Club');
    r = await req(`/api/me/schedule?from=${today}&to=${today}`, { device });
    check('employee sees own scheduled shift', r.data.shifts.some((s) => s.id === shift.id));
    r = await req(`/api/manager/shifts/${shift.id}`, { method: 'PUT', cookie, body: { employeeId: emp.id, siteId: oakwood.id, date: today, start: '09:00', end: '18:00', note: 'Moved' } });
    check('shift update works', r.status === 200 && r.data.shift.start === '09:00');
    r = await req(`/api/manager/shifts/${shift.id}`, { method: 'DELETE', cookie });
    check('shift delete works', r.status === 200);

    console.log('\n— Schedule day detail: not-scheduled (call-off cover) list —');
    // Active roster at this point: Test Worker + Pin Worker (both GC).
    // Add a GC and a Janitorial cover candidate, one person who WILL
    // be scheduled that day, and one inactive person who must never
    // appear in the list.
    r = await req('/api/manager/employees', { method: 'POST', cookie, body: { name: 'Zoe Cover', team: 'gc' } });
    const zoe = r.data.employee;
    r = await req('/api/manager/employees', { method: 'POST', cookie, body: { name: 'Aaron Cover', team: 'janitorial' } });
    const aaron = r.data.employee;
    r = await req('/api/manager/employees', { method: 'POST', cookie, body: { name: 'Mia Scheduled' } });
    const mia = r.data.employee;
    r = await req('/api/manager/employees', { method: 'POST', cookie, body: { name: 'Ina Inactive' } });
    const ina = r.data.employee;
    r = await req(`/api/manager/employees/${ina.id}/active`, { method: 'POST', cookie, body: { active: false } });
    check('cover-test employee deactivated', r.status === 200 && r.data.employee.active === false);
    const coverDay = '2027-01-04', coverNext = '2027-01-05';
    // Mia works that day — the cover list is computed across ALL
    // sites (the busy set is built from every shift that date, no
    // site filter), so any shift anywhere excludes her.
    r = await req('/api/manager/shifts', { method: 'POST', cookie, body: { employeeId: mia.id, siteId: oakwood.id, date: coverDay, start: '09:00', end: '12:00' } });
    check('cover-test shift created for Mia that day', r.status === 200);
    r = await req(`/api/manager/shifts?from=${coverDay}&to=${coverNext}`, { cookie });
    const nsMap = r.data.notScheduled || {};
    const offDay = nsMap[coverDay] || [];
    check('manager shifts payload carries a notScheduled list for every day in range', Array.isArray(nsMap[coverDay]) && Array.isArray(nsMap[coverNext]), JSON.stringify(Object.keys(nsMap)));
    check('not-scheduled list has Zoe (GC) with team data for her badge', offDay.some((e) => e.id === zoe.id && e.team === 'gc'), JSON.stringify(offDay));
    check('not-scheduled list has Aaron (Janitorial) with team data for his badge', offDay.some((e) => e.id === aaron.id && e.team === 'janitorial'));
    check('not-scheduled list has the rest of the unscheduled active crew (Test Worker)', offDay.some((e) => e.id === emp.id));
    check('employee scheduled at ANY site that day is excluded (Mia)', !offDay.some((e) => e.id === mia.id));
    check('inactive employee never appears in the list (Ina)', !offDay.some((e) => e.id === ina.id));
    check('not-scheduled entries carry only id/name/team (no PIN or record internals)', offDay.every((e) => e.id > 0 && typeof e.name === 'string' && ['gc', 'janitorial'].includes(e.team) && !('hasPin' in e) && !('pinHash' in e) && !('active' in e)));
    check('not-scheduled list is sorted by name', JSON.stringify(offDay.map((e) => e.name)) === JSON.stringify(offDay.map((e) => e.name).slice().sort((a, b) => a.localeCompare(b))), JSON.stringify(offDay.map((e) => e.name)));
    // Everyone-scheduled day: put every active employee on coverNext.
    const activeIds = (await req('/api/manager/employees', { cookie })).data.employees.filter((e) => e.active).map((e) => e.id);
    for (const id of activeIds) await req('/api/manager/shifts', { method: 'POST', cookie, body: { employeeId: id, siteId: oakwood.id, date: coverNext, start: '08:00', end: '09:00' } });
    r = await req(`/api/manager/shifts?from=${coverNext}&to=${coverNext}`, { cookie });
    check('all-scheduled day returns an empty not-scheduled list', r.status === 200 && Array.isArray((r.data.notScheduled || {})[coverNext]) && r.data.notScheduled[coverNext].length === 0, JSON.stringify(r.data.notScheduled));
    // The employee side must NOT gain the list.
    r = await req(`/api/me/schedule?from=${coverDay}&to=${coverNext}`, { device });
    check('employee schedule payload has NO notScheduled list', r.status === 200 && !('notScheduled' in r.data), JSON.stringify(r.data).slice(0, 200));
    const schedJs = await (await fetch(BASE + '/app.js')).text();
    check('app.js: Schedule day detail has the Not scheduled section + cover caption + tappable days', schedJs.includes('Not scheduled this day') && schedJs.includes('Available to call for cover') && schedJs.includes('data-day') && schedJs.includes('drawDayDetail'));
    check('app.js: day detail edge lines (everyone scheduled / no active crew)', schedJs.includes('Everyone is scheduled this day.') && schedJs.includes('No active crew.'));

    console.log('\n— Night shifts (PM → AM, ends next day) —');
    // Dedicated employee + dates so the roster/date math is isolated.
    r = await req('/api/manager/employees', { method: 'POST', cookie, body: { name: 'Nadia Night', team: 'gc' } });
    const nadia = r.data.employee;
    const nDay = '2027-02-01', nNext = '2027-02-02';
    r = await req('/api/manager/shifts', { method: 'POST', cookie, body: { employeeId: nadia.id, siteId: oakwood.id, date: nDay, start: '22:00', end: '06:00', note: 'Night watch' } });
    const night = r.data.shift;
    check('10 PM → 6 AM shift created as overnight ending the next day', r.status === 200 && night.overnight === true && night.date === nDay && night.endDate === nNext, JSON.stringify(night));
    check('night shift duration is 8h (480 min) wherever computed', night.durationMinutes === 480 && night.durationHours === 8, JSON.stringify(night));
    // Listed once, under its START day; spills into a range that only
    // covers the following day (for the continuation line).
    r = await req(`/api/manager/shifts?from=${nDay}&to=${nNext}`, { cookie });
    check('night shift listed once under its start day in a covering range', r.data.shifts.filter((s) => s.id === night.id).length === 1 && r.data.shifts.find((s) => s.id === night.id).date === nDay);
    r = await req(`/api/manager/shifts?from=${nNext}&to=${nNext}`, { cookie });
    check('night shift spills into a next-day-only range (continuation source)', r.data.shifts.some((s) => s.id === night.id && s.endDate === nNext));
    // Cover list: she is busy on BOTH days; a control employee is not.
    r = await req(`/api/manager/shifts?from=${nDay}&to=${nNext}`, { cookie });
    check('not-scheduled excludes the night worker on the START day', !(r.data.notScheduled[nDay] || []).some((e) => e.id === nadia.id));
    check('not-scheduled excludes the night worker on the FOLLOWING day too', !(r.data.notScheduled[nNext] || []).some((e) => e.id === nadia.id), JSON.stringify((r.data.notScheduled[nNext] || []).map((e) => e.name)));
    check('not-scheduled still lists an uninvolved active employee on the following day', (r.data.notScheduled[nNext] || []).some((e) => e.id === zoe.id));
    // Employee side: start-day listing carries the overnight fields.
    r = await req(`/api/manager/employees/${nadia.id}/link`, { cookie });
    const nadiaToken = new URL(r.data.link).searchParams.get('me');
    r = await req('/api/bind', { method: 'POST', body: { token: nadiaToken } });
    const nadiaDevice = r.data.deviceToken;
    check('night worker device bound via personal link', r.status === 200 && !!nadiaDevice);
    r = await req(`/api/me/schedule?from=${nDay}&to=${nNext}`, { device: nadiaDevice });
    const myNight = (r.data.shifts || []).find((s) => s.id === night.id);
    check('employee schedule shows the night shift with overnight + endDate + duration', !!myNight && myNight.overnight === true && myNight.endDate === nNext && myNight.durationMinutes === 480, JSON.stringify(myNight));
    // Edit a same-day shift INTO an overnight one and back.
    r = await req('/api/manager/shifts', { method: 'POST', cookie, body: { employeeId: nadia.id, siteId: oakwood.id, date: '2027-02-03', start: '09:00', end: '17:00' } });
    const flip = r.data.shift;
    check('same-day shift starts non-overnight with endDate = date', r.status === 200 && flip.overnight === false && flip.endDate === '2027-02-03' && flip.durationMinutes === 480);
    r = await req(`/api/manager/shifts/${flip.id}`, { method: 'PUT', cookie, body: { employeeId: nadia.id, siteId: oakwood.id, date: '2027-02-03', start: '20:00', end: '01:00', note: flip.note || '' } });
    check('edit into overnight: 8 PM → 1 AM stored overnight, endDate +1, 5h', r.status === 200 && r.data.shift.overnight === true && r.data.shift.endDate === '2027-02-04' && r.data.shift.durationMinutes === 300, JSON.stringify(r.data.shift));
    r = await req(`/api/manager/shifts/${flip.id}`, { method: 'PUT', cookie, body: { employeeId: nadia.id, siteId: oakwood.id, date: '2027-02-03', start: '09:00', end: '17:00', note: '' } });
    check('edit back to same-day clears overnight + endDate', r.status === 200 && r.data.shift.overnight === false && r.data.shift.endDate === '2027-02-03' && r.data.shift.durationMinutes === 480);
    r = await req(`/api/manager/shifts/${flip.id}`, { method: 'PUT', cookie, body: { employeeId: nadia.id, siteId: oakwood.id, date: '2027-02-03', start: '09:00', end: '09:00', note: '' } });
    check('edit to end == start still rejected', r.status === 400);
    check('app.js: overnight label + continuation line + live form hint', schedJs.includes('(next day)') && schedJs.includes('night shift until') && schedJs.includes('Ends next day') && schedJs.includes('shiftRangeText') && schedJs.includes('shiftHintText') && schedJs.includes('shHint') && schedJs.includes('seHint'));

    console.log('\n— Scheduler redesign: GC / Janitor tabs, roster grid, bulk assign —');
    // Tab bar: the single Schedule tab is gone; two team tabs sit in
    // its place (after Pay Period, before Work as GC).
    const appJsSched = await (await fetch(BASE + '/app.js')).text();
    check('app.js: manager tab bar has GC Schedule + Janitor Schedule where Schedule was', appJsSched.includes("schedulegc: 'GC Schedule'") && appJsSched.includes("schedulejanitor: 'Janitor Schedule'") && appJsSched.indexOf("'hoursgc'") < appJsSched.indexOf("'schedulegc'") && appJsSched.indexOf("'schedulejanitor'") < appJsSched.indexOf("'fieldgc'"), '');
    check('app.js: no single manager Schedule tab remains', !appJsSched.includes("schedule: 'Schedule'") && !appJsSched.includes("schedule: drawSchedule"));
    check('app.js: the two schedule tabs dispatch to drawSchedule with their team', appJsSched.includes("schedulegc: () => drawSchedule('gc')") && appJsSched.includes("schedulejanitor: () => drawSchedule('janitorial')"));
    // Roster grid: rows are the tab team's active employees only,
    // shifts are tappable chips, empty cells open a prefilled Add.
    check('app.js: roster grid filters rows to the tab team\'s active employees', appJsSched.includes('e.active && e.team === team') && appJsSched.includes('teamIds') && appJsSched.includes('teamShifts'));
    check('app.js: shift chips are big tap targets wired to the editor', appJsSched.includes('class="shift chip" data-shift=') && appJsSched.includes('openShiftEdit') && appJsSched.includes('ev.stopPropagation()'));
    check('app.js: tapping a cell opens Add Shift prefilled (employee + date)', appJsSched.includes('data-addcell=') && appJsSched.includes("empSel.value = eid") && appJsSched.includes("dateSel.value = dk"));
    check('app.js: day detail is team-scoped (not-scheduled filtered to the tab team)', appJsSched.includes('off.filter((e) => e.team === team)') && appJsSched.includes('data-day'));
    // Bulk panel wiring.
    check('app.js: bulk Assign shifts panel (site, times + overnight hint, checklist + Select all, day toggles + quick actions)', appJsSched.includes('id="bulkOpen"') && appJsSched.includes('id="bkSite"') && appJsSched.includes('id="bkStart"') && appJsSched.includes('id="bkEnd"') && appJsSched.includes('id="bkHint"') && appJsSched.includes('class="bkEmp"') && appJsSched.includes('id="bkAll"') && appJsSched.includes('Select all') && appJsSched.includes('data-bkdate=') && appJsSched.includes('id="bkWeekdays"') && appJsSched.includes('id="bkAllWeek"') && appJsSched.includes('id="bkClearDays"') && appJsSched.includes("'/api/manager/shifts/bulk'"));
    check('app.js: bulk result line reports created + duplicates skipped', appJsSched.includes('Created ${r.created} shift') && appJsSched.includes('duplicate') && appJsSched.includes('skipped'));
    // Bulk endpoint: Cartesian product 2 employees × 3 days.
    const bkDays1 = ['2027-04-12', '2027-04-13', '2027-04-14'];
    r = await req('/api/manager/shifts/bulk', { method: 'POST', cookie, body: { employeeIds: [emp.id, zoe.id], dates: bkDays1, siteId: oakwood.id, startTime: '08:00', endTime: '16:00' } });
    check('bulk assign creates 2 employees × 3 days = 6 shifts', r.status === 200 && r.data.created === 6 && r.data.skipped === 0, JSON.stringify(r.data).slice(0, 200));
    r = await req(`/api/manager/shifts?from=${bkDays1[0]}&to=${bkDays1[2]}`, { cookie });
    const bkMade = r.data.shifts.filter((s) => bkDays1.includes(s.date) && [emp.id, zoe.id].includes(s.employeeId) && s.start === '08:00' && s.end === '16:00');
    check('bulk shifts are ordinary shift records in the manager payload', bkMade.length === 6 && bkMade.every((s) => s.siteId === oakwood.id && s.overnight === false && s.durationMinutes === 480), JSON.stringify(bkMade).slice(0, 200));
    r = await req(`/api/me/schedule?from=${bkDays1[0]}&to=${bkDays1[2]}`, { device });
    check('employee sees their bulk-assigned shifts (payload shape unchanged, no notScheduled)', r.status === 200 && r.data.shifts.filter((s) => bkDays1.includes(s.date)).length === 3 && !('notScheduled' in r.data), JSON.stringify(r.data).slice(0, 200));
    // Re-submit: everything is an exact duplicate now.
    r = await req('/api/manager/shifts/bulk', { method: 'POST', cookie, body: { employeeIds: [emp.id, zoe.id], dates: bkDays1, siteId: oakwood.id, startTime: '08:00', endTime: '16:00' } });
    check('bulk re-submit skips exact duplicates and counts them', r.status === 200 && r.data.created === 0 && r.data.skipped === 6, JSON.stringify(r.data));
    // Partial overlap: one new day creates only the missing combos.
    r = await req('/api/manager/shifts/bulk', { method: 'POST', cookie, body: { employeeIds: [emp.id, zoe.id], dates: [bkDays1[2], '2027-04-15'], siteId: oakwood.id, startTime: '08:00', endTime: '16:00' } });
    check('bulk partial overlap creates only the new combinations', r.status === 200 && r.data.created === 2 && r.data.skipped === 2, JSON.stringify(r.data));
    // Overnight bulk shift: same overnight derivation as single create.
    r = await req('/api/manager/shifts/bulk', { method: 'POST', cookie, body: { employeeIds: [zoe.id], dates: ['2027-04-16'], siteId: oakwood.id, startTime: '22:00', endTime: '06:00' } });
    check('bulk overnight shift created', r.status === 200 && r.data.created === 1 && r.data.shifts.length === 1, JSON.stringify(r.data).slice(0, 200));
    const bkNight = r.data.shifts[0];
    check('bulk overnight shift stored overnight, ends next day, 8h duration', bkNight.overnight === true && bkNight.endDate === '2027-04-17' && bkNight.durationMinutes === 480, JSON.stringify(bkNight));
    // Validation.
    r = await req('/api/manager/shifts/bulk', { method: 'POST', cookie, body: { employeeIds: [], dates: bkDays1, siteId: oakwood.id, startTime: '08:00', endTime: '16:00' } });
    check('bulk with no employees rejected', r.status === 400);
    r = await req('/api/manager/shifts/bulk', { method: 'POST', cookie, body: { employeeIds: [emp.id], dates: [], siteId: oakwood.id, startTime: '08:00', endTime: '16:00' } });
    check('bulk with no days rejected', r.status === 400);
    r = await req('/api/manager/shifts/bulk', { method: 'POST', cookie, body: { employeeIds: [emp.id], dates: bkDays1, siteId: oakwood.id, startTime: '08:00', endTime: '08:00' } });
    check('bulk with end == start rejected', r.status === 400);
    r = await req('/api/manager/shifts/bulk', { method: 'POST', cookie, body: { employeeIds: [999999], dates: bkDays1, siteId: oakwood.id, startTime: '08:00', endTime: '16:00' } });
    check('bulk with an unknown employee rejected', r.status === 400);
    r = await req('/api/manager/shifts/bulk', { method: 'POST', cookie, body: { employeeIds: [ina.id], dates: bkDays1, siteId: oakwood.id, startTime: '08:00', endTime: '16:00' } });
    check('bulk with an inactive employee rejected', r.status === 400);
    r = await req('/api/manager/shifts/bulk', { method: 'POST', cookie, body: { employeeIds: [emp.id], dates: bkDays1, siteId: 999999, startTime: '08:00', endTime: '16:00' } });
    check('bulk with an unknown site rejected', r.status === 400);
    const manyDates = []; { const d0 = new Date('2027-05-03T00:00:00Z'); for (let i = 0; i < 101; i++) { const d = new Date(d0); d.setUTCDate(d.getUTCDate() + i); manyDates.push(d.toISOString().slice(0, 10)); } }
    r = await req('/api/manager/shifts/bulk', { method: 'POST', cookie, body: { employeeIds: [emp.id, zoe.id], dates: manyDates, siteId: oakwood.id, startTime: '08:00', endTime: '16:00' } });
    check('bulk over the 200-shift cap rejected with a clear message', r.status === 400 && /200/.test(r.data.error || ''), JSON.stringify(r.data).slice(0, 200));
    r = await req('/api/manager/shifts/bulk', { method: 'POST', device, body: { employeeIds: [emp.id], dates: bkDays1, siteId: oakwood.id, startTime: '08:00', endTime: '16:00' } });
    check('employee device cannot bulk-assign shifts (401)', r.status === 401);

    console.log('\n— Pay-period math (known shift, Nov 10 2026) —');
    r = await req('/api/manager/employees', { method: 'POST', cookie, body: { name: 'Payroll Worker' } });
    const payEmp = r.data.employee;
    const T = (s) => Date.parse(`2026-11-10T${s}-08:00`); // PST
    const seq = [['in', '08:00:00'], ['lunch_start', '12:00:00'], ['lunch_end', '12:30:00'], ['break_start', '15:00:00'], ['break_end', '15:15:00'], ['out', '17:00:00']];
    for (const [type, t] of seq) {
      r = await req('/api/manager/punches', { method: 'POST', cookie, body: { employeeId: payEmp.id, siteId: oakwood.id, type, ts: T(t), note: 'test shift' } });
      if (r.status !== 200) check(`manager punch ${type}`, false, JSON.stringify(r.data));
    }
    check('manager missed-punch entries created (override, no photo)', true);
    r = await req('/api/manager/payperiod?start=2026-11-01&end=2026-11-15', { cookie });
    const row = r.data.employees.find((e) => e.employeeId === payEmp.id);
    check('pay period row exists for Nov 1–15', !!row, JSON.stringify(r.data));
    if (row) {
      check('gross = 9.00', row.grossH === 9, 'got ' + row.grossH);
      check('lunch = 0.50', row.lunchH === 0.5, 'got ' + row.lunchH);
      check('break = 0.25', row.breakH === 0.25, 'got ' + row.breakH);
      check('paid = 8.50 (shift − lunch, break paid)', row.paidH === 8.5, 'got ' + row.paidH);
      check('day attributed to 2026-11-10', row.days.length === 1 && row.days[0].date === '2026-11-10', JSON.stringify(row.days));
    }
    r = await req('/api/manager/payperiod?start=2026-11-16&end=2026-11-30', { cookie });
    check('Nov 16–30 period excludes the Nov 10 shift for Payroll Worker', !r.data.employees.find((e) => e.employeeId === payEmp.id));
    r = await req('/api/manager/payperiod?start=2026-11-01&end=2026-11-15&format=csv', { cookie });
    check('CSV export works', r.status === 200 && typeof r.data === 'string' && r.data.includes('CREW TOTAL'));

    console.log('\n— Punch correction flows through to hours —');
    const board = await req('/api/manager/board', { cookie });
    const lunchEnd = board.data.recent.find((p) => p.employeeId === payEmp.id && p.type === 'lunch_end');
    r = await req(`/api/manager/punches/${lunchEnd.id}`, { method: 'PUT', cookie, body: { ts: T('13:00:00') } });
    check('punch edit (lunch_end → 13:00) saved', r.status === 200);
    r = await req('/api/manager/payperiod?start=2026-11-01&end=2026-11-15', { cookie });
    const row2 = r.data.employees.find((e) => e.employeeId === payEmp.id);
    check('after correction: lunch = 1.00, paid = 8.00', row2 && row2.lunchH === 1 && row2.paidH === 8, JSON.stringify(row2));

    console.log('\n— Recorded-order state machine (corrected times must not break break_end) —');
    r = await req('/api/manager/employees', { method: 'POST', cookie, body: { name: 'Order Worker' } });
    const ordEmp = r.data.employee;
    r = await req(`/api/manager/employees/${ordEmp.id}/link`, { cookie });
    r = await req('/api/bind', { method: 'POST', body: { token: new URL(r.data.link).searchParams.get('me') } });
    const ordDevice = r.data.deviceToken;
    const opunch = (body) => req('/api/punch', { method: 'POST', device: ordDevice, body });
    await req('/api/tag-tap', { method: 'POST', device: ordDevice, body: { tag: oakwood.tagId } });
    r = await opunch({ type: 'in', siteId: oakwood.id, ...INSIDE, photo: JPEG });
    check('order-test clock-in succeeds', r.status === 200);
    const inPunchId = r.data.punch.id;
    r = await opunch({ type: 'break_start', siteId: oakwood.id, ...INSIDE, photo: JPEG });
    check('order-test break_start succeeds', r.status === 200);
    // Manager corrects the clock-in to a timestamp AFTER the break_start.
    // A timestamp-ordered status walk would now say "not clocked in".
    r = await req(`/api/manager/punches/${inPunchId}`, { method: 'PUT', cookie, body: { ts: Date.now() + 3600000 } });
    check('manager moved clock-in time forward', r.status === 200);
    r = await opunch({ type: 'break_end', siteId: oakwood.id, ...INSIDE, photo: JPEG });
    check('break_end still succeeds (recorded-order status)', r.status === 200, JSON.stringify(r.data));
    r = await req('/api/manager/clock-out', { method: 'POST', cookie, body: { employeeId: ordEmp.id, ts: Date.now() + 7200000 } });
    check('order-test manager clock-out succeeds', r.status === 200);

    console.log('\n— Field reports —');
    r = await req('/api/manager/employees', { method: 'POST', cookie, body: { name: 'Tech Worker', role: 'Technician' } });
    const tech = r.data.employee;
    r = await req(`/api/manager/employees/${tech.id}/link`, { cookie });
    r = await req('/api/bind', { method: 'POST', body: { token: new URL(r.data.link).searchParams.get('me') } });
    const techDevice = r.data.deviceToken;
    check('tech employee created + bound', !!techDevice);
    const ntfyBeforeReports = ntfyPosts.length;
    r = await req('/api/reports', { method: 'POST', device: techDevice, body: { siteId: oakwood.id, title: 'Gate lock broken', body: 'Front gate padlock cut.', photos: [JPEG] } });
    const report = r.data.report;
    check('employee creates a field report with a photo (status submitted)', r.status === 200 && report.status === 'submitted' && report.photoUrls.length === 1, JSON.stringify(r.data));
    r = await req('/api/reports', { method: 'POST', device: techDevice, body: { siteId: 99999, title: 'x' } });
    check('report with unknown site rejected', r.status === 400);
    r = await req('/api/reports', { method: 'POST', device: techDevice, body: { siteId: oakwood.id, title: '   ' } });
    check('report without a title rejected', r.status === 400);
    check('ntfy "New field report" push fired (employee + title in body)', await waitFor(() => ntfyPosts.slice(ntfyBeforeReports).some((x) => x.title === 'New field report' && x.body.includes('Tech Worker') && x.body.includes('Gate lock broken'))), JSON.stringify(ntfyPosts.slice(ntfyBeforeReports)));
    r = await req('/api/me/reports', { device: techDevice });
    check('employee sees own report as submitted', r.data.reports.some((x) => x.id === report.id && x.status === 'submitted'));
    r = await req('/api/manager/reports', { cookie });
    check('manager report list shows it + unreviewed count ≥ 1', r.data.unreviewedCount >= 1 && r.data.reports.some((x) => x.id === report.id));
    if (report.photoUrls && report.photoUrls[0]) {
      const pg = await fetch(BASE + report.photoUrls[0], { headers: { Cookie: cookie } });
      check('manager can fetch the report photo', pg.status === 200 && (pg.headers.get('content-type') || '').includes('image'));
    }

    console.log('\n— Monitor feed —');
    r = await req('/api/monitor/summary');
    check('monitor summary without key → 401', r.status === 401);
    r = await req('/api/monitor/summary?key=wrong-key');
    check('monitor summary with wrong key → 401', r.status === 401);
    r = await req('/api/manager/monitor');
    check('monitor key endpoint requires manager login', r.status === 401);
    r = await req('/api/manager/monitor', { cookie });
    const mkey = r.data.monitorKey;
    check('manager gets a generated monitor key (monitor- + 24 hex)', typeof mkey === 'string' && /^monitor-[0-9a-f]{24}$/.test(mkey), String(mkey));
    const monRes = await fetch(BASE + '/api/monitor/summary', { headers: { 'X-Monitor-Key': mkey } });
    const mon = await monRes.json();
    check('monitor summary with header key → 200', monRes.status === 200);
    check('monitor summary lists the unreviewed report', Array.isArray(mon.unreviewedReports) && mon.unreviewedReports.some((x) => x.id === report.id && x.employeeName === 'Tech Worker' && x.siteName === 'Oakwood Club'));
    const meJson = await (await fetch(BASE + '/api/me', { headers: { Authorization: 'Device ' + techDevice } })).json();
    check('monitor key absent from employee /api/me payload', !JSON.stringify(meJson).includes(mkey));
    const sitesText2 = await (await fetch(BASE + '/api/sites', { headers: { Authorization: 'Device ' + techDevice } })).text();
    check('monitor key absent from employee sites payload', !sitesText2.includes(mkey));
    const cfgText2 = await (await fetch(BASE + '/api/config')).text();
    check('monitor key absent from public config', !cfgText2.includes(mkey));
    r = await req(`/api/manager/reports/${report.id}/review`, { method: 'POST', cookie });
    check('manager marks report reviewed (reviewedAt set)', r.status === 200 && r.data.report.status === 'reviewed' && !!r.data.report.reviewedAt);
    const mon2 = await (await fetch(BASE + '/api/monitor/summary?key=' + encodeURIComponent(mkey))).json();
    check('monitor summary (query key) no longer lists it unreviewed', !mon2.unreviewedReports.some((x) => x.id === report.id));

    console.log('\n— Work orders: create, assign, start —');
    // "Yesterday" must be computed in the server's timezone (APP_TIMEZONE):
    // in UTC it flips to LA-today between 00:00–08:00 UTC and the overdue
    // checks below fail spuriously.
    const yesterday = new Date(Date.now() - 86400000).toLocaleDateString('en-CA', { timeZone: 'America/Los_Angeles' });
    r = await req('/api/manager/work-orders', { method: 'POST', cookie, body: { siteId: oakwood.id, title: 'Replace gate lock', description: 'Cut off the broken padlock and fit a new one.', assignedEmployeeId: tech.id, dueDate: yesterday, priority: 'high' } });
    const wo = r.data.workOrder;
    check('manager creates work order (open, assignee resolved)', r.status === 200 && wo.status === 'open' && wo.assigneeName === 'Tech Worker' && wo.priority === 'high', JSON.stringify(r.data));
    check('past-due open work order flagged OVERDUE', wo.overdue === true);
    r = await req('/api/manager/work-orders', { method: 'POST', cookie, body: { siteId: oakwood.id, title: 'Second job', assignedEmployeeId: tech.id } });
    const wo2 = r.data.workOrder;
    check('second work order defaults (normal priority, not overdue)', r.status === 200 && wo2.priority === 'normal' && wo2.overdue === false);
    r = await req('/api/manager/work-orders', { method: 'POST', cookie, body: { siteId: oakwood.id, title: '', assignedEmployeeId: tech.id } });
    check('work order without a title rejected', r.status === 400);
    r = await req('/api/me/work-orders', { device: techDevice });
    check('assigned employee sees both work orders', r.data.workOrders.filter((w) => [wo.id, wo2.id].includes(w.id)).length === 2);
    r = await req(`/api/me/work-orders/${wo.id}`, { device });
    check('unassigned employee cannot open the work order', r.status === 404);
    r = await req(`/api/me/work-orders/${wo.id}/start`, { method: 'POST', device: techDevice, body: {} });
    check('employee starts the work order → in_progress', r.status === 200 && r.data.workOrder.status === 'in_progress');

    console.log('\n— Job clock (per work order) —');
    r = await req(`/api/me/work-orders/${wo.id}/job-in`, { method: 'POST', device: techDevice, body: { ...OUTSIDE } });
    const sess1 = r.data.session;
    check('job clock-in works from OUTSIDE the geofence (travel time counts)', r.status === 200 && !!sess1 && sess1.endAt === null, JSON.stringify(r.data));
    check('job clock-in recorded the GPS position', !!sess1 && sess1.startLat === OUTSIDE.lat && sess1.startLng === OUTSIDE.lng);
    r = await req('/api/me', { device: techDevice });
    check('/api/me shows the active job session', !!r.data.activeJobSession && r.data.activeJobSession.workOrderId === wo.id);
    r = await req(`/api/me/work-orders/${wo2.id}/job-in`, { method: 'POST', device: techDevice, body: { ...INSIDE } });
    check('job-in on a 2nd work order auto-closes the 1st session', r.status === 200 && r.data.autoClosedSessionId === sess1.id, JSON.stringify(r.data));
    r = await req(`/api/manager/work-orders/${wo.id}`, { cookie });
    const sess1After = r.data.workOrder.sessions.find((s) => s.id === sess1.id);
    check('auto-closed session is marked autoClosed and has an end time', !!sess1After && sess1After.autoClosed === true && !!sess1After.endAt);
    r = await req(`/api/me/work-orders/${wo2.id}/job-out`, { method: 'POST', device: techDevice, body: { note: 'Done for now' } });
    check('job clock-out ends the session', r.status === 200 && !!r.data.session.endAt);
    r = await req(`/api/me/work-orders/${wo2.id}/job-out`, { method: 'POST', device: techDevice, body: {} });
    check('second job-out refused (no running session)', r.status === 409);
    r = await req(`/api/me/work-orders/${wo.id}/job-in`, { method: 'POST', device: techDevice, body: {} });
    const sess2 = r.data.session;
    check('job clock-in again on the work order', r.status === 200 && !!sess2);
    r = await req(`/api/manager/work-orders/${wo.id}/sessions/${sess2.id}/close`, { method: 'POST', cookie, body: { endAt: sess2.startAt } });
    check('manager close at/before the start time rejected', r.status === 400);
    r = await req(`/api/manager/work-orders/${wo.id}/sessions/${sess2.id}/close`, { method: 'POST', cookie, body: { endAt: sess2.startAt + 90 * 60000, note: 'Forgot to clock out' } });
    check('manager closes a forgotten session (marked managerClosed)', r.status === 200 && r.data.session.managerClosed === true);
    r = await req(`/api/manager/work-orders/${wo.id}`, { cookie });
    check('job time totals: 90 closed minutes / 1.50 total hours', r.data.workOrder.closedMinutes === 90 && r.data.workOrder.totalHours === 1.5, JSON.stringify({ closed: r.data.workOrder.closedMinutes, total: r.data.workOrder.totalHours }));
    r = await req(`/api/manager/work-orders/${wo.id}/sessions/${sess1.id}`, { method: 'DELETE', cookie });
    check('manager can delete a job session (correction)', r.status === 200);

    console.log('\n— Receipts —');
    r = await req(`/api/me/work-orders/${wo.id}/receipts`, { method: 'POST', device: techDevice, body: { amount: 25.50, vendor: 'Home Depot', photo: JPEG } });
    const rcpt1 = r.data.receipt;
    check('employee adds a receipt (photo + amount), subtotal 25.50', r.status === 200 && !!rcpt1 && rcpt1.amount === 25.5 && r.data.workOrder.materialsSubtotal === 25.5, JSON.stringify(r.data));
    r = await req(`/api/me/work-orders/${wo.id}/receipts`, { method: 'POST', device: techDevice, body: { amount: 0, photo: JPEG } });
    check('receipt amount of 0 rejected', r.status === 400);
    r = await req(`/api/me/work-orders/${wo.id}/receipts`, { method: 'POST', device: techDevice, body: { amount: -5, photo: JPEG } });
    check('negative receipt amount rejected', r.status === 400);
    r = await req(`/api/me/work-orders/${wo.id}/receipts`, { method: 'POST', device: techDevice, body: { amount: 'abc', photo: JPEG } });
    check('non-numeric receipt amount rejected', r.status === 400);
    r = await req(`/api/me/work-orders/${wo.id}/receipts`, { method: 'POST', device: techDevice, body: { amount: 10 } });
    check('receipt without a photo rejected', r.status === 400);
    r = await req(`/api/manager/work-orders/${wo.id}/receipts`, { method: 'POST', cookie, body: { amount: 10, vendor: 'Ace Hardware', photo: JPEG } });
    const rcpt2 = r.data.receipt;
    check('manager adds a receipt; subtotal = 35.50', r.status === 200 && r.data.workOrder.materialsSubtotal === 35.5, JSON.stringify(r.data));
    check('manager-added receipt attributed to Manager', !!rcpt2 && rcpt2.creatorName === 'Manager');
    r = await req(`/api/me/work-orders/${wo.id}/receipts/${rcpt2.id}`, { method: 'DELETE', device: techDevice });
    check("employee cannot delete someone else's receipt", r.status === 403);
    r = await req(`/api/manager/work-orders/${wo.id}/receipts/${rcpt2.id}`, { method: 'DELETE', cookie });
    check('manager deletes the receipt; subtotal back to 25.50', r.status === 200 && r.data.workOrder.materialsSubtotal === 25.5);
    r = await req(`/api/manager/work-orders/${wo.id}/receipts`, { method: 'POST', cookie, body: { amount: 10, vendor: 'Ace Hardware', photo: JPEG } });
    check('receipt re-added for the export checks (subtotal 35.50)', r.status === 200 && r.data.workOrder.materialsSubtotal === 35.5);

    console.log('\n— Completion + exports —');
    const ntfyBeforeComplete = ntfyPosts.length;
    r = await req(`/api/me/work-orders/${wo.id}/complete`, { method: 'POST', device: techDevice, body: {} });
    check('completion without a note rejected', r.status === 400);
    r = await req(`/api/me/work-orders/${wo.id}/complete`, { method: 'POST', device: techDevice, body: { note: 'New padlock fitted and tested.', photo: JPEG } });
    check('employee completes with note + photo', r.status === 200 && r.data.workOrder.status === 'completed' && !!r.data.workOrder.completedAt && !!r.data.workOrder.completionPhotoUrl, JSON.stringify(r.data));
    check('completed work order is no longer overdue', r.data.workOrder.overdue === false);
    check('ntfy "Work order completed" push fired', await waitFor(() => ntfyPosts.slice(ntfyBeforeComplete).some((x) => x.title === 'Work order completed' && x.body.includes('Replace gate lock'))));
    r = await req(`/api/me/work-orders/${wo.id}/job-in`, { method: 'POST', device: techDevice, body: {} });
    check('job clock-in on a completed work order refused', r.status === 409);
    const pdfRes = await fetch(BASE + `/api/manager/work-orders/${wo.id}/report.pdf`, { headers: { Cookie: cookie } });
    const pdfBuf = Buffer.from(await pdfRes.arrayBuffer());
    check('PDF export downloads (application/pdf)', pdfRes.status === 200 && (pdfRes.headers.get('content-type') || '').includes('application/pdf'));
    check('PDF starts with %PDF', pdfBuf.slice(0, 5).toString() === '%PDF-');
    const pdfText = pdfBuf.toString('latin1');
    check('PDF contains TOTAL JOB TIME: 1.50 hours', pdfText.includes('TOTAL JOB TIME: 1.50 hours'));
    check('PDF contains MATERIALS SUBTOTAL: $35.50', pdfText.includes('MATERIALS SUBTOTAL: $35.50'));
    check('PDF embeds receipt photos (DCTDecode image XObject)', pdfText.includes('/DCTDecode'));
    const pdfNoAuth = await fetch(BASE + `/api/manager/work-orders/${wo.id}/report.pdf`);
    check('PDF export requires manager login', pdfNoAuth.status === 401);
    const xRes = await fetch(BASE + `/api/manager/work-orders/${wo.id}/report.xlsx`, { headers: { Cookie: cookie } });
    const xBuf = Buffer.from(await xRes.arrayBuffer());
    check('Excel export downloads (PK zip signature)', xRes.status === 200 && xBuf.slice(0, 2).toString() === 'PK');
    const entries = unzip(xBuf);
    check('xlsx has workbook + Summary/Time Log/Receipts sheets', !!entries['xl/workbook.xml'] && !!entries['xl/worksheets/sheet1.xml'] && !!entries['xl/worksheets/sheet2.xml'] && !!entries['xl/worksheets/sheet3.xml'], Object.keys(entries).join(','));
    check('xlsx workbook names all three sheets', !!entries['xl/workbook.xml'] && entries['xl/workbook.xml'].includes('Summary') && entries['xl/workbook.xml'].includes('Time Log') && entries['xl/workbook.xml'].includes('Receipts'));
    check('xlsx Summary carries total hours 1.5 and subtotal 35.5', !!entries['xl/worksheets/sheet1.xml'] && entries['xl/worksheets/sheet1.xml'].includes('<v>1.5</v>') && entries['xl/worksheets/sheet1.xml'].includes('<v>35.5</v>'), entries['xl/worksheets/sheet1.xml']);
    check('xlsx Time Log has the TOTAL row at 1.5 hours', !!entries['xl/worksheets/sheet2.xml'] && entries['xl/worksheets/sheet2.xml'].includes('TOTAL') && entries['xl/worksheets/sheet2.xml'].includes('<v>1.5</v>'));
    check('xlsx Receipts lists Home Depot + SUBTOTAL row', !!entries['xl/worksheets/sheet3.xml'] && entries['xl/worksheets/sheet3.xml'].includes('Home Depot') && entries['xl/worksheets/sheet3.xml'].includes('SUBTOTAL'));
    const mon3 = await (await fetch(BASE + '/api/monitor/summary', { headers: { 'X-Monitor-Key': mkey } })).json();
    check('monitor summary shows the completion in the last 24h', mon3.workOrders.completedLast24h.some((x) => x.id === wo.id));
    check('monitor summary shows the 2nd work order still open/in-progress', mon3.workOrders.open.some((x) => x.id === wo2.id) || mon3.workOrders.inProgress.some((x) => x.id === wo2.id));

    console.log('\n— Work order edit / cancel / reopen —');
    r = await req(`/api/manager/work-orders/${wo2.id}`, { method: 'PUT', cookie, body: { priority: 'urgent', dueDate: yesterday } });
    check('manager edits work order (priority + past due date → overdue)', r.status === 200 && r.data.workOrder.priority === 'urgent' && r.data.workOrder.overdue === true);
    r = await req(`/api/manager/work-orders/${wo2.id}`, { method: 'PUT', cookie, body: { assignedEmployeeId: emp.id } });
    check('manager reassigns work order', r.status === 200 && r.data.workOrder.assigneeName === 'Test Worker');
    r = await req(`/api/manager/work-orders/${wo2.id}`, { method: 'PUT', cookie, body: { status: 'cancelled' } });
    check('manager cancels work order (no longer overdue)', r.status === 200 && r.data.workOrder.status === 'cancelled' && r.data.workOrder.overdue === false);
    r = await req(`/api/manager/work-orders/${wo2.id}`, { method: 'PUT', cookie, body: { status: 'open' } });
    check('manager reopens work order', r.status === 200 && r.data.workOrder.status === 'open');

    console.log('\n— Manager deletes a work order —');
    const photoFileOf = (url) => String(url || '').split('/').pop();
    const onDisk = (name) => !!name && fs.existsSync(path.join(dataDir, 'photos', name));
    // A completed order first (covers the completion-photo file on delete).
    r = await req('/api/manager/work-orders', { method: 'POST', cookie, body: { siteId: oakwood.id, title: 'Delete me when done', assignedEmployeeId: tech.id } });
    const woDelDone = r.data.workOrder;
    r = await req(`/api/me/work-orders/${woDelDone.id}/job-in`, { method: 'POST', device: techDevice, body: {} });
    check('job-in on the soon-to-be-deleted completed order', r.status === 200);
    r = await req(`/api/me/work-orders/${woDelDone.id}/job-out`, { method: 'POST', device: techDevice, body: {} });
    check('job-out before completing it', r.status === 200);
    r = await req(`/api/me/work-orders/${woDelDone.id}/complete`, { method: 'POST', device: techDevice, body: { note: 'Finished — safe to delete.', photo: JPEG } });
    const donePhotoFile = photoFileOf(r.data.workOrder && r.data.workOrder.completionPhotoUrl);
    check('order completed with a completion photo on disk', r.status === 200 && onDisk(donePhotoFile), JSON.stringify(r.data.workOrder && r.data.workOrder.completionPhotoUrl));
    // The main delete target: reference photo + receipt + gallery
    // photo + draft + a job session RUNNING at delete time.
    r = await req('/api/manager/work-orders', { method: 'POST', cookie, body: { siteId: oakwood.id, title: 'Delete this whole job', assignedEmployeeId: tech.id, refPhotos: [JPEG] } });
    const woDel = r.data.workOrder;
    const delRefFile = photoFileOf(woDel.refPhotos && woDel.refPhotos[0] && woDel.refPhotos[0].photoUrl);
    check('delete target created with a reference photo on disk', r.status === 200 && onDisk(delRefFile), JSON.stringify(woDel.refPhotos));
    r = await req(`/api/me/work-orders/${woDel.id}/receipts`, { method: 'POST', device: techDevice, body: { amount: 7.25, vendor: 'Depot', photo: JPEG } });
    const delRcptFile = photoFileOf(r.data.receipt && r.data.receipt.photoUrl);
    check('receipt added to the delete target (photo on disk)', r.status === 200 && onDisk(delRcptFile));
    r = await req(`/api/manager/work-orders/${woDel.id}/photos`, { method: 'POST', cookie, body: { photos: [JPEG], caption: 'Before' } });
    const delGalleryFile = photoFileOf(r.data.photos && r.data.photos[0] && r.data.photos[0].photoUrl);
    check('gallery photo added to the delete target (file on disk)', r.status === 200 && onDisk(delGalleryFile));
    r = await req('/api/me/drafts', { method: 'PUT', device: techDevice, body: { workOrderId: woDel.id, kind: 'completion', fields: { note: 'draft that should vanish' } } });
    check('completion draft saved on the delete target', r.status === 200);
    r = await req(`/api/me/work-orders/${woDel.id}/job-in`, { method: 'POST', device: techDevice, body: {} });
    const delSess = r.data.session;
    check('job session RUNNING on the delete target', r.status === 200 && !!delSess && delSess.endAt === null, JSON.stringify(r.data));
    r = await req('/api/me', { device: techDevice });
    check('/api/me shows the running session before the delete', !!r.data.activeJobSession && r.data.activeJobSession.workOrderId === woDel.id);
    // A control order that must survive untouched.
    r = await req('/api/manager/work-orders', { method: 'POST', cookie, body: { siteId: oakwood.id, title: 'Keep this job', assignedEmployeeId: tech.id } });
    const woKeep = r.data.workOrder;
    r = await req(`/api/me/work-orders/${woKeep.id}/receipts`, { method: 'POST', device: techDevice, body: { amount: 3.50, vendor: 'Depot', photo: JPEG } });
    check('control order has its own receipt', r.status === 200);
    const monDel = await (await fetch(BASE + '/api/monitor/summary', { headers: { 'X-Monitor-Key': mkey } })).json();
    check('monitor summary lists the delete target + its running session before the delete',
      monDel.workOrders.inProgress.some((x) => x.id === woDel.id) && monDel.activeJobSessions.some((s) => s.workOrderTitle === 'Delete this whole job'), JSON.stringify(monDel.activeJobSessions));
    // Auth + unknown-id behavior.
    r = await req(`/api/manager/work-orders/${woDel.id}`, { method: 'DELETE', device: techDevice });
    check('employee cannot delete a work order (401)', r.status === 401);
    r = await req(`/api/manager/work-orders/${woDel.id}`, { method: 'DELETE' });
    check('work order delete requires manager login (401)', r.status === 401);
    r = await req('/api/manager/work-orders/999999', { method: 'DELETE', cookie });
    check('deleting an unknown work order → 404', r.status === 404);
    // Delete the completed order: its completion photo file goes too.
    r = await req(`/api/manager/work-orders/${woDelDone.id}`, { method: 'DELETE', cookie });
    check('manager deletes the completed work order', r.status === 200 && r.data.deleted === woDelDone.id, JSON.stringify(r.data));
    check('completion photo file removed from disk', !onDisk(donePhotoFile));
    // The main delete, with a session still running.
    r = await req(`/api/manager/work-orders/${woDel.id}`, { method: 'DELETE', cookie });
    check('manager deletes the work order with a running session', r.status === 200 && r.data.deleted === woDel.id, JSON.stringify(r.data));
    r = await req(`/api/manager/work-orders/${woDel.id}`, { cookie });
    check('deleted work order is gone (manager detail → 404)', r.status === 404);
    const delPdf = await fetch(BASE + `/api/manager/work-orders/${woDel.id}/report.pdf`, { headers: { Cookie: cookie } });
    check('exports for a deleted work order → 404', delPdf.status === 404);
    r = await req('/api/me', { device: techDevice });
    check("employee's active job session is cleared after the delete", r.data.activeJobSession === null, JSON.stringify(r.data.activeJobSession));
    r = await req('/api/me/work-orders', { device: techDevice });
    check('deleted work order leaves the employee list; the control order stays',
      !r.data.workOrders.some((w) => w.id === woDel.id) && r.data.workOrders.some((w) => w.id === woKeep.id), JSON.stringify(r.data.workOrders.map((w) => w.id)));
    check('receipt / gallery / reference photo files removed from disk', !onDisk(delRcptFile) && !onDisk(delGalleryFile) && !onDisk(delRefFile));
    r = await req(`/api/me/drafts?workOrderId=${woDel.id}`, { device: techDevice });
    check('drafts for the deleted work order are gone', r.status === 200 && r.data.drafts.length === 0, JSON.stringify(r.data));
    r = await req(`/api/manager/history?workOrderId=${woDel.id}`, { cookie });
    const woDelHist = r.data.history.filter((h) => h.action === 'work_order_deleted');
    check('history has exactly ONE work_order_deleted entry (work_order entity)', woDelHist.length === 1 && woDelHist[0].entityType === 'work_order', JSON.stringify(r.data.history.map((h) => h.action)));
    const snap = woDelHist.length === 1 ? woDelHist[0].snapshot : null;
    check('delete snapshot captures the order + its reference photos', !!snap && snap.workOrder.id === woDel.id && Array.isArray(snap.workOrder.refPhotos) && snap.workOrder.refPhotos.length === 1);
    check('delete snapshot captures the sessions, receipts, and photos', !!snap && snap.sessions.length === 1 && snap.receipts.length === 1 && snap.photos.length === 1, JSON.stringify(snap && { s: snap.sessions.length, r: snap.receipts.length, p: snap.photos.length }));
    check('running session is closed (managerClosed) inside the snapshot', !!snap && snap.sessions[0].id === delSess.id && !!snap.sessions[0].endAt && snap.sessions[0].managerClosed === true, JSON.stringify(snap && snap.sessions[0]));
    const monAfter = await (await fetch(BASE + '/api/monitor/summary', { headers: { 'X-Monitor-Key': mkey } })).json();
    check('monitor summary no longer lists the deleted orders or their sessions',
      !monAfter.workOrders.open.some((x) => x.id === woDel.id) && !monAfter.workOrders.inProgress.some((x) => x.id === woDel.id)
      && !monAfter.workOrders.completedLast24h.some((x) => x.id === woDelDone.id)
      && !monAfter.activeJobSessions.some((s) => s.workOrderTitle === 'Delete this whole job'));
    r = await req(`/api/manager/work-orders/${woKeep.id}`, { cookie });
    check('control work order untouched (receipt intact)', r.status === 200 && r.data.workOrder.receipts.length === 1 && r.data.workOrder.materialsSubtotal === 3.5);
    r = await req(`/api/manager/work-orders/${woDel.id}`, { method: 'DELETE', cookie });
    check('deleting the same work order twice → 404', r.status === 404);

    console.log('\n— Manager closes a work order —');
    // Close from open, with a note.
    r = await req('/api/manager/work-orders', { method: 'POST', cookie, body: { siteId: oakwood.id, title: 'Close me from open', assignedEmployeeId: tech.id } });
    const woClose1 = r.data.workOrder;
    r = await req(`/api/manager/work-orders/${woClose1.id}/close`, { method: 'POST', device: techDevice, body: {} });
    check('employee cannot close a work order (401)', r.status === 401);
    r = await req(`/api/manager/work-orders/${woClose1.id}/close`, { method: 'POST', body: {} });
    check('work order close requires manager login (401)', r.status === 401);
    r = await req('/api/manager/work-orders/999999/close', { method: 'POST', cookie, body: {} });
    check('closing an unknown work order → 404', r.status === 404);
    r = await req(`/api/manager/work-orders/${woClose1.id}/close`, { method: 'POST', cookie, body: { note: 'Wrapped up by the office' } });
    check('manager closes an open work order', r.status === 200 && r.data.workOrder.status === 'completed', JSON.stringify(r.data));
    check('close stamps closedByManager, completedBy null, note + completedAt set',
      r.data.workOrder.closedByManager === true && r.data.workOrder.completedBy === null
      && r.data.workOrder.completionNote === 'Wrapped up by the office' && !!r.data.workOrder.completedAt, JSON.stringify(r.data.workOrder));
    const monClose = await (await fetch(BASE + '/api/monitor/summary', { headers: { 'X-Monitor-Key': mkey } })).json();
    check('monitor summary counts the manager-closed order as a completion', monClose.workOrders.completedLast24h.some((x) => x.id === woClose1.id));
    r = await req(`/api/manager/work-orders/${woClose1.id}/close`, { method: 'POST', cookie, body: {} });
    check('closing an already-completed work order → 400', r.status === 400);
    r = await req(`/api/manager/history?workOrderId=${woClose1.id}`, { cookie });
    const closeHist = r.data.history.filter((h) => h.action === 'work_order_closed');
    check('history has the work_order_closed entry (status open → completed)',
      closeHist.length === 1 && closeHist[0].entityType === 'work_order' && closeHist[0].changes.status.from === 'open' && closeHist[0].changes.status.to === 'completed', JSON.stringify(r.data.history.map((h) => h.action)));
    // Exports for a manager-closed order: completer reads "Closed by manager", never an employee name.
    const closePdf = await fetch(BASE + `/api/manager/work-orders/${woClose1.id}/report.pdf`, { headers: { Cookie: cookie } });
    const closePdfText = Buffer.from(await closePdf.arrayBuffer()).toString('latin1');
    check('PDF export of a manager-closed order says "by Closed by manager"', closePdf.status === 200 && closePdfText.includes('by Closed by manager'), closePdfText.slice(0, 200));
    const closeX = await fetch(BASE + `/api/manager/work-orders/${woClose1.id}/report.xlsx`, { headers: { Cookie: cookie } });
    const closeEntries = unzip(Buffer.from(await closeX.arrayBuffer()));
    check('Excel export of a manager-closed order lists Completed By = Closed by manager',
      closeX.status === 200 && !!closeEntries['xl/worksheets/sheet1.xml'] && closeEntries['xl/worksheets/sheet1.xml'].includes('Closed by manager'), closeEntries['xl/worksheets/sheet1.xml'] || '');
    // Close from in_progress with a session RUNNING, blank note.
    r = await req('/api/manager/work-orders', { method: 'POST', cookie, body: { siteId: oakwood.id, title: 'Close me mid-job', assignedEmployeeId: tech.id } });
    const woClose2 = r.data.workOrder;
    r = await req(`/api/me/work-orders/${woClose2.id}/job-in`, { method: 'POST', device: techDevice, body: {} });
    const closeSess = r.data.session;
    check('job session RUNNING on the order to close mid-job', r.status === 200 && !!closeSess && closeSess.endAt === null, JSON.stringify(r.data));
    r = await req(`/api/manager/work-orders/${woClose2.id}/close`, { method: 'POST', cookie, body: {} });
    check('manager closes an in-progress work order', r.status === 200 && r.data.workOrder.status === 'completed' && r.data.workOrder.closedByManager === true, JSON.stringify(r.data));
    check('blank close note defaults to "Closed by manager"', r.data.workOrder.completionNote === 'Closed by manager', JSON.stringify(r.data.workOrder.completionNote));
    const closedSess = (r.data.workOrder.sessions || []).find((s) => s.id === closeSess.id);
    check('running session ended at close time, marked managerClosed, record kept',
      !!closedSess && !!closedSess.endAt && closedSess.managerClosed === true, JSON.stringify(closedSess));
    r = await req('/api/me', { device: techDevice });
    check("employee's active job session is cleared after the close", r.data.activeJobSession === null, JSON.stringify(r.data.activeJobSession));
    r = await req('/api/me/work-orders', { device: techDevice });
    const empSeesClosed = r.data.workOrders.find((w) => w.id === woClose2.id);
    check('employee list shows the manager-closed order as completed', !!empSeesClosed && empSeesClosed.status === 'completed' && empSeesClosed.closedByManager === true, JSON.stringify(empSeesClosed));
    // Reopen clears the manager-close stamp, like any completed order.
    r = await req(`/api/manager/work-orders/${woClose2.id}`, { method: 'PUT', cookie, body: { status: 'open' } });
    check('reopening a manager-closed order clears closedByManager + completion stamp',
      r.status === 200 && r.data.workOrder.status === 'open' && r.data.workOrder.closedByManager === false && r.data.workOrder.completedAt === null, JSON.stringify(r.data.workOrder));
    // Cancelled orders cannot be closed.
    r = await req(`/api/manager/work-orders/${woClose2.id}`, { method: 'PUT', cookie, body: { status: 'cancelled' } });
    check('order cancelled for the close-guard check', r.status === 200 && r.data.workOrder.status === 'cancelled');
    r = await req(`/api/manager/work-orders/${woClose2.id}/close`, { method: 'POST', cookie, body: {} });
    check('closing a cancelled work order → 400', r.status === 400);
    // Manager edit STILL cannot set completed directly — Close is the only manager path.
    r = await req(`/api/manager/work-orders/${woClose2.id}`, { method: 'PUT', cookie, body: { status: 'completed' } });
    check('manager edit still cannot set status completed (Close is the only manager path)', r.status === 400);
    const appJsClose = await (await fetch(BASE + '/app.js')).text();
    check('app.js contains the Close work order UI (button, note field, closed-by-manager labels)',
      appJsClose.includes('id="mwClose"') && appJsClose.includes('mwCloseNote') && appJsClose.includes('Closed by manager') && appJsClose.includes('/close'), '');

    console.log('\n— Explicit completion ONLY via Mark completed —');
    r = await req('/api/manager/work-orders', { method: 'POST', cookie, body: { siteId: oakwood.id, title: 'Pump repair', assignedEmployeeId: tech.id } });
    const wo3 = r.data.workOrder;
    r = await req('/api/manager/work-orders', { method: 'POST', cookie, body: { siteId: oakwood.id, title: 'Light fixture swap', assignedEmployeeId: tech.id } });
    const wo4 = r.data.workOrder;
    const woStatus = async (id) => (await req(`/api/manager/work-orders/${id}`, { cookie })).data.workOrder.status;
    r = await req(`/api/me/work-orders/${wo3.id}/job-in`, { method: 'POST', device: techDevice, body: {} });
    check('job-in starts work on wo3 (status in_progress)', r.status === 200 && (await woStatus(wo3.id)) === 'in_progress');
    r = await req(`/api/me/work-orders/${wo3.id}/job-out`, { method: 'POST', device: techDevice, body: {} });
    check('job clock-out does NOT complete the work order', r.status === 200 && (await woStatus(wo3.id)) === 'in_progress');
    r = await req(`/api/me/work-orders/${wo3.id}/receipts`, { method: 'POST', device: techDevice, body: { amount: 5, vendor: 'Depot', photo: JPEG } });
    check('adding a receipt does NOT complete the work order', r.status === 200 && (await woStatus(wo3.id)) === 'in_progress');
    r = await req(`/api/me/work-orders/${wo4.id}/job-in`, { method: 'POST', device: techDevice, body: {} });
    check('switching to another work order does NOT complete the first', r.status === 200 && (await woStatus(wo3.id)) === 'in_progress');
    r = await req(`/api/manager/work-orders/${wo3.id}`, { method: 'PUT', cookie, body: { status: 'completed' } });
    check('manager edit CANNOT set status completed (employee action only)', r.status === 400 && (await woStatus(wo3.id)) === 'in_progress');

    console.log('\n— Drafts autosave / restore —');
    const histBeforeDrafts = (await req('/api/manager/history', { cookie })).data.history.length;
    r = await req('/api/me/drafts', { method: 'PUT', device: techDevice, body: { workOrderId: wo4.id, kind: 'completion', fields: { note: 'Waiting on a part — finish tomorrow' } } });
    check('completion draft saves', r.status === 200 && r.data.draft.fields.note === 'Waiting on a part — finish tomorrow', JSON.stringify(r.data));
    r = await req(`/api/me/drafts?workOrderId=${wo4.id}&kind=completion`, { device: techDevice });
    check('draft fetched back intact after switching away', r.data.drafts.length === 1 && r.data.drafts[0].fields.note === 'Waiting on a part — finish tomorrow');
    check('draft save does NOT change work order status', (await woStatus(wo4.id)) === 'in_progress');
    const histAfterDrafts = (await req('/api/manager/history', { cookie })).data.history.length;
    check('draft saves are NOT written to history', histAfterDrafts === histBeforeDrafts, `${histBeforeDrafts} -> ${histAfterDrafts}`);
    r = await req('/api/me/drafts', { method: 'PUT', device: techDevice, body: { workOrderId: wo4.id, kind: 'receipt', fields: { amount: '12.30', vendor: 'Depot', note: 'Bulbs' } } });
    check('receipt draft saves', r.status === 200 && r.data.draft.kind === 'receipt');
    r = await req('/api/me/drafts', { method: 'PUT', device: techDevice, body: { kind: 'report', fields: { title: 'Leak draft', body: 'Under the sink', siteId: oakwood.id } } });
    check('report draft saves (no work order attached)', r.status === 200 && r.data.draft.workOrderId === null);
    r = await req('/api/me/drafts?kind=report', { device: techDevice });
    check('report draft fetched back intact', r.data.drafts.length === 1 && r.data.drafts[0].fields.title === 'Leak draft');
    r = await req('/api/me/drafts', { method: 'PUT', device: techDevice, body: { workOrderId: wo4.id, kind: 'bogus', fields: {} } });
    check('draft with a bad kind rejected', r.status === 400);
    r = await req('/api/me/drafts', { method: 'PUT', device, body: { workOrderId: wo4.id, kind: 'completion', fields: { note: 'not mine' } } });
    check("draft for someone else's work order rejected", r.status === 404);
    r = await req(`/api/me/work-orders/${wo4.id}/receipts`, { method: 'POST', device: techDevice, body: { amount: 12.30, vendor: 'Depot', photo: JPEG } });
    check('receipt submits on wo4', r.status === 200);
    r = await req(`/api/me/drafts?workOrderId=${wo4.id}&kind=receipt`, { device: techDevice });
    check('receipt draft cleared after submitting the receipt', r.data.drafts.length === 0);
    r = await req('/api/reports', { method: 'POST', device: techDevice, body: { siteId: oakwood.id, title: 'Leak under sink', body: 'Under the sink', photos: [] } });
    check('report submits', r.status === 200);
    r = await req('/api/me/drafts?kind=report', { device: techDevice });
    check('report draft cleared after submitting the report', r.data.drafts.length === 0);
    r = await req(`/api/me/work-orders/${wo4.id}/complete`, { method: 'POST', device: techDevice, body: { note: 'Fixture swapped and tested.' } });
    check('explicit Mark completed completes wo4', r.status === 200 && r.data.workOrder.status === 'completed');
    r = await req(`/api/me/drafts?workOrderId=${wo4.id}&kind=completion`, { device: techDevice });
    check('completion draft cleared after completing', r.data.drafts.length === 0);

    console.log('\n— History / audit log —');
    r = await req('/api/manager/history');
    check('history requires manager login (no auth → 401)', r.status === 401);
    r = await req('/api/manager/history', { device: techDevice });
    check('history forbidden for employees (device token → 401)', r.status === 401);
    r = await req(`/api/manager/history?workOrderId=${wo.id}`, { cookie });
    const woHist = r.data.history;
    check('per-WO history has the full timeline (created, sessions, receipts, completed)',
      ['created', 'session_started', 'session_ended', 'receipt_added', 'completed'].every((a) => woHist.some((h) => h.action === a)), JSON.stringify(woHist.map((h) => h.action)));
    const sessDel = woHist.find((h) => h.action === 'session_deleted');
    check('deleted session entry keeps a full snapshot (recoverable)', !!sessDel && !!sessDel.snapshot && sessDel.snapshot.id === sess1.id, JSON.stringify(sessDel));
    r = await req('/api/manager/history?entityType=receipt', { cookie });
    const rcptDel = r.data.history.find((h) => h.action === 'receipt_deleted');
    check('deleted receipt entry keeps a snapshot (amount + vendor)', !!rcptDel && rcptDel.snapshot.amount === 10 && rcptDel.snapshot.vendor === 'Ace Hardware', JSON.stringify(rcptDel));
    r = await req(`/api/manager/history?workOrderId=${wo2.id}`, { cookie });
    const prioEdit = r.data.history.find((h) => h.action === 'updated' && h.changes && h.changes.priority);
    check('edit entry records from/to (priority normal → urgent)', !!prioEdit && prioEdit.changes.priority.from === 'normal' && prioEdit.changes.priority.to === 'urgent', JSON.stringify(prioEdit));
    r = await req('/api/manager/history?q=' + encodeURIComponent('Ace Hardware'), { cookie });
    check('history search finds entries by changed value (Ace Hardware)', r.data.history.length >= 1 && r.data.history.every((h) => JSON.stringify(h).toLowerCase().includes('ace hardware')), 'got ' + r.data.history.length);
    r = await req('/api/manager/history?q=' + encodeURIComponent('Tech Worker'), { cookie });
    check('history search finds entries by actor name', r.data.history.length >= 1 && r.data.history.some((h) => h.actorName === 'Tech Worker'));
    r = await req('/api/manager/history?q=zzz-no-such-thing', { cookie });
    check('history search with no match returns empty', r.status === 200 && r.data.history.length === 0);
    r = await req('/api/manager/history?since=' + (Date.now() + 3600000), { cookie });
    check('history since filter excludes older entries', r.status === 200 && r.data.history.length === 0);
    r = await req('/api/manager/history', { method: 'DELETE', cookie });
    check('history cannot be deleted via the API', r.status === 404);
    r = await req('/api/manager/history', { method: 'POST', cookie, body: {} });
    check('history cannot be created via the API', r.status === 404);

    console.log('\n— Multiple photos + multiple assignees —');
    r = await req('/api/reports', { method: 'POST', device: techDevice, body: { siteId: oakwood.id, title: 'Roof damage', body: 'Three angles.', photos: [JPEG, JPEG, JPEG] } });
    const rep3 = r.data.report;
    check('report accepts MULTIPLE photos (3 stored)', r.status === 200 && rep3.photoUrls.length === 3, JSON.stringify(rep3.photoUrls));
    let served = 0;
    for (const u of rep3.photoUrls) { const g = await fetch(BASE + u, { headers: { Cookie: cookie } }); if (g.status === 200 && (g.headers.get('content-type') || '').includes('image')) served++; }
    check('all 3 report photos served back to the manager', served === 3, 'served ' + served);
    r = await req('/api/manager/work-orders', { method: 'POST', cookie, body: { siteId: oakwood.id, title: 'Two-tech job', description: 'Needs two people.', assignedEmployeeIds: [tech.id, pinEmp.id] } });
    const woMulti = r.data.workOrder;
    check('work order created with TWO assignees', r.status === 200 && woMulti.assignedEmployeeIds.length === 2 && woMulti.assigneeNames.includes('Tech Worker') && woMulti.assigneeNames.includes('Pin Worker'), JSON.stringify(woMulti.assigneeNames));
    check('assignee label joins all names', typeof woMulti.assigneeName === 'string' && woMulti.assigneeName.includes(' + '));
    r = await req('/api/manager/work-orders', { method: 'POST', cookie, body: { siteId: oakwood.id, title: 'Nobody job', assignedEmployeeIds: [] } });
    check('work order with zero assignees rejected', r.status === 400);
    r = await req('/api/me/work-orders', { device: techDevice });
    check('assignee 1 (Tech Worker) sees the shared work order', r.data.workOrders.some((w) => w.id === woMulti.id));
    r = await req('/api/me/work-orders', { device: pinDevice });
    check('assignee 2 (Pin Worker) sees the shared work order', r.data.workOrders.some((w) => w.id === woMulti.id));
    r = await req(`/api/me/work-orders/${woMulti.id}/job-in`, { method: 'POST', device: techDevice, body: {} });
    const mSess1 = r.data.session;
    r = await req(`/api/me/work-orders/${woMulti.id}/job-in`, { method: 'POST', device: pinDevice, body: {} });
    const mSess2 = r.data.session;
    check('both assignees run job sessions at the same time (per-person rule)', !!mSess1 && !!mSess2 && mSess1.id !== mSess2.id);
    r = await req(`/api/manager/work-orders/${woMulti.id}/sessions/${mSess1.id}/close`, { method: 'POST', cookie, body: { endAt: mSess1.startAt + 60 * 60000 } });
    r = await req(`/api/manager/work-orders/${woMulti.id}/sessions/${mSess2.id}/close`, { method: 'POST', cookie, body: { endAt: mSess2.startAt + 30 * 60000 } });
    r = await req(`/api/manager/work-orders/${woMulti.id}`, { cookie });
    const mt = r.data.workOrder;
    const ptTech = mt.perTechTotals.find((x) => x.employeeId === tech.id);
    const ptPin = mt.perTechTotals.find((x) => x.employeeId === pinEmp.id);
    check('per-tech totals: Tech Worker 1.00 h, Pin Worker 0.50 h', !!ptTech && ptTech.totalHours === 1 && !!ptPin && ptPin.totalHours === 0.5, JSON.stringify(mt.perTechTotals));
    check('grand total = sum of per-tech totals (1.50 h)', mt.totalHours === 1.5, 'got ' + mt.totalHours);
    r = await req(`/api/me/work-orders/${woMulti.id}/photos`, { method: 'POST', device: techDevice, body: { photos: [JPEG, JPEG], caption: 'Before' } });
    check('worker attaches 2 photos at once (caption kept)', r.status === 200 && r.data.photos.length === 2 && r.data.workOrder.photos.length === 2 && r.data.workOrder.photos[0].caption === 'Before', JSON.stringify(r.data.photos));
    r = await req(`/api/me/work-orders/${woMulti.id}/photos`, { method: 'POST', device: pinDevice, body: { photos: [JPEG], caption: 'During' } });
    check('second assignee attaches another photo later (3 total)', r.status === 200 && r.data.workOrder.photos.length === 3);
    r = await req(`/api/manager/history?workOrderId=${woMulti.id}&entityType=wo_photo`, { cookie });
    const photoHist = r.data.history.find((h) => h.action === 'photo_added' && h.changes.count.to === 2);
    check('history logs photo_added with the count', !!photoHist, JSON.stringify(r.data.history.map((h) => h.changes)));
    const mxRes = await fetch(BASE + `/api/manager/work-orders/${woMulti.id}/report.xlsx`, { headers: { Cookie: cookie } });
    const mEntries = unzip(Buffer.from(await mxRes.arrayBuffer()));
    check('Excel Time Log groups by tech with subtotals + GRAND TOTAL', mEntries['xl/worksheets/sheet2.xml'].includes('Subtotal') && mEntries['xl/worksheets/sheet2.xml'].includes('GRAND TOTAL') && mEntries['xl/worksheets/sheet2.xml'].includes('<v>0.5</v>') && mEntries['xl/worksheets/sheet2.xml'].includes('<v>1.5</v>'), mEntries['xl/worksheets/sheet2.xml']);
    check('Excel Summary lists the photo count (3)', mEntries['xl/worksheets/sheet1.xml'].includes('Photos') && mEntries['xl/worksheets/sheet1.xml'].includes('<v>3</v>'), mEntries['xl/worksheets/sheet1.xml']);
    const mpRes = await fetch(BASE + `/api/manager/work-orders/${woMulti.id}/report.pdf`, { headers: { Cookie: cookie } });
    const mpText = Buffer.from(await mpRes.arrayBuffer()).toString('latin1');
    check('PDF shows per-tech subtotals + grand total', mpText.includes('Subtotal') && mpText.includes('TOTAL JOB TIME: 1.50 hours'));
    check('PDF embeds the WO photos (at least 3 JPEG images)', (mpText.match(/\/DCTDecode/g) || []).length >= 3, 'found ' + (mpText.match(/\/DCTDecode/g) || []).length);
    r = await req(`/api/me/work-orders/${woMulti.id}/complete`, { method: 'POST', device: pinDevice, body: { note: 'Done together.', photos: [JPEG, JPEG] } });
    check('assignee 2 completes with 2 photos attached (5 in gallery)', r.status === 200 && r.data.workOrder.status === 'completed' && r.data.workOrder.completedBy === 'Pin Worker' && r.data.workOrder.photos.length === 5, JSON.stringify({ by: r.data.workOrder.completedBy, photos: r.data.workOrder.photos && r.data.workOrder.photos.length }));
    r = await req(`/api/me/work-orders/${woMulti.id}`, { device: techDevice });
    check('assignee 1 sees it completed too (crew-wide completion)', r.status === 200 && r.data.workOrder.status === 'completed' && r.data.workOrder.photos.length === 5);
    r = await req(`/api/me/work-orders/${woMulti.id}/photos`, { method: 'POST', device, body: { photos: [JPEG] } });
    check('unassigned employee cannot add photos', r.status === 404);

    console.log('\n— Spanish: UI language, translations, graceful failure —');
    r = await req('/api/me/lang', { method: 'PUT', device: techDevice, body: { lang: 'es' } });
    check('employee switches UI language to Spanish', r.status === 200 && r.data.lang === 'es');
    r = await req('/api/me/lang', { method: 'PUT', device: techDevice, body: { lang: 'fr' } });
    check('unsupported language rejected', r.status === 400);
    r = await req('/api/me', { device: techDevice });
    check('language preference persisted on the employee record', r.data.employee.lang === 'es');
    const hitsBeforeWo = translateHits.length;
    r = await req('/api/manager/work-orders', { method: 'POST', cookie, body: { siteId: oakwood.id, title: 'Fix the pump', description: 'Replace the seal and test.', assignedEmployeeId: tech.id } });
    const woEs = r.data.workOrder;
    check('WO Spanish translation generated + stored on create', r.status === 200 && woEs.titleEs === 'ES(Fix the pump)' && woEs.descriptionEs === 'ES(Replace the seal and test.)' && woEs.translationPending === false, JSON.stringify(woEs));
    check('translation service was called for title + description', translateHits.length >= hitsBeforeWo + 2, `${hitsBeforeWo} -> ${translateHits.length}`);
    const hitsAfterCreate = translateHits.length;
    r = await req('/api/me/work-orders', { device: techDevice });
    const woEsView = r.data.workOrders.find((w) => w.id === woEs.id);
    check('ES employee sees the work order in Spanish', !!woEsView && woEsView.title === 'ES(Fix the pump)' && woEsView.description === 'ES(Replace the seal and test.)', JSON.stringify(woEsView));
    check('WO payload carries BOTH languages (per-view toggle data)', !!woEsView && woEsView.titleEn === 'Fix the pump' && woEsView.titleEs === 'ES(Fix the pump)' && woEsView.descriptionEn === 'Replace the seal and test.');
    r = await req('/api/me/work-orders', { device: techDevice });
    check('repeat views serve the CACHE (no new translation calls)', translateHits.length === hitsAfterCreate, `${hitsAfterCreate} -> ${translateHits.length}`);
    const statusBeforeToggle = (await req(`/api/manager/work-orders/${woEs.id}`, { cookie })).data.workOrder.status;
    r = await req('/api/me', { device: techDevice });
    check('saved preference still ES (per-view toggle never touches it)', r.data.employee.lang === 'es');
    check('language viewing mutates no work order data', (await req(`/api/manager/work-orders/${woEs.id}`, { cookie })).data.workOrder.status === statusBeforeToggle);
    r = await req('/api/reports', { method: 'POST', device: techDevice, body: { siteId: oakwood.id, title: 'Puerta rota', body: 'La puerta no cierra.', lang: 'es', photos: [] } });
    const repEs = r.data.report;
    check('Spanish report keeps the original text', r.status === 200 && repEs.body === 'La puerta no cierra.' && repEs.lang === 'es', JSON.stringify(repEs));
    check('Spanish report stores English for the manager', repEs.bodyEn === 'EN(La puerta no cierra.)' && repEs.titleEn === 'EN(Puerta rota)' && repEs.translationPending === false, JSON.stringify(repEs));
    r = await req(`/api/me/work-orders/${wo3.id}/complete`, { method: 'POST', device: techDevice, body: { note: 'Se cambió la bomba.', lang: 'es' } });
    check('completion note: original kept + English stored', r.status === 200 && r.data.workOrder.completionNote === 'Se cambió la bomba.' && r.data.workOrder.completionNoteEn === 'EN(Se cambió la bomba.)', JSON.stringify(r.data.workOrder));
    r = await req(`/api/me/work-orders/${woEs.id}/receipts`, { method: 'POST', device: techDevice, body: { amount: 7.25, vendor: 'Depot', note: 'Tornillos y tuercas', lang: 'es', photo: JPEG } });
    check('receipt note: original kept + English stored', r.status === 200 && r.data.receipt.note === 'Tornillos y tuercas' && r.data.receipt.noteEn === 'EN(Tornillos y tuercas)', JSON.stringify(r.data.receipt));
    translateDown = true;
    r = await req('/api/reports', { method: 'POST', device: techDevice, body: { siteId: oakwood.id, title: 'Fuga de agua', body: 'Hay una fuga en el baño.', lang: 'es', photos: [] } });
    const repDown = r.data.report;
    check('report still submits while translation is DOWN (never blocked)', r.status === 200 && repDown.body === 'Hay una fuga en el baño.', JSON.stringify(repDown));
    check('failed translation → translationPending, no English yet', repDown.translationPending === true && !repDown.bodyEn);
    r = await req('/api/manager/work-orders', { method: 'POST', cookie, body: { siteId: oakwood.id, title: 'Paint the hall', assignedEmployeeId: tech.id } });
    const woDown = r.data.workOrder;
    check('WO still created while translation is DOWN (pending, no Spanish yet)', r.status === 200 && woDown.translationPending === true && !woDown.titleEs, JSON.stringify(woDown));
    translateDown = false;
    let repRetried = null;
    for (let i = 0; i < 30 && !repRetried; i++) {
      const rr = await req('/api/manager/reports', { cookie });
      const found = rr.data.reports.find((x) => x.id === repDown.id);
      if (found && found.bodyEn === 'EN(Hay una fuga en el baño.)' && !found.translationPending) repRetried = found;
      else await new Promise((res2) => setTimeout(res2, 120));
    }
    check('pending report translation retried lazily on manager view', !!repRetried);
    let woRetried = null;
    for (let i = 0; i < 30 && !woRetried; i++) {
      await req('/api/manager/work-orders', { cookie });
      const rr = await req(`/api/manager/work-orders/${woDown.id}`, { cookie });
      if (rr.data.workOrder.titleEs === 'ES(Paint the hall)' && !rr.data.workOrder.translationPending) woRetried = rr.data.workOrder;
      else await new Promise((res2) => setTimeout(res2, 120));
    }
    check('pending WO translation retried lazily on manager view', !!woRetried);
    r = await req('/api/me/lang', { method: 'PUT', device: techDevice, body: { lang: 'en' } });
    check('employee can switch back to English', r.status === 200 && r.data.lang === 'en');
    r = await req('/api/me/work-orders', { device: techDevice });
    const woEnView = r.data.workOrders.find((w) => w.id === woEs.id);
    check('EN employee sees the English original', !!woEnView && woEnView.title === 'Fix the pump');

    console.log('\n— Reference photos on work orders —');
    r = await req('/api/manager/work-orders', { method: 'POST', cookie, body: { siteId: oakwood.id, title: 'Inspect the leak', description: 'Client sent photos of the stain.', assignedEmployeeIds: [tech.id], refPhotos: [JPEG, JPEG] } });
    const woRef = r.data.workOrder;
    check('work order created with 2 reference photos', r.status === 200 && Array.isArray(woRef.refPhotos) && woRef.refPhotos.length === 2 && woRef.refPhotoCount === 2, JSON.stringify(woRef.refPhotos));
    r = await req(`/api/me/work-orders/${woRef.id}`, { device: techDevice });
    check('assignee payload includes the reference photos (with photo URLs)', r.status === 200 && r.data.workOrder.refPhotos.length === 2 && !!r.data.workOrder.refPhotos[0].photoUrl, JSON.stringify(r.data.workOrder.refPhotos));
    const refUrl = r.data.workOrder.refPhotos[0].photoUrl;
    const refGet = await fetch(BASE + refUrl, { headers: { Authorization: 'Device ' + techDevice } });
    check('assignee can fetch a reference photo', refGet.status === 200 && (refGet.headers.get('content-type') || '').includes('image'));
    const refAnon = await fetch(BASE + refUrl);
    check('reference photo requires auth (anonymous → 401)', refAnon.status === 401);
    const refPdfRes = await fetch(BASE + `/api/manager/work-orders/${woRef.id}/report.pdf`, { headers: { Cookie: cookie } });
    const refPdfText = Buffer.from(await refPdfRes.arrayBuffer()).toString('latin1');
    check('PDF export has a labelled reference-photos section', refPdfText.includes('REFERENCE PHOTOS') && refPdfText.includes('FROM CLIENT'));
    check('PDF embeds the reference photos (≥2 JPEG images)', (refPdfText.match(/\/DCTDecode/g) || []).length >= 2, 'found ' + (refPdfText.match(/\/DCTDecode/g) || []).length);
    const refXRes = await fetch(BASE + `/api/manager/work-orders/${woRef.id}/report.xlsx`, { headers: { Cookie: cookie } });
    const refEntries = unzip(Buffer.from(await refXRes.arrayBuffer()));
    check('Excel Summary counts the reference photos', refEntries['xl/worksheets/sheet1.xml'].includes('Reference Photos') && refEntries['xl/worksheets/sheet1.xml'].includes('<v>2</v>'), refEntries['xl/worksheets/sheet1.xml']);
    r = await req(`/api/manager/work-orders/${woRef.id}/ref-photos`, { method: 'POST', cookie, body: { photos: [JPEG] } });
    check('manager adds another reference photo later (3 total)', r.status === 200 && r.data.workOrder.refPhotos.length === 3, JSON.stringify(r.data));
    const extraRef = r.data.workOrder.refPhotos[2];
    r = await req(`/api/manager/work-orders/${woRef.id}/ref-photos/${extraRef.id}`, { method: 'DELETE', cookie });
    check('manager deletes a reference photo (back to 2)', r.status === 200 && r.data.workOrder.refPhotos.length === 2);
    r = await req(`/api/manager/history?workOrderId=${woRef.id}&entityType=wo_ref_photo`, { cookie });
    check('history logs ref_photo_added with the count', r.data.history.some((h) => h.action === 'ref_photo_added' && h.changes && h.changes.count && h.changes.count.to === 2), JSON.stringify(r.data.history.map((h) => h.action)));
    check('history logs ref_photo_deleted with a snapshot', r.data.history.some((h) => h.action === 'ref_photo_deleted' && !!h.snapshot && h.snapshot.id === extraRef.id), JSON.stringify(r.data.history.map((h) => h.action)));

    console.log('\n— Assign-to UI + employee-only login screen (served frontend) —');
    const appJs = await (await fetch(BASE + '/app.js')).text();
    check('app.js contains the Assign to section (create form tabs)', appJs.includes('data-wctab="assign"') && appJs.includes('woAssignSummary') && appJs.includes('people assigned'));
    check('app.js contains the Assign to editor in the WO edit screen', appJs.includes('mwAssignSummary') && appJs.includes('mwEmpChk'));
    check('app.js contains the Employee login form', appJs.includes('empLoginBtn') && appJs.includes('/api/employee/login'));
    check('app.js: NO Manager option on the employee entry (no manager tab/panel/button anywhere in the login UI)', !appJs.includes('loginTabMgr') && !appJs.includes('loginTabEmp') && !appJs.includes('loginMgrPanel') && !appJs.includes('loginEmpPanel') && !appJs.includes('Open Manager view') && !appJs.includes('id="mgrBtn"'));
    check('app.js contains the Crew PIN hint', appJs.includes('Set a PIN so the employee can also log in from any phone with the Employee tab.'));

    console.log('\n— Manager tabs: Work Orders + Reports have their own tabs (served frontend) —');
    check('manager tab bar has a Work Orders tab', appJs.includes("workorders: 'Work Orders'") && appJs.includes("'board', 'workorders', 'reports'"));
    check('manager tab bar has a Reports tab labelled with the unreviewed count', appJs.includes('reports: reportsTabLabel()') && appJs.includes('Reports (${mgrUnreviewed})'));
    check('manager dispatch routes the two new tabs', appJs.includes('workorders: drawWorkOrders') && appJs.includes('reports: drawReports'));
    const boardSrc = appJs.slice(appJs.indexOf('async function drawBoard()'), appJs.indexOf('async function drawWorkOrders()'));
    check('Board tab no longer contains the work-order create form', boardSrc.length > 0 && !boardSrc.includes('woCreate') && !boardSrc.includes('New work order'));
    check('Board tab no longer contains the field-reports card', !boardSrc.includes('Field reports') && !boardSrc.includes('data-reviewreport'));
    check('Board tab still has on-site, attempts, phone-alerts and monitoring cards', boardSrc.includes('On site now') && boardSrc.includes('Outside-fence attempts') && boardSrc.includes('Phone alerts') && boardSrc.includes('Muse monitoring'));
    const woTabSrc = appJs.slice(appJs.indexOf('async function drawWorkOrders()'), appJs.indexOf('async function drawReports()'));
    check('Work Orders tab contains the WO list + create form (moved, not copied)', woTabSrc.includes('woCreate') && woTabSrc.includes('data-openmwo') && woTabSrc.includes('woAssignSummary'));
    const repTabSrc = appJs.slice(appJs.indexOf('async function drawReports()'), appJs.indexOf('// ---------------- manager: work order detail'));
    check('Reports tab contains the reports list + Mark reviewed', repTabSrc.includes('data-reviewreport') && repTabSrc.includes('Mark reviewed') && repTabSrc.includes('unreviewed'));
    check('WO detail Back returns to the Work Orders tab', appJs.includes("mgrTab = 'workorders'; renderManager();"));

    console.log('\n— Manager Team tab: crew management moved out of Setup (served frontend) —');
    check('manager tab bar has a Team tab between Customers and the Hours tabs', appJs.includes("team: 'Team'") && appJs.includes("'customers', 'team', 'hoursgc', 'hoursjanitor'"));
    check('manager dispatch routes the Team tab to drawTeam', appJs.includes('team: drawTeam'));
    const teamSrc = appJs.slice(appJs.indexOf('async function drawTeam()'), appJs.indexOf('async function drawSetup()'));
    check('Team tab contains the whole Crew section (list, add form, edit, Show PIN, personal links, Active toggle)', teamSrc.length > 0 && teamSrc.includes('<h3>Crew</h3>') && teamSrc.includes('id="neName"') && teamSrc.includes('id="neAdd"') && teamSrc.includes('id="neTeam"') && teamSrc.includes('data-showpin') && teamSrc.includes('data-editemp') && teamSrc.includes('data-link=') && teamSrc.includes('id="eeActive"') && teamSrc.includes('id="eeTeam"'));
    check('Team tab carries the Show all PINs reveal-all control + bulk endpoint wiring', teamSrc.includes('id="showAllPins"') && teamSrc.includes('Show all PINs') && teamSrc.includes('Hide all PINs') && teamSrc.includes('/api/manager/employees/pins'));
    const setupSrc = appJs.slice(appJs.indexOf('async function drawSetup()'));
    check('Setup tab no longer contains ANY crew controls', setupSrc.length > 0 && !setupSrc.includes('<h3>Crew</h3>') && !setupSrc.includes('id="neName"') && !setupSrc.includes('id="neAdd"') && !setupSrc.includes('data-showpin') && !setupSrc.includes('data-editemp') && !setupSrc.includes('id="eeActive"') && !setupSrc.includes('Add employee'));
    check('Setup tab keeps its other cards (field profile, password, workweek)', setupSrc.includes('Field work profile') && setupSrc.includes('Manager password') && setupSrc.includes('Payroll — workweek'));
    check('app.js: no "Setup → Crew" references remain (crew lives in the Team tab)', !appJs.includes('Setup → Crew') && appJs.includes('change its team in the Team tab'));

    console.log('\n— Manager Customers tab: all site management moved out of Setup (served frontend) —');
    const custTabSrc = appJs.slice(appJs.indexOf('async function drawCustomers()'), appJs.indexOf('// ---------------- manager: work order detail'));
    check('Customers tab contains the whole Job sites & NFC tags card (list, add form with customer dropdown, edit wiring, copy link)', custTabSrc.length > 0 && custTabSrc.includes('Job sites & NFC tags') && custTabSrc.includes('jobSitesCardHtml') && custTabSrc.includes('bindJobSitesCard') && custTabSrc.includes('id="nsName"') && custTabSrc.includes('id="nsAddr"') && custTabSrc.includes('id="nsLat"') && custTabSrc.includes('id="nsLng"') && custTabSrc.includes('id="nsHere"') && custTabSrc.includes('id="nsRad"') && custTabSrc.includes('id="nsTag"') && custTabSrc.includes('id="nsCust"') && custTabSrc.includes('id="nsAdd"') && custTabSrc.includes('data-editsite') && custTabSrc.includes('data-copysite') && custTabSrc.includes('Copy site link') && custTabSrc.includes('id="esCust"') && custTabSrc.includes('id="esSave"'));
    check('Customers list view renders the sites card below the customer list', appJs.includes('${jobSitesCardHtml(sts, custs)}') && appJs.includes("bindJobSitesCard(body, sts, custs, () => drawCustomers())"));
    check('Setup tab no longer contains ANY site-management controls', setupSrc.length > 0 && !setupSrc.includes('Job sites & NFC tags') && !setupSrc.includes('id="nsName"') && !setupSrc.includes('id="nsAdd"') && !setupSrc.includes('id="nsCust"') && !setupSrc.includes('data-editsite') && !setupSrc.includes('data-copysite') && !setupSrc.includes('Copy site link') && !setupSrc.includes('Add a site'));
    check('app.js: no stale references to managing sites in Setup remain', !appJs.includes('Setup → Job sites') && !appJs.includes('here or in Setup') && !appJs.includes('or from Setup') && appJs.includes('Customers → Job sites & NFC tags'));

    console.log('\n— Employee PIN login —');
    r = await req('/api/employees');
    check('GET /api/employees is gone — the roster is not exposed (404)', r.status === 404, 'got ' + r.status);
    check('app.js: login form types a name (no picker, no /api/employees fetch)', appJs.includes('id="empLoginName"') && !appJs.includes('empLoginSel') && !appJs.includes("api('/api/employees')"));
    r = await req('/api/employee/login', { method: 'POST', body: { name: 'Nobody Here', pin: '1234' } });
    check('unknown typed name → generic 401 (never reveals which part failed)', r.status === 401 && /Wrong name or PIN/.test(r.data.error), JSON.stringify(r.data));
    r = await req('/api/employee/login', { method: 'POST', body: { name: emp.name, pin: '1234' } });
    check('employee with NO PIN cannot PIN-login (manager must set one first)', r.status === 400 && /PIN/i.test(r.data.error), JSON.stringify(r.data));
    r = await req('/api/employee/login', { method: 'POST', body: { name: pinEmp.name, pin: '9999' } });
    check('right name + wrong PIN → generic 401', r.status === 401 && /Wrong name or PIN/.test(r.data.error), JSON.stringify(r.data));
    r = await req('/api/employee/login', { method: 'POST', body: { name: '  pin   WORKER ', pin: '1234' } });
    check('typed name matches case-insensitively, whitespace trimmed/collapsed', r.status === 200 && r.data.employee.id === pinEmp.id, JSON.stringify(r.data));
    r = await req('/api/employee/login', { method: 'POST', body: { name: pinEmp.name, pin: '1234' } });
    const empCookie = (r.headers.get('set-cookie') || '').split(';')[0];
    check('PIN login succeeds, sets an emp= cookie (not mgr=), returns no device token', r.status === 200 && empCookie.startsWith('emp=') && r.data.employee.name === 'Pin Worker' && !r.data.deviceToken, JSON.stringify(r.data) + ' cookie: ' + empCookie);
    r = await req('/api/employee/session', { cookie: empCookie });
    check('employee session check reports authed', r.status === 200 && r.data.authed === true && r.data.employee.id === pinEmp.id);
    r = await req('/api/me', { cookie: empCookie });
    check('PIN session accesses employee APIs (/api/me)', r.status === 200 && r.data.employee.id === pinEmp.id, JSON.stringify(r.data));
    r = await req('/api/me/work-orders', { cookie: empCookie });
    check('PIN session accesses My Work Orders', r.status === 200 && Array.isArray(r.data.workOrders));
    r = await req('/api/manager/board', { cookie: empCookie });
    check('employee session does NOT grant manager endpoints (401)', r.status === 401);
    r = await req('/api/manager/work-orders', { cookie: empCookie });
    check('employee session does NOT grant manager work orders (401)', r.status === 401);
    r = await req('/api/punch', { method: 'POST', cookie: empCookie, body: { type: 'in', siteId: oakwood.id, ...INSIDE } });
    check('session punch without photo rejected (photo still enforced)', r.status === 400 && /photo/i.test(r.data.error), JSON.stringify(r.data));
    r = await req('/api/punch', { method: 'POST', cookie: empCookie, body: { type: 'in', siteId: oakwood.id, ...OUTSIDE, photo: JPEG } });
    check('session punch outside geofence rejected (geofence still enforced)', r.status === 403, JSON.stringify(r.data));
    await req('/api/tag-tap', { method: 'POST', cookie: empCookie, body: { tag: oakwood.tagId } });
    r = await req('/api/punch', { method: 'POST', cookie: empCookie, body: { type: 'in', siteId: oakwood.id, ...INSIDE, photo: JPEG } });
    check('session punch inside fence with photo and NO pin field succeeds (PIN is login-only)', r.status === 200, JSON.stringify(r.data));
    await req('/api/tag-tap', { method: 'POST', cookie: empCookie, body: { tag: oakwood.tagId } });
    r = await req('/api/punch', { method: 'POST', cookie: empCookie, body: { type: 'out', siteId: oakwood.id, ...INSIDE, photo: JPEG, pin: '0000' } });
    check('session clock-out with a wrong pin value in the body still succeeds (field ignored)', r.status === 200, JSON.stringify(r.data));
    r = await req('/api/manager/employees', { method: 'POST', cookie, body: { name: 'Link Worker', pin: '5555' } });
    const linkEmp = r.data.employee;
    r = await req(`/api/manager/employees/${linkEmp.id}/link`, { cookie });
    const linkToken2 = new URL(r.data.link).searchParams.get('me');
    r = await req('/api/employee/login', { method: 'POST', body: { name: linkEmp.name, pin: '5555' } });
    check('second employee PIN login succeeds', r.status === 200);
    // Duplicate names: the PIN disambiguates which employee logs in.
    r = await req('/api/manager/employees', { method: 'POST', cookie, body: { name: 'Sam Duplicate', pin: '1111' } });
    const dupA = r.data.employee;
    r = await req('/api/manager/employees', { method: 'POST', cookie, body: { name: 'Sam Duplicate', pin: '2222' } });
    const dupB = r.data.employee;
    r = await req('/api/employee/login', { method: 'POST', body: { name: 'sam duplicate', pin: '2222' } });
    check('duplicate names: PIN 2222 logs in the second Sam', r.status === 200 && r.data.employee.id === dupB.id, JSON.stringify(r.data));
    r = await req('/api/employee/login', { method: 'POST', body: { name: 'Sam Duplicate', pin: '1111' } });
    check('duplicate names: PIN 1111 logs in the first Sam', r.status === 200 && r.data.employee.id === dupA.id, JSON.stringify(r.data));
    r = await req('/api/employee/login', { method: 'POST', body: { name: 'Sam Duplicate', pin: '3333' } });
    check('duplicate names: a PIN matching neither → generic 401', r.status === 401 && /Wrong name or PIN/.test(r.data.error), JSON.stringify(r.data));
    r = await req('/api/bind', { method: 'POST', body: { token: linkToken2 } });
    check('personal link still binds AFTER a PIN login (not consumed or rotated)', r.status === 200 && !!r.data.deviceToken, JSON.stringify(r.data));
    r = await req('/api/employee/logout', { method: 'POST', cookie: empCookie });
    check('employee logout succeeds', r.status === 200);
    r = await req('/api/me', { cookie: empCookie });
    check('after logout the session no longer works (401)', r.status === 401);
    r = await req('/api/manager/employees', { method: 'POST', cookie, body: { name: 'Lock Worker', pin: '7777' } });
    const lockEmp = r.data.employee;
    const lockStatuses = [];
    for (let i = 0; i < 5; i++) {
      const lr = await req('/api/employee/login', { method: 'POST', body: { name: lockEmp.name, pin: '0000' } });
      lockStatuses.push(lr.status);
    }
    check('5 wrong PIN tries all rejected (401)', lockStatuses.every((s) => s === 401), lockStatuses.join(','));
    r = await req('/api/employee/login', { method: 'POST', body: { name: lockEmp.name, pin: '7777' } });
    check('after 5 failures even the CORRECT PIN is locked out (429)', r.status === 429, 'got ' + r.status);

    console.log('\n— Customers: CRUD, assignment, rollups —');
    r = await req('/api/manager/customers');
    check('customers endpoint requires manager login', r.status === 401);
    r = await req('/api/manager/customers', { cookie });
    check('customers list starts empty; Oakwood counted as unassigned', r.status === 200 && r.data.customers.length === 0 && r.data.unassignedSiteCount === 1, JSON.stringify(r.data));
    r = await req('/api/manager/sites', { cookie });
    const oakRow = r.data.sites.find((s) => s.id === oakwood.id);
    check('existing site loads with customerId null (unassigned, no customer invented)', !!oakRow && oakRow.customerId === null && oakRow.customerName === null, JSON.stringify(oakRow));
    r = await req('/api/manager/customers', { method: 'POST', cookie, body: { contactName: 'No Name' } });
    check('customer without a name rejected', r.status === 400);
    r = await req('/api/manager/customers', { method: 'POST', cookie, body: { name: 'Eclipse Property Management', contactName: 'Angelica Canal', phone: '510-555-0100', email: 'ap@eclipse.example', notes: 'Net 30' } });
    const cust = r.data.customer;
    check('customer created with contact fields + zero rollups', r.status === 200 && cust.name === 'Eclipse Property Management' && cust.contactName === 'Angelica Canal' && cust.phone === '510-555-0100' && cust.siteCount === 0 && cust.openWorkOrders === 0 && cust.unreviewedReports === 0, JSON.stringify(cust));
    r = await req('/api/manager/customers', { method: 'POST', cookie, body: { name: 'Temp Customer' } });
    const custTmp = r.data.customer;
    r = await req(`/api/manager/customers/${custTmp.id}`, { method: 'DELETE', cookie });
    check('customer with NO sites can be deleted', r.status === 200);
    r = await req('/api/manager/customers', { cookie });
    check('deleted customer is gone from the list', !r.data.customers.some((c) => c.id === custTmp.id));
    r = await req('/api/manager/sites', { method: 'POST', cookie, body: { name: '900 Market St', address: '900 Market St, Oakland', lat: 37.8, lng: -122.27, radiusFt: 500, customerId: cust.id } });
    const siteA = r.data.site;
    check('site created already assigned to a customer', r.status === 200 && siteA.customerId === cust.id && siteA.customerName === 'Eclipse Property Management', JSON.stringify(siteA));
    r = await req('/api/manager/sites', { method: 'POST', cookie, body: { name: '612 Jack London', address: '612 Jack London Sq, Oakland', lat: 37.79, lng: -122.28, radiusFt: 500, customerId: cust.id } });
    const siteB = r.data.site;
    check('second site assigned to the same customer', r.status === 200 && siteB.customerId === cust.id);
    r = await req('/api/manager/sites', { method: 'POST', cookie, body: { name: 'Ghost Site', customerId: 99999 } });
    check('site with an unknown customer rejected', r.status === 400);
    r = await req(`/api/manager/sites/${oakwood.id}`, { method: 'PUT', cookie, body: { customerId: cust.id } });
    check('existing (seeded) site assigned to a customer', r.status === 200 && r.data.site.customerId === cust.id && r.data.site.customerName === 'Eclipse Property Management');
    r = await req(`/api/manager/sites/${oakwood.id}`, { method: 'PUT', cookie, body: { customerId: null } });
    check('site unassigned again (customerId null)', r.status === 200 && r.data.site.customerId === null && r.data.site.customerName === null);
    r = await req('/api/manager/history?entityType=customer', { cookie });
    check('history logs the customer creation', r.data.history.some((h) => h.entityType === 'customer' && h.action === 'created' && h.entityTitle === 'Eclipse Property Management'), JSON.stringify(r.data.history.map((h) => h.action)));
    r = await req('/api/manager/history?entityType=site', { cookie });
    const custChange = r.data.history.find((h) => h.entityId === oakwood.id && h.changes && h.changes.customer && h.changes.customer.to === 'Eclipse Property Management');
    check('history logs site customer change with from→to customer NAMES', !!custChange && custChange.changes.customer.from === null && custChange.changes.customer.to === 'Eclipse Property Management', JSON.stringify(custChange));
    // Rollup scenario: reports + work orders (with time and receipts) on both sites.
    r = await req('/api/reports', { method: 'POST', device: techDevice, body: { siteId: siteA.id, title: 'Lobby leak', body: 'Water near the entry.', photos: [] } });
    check('report filed on customer site A', r.status === 200 && r.data.report.customerName === 'Eclipse Property Management', JSON.stringify(r.data.report));
    r = await req('/api/reports', { method: 'POST', device: techDevice, body: { siteId: siteB.id, title: 'Fence damage', body: 'Panel bent.', photos: [] } });
    check('report filed on customer site B', r.status === 200);
    r = await req('/api/manager/work-orders', { method: 'POST', cookie, body: { siteId: siteA.id, title: 'Fix lobby leak', assignedEmployeeId: tech.id } });
    const cwoA = r.data.workOrder;
    check('work order on site A carries the customer name', r.status === 200 && cwoA.customerName === 'Eclipse Property Management');
    r = await req(`/api/me/work-orders/${cwoA.id}/job-in`, { method: 'POST', device: techDevice, body: {} });
    const csA = r.data.session;
    r = await req(`/api/manager/work-orders/${cwoA.id}/sessions/${csA.id}/close`, { method: 'POST', cookie, body: { endAt: csA.startAt + 60 * 60000 } });
    check('site A session closed at exactly 1 hour', r.status === 200);
    r = await req(`/api/me/work-orders/${cwoA.id}/receipts`, { method: 'POST', device: techDevice, body: { amount: 20, vendor: 'Depot', photo: JPEG } });
    check('site A receipt added ($20)', r.status === 200 && r.data.workOrder.materialsSubtotal === 20);
    r = await req('/api/manager/work-orders', { method: 'POST', cookie, body: { siteId: siteB.id, title: 'Straighten fence panel', assignedEmployeeId: tech.id } });
    const cwoB = r.data.workOrder;
    r = await req(`/api/me/work-orders/${cwoB.id}/job-in`, { method: 'POST', device: techDevice, body: {} });
    const csB = r.data.session;
    r = await req(`/api/manager/work-orders/${cwoB.id}/sessions/${csB.id}/close`, { method: 'POST', cookie, body: { endAt: csB.startAt + 30 * 60000 } });
    check('site B session closed at exactly 0.5 hour', r.status === 200);
    r = await req(`/api/me/work-orders/${cwoB.id}/receipts`, { method: 'POST', device: techDevice, body: { amount: 5.50, vendor: 'Depot', photo: JPEG } });
    check('site B receipt added ($5.50)', r.status === 200 && r.data.workOrder.materialsSubtotal === 5.5);
    r = await req('/api/manager/customers', { cookie });
    const custRow = r.data.customers.find((c) => c.id === cust.id);
    check('customer rollup counts: 2 sites, 2 open WOs, 2 unreviewed reports', !!custRow && custRow.siteCount === 2 && custRow.openWorkOrders === 2 && custRow.unreviewedReports === 2, JSON.stringify(custRow));
    r = await req(`/api/manager/customers/${cust.id}/detail`, { cookie });
    check('customer detail aggregates totals across sites (1.50 h, $25.50)', r.status === 200 && r.data.totals.totalHours === 1.5 && r.data.totals.materialsSubtotal === 25.5 && r.data.totals.reportCount === 2 && r.data.totals.workOrderCount === 2, JSON.stringify(r.data.totals));
    const sdA = (r.data.siteDetails || []).find((x) => x.site.id === siteA.id);
    const sdB = (r.data.siteDetails || []).find((x) => x.site.id === siteB.id);
    check('per-site totals inside the customer: A = 1 h / $20, B = 0.5 h / $5.50', !!sdA && sdA.totalHours === 1 && sdA.materialsSubtotal === 20 && !!sdB && sdB.totalHours === 0.5 && sdB.materialsSubtotal === 5.5, JSON.stringify(r.data.siteDetails));
    check('customer detail lists both sites, both reports, both work orders', r.data.sites.length === 2 && r.data.reports.length === 2 && r.data.workOrders.length === 2);
    r = await req(`/api/manager/customers/${cust.id}`, { method: 'DELETE', cookie });
    check('deleting a customer WITH sites is blocked (reassign first)', r.status === 400 && /reassign/i.test(r.data.error), JSON.stringify(r.data));
    r = await req(`/api/manager/customers/${cust.id}`, { method: 'PUT', cookie, body: { active: false } });
    check('customer can be deactivated (history kept)', r.status === 200 && r.data.customer.active === false);
    r = await req('/api/manager/sites', { method: 'POST', cookie, body: { name: 'Site For Inactive', customerId: cust.id } });
    check('assigning a site to an INACTIVE customer rejected', r.status === 400);
    r = await req(`/api/manager/customers/${cust.id}`, { method: 'PUT', cookie, body: { active: true, notes: 'Net 15' } });
    check('customer reactivated + edited', r.status === 200 && r.data.customer.active === true && r.data.customer.notes === 'Net 15');
    r = await req('/api/sites', { device: techDevice });
    const siteAView = r.data.sites.find((s) => s.id === siteA.id);
    check('employee site payload shows the customer NAME for display', !!siteAView && siteAView.customerName === 'Eclipse Property Management', JSON.stringify(siteAView));
    const empSitesText = JSON.stringify(r.data);
    check('employee payloads contain NO customer contact details', !empSitesText.includes('510-555-0100') && !empSitesText.includes('ap@eclipse.example') && !empSitesText.includes('Angelica Canal') && !empSitesText.includes('Net 15'));
    const monCust = await (await fetch(BASE + '/api/monitor/summary', { headers: { 'X-Monitor-Key': mkey } })).json();
    check('monitor summary work orders carry customerName', [...monCust.workOrders.open, ...monCust.workOrders.inProgress].some((x) => x.customerName === 'Eclipse Property Management'));
    check('monitor summary unreviewed reports carry customerName', monCust.unreviewedReports.some((x) => x.customerName === 'Eclipse Property Management'));
    check('app.js has the Customers tab + site-form customer dropdowns (now in the Customers tab)', appJs.includes("customers: 'Customers'") && appJs.includes('customers: drawCustomers') && appJs.includes('id="nsCust"') && appJs.includes('id="esCust"'));
    // In-place add-site from inside the customer profile: the exact
    // call the in-place form makes (customerId fixed to this customer).
    r = await req('/api/manager/sites', { method: 'POST', cookie, body: { name: '1164 W Tennyson Rd', address: '1164 W Tennyson Rd, Hayward', lat: 37.65, lng: -122.1, radiusFt: 500, tagId: '', customerId: cust.id } });
    const siteC = r.data.site;
    check('site created from the customer profile lands under the customer (active)', r.status === 200 && siteC.customerId === cust.id && siteC.customerName === 'Eclipse Property Management' && siteC.active === true, JSON.stringify(siteC));
    r = await req(`/api/manager/customers/${cust.id}/detail`, { cookie });
    check('customer detail then lists the new site (3 sites, incl. per-site rows)', r.data.sites.length === 3 && r.data.sites.some((s) => s.id === siteC.id) && (r.data.siteDetails || []).some((x) => x.site.id === siteC.id), JSON.stringify(r.data.sites.map((s) => s.id)));
    r = await req('/api/manager/customers', { cookie });
    const custRow3 = r.data.customers.find((c) => c.id === cust.id);
    check('customer rollup siteCount grows to 3', !!custRow3 && custRow3.siteCount === 3, JSON.stringify(custRow3));
    check('app.js customer detail has the IN-PLACE add-site form (all Setup fields + location helper + save)',
      appJs.includes('id="custSiteForm"') && appJs.includes('id="csName"') && appJs.includes('id="csAddr"') && appJs.includes('id="csLat"') && appJs.includes('id="csLng"') && appJs.includes('id="csHere"') && appJs.includes('id="csRad"') && appJs.includes('id="csTag"') && appJs.includes('id="csAdd"') && appJs.includes('id="csErr"'));
    check('app.js in-place form locks the customer (label, fixed customerId, no dropdown)',
      appJs.includes('(locked — this site is added under this customer)') && appJs.includes('customerId: id') && !appJs.includes('id="csCust"'));
    check('app.js add-site no longer navigates away to Setup', !appJs.includes('setupPreselectCustomer = id'));

    console.log('\n— Customers: office address, AP email, single-site type —');
    r = await req('/api/manager/customers', { method: 'POST', cookie, body: { name: 'Zum Services', officeAddress: '4919 Tidewater Ave, Oakland', apEmail: 'ap@zum.example', siteType: 'multi' } });
    const custM = r.data.customer;
    check('multi customer created with office address + AP email + type, no sites', r.status === 200 && custM.officeAddress === '4919 Tidewater Ave, Oakland' && custM.apEmail === 'ap@zum.example' && custM.siteType === 'multi' && custM.siteCount === 0, JSON.stringify(custM));
    r = await req('/api/manager/customers', { method: 'POST', cookie, body: { name: 'Bad AP', apEmail: 'not-an-email' } });
    check('customer with a malformed AP email rejected', r.status === 400);
    r = await req(`/api/manager/customers/${custM.id}`, { method: 'PUT', cookie, body: { apEmail: 'still-not-an-email' } });
    check('customer edit with a malformed AP email rejected', r.status === 400);
    r = await req(`/api/manager/customers/${custM.id}`, { method: 'PUT', cookie, body: { siteType: 'bogus' } });
    check('customer edit with an unknown type rejected', r.status === 400);
    r = await req(`/api/manager/customers/${custM.id}`, { method: 'PUT', cookie, body: { officeAddress: '4919 Tidewater Ave, Oakland, CA', apEmail: 'payables@zum.example' } });
    check('office address + AP email editable', r.status === 200 && r.data.customer.officeAddress === '4919 Tidewater Ave, Oakland, CA' && r.data.customer.apEmail === 'payables@zum.example', JSON.stringify(r.data.customer));
    // Single-site customer: born with its one site.
    r = await req('/api/manager/customers', { method: 'POST', cookie, body: { name: 'Solo Dental', officeAddress: '1200 Fruitvale Ave, Oakland', apEmail: 'billing@solo.example', siteType: 'single' } });
    const custS = r.data.customer;
    check('single-site customer created (type recorded, rollup counts its auto site)', r.status === 200 && custS.siteType === 'single' && custS.siteCount === 1 && custS.officeAddress === '1200 Fruitvale Ave, Oakland' && custS.apEmail === 'billing@solo.example', JSON.stringify(custS));
    r = await req(`/api/manager/customers/${custS.id}/detail`, { cookie });
    const autoSite = r.data.sites[0];
    check('auto site: name/address/customer carried over, 500 ft fence, no tag, active, location NULL',
      r.data.sites.length === 1 && autoSite.name === 'Solo Dental' && autoSite.address === '1200 Fruitvale Ave, Oakland' && autoSite.customerId === custS.id && autoSite.radiusFt === 500 && autoSite.tagId === '' && autoSite.active === true && autoSite.lat === null && autoSite.lng === null, JSON.stringify(autoSite));
    r = await req('/api/manager/customers', { method: 'POST', cookie, body: { name: 'No Addr LLC', siteType: 'single' } });
    const custN = r.data.customer;
    r = await req(`/api/manager/customers/${custN.id}/detail`, { cookie });
    check('single-site auto site address falls back to empty when no office address', r.data.sites.length === 1 && r.data.sites[0].address === '' && r.data.sites[0].lat === null, JSON.stringify(r.data.sites));
    // Switch multi→single with ZERO sites auto-creates from customer info.
    r = await req(`/api/manager/customers/${custM.id}`, { method: 'PUT', cookie, body: { siteType: 'single' } });
    check('switch multi→single with zero sites recorded + auto site counted', r.status === 200 && r.data.customer.siteType === 'single' && r.data.customer.siteCount === 1, JSON.stringify(r.data.customer));
    r = await req(`/api/manager/customers/${custM.id}/detail`, { cookie });
    check('auto site from the switch uses the customer name + office address, location NULL', r.data.sites.length === 1 && r.data.sites[0].name === 'Zum Services' && r.data.sites[0].address === '4919 Tidewater Ave, Oakland, CA' && r.data.sites[0].lat === null && r.data.sites[0].lng === null, JSON.stringify(r.data.sites));
    // Switch single→multi keeps the site untouched.
    r = await req(`/api/manager/customers/${custM.id}`, { method: 'PUT', cookie, body: { siteType: 'multi' } });
    check('switch single→multi keeps the existing site', r.status === 200 && r.data.customer.siteType === 'multi' && r.data.customer.siteCount === 1, JSON.stringify(r.data.customer));
    // Switch multi→single WITH sites creates nothing and deletes nothing.
    r = await req('/api/manager/sites', { method: 'POST', cookie, body: { name: 'Zum Annex', address: '1 Annex Way', lat: 37.81, lng: -122.26, radiusFt: 500, customerId: custM.id } });
    check('second site added while multi', r.status === 200 && r.data.site.customerId === custM.id);
    r = await req(`/api/manager/customers/${custM.id}`, { method: 'PUT', cookie, body: { siteType: 'single' } });
    check('switch multi→single WITH sites creates nothing and deletes nothing', r.status === 200 && r.data.customer.siteType === 'single' && r.data.customer.siteCount === 2, JSON.stringify(r.data.customer));
    // Punch guard: the null-location auto site refuses punches cleanly.
    r = await req('/api/manager/employees', { method: 'POST', cookie, body: { name: 'Solo Worker' } });
    const soloEmp = r.data.employee;
    r = await req(`/api/manager/employees/${soloEmp.id}/link`, { cookie });
    const soloToken = new URL(r.data.link).searchParams.get('me');
    r = await req('/api/bind', { method: 'POST', body: { token: soloToken } });
    const soloDevice = r.data.deviceToken;
    check('solo worker device bound', r.status === 200 && !!soloDevice);
    r = await req('/api/punch', { method: 'POST', device: soloDevice, body: { type: 'in', siteId: autoSite.id, ...INSIDE, photo: JPEG } });
    check('punch at a location-not-set site fails cleanly (no 0,0 distance)', r.status === 400 && /location isn't set up/i.test(r.data.error), JSON.stringify(r.data));
    r = await req(`/api/manager/sites/${autoSite.id}`, { method: 'PUT', cookie, body: { lat: INSIDE.lat, lng: INSIDE.lng } });
    check('manager can set the auto site location afterwards', r.status === 200 && r.data.site.lat === INSIDE.lat && r.data.site.lng === INSIDE.lng, JSON.stringify(r.data.site));
    r = await req('/api/punch', { method: 'POST', device: soloDevice, body: { type: 'in', siteId: autoSite.id, ...INSIDE, photo: JPEG } });
    check('clock-in works once the location is set (other punches unaffected)', r.status === 200 && r.data.punch.withinFence === true, JSON.stringify(r.data));
    r = await req('/api/punch', { method: 'POST', device: soloDevice, body: { type: 'out', siteId: autoSite.id, ...INSIDE, photo: JPEG } });
    check('clock-out works at the fixed site', r.status === 200);
    // Privacy: customer office address + AP email are manager-only. (A
    // single-site customer's office address also lives on its auto site
    // AS the site's own address — that is the site's field, by design.
    // The probe customer below has no sites, so neither string may
    // appear in any employee payload.)
    r = await req('/api/manager/customers', { method: 'POST', cookie, body: { name: 'Privacy Probe', officeAddress: '999 Hidden HQ Blvd', apEmail: 'hidden@probe.example', siteType: 'multi' } });
    check('privacy probe customer created (multi, no sites)', r.status === 200 && r.data.customer.siteCount === 0);
    r = await req('/api/sites', { device: soloDevice });
    const empText2 = JSON.stringify(r.data);
    check('employee payloads contain NO customer office address or AP email', !empText2.includes('999 Hidden HQ Blvd') && !empText2.includes('hidden@probe.example') && !empText2.includes('payables@zum.example') && !empText2.includes('billing@solo.example') && !empText2.includes('apEmail') && !empText2.includes('officeAddress'), empText2.slice(0, 300));
    check('app.js customer forms carry office address + AP email + the type selector',
      appJs.includes('id="cuOffice"') && appJs.includes('id="cuApEmail"') && appJs.includes('id="ceOffice"') && appJs.includes('id="ceApEmail"') && appJs.includes('name="cuType"') && appJs.includes('name="ceType"') && appJs.includes('Multi-site customer') && appJs.includes('Single-site customer'));
    check('app.js shows the Location not set badge + the single-site only-site note',
      appJs.includes('Location not set') && appJs.includes('Single-site customer — this is their only site'));
    // Migration: a legacy customer record without the new fields.
    const migCustDir = fs.mkdtempSync(path.join(os.tmpdir(), 'clockin-migcust-'));
    fs.writeFileSync(path.join(migCustDir, 'db.json'), JSON.stringify({
      nextId: 50, seq: 0, managerPasswordHash: null, employees: [],
      customers: [{ id: 3, name: 'Old Customer', contactName: 'Pat', phone: '555', email: 'old@example.com', notes: '', active: true, createdAt: 1 }],
      sites: [], punches: [], shifts: [],
    }));
    const migCustOut = execFileSync('node', ['-e',
      `const { Store } = require(${JSON.stringify(path.join(__dirname, '..', 'lib', 'store.js'))}); const st = new Store(${JSON.stringify(migCustDir)}); const c = st.db.customers[0]; console.log(JSON.stringify({ officeAddress: c.officeAddress, apEmail: c.apEmail, siteType: c.siteType }));`,
    ], { encoding: 'utf8' });
    const migCust = JSON.parse(migCustOut.trim().split('\n').pop());
    check('legacy customer migrates: officeAddress/apEmail default to empty, siteType to multi', migCust.officeAddress === '' && migCust.apEmail === '' && migCust.siteType === 'multi', migCustOut);

    console.log('\n— Migration: legacy DB without customers —');
    const migDir = fs.mkdtempSync(path.join(os.tmpdir(), 'clockin-mig-'));
    fs.writeFileSync(path.join(migDir, 'db.json'), JSON.stringify({
      nextId: 50, seq: 3, managerPasswordHash: null, employees: [],
      sites: [{ id: 7, name: 'Legacy Site', address: '1 Old Way', lat: 37.1, lng: -122.1, radiusFt: 300, tagId: 'LEGACY', active: true }],
      punches: [], shifts: [],
    }));
    const migOut = execFileSync('node', ['-e',
      `const { Store } = require(${JSON.stringify(path.join(__dirname, '..', 'lib', 'store.js'))}); const st = new Store(${JSON.stringify(migDir)}); const s = st.db.sites[0]; console.log(JSON.stringify({ customers: st.db.customers, customerId: 'customerId' in s ? s.customerId : 'missing' }));`,
    ], { encoding: 'utf8' });
    const mig = JSON.parse(migOut.trim().split('\n').pop());
    check('legacy DB loads: customers defaults to [] and site customerId normalizes to null', Array.isArray(mig.customers) && mig.customers.length === 0 && mig.customerId === null, migOut);

    console.log('\n— Manager password: change + env recovery —');
    r = await req('/api/manager/change-password', { method: 'POST', body: { currentPassword: 'test-pass-123', newPassword: 'whatever-123' } });
    check('change-password requires a manager session', r.status === 401);
    r = await req('/api/manager/login', { method: 'POST', body: { password: 'test-pass-123' } });
    const cookie2 = (r.headers.get('set-cookie') || '').split(';')[0];
    check('second manager session opened (for invalidation check)', r.status === 200 && cookie2.startsWith('mgr=') && cookie2 !== cookie);
    r = await req('/api/manager/change-password', { method: 'POST', cookie, body: { currentPassword: 'not-the-password', newPassword: 'new-pass-456' } });
    check('wrong current password rejected (401)', r.status === 401);
    r = await req('/api/manager/change-password', { method: 'POST', cookie, body: { currentPassword: 'test-pass-123', newPassword: 'short' } });
    check('new password under 8 characters rejected', r.status === 400);
    r = await req('/api/manager/change-password', { method: 'POST', cookie, body: { currentPassword: 'test-pass-123', newPassword: 'new-pass-456' } });
    check('password changed (current = env-seeded password)', r.status === 200 && r.data.ok === true, JSON.stringify(r.data));
    r = await req('/api/manager/board', { cookie: cookie2 });
    check('OTHER manager sessions are invalidated by the change', r.status === 401);
    r = await req('/api/manager/board', { cookie });
    check('the session that changed the password stays valid', r.status === 200);
    r = await req('/api/manager/login', { method: 'POST', body: { password: 'new-pass-456' } });
    const cookie3 = (r.headers.get('set-cookie') || '').split(';')[0];
    check('login with the NEW password works', r.status === 200 && cookie3.startsWith('mgr='));
    r = await req('/api/manager/change-password', { method: 'POST', cookie: cookie3, body: { currentPassword: 'new-pass-456', newPassword: 'third-pass-789' } });
    check('second change works (current = in-app password)', r.status === 200);
    r = await req('/api/manager/login', { method: 'POST', body: { password: 'new-pass-456' } });
    check('the previous in-app password stops working', r.status === 401);
    r = await req('/api/manager/login', { method: 'POST', body: { password: 'third-pass-789' } });
    check('login with the newest password works', r.status === 200);
    r = await req('/api/manager/login', { method: 'POST', body: { password: 'test-pass-123' } });
    check('ENV recovery login still works (MANAGER_PASSWORD is a standing credential)', r.status === 200, 'got ' + r.status);
    r = await req('/api/manager/login', { method: 'POST', body: { password: 'third-pass-789' } });
    const cookie4 = (r.headers.get('set-cookie') || '').split(';')[0];
    r = await req('/api/manager/history?entityType=manager', { cookie: cookie4 });
    const pwEntries = r.data.history.filter((h) => h.action === 'password_changed');
    check('password changes are history-logged', pwEntries.length === 2, 'got ' + pwEntries.length);
    check('history entries contain NO password material', !JSON.stringify(pwEntries).includes('new-pass-456') && !JSON.stringify(pwEntries).includes('third-pass-789') && !JSON.stringify(pwEntries).includes('test-pass-123'));
    check('app.js has the Setup Manager password card + recovery hint', appJs.includes('change-password') && appJs.includes('MANAGER_PASSWORD value in Render always works'));

    console.log('\n— Punch corrections toolkit (edit / close shift / delete shift / audit) —');
    const mc = cookie4; // a currently-valid manager session (post password-change section)
    const CT = (d, s) => Date.parse(`2026-11-${d}T${s}-08:00`); // PST
    r = await req('/api/manager/sites', { method: 'POST', cookie: mc, body: { name: 'Second Site', lat: 37.9, lng: -122.1, radiusFt: 400 } });
    const site2 = r.data.site;
    check('second site created for site-edit test', r.status === 200 && site2.id > 0);
    r = await req('/api/manager/employees', { method: 'POST', cookie: mc, body: { name: 'Correction Worker' } });
    const corr = r.data.employee;
    const corrIds = {};
    for (const [type, t] of [['in', '08:00:00'], ['lunch_start', '12:00:00'], ['lunch_end', '12:30:00'], ['out', '17:00:00']]) {
      r = await req('/api/manager/punches', { method: 'POST', cookie: mc, body: { employeeId: corr.id, siteId: oakwood.id, type, ts: CT('12', t), note: 'corr shift' } });
      if (r.status === 200) corrIds[type] = r.data.punch.id;
    }
    check('correction-test shift built from missed-punch entries (manager-flagged)', Object.keys(corrIds).length === 4 && r.data.punch.managerEntry === true);
    r = await req('/api/manager/payperiod?start=2026-11-01&end=2026-11-15', { cookie: mc });
    let corrRow = r.data.employees.find((e) => e.employeeId === corr.id);
    check('baseline pay: paid = 8.50', corrRow && corrRow.paidH === 8.5, JSON.stringify(corrRow));
    // Full edit: time + site on the clock-out punch.
    r = await req(`/api/manager/punches/${corrIds.out}`, { method: 'PUT', cookie: mc, body: { ts: CT('12', '18:00:00'), siteId: site2.id } });
    check('full edit (time + site) saved with correction flags', r.status === 200 && r.data.punch.ts === CT('12', '18:00:00') && r.data.punch.siteId === site2.id && r.data.punch.editedByManager === true && !!r.data.punch.editedAt, JSON.stringify(r.data));
    r = await req('/api/manager/payperiod?start=2026-11-01&end=2026-11-15', { cookie: mc });
    corrRow = r.data.employees.find((e) => e.employeeId === corr.id);
    check('edited time flows into pay period: paid = 9.50', corrRow && corrRow.paidH === 9.5, JSON.stringify(corrRow));
    // Type edits: lunch pair becomes a break pair.
    r = await req(`/api/manager/punches/${corrIds.lunch_start}`, { method: 'PUT', cookie: mc, body: { type: 'break_start' } });
    const typeEdit1 = r.status === 200 && r.data.punch.type === 'break_start';
    r = await req(`/api/manager/punches/${corrIds.lunch_end}`, { method: 'PUT', cookie: mc, body: { type: 'break_end' } });
    check('type edits saved (lunch pair → break pair)', typeEdit1 && r.status === 200 && r.data.punch.type === 'break_end');
    r = await req('/api/manager/payperiod?start=2026-11-01&end=2026-11-15', { cookie: mc });
    corrRow = r.data.employees.find((e) => e.employeeId === corr.id);
    check('type edits flow into pay: lunch 0, break 0.50, paid 10.00', corrRow && corrRow.lunchH === 0 && corrRow.breakH === 0.5 && corrRow.paidH === 10, JSON.stringify(corrRow));
    // Validation battery.
    r = await req(`/api/manager/punches/${corrIds.out}`, { method: 'PUT', cookie: mc, body: { type: 'bogus' } });
    check('edit with bad type rejected (400)', r.status === 400);
    r = await req(`/api/manager/punches/${corrIds.out}`, { method: 'PUT', cookie: mc, body: { ts: 'not-a-time' } });
    check('edit with unparseable time rejected (400)', r.status === 400);
    r = await req(`/api/manager/punches/${corrIds.out}`, { method: 'PUT', cookie: mc, body: { siteId: 99999 } });
    check('edit with unknown site rejected (400)', r.status === 400);
    r = await req(`/api/manager/punches/${corrIds.out}`, { method: 'PUT', cookie: mc, body: { employeeId: 99999 } });
    check('edit with unknown employee rejected (400)', r.status === 400);
    r = await req('/api/manager/punches/999999', { method: 'PUT', cookie: mc, body: { ts: CT('12', '18:00:00') } });
    check('edit of missing punch is 404', r.status === 404);
    r = await req('/api/manager/punches', { method: 'POST', cookie: mc, body: { employeeId: 99999, siteId: oakwood.id, type: 'in', ts: CT('12', '08:00:00') } });
    check('missed punch with unknown employee rejected (400)', r.status === 400);
    r = await req('/api/manager/punches', { method: 'POST', cookie: mc, body: { employeeId: corr.id, siteId: 99999, type: 'in', ts: CT('12', '08:00:00') } });
    check('missed punch with unknown site rejected (400)', r.status === 400);
    r = await req('/api/manager/punches', { method: 'POST', cookie: mc, body: { employeeId: corr.id, siteId: oakwood.id, type: 'in' } });
    check('missed punch without a time rejected (400)', r.status === 400);
    // History: the edit is logged field-by-field.
    r = await req('/api/manager/history?entityType=punch', { cookie: mc });
    const editEntry = r.data.history.find((h) => h.action === 'punch_edited' && h.entityId === corrIds.out);
    check('punch edit history-logged with field-level from→to', !!editEntry && editEntry.changes.ts.from === CT('12', '17:00:00') && editEntry.changes.ts.to === CT('12', '18:00:00') && editEntry.changes.siteId.to === site2.id, JSON.stringify(editEntry));
    check('missed-punch adds are history-logged with snapshots', r.data.history.filter((h) => h.action === 'punch_added' && h.snapshot && h.snapshot.employeeId === corr.id).length >= 4);
    // Day detail (Pay Period drill-down).
    r = await req(`/api/manager/day-detail?employeeId=${corr.id}&date=2026-11-12`, { cookie: mc });
    check('day-detail returns the Nov 12 shift as one group of 4 punches', r.status === 200 && r.data.shifts.length === 1 && r.data.shifts[0].punches.length === 4 && r.data.shifts[0].key === corrIds.in, JSON.stringify(r.data).slice(0, 200));
    check('day-detail punches carry the Manager correction flag', r.status === 200 && r.data.shifts[0].punches.find((x) => x.id === corrIds.out).editedByManager === true);
    // Close an open shift while the employee is ON LUNCH.
    r = await req('/api/manager/employees', { method: 'POST', cookie: mc, body: { name: 'Lunch Closer' } });
    const lc = r.data.employee;
    await req('/api/manager/punches', { method: 'POST', cookie: mc, body: { employeeId: lc.id, siteId: oakwood.id, type: 'in', ts: CT('13', '08:00:00') } });
    r = await req('/api/manager/punches', { method: 'POST', cookie: mc, body: { employeeId: lc.id, siteId: oakwood.id, type: 'lunch_start', ts: CT('13', '12:00:00') } });
    const lcLunchStart = r.data.punch.id;
    r = await req('/api/manager/board', { cookie: mc });
    check('lunch-closer shows on site as on_lunch', r.data.onSite.some((o) => o.employee.id === lc.id && o.status === 'on_lunch'));
    r = await req('/api/manager/clock-out', { method: 'POST', cookie: mc, body: { employeeId: lc.id, ts: CT('13', '17:00:00') } });
    check('close shift while on lunch succeeds (manager correction, no photo)', r.status === 200 && r.data.punch.type === 'out' && r.data.punch.managerEntry === true && !r.data.punch.photoUrl, JSON.stringify(r.data));
    r = await req('/api/manager/payperiod?start=2026-11-01&end=2026-11-15', { cookie: mc });
    const lcRow = r.data.employees.find((e) => e.employeeId === lc.id);
    check('open lunch ends at the out punch: gross 9, lunch 5, paid 4', lcRow && lcRow.grossH === 9 && lcRow.lunchH === 5 && lcRow.paidH === 4, JSON.stringify(lcRow));
    r = await req('/api/manager/history?entityType=punch', { cookie: mc });
    check('shift close is history-logged (shift_closed + snapshot)', r.data.history.some((h) => h.action === 'shift_closed' && h.snapshot && h.snapshot.employeeId === lc.id && h.snapshot.type === 'out'));
    // Delete a single punch → pay updates; history keeps a full snapshot.
    r = await req(`/api/manager/punches/${lcLunchStart}`, { method: 'DELETE', cookie: mc });
    check('delete single punch succeeds', r.status === 200);
    r = await req('/api/manager/payperiod?start=2026-11-01&end=2026-11-15', { cookie: mc });
    const lcRow2 = r.data.employees.find((e) => e.employeeId === lc.id);
    check('after deleting lunch_start: lunch 0, paid 9', lcRow2 && lcRow2.lunchH === 0 && lcRow2.paidH === 9, JSON.stringify(lcRow2));
    r = await req('/api/manager/history?entityType=punch', { cookie: mc });
    const delEntry = r.data.history.find((h) => h.action === 'punch_deleted' && h.entityId === lcLunchStart);
    check('punch delete history-logged with full snapshot', !!delEntry && delEntry.snapshot.type === 'lunch_start' && delEntry.snapshot.employeeId === lc.id, JSON.stringify(delEntry));
    r = await req(`/api/manager/punches/${lcLunchStart}`, { method: 'DELETE', cookie: mc });
    check('deleting a missing punch is 404', r.status === 404);
    // Seq invariant under corrections: move a clock-in AFTER the break_start; status must still follow recorded order.
    r = await req('/api/manager/employees', { method: 'POST', cookie: mc, body: { name: 'Seq Worker' } });
    const seqEmp = r.data.employee;
    r = await req(`/api/manager/employees/${seqEmp.id}/link`, { cookie: mc });
    r = await req('/api/bind', { method: 'POST', body: { token: new URL(r.data.link).searchParams.get('me') } });
    const seqDevice = r.data.deviceToken;
    const spunch = (body) => req('/api/punch', { method: 'POST', device: seqDevice, body });
    await req('/api/tag-tap', { method: 'POST', device: seqDevice, body: { tag: oakwood.tagId } });
    r = await spunch({ type: 'in', siteId: oakwood.id, ...INSIDE, photo: JPEG });
    const seqInId = r.data.punch.id;
    r = await spunch({ type: 'break_start', siteId: oakwood.id, ...INSIDE, photo: JPEG });
    const seqBreakStartTs = r.data.punch.ts;
    r = await req(`/api/manager/punches/${seqInId}`, { method: 'PUT', cookie: mc, body: { ts: seqBreakStartTs + 3600000 } });
    check('manager moved Seq Worker clock-in past the break_start', r.status === 200);
    r = await req('/api/me', { device: seqDevice });
    check('status still on_break (recorded order, not timestamp order)', r.data.status === 'on_break', JSON.stringify(r.data));
    r = await spunch({ type: 'break_end', siteId: oakwood.id, ...INSIDE, photo: JPEG });
    check('break_end succeeds after the time correction', r.status === 200, JSON.stringify(r.data));
    r = await req('/api/manager/clock-out', { method: 'POST', cookie: mc, body: { employeeId: seqEmp.id, ts: Date.now() + 7200000 } });
    check('seq-test shift closes cleanly', r.status === 200);
    // Delete the WHOLE shift from the day view.
    r = await req('/api/manager/punches/shift/999999', { method: 'DELETE', cookie: mc });
    check('deleting a missing shift is 404', r.status === 404);
    r = await req(`/api/manager/punches/shift/${corrIds.in}`, { method: 'DELETE', cookie: mc });
    check('delete whole shift removes all 4 punches', r.status === 200 && r.data.deleted === 4, JSON.stringify(r.data));
    r = await req(`/api/manager/day-detail?employeeId=${corr.id}&date=2026-11-12`, { cookie: mc });
    check('day-detail is empty after the shift delete', r.status === 200 && r.data.shifts.length === 0);
    r = await req('/api/manager/payperiod?start=2026-11-01&end=2026-11-15', { cookie: mc });
    check('pay period no longer lists Correction Worker', !r.data.employees.find((e) => e.employeeId === corr.id));
    r = await req('/api/manager/history?entityType=punch', { cookie: mc });
    const shiftDelEntry = r.data.history.find((h) => h.action === 'shift_deleted' && h.entityId === corrIds.in);
    check('whole-shift delete history-logged with all punch snapshots', !!shiftDelEntry && shiftDelEntry.snapshot.punches.length === 4, JSON.stringify(shiftDelEntry).slice(0, 200));
    // Employees can do NONE of this.
    r = await req(`/api/manager/punches/${corrIds.out}`, { method: 'PUT', device: techDevice, body: { ts: CT('12', '19:00:00') } });
    check('employee device cannot edit a punch (401)', r.status === 401);
    r = await req(`/api/manager/punches/${corrIds.out}`, { method: 'DELETE', device: techDevice });
    check('employee device cannot delete a punch (401)', r.status === 401);
    r = await req(`/api/manager/punches/shift/${corrIds.in}`, { method: 'DELETE', device: techDevice });
    check('employee device cannot delete a shift (401)', r.status === 401);
    r = await req('/api/manager/punches', { method: 'POST', device: techDevice, body: { employeeId: corr.id, siteId: oakwood.id, type: 'in', ts: CT('12', '08:00:00') } });
    check('employee device cannot add a missed punch (401)', r.status === 401);
    r = await req('/api/manager/clock-out', { method: 'POST', device: techDevice, body: { employeeId: corr.id } });
    check('employee device cannot close a shift (401)', r.status === 401);
    r = await req(`/api/manager/day-detail?employeeId=${corr.id}&date=2026-11-12`, { device: techDevice });
    check('employee device cannot read day-detail (401)', r.status === 401);
    r = await req(`/api/manager/day-detail?employeeId=${corr.id}&date=2026-11-12`);
    check('day-detail requires manager login (401)', r.status === 401);
    // Frontend wiring.
    check('app.js has the Close shift inline form (Board, On site now)', appJs.includes('Close shift') && appJs.includes('coWhen') && appJs.includes('/api/manager/clock-out'));
    check('app.js has the Pay Period day drill-down + delete whole shift', appJs.includes('data-ppday') && appJs.includes('/api/manager/day-detail') && appJs.includes('Delete whole shift') && appJs.includes('/api/manager/punches/shift/'));
    check('app.js marks corrected punches with a Manager correction label', appJs.includes('Manager correction') && appJs.includes('editedByManager'));

    console.log('\n— California overtime split (LC §510) —');
    // All scenarios use January/February 2027 (PST, -08:00, no DST
    // transitions) and fresh employees. Sunday-start weeks:
    // A: Jan 3–9 · B: Jan 10–16 · C: Jan 17–23 · D: Jan 24–30.
    const OT = (date, h, m = 0) => Date.parse(`${date}T${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:00-08:00`);
    const mkOtEmp = async (name) => (await req('/api/manager/employees', { method: 'POST', cookie: mc, body: { name } })).data.employee;
    const addDay = async (empId, date, hours) => {
      const inTs = OT(date, 8);
      let r1 = await req('/api/manager/punches', { method: 'POST', cookie: mc, body: { employeeId: empId, siteId: oakwood.id, type: 'in', ts: inTs } });
      let r2 = await req('/api/manager/punches', { method: 'POST', cookie: mc, body: { employeeId: empId, siteId: oakwood.id, type: 'out', ts: inTs + hours * 3600000 } });
      if (r1.status !== 200 || r2.status !== 200) throw new Error('addDay failed ' + JSON.stringify([r1.data, r2.data]));
    };
    const ppRow = async (empId, start, end) => {
      const rr = await req(`/api/manager/payperiod?start=${start}&end=${end}`, { cookie: mc });
      return { report: rr.data, row: rr.data.employees.find((e) => e.employeeId === empId) };
    };
    const dSplit = (row, date) => row.days.find((d) => d.date === date);
    const splitIs = (s, reg, ot, dt) => !!s && s.regularH === reg && s.overtimeH === ot && s.doubleTimeH === dt;
    const totalsAre = (row, paid, reg, ot, dt) => !!row && row.paidH === paid && row.regularH === reg && row.overtimeH === ot && row.doubleTimeH === dt;
    const invariantOk = (row) => !!row && row.days.every((d) => Math.abs(d.regularH + d.overtimeH + d.doubleTimeH - d.paidH) < 0.001)
      && Math.abs(row.regularH + row.overtimeH + row.doubleTimeH - row.paidH) < 0.001
      && row.weeks.every((w) => Math.abs(w.regularH + w.overtimeH + w.doubleTimeH - w.paidH) < 0.001);

    // Settings: default Sunday, manager-only, validated.
    r = await req('/api/manager/settings', { cookie: mc });
    check('workweek start defaults to Sunday (0)', r.status === 200 && r.data.workweekStart === 0, JSON.stringify(r.data));
    r = await req('/api/manager/settings');
    check('settings require manager login (401)', r.status === 401);
    r = await req('/api/manager/settings', { method: 'PUT', cookie: mc, body: { workweekStart: 7 } });
    check('workweek start 7 rejected (400)', r.status === 400);
    r = await req('/api/manager/settings', { method: 'PUT', device: techDevice, body: { workweekStart: 1 } });
    check('employee device cannot change settings (401)', r.status === 401);

    // Daily splits: 10h day -> 8/2/0; 13h day -> 8/4/1.
    const otDaily = await mkOtEmp('OT Daily');
    await addDay(otDaily.id, '2027-01-04', 10);
    await addDay(otDaily.id, '2027-01-05', 13);
    let out = await ppRow(otDaily.id, '2027-01-01', '2027-01-15');
    check('10h day splits 8 reg / 2 OT / 0 DT', splitIs(dSplit(out.row, '2027-01-04'), 8, 2, 0), JSON.stringify(out.row && out.row.days));
    check('13h day splits 8 reg / 4 OT / 1 DT', splitIs(dSplit(out.row, '2027-01-05'), 8, 4, 1), JSON.stringify(out.row && out.row.days));
    check('daily-scenario totals 23 paid = 16 reg / 6 OT / 1 DT', totalsAre(out.row, 23, 16, 6, 1), JSON.stringify(out.row));
    check('invariant reg+OT+DT = paid (daily scenario)', invariantOk(out.row));

    // Five 9h days: daily OT only, no weekly OT (regular sum is exactly 40).
    const otWD = await mkOtEmp('OT Week Daily');
    for (const d of ['2027-01-04', '2027-01-05', '2027-01-06', '2027-01-07', '2027-01-08']) await addDay(otWD.id, d, 9);
    out = await ppRow(otWD.id, '2027-01-01', '2027-01-15');
    check('five 9h days: 40 reg / 5 OT / 0 DT (no pyramiding)', totalsAre(out.row, 45, 40, 5, 0), JSON.stringify(out.row));
    check('invariant holds (five 9h days)', invariantOk(out.row));

    // Five 8h days + Saturday 4h: pure weekly OT.
    const otWk = await mkOtEmp('OT Weekly');
    for (const d of ['2027-01-04', '2027-01-05', '2027-01-06', '2027-01-07', '2027-01-08']) await addDay(otWk.id, d, 8);
    await addDay(otWk.id, '2027-01-09', 4);
    out = await ppRow(otWk.id, '2027-01-01', '2027-01-15');
    check('five 8h + Sat 4h: 40 reg / 4 OT', totalsAre(out.row, 44, 40, 4, 0), JSON.stringify(out.row));
    check('Saturday itself reclassifies to 0 reg / 4 OT', splitIs(dSplit(out.row, '2027-01-09'), 0, 4, 0), JSON.stringify(out.row && out.row.days));

    // Four 10h days = 40 paid, all OT is daily; weekly OT 0.
    const ot410 = await mkOtEmp('OT Four Tens');
    for (const d of ['2027-01-04', '2027-01-05', '2027-01-06', '2027-01-07']) await addDay(ot410.id, d, 10);
    out = await ppRow(ot410.id, '2027-01-01', '2027-01-15');
    check('four 10h days: 32 reg / 8 OT / 0 DT', totalsAre(out.row, 40, 32, 8, 0), JSON.stringify(out.row));

    // Seventh day, 6h: all 7 days of week B worked.
    const ot7a = await mkOtEmp('OT Seventh Six');
    for (const d of ['2027-01-10', '2027-01-11', '2027-01-12', '2027-01-13', '2027-01-14', '2027-01-15', '2027-01-16']) await addDay(ot7a.id, d, 6);
    out = await ppRow(ot7a.id, '2027-01-01', '2027-01-15');
    check('7th day (Jan 16 is in the next period; period row shows days 1–6 regular)', !!out.row && out.row.regularH === 36, JSON.stringify(out.row));
    out = await ppRow(ot7a.id, '2027-01-16', '2027-01-31');
    check('7th day 6h splits 0 reg / 6 OT / 0 DT', splitIs(dSplit(out.row, '2027-01-16'), 0, 6, 0), JSON.stringify(out.row && out.row.days));
    const ot7aFull1 = await ppRow(ot7a.id, '2027-01-01', '2027-01-15');
    const ot7aFull2 = out;
    check('seven 6h days total 36 reg / 6 OT / 0 DT across the two periods',
      ot7aFull1.row.regularH + ot7aFull2.row.regularH === 36 && ot7aFull1.row.overtimeH + ot7aFull2.row.overtimeH === 6 && ot7aFull2.row.doubleTimeH === 0);

    // Seventh day, 10h: 8 OT / 2 DT (week C).
    const ot7b = await mkOtEmp('OT Seventh Ten');
    for (const d of ['2027-01-17', '2027-01-18', '2027-01-19', '2027-01-20', '2027-01-21', '2027-01-22']) await addDay(ot7b.id, d, 6);
    await addDay(ot7b.id, '2027-01-23', 10);
    out = await ppRow(ot7b.id, '2027-01-16', '2027-01-31');
    check('7th day 10h splits 0 reg / 8 OT / 2 DT', splitIs(dSplit(out.row, '2027-01-23'), 0, 8, 2), JSON.stringify(out.row && out.row.days));
    check('seven-day week totals 36 reg / 8 OT / 2 DT', totalsAre(out.row, 46, 36, 8, 2), JSON.stringify(out.row));
    check('invariant holds (7th day 10h)', invariantOk(out.row));

    // Seventh day, 14h: 8 OT / 6 DT (week D, light earlier days).
    const ot7c = await mkOtEmp('OT Seventh Fourteen');
    for (const d of ['2027-01-24', '2027-01-25', '2027-01-26', '2027-01-27', '2027-01-28', '2027-01-29']) await addDay(ot7c.id, d, 2);
    await addDay(ot7c.id, '2027-01-30', 14);
    out = await ppRow(ot7c.id, '2027-01-16', '2027-01-31');
    check('7th day 14h splits 0 reg / 8 OT / 6 DT', splitIs(dSplit(out.row, '2027-01-30'), 0, 8, 6), JSON.stringify(out.row && out.row.days));
    check('invariant holds (7th day 14h)', invariantOk(out.row));

    // Seven consecutive days SPANNING two workweeks (Thu Feb 4 – Wed
    // Feb 10): no 7th-day classification anywhere; plain daily splits.
    const otSpan = await mkOtEmp('OT Spanning');
    for (const d of ['2027-02-04', '2027-02-05', '2027-02-06', '2027-02-07', '2027-02-08', '2027-02-09', '2027-02-10']) await addDay(otSpan.id, d, 9);
    out = await ppRow(otSpan.id, '2027-02-01', '2027-02-15');
    check('spanning 7 days: 7th consecutive day (Feb 10) keeps normal daily split 8/1/0', splitIs(dSplit(out.row, '2027-02-10'), 8, 1, 0), JSON.stringify(out.row && out.row.days));
    check('spanning totals 56 reg / 7 OT / 0 DT', totalsAre(out.row, 63, 56, 7, 0), JSON.stringify(out.row));

    // Pay-period straddle: week B (Jan 10–16) starts before the Jan
    // 16–31 period. Pre-period regular accumulation 34 -> the in-period
    // Saturday (8h) splits 6 reg / 2 OT.
    const otStrad = await mkOtEmp('OT Straddle');
    for (const d of ['2027-01-11', '2027-01-12', '2027-01-13', '2027-01-14']) await addDay(otStrad.id, d, 8);
    await addDay(otStrad.id, '2027-01-15', 2);
    await addDay(otStrad.id, '2027-01-16', 8);
    out = await ppRow(otStrad.id, '2027-01-16', '2027-01-31');
    check('straddle: in-period day splits 6 reg / 2 OT (34 pre-period regular hours)', splitIs(dSplit(out.row, '2027-01-16'), 6, 2, 0), JSON.stringify(out.row && out.row.days));
    check('straddle: week row covers the whole workweek (Jan 10–16) with in-period totals only',
      !!out.row && out.row.weeks.length === 1 && out.row.weeks[0].weekStart === '2027-01-10' && out.row.weeks[0].weekEnd === '2027-01-16' && out.row.weeks[0].regularH === 6 && out.row.weeks[0].overtimeH === 2,
      JSON.stringify(out.row && out.row.weeks));
    // Same shape with 38 pre-period regular hours -> 2 reg / 6 OT.
    const otStrad2 = await mkOtEmp('OT Straddle 38');
    for (const d of ['2027-01-11', '2027-01-12', '2027-01-13', '2027-01-14']) await addDay(otStrad2.id, d, 8);
    await addDay(otStrad2.id, '2027-01-15', 6);
    await addDay(otStrad2.id, '2027-01-16', 8);
    out = await ppRow(otStrad2.id, '2027-01-16', '2027-01-31');
    check('straddle (38 pre-period regular): in-period day splits 2 reg / 6 OT', splitIs(dSplit(out.row, '2027-01-16'), 2, 6, 0), JSON.stringify(out.row && out.row.days));

    // Corrections interplay: lengthen OT Daily's Jan 4 shift 10h -> 13h.
    r = await req(`/api/manager/day-detail?employeeId=${otDaily.id}&date=2027-01-04`, { cookie: mc });
    const outPunch = r.data.shifts.flatMap((g) => g.punches).find((p) => p.type === 'out');
    r = await req(`/api/manager/punches/${outPunch.id}`, { method: 'PUT', cookie: mc, body: { ts: OT('2027-01-04', 21) } });
    check('correction (clock-out 18:00 -> 21:00) saved', r.status === 200);
    out = await ppRow(otDaily.id, '2027-01-01', '2027-01-15');
    check('after correction the day re-splits to 8 reg / 4 OT / 1 DT', splitIs(dSplit(out.row, '2027-01-04'), 8, 4, 1), JSON.stringify(out.row && out.row.days));

    // Workweek-start setting changes the grouping: Sat Jan 9 + Sun
    // Jan 10 + Mon–Fri Jan 11–15, all 8h days.
    const otSet = await mkOtEmp('OT Setting');
    for (const d of ['2027-01-09', '2027-01-10', '2027-01-11', '2027-01-12', '2027-01-13', '2027-01-14', '2027-01-15']) await addDay(otSet.id, d, 8);
    out = await ppRow(otSet.id, '2027-01-01', '2027-01-15');
    check('Sunday start (default): Sun-start week Jan 10–16 holds 6 days -> 48 reg / 8 OT', totalsAre(out.row, 56, 48, 8, 0) && out.report.weekStartDay === 0, JSON.stringify(out.row));
    r = await req('/api/manager/settings', { method: 'PUT', cookie: mc, body: { workweekStart: 1 } });
    check('workweek start can be set to Monday', r.status === 200 && r.data.workweekStart === 1);
    out = await ppRow(otSet.id, '2027-01-01', '2027-01-15');
    check('Monday start: same punches regroup -> 56 reg / 0 OT', totalsAre(out.row, 56, 56, 0, 0) && out.report.weekStartDay === 1, JSON.stringify(out.row));
    r = await req('/api/manager/settings', { method: 'PUT', cookie: mc, body: { workweekStart: 0 } });
    check('workweek start restored to Sunday', r.status === 200 && r.data.workweekStart === 0);
    out = await ppRow(otSet.id, '2027-01-01', '2027-01-15');
    check('restoring Sunday start restores the original split', totalsAre(out.row, 56, 48, 8, 0), JSON.stringify(out.row));

    // CSV carries the new columns and per-week summary rows.
    r = await req('/api/manager/payperiod?start=2027-01-01&end=2027-01-15&format=csv', { cookie: mc });
    check('CSV header has Regular/Overtime/Double-Time columns', typeof r.data === 'string' && r.data.includes('Regular Hours,Overtime Hours,Double-Time Hours'));
    check('CSV has per-week summary rows', typeof r.data === 'string' && r.data.includes(' WEEK 2027-01-03 to 2027-01-09'), String(r.data).slice(0, 200));

    // Employee-facing view: own current pay period with the split.
    const otSelf = await mkOtEmp('OT Self View');
    r = await req(`/api/manager/employees/${otSelf.id}/link`, { cookie: mc });
    r = await req('/api/bind', { method: 'POST', body: { token: new URL(r.data.link).searchParams.get('me') } });
    const selfDevice = r.data.deviceToken;
    const nowMs = Date.now();
    r = await req('/api/manager/punches', { method: 'POST', cookie: mc, body: { employeeId: otSelf.id, siteId: oakwood.id, type: 'in', ts: nowMs - 60000 } });
    r = await req('/api/manager/punches', { method: 'POST', cookie: mc, body: { employeeId: otSelf.id, siteId: oakwood.id, type: 'out', ts: nowMs - 60000 + 10 * 3600000 } });
    r = await req('/api/me/payperiod', { device: selfDevice });
    check('employee sees own pay period with split (10h today -> 8 reg / 2 OT)',
      r.status === 200 && !!r.data.me && r.data.me.employeeId === otSelf.id && r.data.me.days.length === 1 && splitIs(r.data.me.days[0], 8, 2, 0),
      JSON.stringify(r.data).slice(0, 300));
    r = await req('/api/me/payperiod');
    check('employee pay period requires a linked phone (401)', r.status === 401);

    // Frontend wiring for the OT UI.
    check('app.js shows the CA overtime note + week breakdown in Pay Period', appJs.includes('California overtime') && appJs.includes('weekStart') && appJs.includes('Week ${w.weekStart}'));
    check('app.js has the Setup workweek-start control', appJs.includes('Workweek starts on') && appJs.includes('/api/manager/settings'));
    check('app.js loads the employee pay-period split', appJs.includes('/api/me/payperiod') && appJs.includes('loadMyPayPeriod'));

    console.log('\n— Teams (GC vs Janitorial) + employee tabs —');
    // Migration: a legacy db.json whose employees have no team field
    // loads everyone as GC (nobody silently loses work-order access),
    // and the normalization is persisted.
    const { Store: TeamMigStore } = require(path.join(__dirname, '..', 'lib', 'store'));
    const teamMigDir = fs.mkdtempSync(path.join(os.tmpdir(), 'clockin-mig-'));
    fs.writeFileSync(path.join(teamMigDir, 'db.json'), JSON.stringify({
      nextId: 5, seq: 0, managerPasswordHash: null,
      employees: [{ id: 2, name: 'Legacy Worker', role: '', active: true, pinHash: null, linkToken: 'tok', deviceTokens: [] }],
      sites: [], punches: [], shifts: [],
    }));
    const teamTeamMigStore = new TeamMigStore(teamMigDir);
    check('migration: employee without a team loads as GC', teamTeamMigStore.db.employees[0].team === 'gc');
    check('migration: normalized team persisted to disk', JSON.parse(fs.readFileSync(path.join(teamMigDir, 'db.json'), 'utf8')).employees[0].team === 'gc');

    // Create + validation.
    r = await req('/api/manager/employees', { method: 'POST', cookie: mc, body: { name: 'GC Gina', pin: '4321', team: 'gc' } });
    const gcEmp = r.data.employee;
    check('employee created on the GC team', r.status === 200 && gcEmp.team === 'gc');
    r = await req('/api/manager/employees', { method: 'POST', cookie: mc, body: { name: 'Janitor Joe', pin: '4321', team: 'janitorial' } });
    const janEmp = r.data.employee;
    check('employee created on the Janitorial team', r.status === 200 && janEmp.team === 'janitorial');
    r = await req('/api/manager/employees', { method: 'POST', cookie: mc, body: { name: 'Bad Team', team: 'crew' } });
    check('invalid team on create rejected (400)', r.status === 400);
    r = await req('/api/manager/employees', { method: 'POST', cookie: mc, body: { name: 'Default Dana' } });
    check('employee created without a team defaults to GC', r.status === 200 && r.data.employee.team === 'gc');
    r = await req(`/api/manager/employees/${r.data.employee.id}`, { method: 'PUT', cookie: mc, body: { team: 'crew' } });
    check('invalid team on edit rejected (400)', r.status === 400);

    // Bind device tokens for both. Employee-facing payloads NEVER
    // carry the team name/value — only canWorkOrders (whether work
    // orders are available to this person).
    r = await req(`/api/manager/employees/${gcEmp.id}/link`, { cookie: mc });
    r = await req('/api/bind', { method: 'POST', body: { token: new URL(r.data.link).searchParams.get('me') } });
    const gcDevice = r.data.deviceToken;
    check('GC bind payload: canWorkOrders true, no team value', r.data.employee.canWorkOrders === true && !('team' in r.data.employee) && !JSON.stringify(r.data.employee).includes('janitorial'), JSON.stringify(r.data.employee));
    r = await req(`/api/manager/employees/${janEmp.id}/link`, { cookie: mc });
    r = await req('/api/bind', { method: 'POST', body: { token: new URL(r.data.link).searchParams.get('me') } });
    const janDevice = r.data.deviceToken;
    check('janitorial bind payload: canWorkOrders false, no team value', r.data.employee.canWorkOrders === false && !('team' in r.data.employee) && !JSON.stringify(r.data.employee).includes('janitorial'), JSON.stringify(r.data.employee));
    r = await req('/api/me', { device: janDevice });
    check('/api/me (janitorial): canWorkOrders false, no team value, no active job session surfaced', r.data.employee.canWorkOrders === false && !('team' in r.data.employee) && !JSON.stringify(r.data.employee).includes('janitorial') && r.data.activeJobSession === null, JSON.stringify(r.data.employee));
    r = await req('/api/me', { device: gcDevice });
    check('/api/me (GC): canWorkOrders true, no team value', r.data.employee.canWorkOrders === true && !('team' in r.data.employee) && !JSON.stringify(r.data.employee).includes('janitorial'), JSON.stringify(r.data.employee));

    // PIN sessions for both.
    r = await req('/api/employee/login', { method: 'POST', body: { name: janEmp.name, pin: '4321' } });
    const janCookie = (r.headers.get('set-cookie') || '').split(';')[0];
    check('janitorial PIN login works: canWorkOrders false, no team value', r.status === 200 && janCookie.startsWith('emp=') && r.data.employee.canWorkOrders === false && !('team' in r.data.employee), JSON.stringify(r.data.employee));
    r = await req('/api/employee/session', { cookie: janCookie });
    check('employee session payload (janitorial): canWorkOrders false, no team value', r.status === 200 && r.data.authed === true && r.data.employee.canWorkOrders === false && !('team' in r.data.employee), JSON.stringify(r.data.employee));
    r = await req('/api/employee/login', { method: 'POST', body: { name: gcEmp.name, pin: '4321' } });
    const gcCookie = (r.headers.get('set-cookie') || '').split(';')[0];
    check('GC PIN login works: canWorkOrders true, no team value', r.status === 200 && gcCookie.startsWith('emp=') && r.data.employee.canWorkOrders === true && !('team' in r.data.employee), JSON.stringify(r.data.employee));

    // One WO assigned to BOTH (assignment data may include a janitorial
    // employee; access is what the team controls).
    r = await req('/api/manager/work-orders', { method: 'POST', cookie: mc, body: { siteId: oakwood.id, title: 'Team test job', assignedEmployeeIds: [gcEmp.id, janEmp.id] } });
    const teamWo = r.data.workOrder;
    check('manager WO created with GC + janitorial assignees', r.status === 200 && teamWo.id > 0);
    check('manager WO payload marks the janitorial assignee no-access', teamWo.assignees.some((a) => a.id === janEmp.id && a.noAccess === true && a.team === 'janitorial') && teamWo.assignees.some((a) => a.id === gcEmp.id && a.noAccess === false), JSON.stringify(teamWo.assignees));

    // Janitorial denials — device token.
    r = await req('/api/me/work-orders', { device: janDevice });
    check('janitorial (device): WO list empty despite assignment', r.status === 200 && r.data.workOrders.length === 0);
    r = await req(`/api/me/work-orders/${teamWo.id}`, { device: janDevice });
    check('janitorial (device): WO detail 404', r.status === 404);
    r = await req(`/api/me/work-orders/${teamWo.id}/job-in`, { method: 'POST', device: janDevice, body: {} });
    check('janitorial (device): job-in refused 403', r.status === 403);
    r = await req(`/api/me/work-orders/${teamWo.id}/job-out`, { method: 'POST', device: janDevice, body: {} });
    check('janitorial (device): job-out refused 403', r.status === 403);
    r = await req(`/api/me/work-orders/${teamWo.id}/start`, { method: 'POST', device: janDevice, body: {} });
    check('janitorial (device): start refused 403', r.status === 403);
    r = await req(`/api/me/work-orders/${teamWo.id}/complete`, { method: 'POST', device: janDevice, body: { note: 'done' } });
    check('janitorial (device): completion refused 403', r.status === 403);
    r = await req(`/api/me/work-orders/${teamWo.id}/receipts`, { method: 'POST', device: janDevice, body: { amount: 5, photo: JPEG } });
    check('janitorial (device): receipt create refused 403', r.status === 403);
    r = await req(`/api/me/work-orders/${teamWo.id}/photos`, { method: 'POST', device: janDevice, body: { photos: [JPEG] } });
    check('janitorial (device): WO photo upload refused 403', r.status === 403);
    r = await req('/api/me/drafts', { method: 'PUT', device: janDevice, body: { workOrderId: teamWo.id, kind: 'completion', fields: { note: 'x' } } });
    check('janitorial (device): WO draft save refused 403', r.status === 403);
    r = await req(`/api/me/drafts?workOrderId=${teamWo.id}&kind=completion`, { device: janDevice });
    check('janitorial (device): WO draft load refused 403', r.status === 403);
    r = await req(`/api/me/drafts?workOrderId=${teamWo.id}&kind=completion`, { method: 'DELETE', device: janDevice });
    check('janitorial (device): WO draft delete refused 403', r.status === 403);

    // Janitorial denials — PIN session (same gate, other credential).
    r = await req('/api/me/work-orders', { cookie: janCookie });
    check('janitorial (PIN session): WO list empty', r.status === 200 && r.data.workOrders.length === 0);
    r = await req(`/api/me/work-orders/${teamWo.id}`, { cookie: janCookie });
    check('janitorial (PIN session): WO detail 404', r.status === 404);
    r = await req(`/api/me/work-orders/${teamWo.id}/job-in`, { method: 'POST', cookie: janCookie, body: {} });
    check('janitorial (PIN session): job-in refused 403', r.status === 403);
    r = await req(`/api/me/work-orders/${teamWo.id}/complete`, { method: 'POST', cookie: janCookie, body: { note: 'done' } });
    check('janitorial (PIN session): completion refused 403', r.status === 403);
    r = await req(`/api/me/work-orders/${teamWo.id}/receipts`, { method: 'POST', cookie: janCookie, body: { amount: 5, photo: JPEG } });
    check('janitorial (PIN session): receipt create refused 403', r.status === 403);
    r = await req(`/api/me/work-orders/${teamWo.id}/photos`, { method: 'POST', cookie: janCookie, body: { photos: [JPEG] } });
    check('janitorial (PIN session): WO photo upload refused 403', r.status === 403);
    r = await req('/api/me/drafts', { method: 'PUT', cookie: janCookie, body: { workOrderId: teamWo.id, kind: 'receipt', fields: { amount: '5' } } });
    check('janitorial (PIN session): WO draft save refused 403', r.status === 403);

    // Janitorial keeps everything that is NOT a work order.
    await req('/api/tag-tap', { method: 'POST', device: janDevice, body: { tag: oakwood.tagId } });
    r = await req('/api/punch', { method: 'POST', device: janDevice, body: { type: 'in', siteId: oakwood.id, ...INSIDE, photo: JPEG, pin: '4321' } });
    check('janitorial can still clock in', r.status === 200, JSON.stringify(r.data));
    await req('/api/tag-tap', { method: 'POST', device: janDevice, body: { tag: oakwood.tagId } });
    r = await req('/api/punch', { method: 'POST', device: janDevice, body: { type: 'out', siteId: oakwood.id, ...INSIDE, photo: JPEG, pin: '4321' } });
    check('janitorial can still clock out', r.status === 200);
    r = await req('/api/reports', { method: 'POST', device: janDevice, body: { siteId: oakwood.id, title: 'Lobby trash full', body: 'Needs pickup.' } });
    check('janitorial can still file a field report', r.status === 200 && r.data.report.id > 0, JSON.stringify(r.data));
    r = await req('/api/me/drafts', { method: 'PUT', device: janDevice, body: { workOrderId: null, kind: 'report', fields: { title: 'draft title' } } });
    check('janitorial report drafts still save', r.status === 200);
    r = await req('/api/me/payperiod', { device: janDevice });
    check('janitorial pay period (Reg/OT/DT) still loads', r.status === 200);
    r = await req('/api/me/schedule?from=2026-01-01&to=2027-12-31', { device: janDevice });
    check('janitorial schedule still loads', r.status === 200);

    // GC flow untouched: assignment -> session -> receipt.
    r = await req('/api/me/work-orders', { device: gcDevice });
    check('GC employee sees the assigned work order', r.status === 200 && r.data.workOrders.some((w) => w.id === teamWo.id));
    r = await req(`/api/me/work-orders/${teamWo.id}/job-in`, { method: 'POST', device: gcDevice, body: {} });
    check('GC job-in works', r.status === 200, JSON.stringify(r.data));
    const gcSessId = r.data.session.id;
    r = await req(`/api/me/work-orders/${teamWo.id}/job-out`, { method: 'POST', device: gcDevice, body: {} });
    check('GC job-out works', r.status === 200);
    r = await req(`/api/me/work-orders/${teamWo.id}/receipts`, { method: 'POST', device: gcDevice, body: { amount: 12.34, vendor: 'Depot', photo: JPEG } });
    check('GC receipt works', r.status === 200, JSON.stringify(r.data));
    const gcRcpt = r.data.receipt;
    r = await req(`/api/me/work-orders/${teamWo.id}/receipts/${gcRcpt.id}`, { method: 'DELETE', device: janDevice });
    check('janitorial: receipt delete refused 403', r.status === 403);
    const ownPhoto = await fetch(BASE + gcRcpt.photoUrl, { headers: { Authorization: 'Device ' + gcDevice } });
    check('GC owner can view own receipt photo', ownPhoto.status === 200);

    // Switch GC -> Janitorial with an open assignment + past work.
    r = await req(`/api/manager/employees/${gcEmp.id}`, { method: 'PUT', cookie: mc, body: { team: 'janitorial' } });
    check('manager switches GC -> Janitorial', r.status === 200 && r.data.employee.team === 'janitorial');
    r = await req('/api/me/work-orders', { device: gcDevice });
    check('after switch: WO list empty immediately', r.status === 200 && r.data.workOrders.length === 0);
    r = await req(`/api/me/work-orders/${teamWo.id}`, { device: gcDevice });
    check('after switch: WO detail 404', r.status === 404);
    r = await req(`/api/me/work-orders/${teamWo.id}/job-in`, { method: 'POST', device: gcDevice, body: {} });
    check('after switch: job-in refused 403', r.status === 403);
    const ownPhotoJan = await fetch(BASE + gcRcpt.photoUrl, { headers: { Authorization: 'Device ' + gcDevice } });
    check('after switch: own WO receipt photo no longer served (401)', ownPhotoJan.status === 401);
    r = await req(`/api/manager/work-orders/${teamWo.id}`, { cookie: mc });
    check('manager still sees the past session + receipt after the switch', r.status === 200 && r.data.workOrder.sessions.some((s) => s.id === gcSessId) && r.data.workOrder.receipts.some((x) => x.id === gcRcpt.id) && r.data.workOrder.materialsSubtotal === 12.34);
    check('manager WO payload marks both assignees no-access now', r.data.workOrder.assignees.every((a) => a.noAccess === true), JSON.stringify(r.data.workOrder.assignees));
    const xRes2 = await fetch(BASE + `/api/manager/work-orders/${teamWo.id}/report.xlsx`, { headers: { Cookie: mc } });
    check('Excel export keeps the switched employee\'s past time', Object.values(unzip(Buffer.from(await xRes2.arrayBuffer()))).join(' ').includes('GC Gina'));
    r = await req(`/api/manager/history?workOrderId=${teamWo.id}`, { cookie: mc });
    check('history keeps the switched employee\'s past session entries', r.data.history.some((h) => h.entityType === 'job_session' && h.actorName === 'GC Gina'));

    // Switch back restores access to the still-open WO.
    r = await req(`/api/manager/employees/${gcEmp.id}`, { method: 'PUT', cookie: mc, body: { team: 'gc' } });
    check('manager switches back to GC', r.status === 200 && r.data.employee.team === 'gc');
    r = await req('/api/me/work-orders', { device: gcDevice });
    check('switch back restores the still-open WO', r.status === 200 && r.data.workOrders.some((w) => w.id === teamWo.id));
    r = await req(`/api/me/work-orders/${teamWo.id}/complete`, { method: 'POST', device: gcDevice, body: { note: 'All done.' } });
    check('GC completion flow works after switch-back', r.status === 200 && r.data.workOrder.status === 'completed');

    // Frontend wiring: teams controls + employee tabs.
    check('app.js: Team tab Crew has team dropdowns (add + edit) and team labels', appJs.includes('id="neTeam"') && appJs.includes('id="eeTeam"') && appJs.includes('Janitorial team') && appJs.includes('GC team'));
    check('app.js: WO create assignee list excludes the Janitorial team', appJs.includes("e.active && e.team !== 'janitorial'") && appJs.includes('woEmpChk'));
    check('app.js: WO edit assignee list marks (Janitorial — no access)', appJs.includes('(Janitorial — no access)') && appJs.includes('mwEmpChk'));
    check('app.js: employee tab bar has all five tabs in order', appJs.includes('id="empTabs"') && appJs.includes('data-etab="clockin"') && appJs.includes('data-etab="workorders"') && appJs.includes('data-etab="reports"') && appJs.includes('data-etab="schedule"') && appJs.includes('data-etab="hours"'));
    check('app.js: employee tabs are separate show/hide pages, default Clock In', appJs.includes('id="etab-clockin"') && appJs.includes('id="etab-reports"') && appJs.includes('id="etab-schedule"') && appJs.includes('id="etab-hours"') && appJs.includes('function showEmpTab') && appJs.includes("let empTab = 'clockin'"));
    check('app.js: Work Orders tab + section are not rendered for janitorial', appJs.includes('data-etab="workorders"') && appJs.includes('isJanitorialMe') && appJs.includes("jan ? '' : '<div id=\"etab-workorders\"") && appJs.includes("empTab = 'workorders'"));
    check('app.js: EN + ES labels for every employee tab', appJs.includes("tabClockIn: 'Clock In'") && appJs.includes("tabWorkOrders: 'Work Orders'") && appJs.includes("tabReports: 'Reports'") && appJs.includes("tabSchedule: 'Schedule'") && appJs.includes("tabHours: 'My Hours'") && appJs.includes("tabClockIn: 'Fichar'") && appJs.includes("tabWorkOrders: 'Órdenes de trabajo'") && appJs.includes("tabReports: 'Informes'") && appJs.includes("tabSchedule: 'Horario'") && appJs.includes("tabHours: 'Mis horas'"));
    const cssText = await (await fetch(BASE + '/styles.css')).text();
    check('styles.css: employee tab bar sticks under the app header', cssText.includes('#empTabs{position:sticky'));

    console.log('\n— Entry separation: employee entry has no Manager option; no team names for employees —');
    const unlinkedSrc = appJs.slice(appJs.indexOf('function renderUnlinked'), appJs.indexOf('// ---------------- employee ----------------'));
    check('login screen source: employee login only — no Manager tab, button, gate call, or "Manager" text', unlinkedSrc.length > 0 && !unlinkedSrc.includes('mgrBtn') && !unlinkedSrc.includes('renderManagerGate') && !unlinkedSrc.includes('Manager'), unlinkedSrc.slice(0, 200));
    const drawEmpSrc = appJs.slice(appJs.indexOf('function drawEmployee'), appJs.indexOf('async function loadMySchedule'));
    check('employee home source: no Manager button/gate and no team label or team value', drawEmpSrc.length > 0 && !drawEmpSrc.includes('mgrBtn') && !drawEmpSrc.includes('renderManagerGate') && !drawEmpSrc.includes('team') && !drawEmpSrc.includes('Team'), drawEmpSrc.slice(0, 200));
    check('app.js: employee i18n has no team-name strings left (gcTeam/janitorialTeam removed)', !appJs.includes('gcTeam') && !appJs.includes('janitorialTeam'));
    check('app.js: Work Orders tab now keys off canWorkOrders, not a team value', appJs.includes('canWorkOrders === false') && !appJs.includes('me.employee.team'));
    check('app.js: /manager is the manager entrance and boot routes it to the Manager gate', appJs.includes('MANAGER_ENTRY') && appJs.includes("=== '/manager'") && appJs.includes('if (MANAGER_ENTRY) return renderManagerGate();'));
    check('app.js: Board carries the manager-entrance bookmark note (manager view only)', boardSrc.includes('Manager entrance') && boardSrc.includes('/manager'));

    console.log('\n— Tag flow: guided quick punch (served frontend + session punch contract) —');
    check('app.js: tag flow state + arm function exist', appJs.includes('let tagFlow = null') && appJs.includes('function armTagFlow'));
    check('app.js: a resolved ?tag= arms the flow, once per tag per page load', appJs.includes('tagFlowTagSeen !== tag') && appJs.includes('armTagFlow(r.site)') && appJs.includes("api('/api/resolve-tag?tag='"));
    check('app.js: an in-page NFC scan arms the flow too', appJs.includes('armTagFlow(site)'));
    check('app.js: the flow starts on the photo step with one big Take photo button', appJs.includes("step: 'photo'") && appJs.includes('data-flow-photo') && appJs.includes("takePhoto: 'Take photo'") && appJs.includes("takePhoto: 'Tomar foto'"));
    const flowSrc = appJs.slice(appJs.indexOf('function tagFlowHtml'), appJs.indexOf('function bindTagFlow'));
    check('app.js: flow is photo-first (photo step renders before the action buttons)', flowSrc.length > 0 && flowSrc.indexOf('data-flow-photo') > -1 && flowSrc.indexOf('data-flow-action') > flowSrc.indexOf('data-flow-photo'));
    check('app.js: flow action buttons come only from the valid-actions table for the current status', flowSrc.includes('NEXT[me.status]') && flowSrc.includes('data-flow-action'));
    check('app.js: flow shows the resolved site name at the top', flowSrc.includes('f.siteName') && flowSrc.includes('id="tagFlowCard"'));
    check('app.js: flow submit sends the held photo with the chosen type to /api/punch', appJs.includes('photo: tagFlow.photo') && appJs.includes('type: tagFlow.type') && appJs.includes('siteId: tagFlow.siteId'));
    check('app.js: flow has NO PIN step (PIN is login-only) and goes photo → action → done', !appJs.includes("tagFlow.step = 'pin'") && !appJs.includes('id="flowPin"') && !appJs.includes('data-flow-submit') && appJs.includes("tagFlow.step = 'done'") && appJs.includes('data-flow-done'));
    check('app.js: Clock In punch card has no PIN field either', !appJs.includes('id="pin"') && !appJs.includes("$('#pin')") && !appJs.includes('pin: me.employee.hasPin'));
    check('app.js: flow cancel/back discard the held photo and restore the plain Clock In tab', appJs.includes('function cancelTagFlow') && appJs.includes('tagFlow = null') && appJs.includes('data-flow-cancel'));
    check('app.js: without a tag the normal Clock In punch card is untouched', appJs.includes('tagFlow ? tagFlowHtml(tagFlow)') && appJs.includes('id="punchCard"') && appJs.includes('data-punch'));
    check('app.js: tag events register the tap server-side (both the ?tag= load and the in-page scan)', (appJs.match(/api\('\/api\/tag-tap'/g) || []).length >= 2);
    check('app.js: punch card shows the tap hint at tagged sites for tap-gated sessions + the done screen repeats it', appJs.includes('tagTapNote') && appJs.includes('tagTapDone') && appJs.includes('site.tagId && me.employee.tagTapRequired'));
    check('app.js: a tag_tap_required refusal surfaces the in-page scan action', appJs.includes("e.code === 'tag_tap_required'") && appJs.includes('punchScanBtn'));
    // The flow's exact server contract over a PIN session — the path an
    // unlinked phone takes after logging in with a tag still pending:
    // resolve the tag, then punch with the held photo + chosen type
    // (no PIN in the punch — the PIN was spent at login).
    r = await req('/api/manager/employees', { method: 'POST', cookie: mc, body: { name: 'Flow Worker', pin: '4321' } });
    check('flow worker created with a PIN', r.status === 200 && r.data.employee.id > 0 && r.data.employee.hasPin === true, JSON.stringify(r.data));
    r = await req('/api/employee/login', { method: 'POST', body: { name: 'Flow Worker', pin: '4321' } });
    const flowCookie = (r.headers.get('set-cookie') || '').split(';')[0];
    check('flow worker PIN login succeeds (emp= session)', r.status === 200 && flowCookie.startsWith('emp='), JSON.stringify(r.data));
    r = await req('/api/resolve-tag?tag=' + encodeURIComponent(oakwood.tagId), { cookie: flowCookie });
    check('pending tag resolves to Oakwood for the PIN session', r.status === 200 && r.data.site.id === oakwood.id, JSON.stringify(r.data));
    // The real client registers the tap (POST /api/tag-tap) on the same
    // tag event that arms the flow — that tap authorizes the clock-in.
    r = await req('/api/tag-tap', { method: 'POST', cookie: flowCookie, body: { tag: oakwood.tagId } });
    check('flow contract: the tag event registers a tap for the session', r.status === 200 && r.data.site.id === oakwood.id, JSON.stringify(r.data));
    r = await req('/api/punch', { method: 'POST', cookie: flowCookie, body: { type: 'in', siteId: oakwood.id, ...INSIDE, photo: JPEG } });
    check('flow contract: session clock-in with held photo and NO pin succeeds at the tag site', r.status === 200 && r.data.punch.type === 'in' && r.data.punch.siteName === 'Oakwood Club', JSON.stringify(r.data));
    await req('/api/tag-tap', { method: 'POST', cookie: flowCookie, body: { tag: oakwood.tagId } });
    r = await req('/api/punch', { method: 'POST', cookie: flowCookie, body: { type: 'out', siteId: oakwood.id, ...INSIDE, photo: JPEG } });
    check('flow contract: session clock-out succeeds, status back to off', r.status === 200 && r.data.status === 'off', JSON.stringify(r.data));

    console.log('\n— Tag tap required for clock-in / clock-out —');
    // A fresh JANITORIAL employee + a second tagged site + an untagged
    // site, all at the Oakwood center coordinates so INSIDE is in-fence
    // everywhere. The tap gate binds Janitorial sessions (the GC side
    // of the team rule is exercised in its own block right after).
    r = await req('/api/manager/employees', { method: 'POST', cookie: mc, body: { name: 'Tap Worker', team: 'janitorial' } });
    const tapEmp = r.data.employee;
    r = await req(`/api/manager/employees/${tapEmp.id}/link`, { cookie: mc });
    r = await req('/api/bind', { method: 'POST', body: { token: new URL(r.data.link).searchParams.get('me') } });
    const tapDevice = r.data.deviceToken;
    const tpunch = (body, cred) => req('/api/punch', { method: 'POST', ...(cred || { device: tapDevice }), body });
    const ttap = (tag, cred) => req('/api/tag-tap', { method: 'POST', ...(cred || { device: tapDevice }), body: { tag } });
    r = await req('/api/manager/sites', { method: 'POST', cookie: mc, body: { name: 'Tagged Site B', lat: INSIDE.lat, lng: INSIDE.lng, radiusFt: 500, tagId: 'TAG-B-001' } });
    const siteB2 = r.data.site;
    check('second tagged site created', r.status === 200 && siteB2.tagId === 'TAG-B-001', JSON.stringify(r.data));
    r = await req('/api/manager/sites', { method: 'POST', cookie: mc, body: { name: 'Open Site', lat: INSIDE.lat, lng: INSIDE.lng, radiusFt: 500 } });
    const openSite = r.data.site;
    check('untagged site created (no tagId)', r.status === 200 && !openSite.tagId, JSON.stringify(r.data));
    r = await req('/api/tag-tap', { method: 'POST', body: { tag: oakwood.tagId } });
    check('tag-tap without an employee credential → 401', r.status === 401, JSON.stringify(r.data));
    r = await ttap('NO-SUCH-TAG');
    check('tag-tap with an unknown tag → 404', r.status === 404, JSON.stringify(r.data));
    r = await tpunch({ type: 'in', siteId: oakwood.id, ...INSIDE, photo: JPEG });
    check('JANITORIAL clock-in at a tagged site WITHOUT a tap → 403 tag_tap_required', r.status === 403 && r.data.code === 'tag_tap_required' && /Tap the site's NFC tag/.test(r.data.error), JSON.stringify(r.data));
    r = await ttap(oakwood.tagId);
    check('tag-tap registers and returns the resolved site', r.status === 200 && r.data.site.id === oakwood.id, JSON.stringify(r.data));
    r = await tpunch({ type: 'in', siteId: oakwood.id, ...OUTSIDE, photo: JPEG });
    check('out-of-fence clock-in still rejected by the geofence', r.status === 403 && /Outside the geofence/.test(r.data.error), JSON.stringify(r.data));
    r = await tpunch({ type: 'in', siteId: oakwood.id, ...INSIDE, photo: JPEG });
    check('the SAME tap still works after the fence rejection (rejections never consume a tap)', r.status === 200, JSON.stringify(r.data));
    for (const t of ['lunch_start', 'lunch_end', 'break_start', 'break_end']) {
      r = await tpunch({ type: t, siteId: oakwood.id, ...INSIDE, photo: JPEG });
      check(`${t} at a tagged site succeeds with NO tap`, r.status === 200, JSON.stringify(r.data));
    }
    r = await tpunch({ type: 'out', siteId: oakwood.id, ...INSIDE, photo: JPEG });
    check('clock-out reusing the consumed tap → 403 tag_tap_required (one tap = one punch)', r.status === 403 && r.data.code === 'tag_tap_required', JSON.stringify(r.data));
    await ttap(oakwood.tagId);
    r = await tpunch({ type: 'out', siteId: oakwood.id, ...INSIDE, photo: JPEG });
    check('clock-out succeeds after a fresh tap', r.status === 200 && r.data.status === 'off', JSON.stringify(r.data));
    r = await ttap('TAG-B-001');
    check('tap for site B registers against site B', r.status === 200 && r.data.site.id === siteB2.id, JSON.stringify(r.data));
    r = await tpunch({ type: 'in', siteId: oakwood.id, ...INSIDE, photo: JPEG });
    check('a site-B tap does NOT authorize a clock-in at Oakwood', r.status === 403 && r.data.code === 'tag_tap_required', JSON.stringify(r.data));
    r = await tpunch({ type: 'in', siteId: siteB2.id, ...INSIDE, photo: JPEG });
    check('...but it does authorize the clock-in at site B', r.status === 200, JSON.stringify(r.data));
    await ttap('TAG-B-001');
    r = await tpunch({ type: 'out', siteId: siteB2.id, ...INSIDE, photo: JPEG });
    check('site B clock-out succeeds with its own fresh tap', r.status === 200, JSON.stringify(r.data));
    r = await req('/api/manager/employees', { method: 'POST', cookie: mc, body: { name: 'Tap Worker Two', team: 'janitorial' } });
    const tapEmp2 = r.data.employee;
    r = await req(`/api/manager/employees/${tapEmp2.id}/link`, { cookie: mc });
    r = await req('/api/bind', { method: 'POST', body: { token: new URL(r.data.link).searchParams.get('me') } });
    const tapDevice2 = r.data.deviceToken;
    await ttap(oakwood.tagId, { device: tapDevice2 });
    r = await tpunch({ type: 'in', siteId: oakwood.id, ...INSIDE, photo: JPEG });
    check("another employee's tap does NOT authorize my clock-in", r.status === 403 && r.data.code === 'tag_tap_required', JSON.stringify(r.data));
    r = await tpunch({ type: 'in', siteId: oakwood.id, ...INSIDE, photo: JPEG }, { device: tapDevice2 });
    check('...while the tap owner clocks in fine', r.status === 200, JSON.stringify(r.data));
    await ttap(oakwood.tagId, { device: tapDevice2 });
    r = await tpunch({ type: 'out', siteId: oakwood.id, ...INSIDE, photo: JPEG }, { device: tapDevice2 });
    check('tap owner clocks back out with a fresh tap', r.status === 200, JSON.stringify(r.data));
    r = await tpunch({ type: 'in', siteId: openSite.id, ...INSIDE, photo: JPEG });
    check('clock-in at an UNTAGGED site succeeds with no tap (as before)', r.status === 200, JSON.stringify(r.data));
    r = await tpunch({ type: 'out', siteId: openSite.id, ...INSIDE, photo: JPEG });
    check('clock-out at an UNTAGGED site succeeds with no tap (as before)', r.status === 200, JSON.stringify(r.data));
    r = await req('/api/manager/punches', { method: 'POST', cookie: mc, body: { employeeId: tapEmp.id, siteId: oakwood.id, type: 'in', ts: Date.now() - 3600000, note: 'tap-exempt check' } });
    check('manager missed-punch clock-in at a tagged site needs no tap (exempt)', r.status === 200 && r.data.punch.managerEntry === true, JSON.stringify(r.data));
    r = await req('/api/manager/clock-out', { method: 'POST', cookie: mc, body: { employeeId: tapEmp.id, ts: Date.now() - 3500000 } });
    check('manager clock-out at a tagged site needs no tap (exempt)', r.status === 200, JSON.stringify(r.data));

    console.log('\n— Tag tap team rule: GC exempt, Janitorial gated —');
    // The flag the client uses to gate its tap messaging — a boolean,
    // never a team name.
    r = await req('/api/me', { device: tapDevice });
    check('janitorial /api/me carries tagTapRequired: true', r.status === 200 && r.data.employee.tagTapRequired === true, JSON.stringify(r.data.employee));
    check('…and still no team name on the employee payload', !('team' in r.data.employee));
    r = await req('/api/manager/employees', { method: 'POST', cookie: mc, body: { name: 'GC NoTap Worker' } });
    const gcTapEmp = r.data.employee;
    r = await req(`/api/manager/employees/${gcTapEmp.id}/link`, { cookie: mc });
    r = await req('/api/bind', { method: 'POST', body: { token: new URL(r.data.link).searchParams.get('me') } });
    const gcTapDevice = r.data.deviceToken;
    r = await req('/api/me', { device: gcTapDevice });
    check('GC /api/me carries tagTapRequired: false', r.status === 200 && r.data.employee.tagTapRequired === false, JSON.stringify(r.data.employee));
    r = await req('/api/punch', { method: 'POST', device: gcTapDevice, body: { type: 'in', siteId: oakwood.id, ...INSIDE, photo: JPEG } });
    check('GC clock-in at a TAGGED site with NO tap succeeds (photo + fence only)', r.status === 200 && r.data.punch.employeeId === gcTapEmp.id, JSON.stringify(r.data));
    check('the punch records its GPS coordinates + distance for the manager views', r.data.punch.lat === INSIDE.lat && r.data.punch.lng === INSIDE.lng && typeof r.data.punch.distanceFt === 'number', JSON.stringify(r.data.punch));
    r = await req('/api/punch', { method: 'POST', device: gcTapDevice, body: { type: 'out', siteId: oakwood.id, ...OUTSIDE, photo: JPEG } });
    check('GC clock-out OUTSIDE the fence is still refused (geofence applies to everyone)', r.status === 403 && /Outside the geofence/.test(r.data.error), JSON.stringify(r.data));
    r = await req('/api/punch', { method: 'POST', device: gcTapDevice, body: { type: 'out', siteId: oakwood.id, ...INSIDE, photo: JPEG } });
    check('GC clock-out at a tagged site with NO tap succeeds', r.status === 200 && r.data.status === 'off', JSON.stringify(r.data));
    // Manager side: the Pay Period day drill-down payload carries the
    // punch's GPS + distance (the Board uses the same pubPunch shape).
    const todayLa = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Los_Angeles' });
    r = await req(`/api/manager/day-detail?employeeId=${gcTapEmp.id}&date=${todayLa}`, { cookie: mc });
    const ddPunch = (r.data.shifts || []).flatMap((g) => g.punches).find((p) => p.type === 'in');
    check('manager day-detail punch payload carries lat/lng + distanceFt', !!ddPunch && ddPunch.lat === INSIDE.lat && ddPunch.lng === INSIDE.lng && typeof ddPunch.distanceFt === 'number', JSON.stringify(ddPunch));
    check('app.js: manager punch rows render coordinates + "ft from site" (punchLocText in both views)', appJs.includes('punchLocText') && appJs.includes('ft from site') && (appJs.match(/punchLocText\(p\)/g) || []).length >= 2);
    check('app.js: the tap note renders only for tap-gated sessions (tagTapRequired)', appJs.includes('me.employee.tagTapRequired') && appJs.includes('site.tagId && me.employee.tagTapRequired'));

    console.log('\n— Tag tap expiry (seeded server, 6-minute-old tap) —');
    const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');
    const oldDir = fs.mkdtempSync(path.join(os.tmpdir(), 'clockin-oldtap-'));
    fs.writeFileSync(path.join(oldDir, 'db.json'), JSON.stringify({
      nextId: 100, seq: 0, managerPasswordHash: null,
      employees: [{ id: 1, name: 'Old Tap', role: '', team: 'janitorial', active: true, pinHash: null, linkToken: 'seeded', deviceTokens: [{ hash: sha256('old-device-token'), createdAt: Date.now() }], lang: 'en' }],
      customers: [],
      sites: [{ id: 1, name: 'Old Tagged', address: '', lat: INSIDE.lat, lng: INSIDE.lng, radiusFt: 500, tagId: 'OLD-TAG', active: true, customerId: null }],
      punches: [], shifts: [], attempts: [], reports: [], workOrders: [], jobSessions: [], receipts: [], woPhotos: [], drafts: [], history: [],
      tagTaps: [{ id: 1, employeeId: 1, siteId: 1, at: Date.now() - 6 * 60000, usedAt: null }],
      settings: {},
    }));
    const child2 = spawn('node', [path.join(__dirname, '..', 'server.js')], {
      env: { ...process.env, PORT: '18744', DATA_DIR: oldDir, APP_TIMEZONE: 'America/Los_Angeles', PUBLIC_BASE_URL: 'http://127.0.0.1:18744' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child2.stderr.on('data', (d) => process.stderr.write('[server2] ' + d));
    try {
      let up2 = false;
      for (let i = 0; i < 50 && !up2; i++) {
        try { const rr = await fetch('http://127.0.0.1:18744/api/config'); up2 = rr.ok; } catch { await new Promise((r) => setTimeout(r, 200)); }
      }
      check('expiry-test server started', up2);
      const oldReq = async (pathname, opts = {}) => {
        const rr = await fetch('http://127.0.0.1:18744' + pathname, {
          method: opts.method || 'GET',
          headers: { 'Content-Type': 'application/json', Authorization: 'Device old-device-token' },
          body: opts.body ? JSON.stringify(opts.body) : undefined,
        });
        const text = await rr.text();
        let data; try { data = JSON.parse(text); } catch { data = text; }
        return { status: rr.status, data };
      };
      let r2 = await oldReq('/api/punch', { method: 'POST', body: { type: 'in', siteId: 1, ...INSIDE, photo: JPEG } });
      check('a tap older than 5 minutes does NOT authorize a clock-in', r2.status === 403 && r2.data.code === 'tag_tap_required', JSON.stringify(r2.data));
      r2 = await oldReq('/api/tag-tap', { method: 'POST', body: { tag: 'OLD-TAG' } });
      check('a fresh tap registers on the seeded server', r2.status === 200 && r2.data.site.id === 1, JSON.stringify(r2.data));
      r2 = await oldReq('/api/punch', { method: 'POST', body: { type: 'in', siteId: 1, ...INSIDE, photo: JPEG } });
      check('...and the fresh tap authorizes the clock-in', r2.status === 200, JSON.stringify(r2.data));
    } finally { child2.kill(); }

    console.log('\n— Field work modes (manager works as an employee, always his own name) —');
    // No profile yet: reads null, with his default field name, and
    // the payload carries NO employee list (there is no picker).
    r = await req('/api/manager/field-profile', { cookie: mc });
    check('field profile starts unset with the default name Rafael', r.status === 200 && r.data.fieldEmployee === null && r.data.fieldName === 'Rafael' && r.data.ownProfile === false, JSON.stringify(r.data));
    check('field-profile payload carries NO employee list (no picker data)', !('employees' in r.data), JSON.stringify(Object.keys(r.data)));
    r = await req('/api/manager/field-session', { method: 'POST', body: { mode: 'gc' } });
    check('field-session without manager login → 401', r.status === 401);
    r = await req('/api/manager/field-session', { method: 'POST', cookie: empCookie, body: { mode: 'gc' } });
    check('field-session with an EMPLOYEE credential → 401 (manager only)', r.status === 401);
    // Picking someone else's record is refused and changes nothing.
    r = await req('/api/manager/field-profile', { method: 'POST', cookie: mc, body: { employeeId: gcEmp.id } });
    check('field-profile with an employeeId (picking someone else) → 400', r.status === 400, JSON.stringify(r.data));
    r = await req('/api/manager/field-profile', { cookie: mc });
    check('…and the profile is still unset afterwards', r.status === 200 && r.data.fieldEmployee === null);
    r = await req('/api/manager/field-session', { method: 'POST', cookie: mc, body: { mode: 'bogus' } });
    check('field-session with a bad mode → 400', r.status === 400);
    // First entry AUTO-CREATES his own record — named Rafael, GC
    // team, exactly one new employee — and mints the session at once.
    const empCountBefore = (await req('/api/manager/employees', { cookie: mc })).data.employees.length;
    r = await req('/api/manager/field-session', { method: 'POST', cookie: mc, body: { mode: 'gc' } });
    const firstFieldCookie = (r.headers.get('set-cookie') || '').split(';')[0];
    check('first field entry auto-creates his profile and mints (no setup step, no 400)', r.status === 200 && firstFieldCookie.startsWith('emp=') && r.data.mode === 'gc' && r.data.employee.fieldMode === 'gc' && r.data.employee.canWorkOrders === true, JSON.stringify(r.data));
    r = await req('/api/manager/field-profile', { cookie: mc });
    const fieldEmp = r.data.fieldEmployee;
    check('auto-created profile is his own GC record named Rafael', r.status === 200 && !!fieldEmp && fieldEmp.name === 'Rafael' && fieldEmp.team === 'gc' && r.data.ownProfile === true, JSON.stringify(r.data));
    const empCountAfter = (await req('/api/manager/employees', { cookie: mc })).data.employees.length;
    check('auto-create added exactly one employee', empCountAfter === empCountBefore + 1, empCountBefore + ' → ' + empCountAfter);
    await req('/api/employee/logout', { method: 'POST', cookie: firstFieldCookie });
    // Mint a GC-mode field session.
    r = await req('/api/manager/field-session', { method: 'POST', cookie: mc, body: { mode: 'gc' } });
    const fieldCookie = (r.headers.get('set-cookie') || '').split(';')[0];
    check('GC field session minted (emp= cookie, mode in payload)', r.status === 200 && fieldCookie.startsWith('emp=') && r.data.mode === 'gc' && r.data.employee.fieldMode === 'gc' && r.data.employee.canWorkOrders === true && r.data.employee.tagTapRequired === false, JSON.stringify(r.data));
    r = await req('/api/employee/session', { cookie: fieldCookie });
    check('field session reads back via /api/employee/session with its mode', r.status === 200 && r.data.authed === true && r.data.employee.fieldMode === 'gc');
    r = await req('/api/me', { cookie: fieldCookie });
    check('/api/me for the field session: same record, GC mode, work orders on', r.status === 200 && r.data.employee.id === fieldEmp.id && r.data.employee.fieldMode === 'gc' && r.data.employee.canWorkOrders === true && !('team' in r.data.employee), JSON.stringify(r.data.employee));
    // Entering field mode is history-logged.
    r = await req('/api/manager/history?entityType=manager', { cookie: mc });
    check('field_session_started is history-logged with the mode', r.data.history.some((h) => h.action === 'field_session_started' && h.entityId === fieldEmp.id && h.changes && h.changes.mode && h.changes.mode.to === 'gc'), JSON.stringify(r.data.history.slice(0, 3)));
    // Punches under the REAL rules: photo + fence at Oakwood. GC mode
    // needs NO tag tap (the tap binds Janitorial sessions only — the
    // janitor-mode punches below stay tap-gated).
    r = await req('/api/punch', { method: 'POST', cookie: fieldCookie, body: { siteId: oakwood.id, type: 'in', photo: JPEG, ...INSIDE } });
    check('GC-mode field clock-in with NO tag tap succeeds (photo + fence only)', r.status === 200 && r.data.punch.employeeId === fieldEmp.id, JSON.stringify(r.data));
    check('field punch is a NORMAL employee punch (managerEntry false, no override)', r.data.punch.managerEntry === false);
    r = await req('/api/punch', { method: 'POST', cookie: fieldCookie, body: { siteId: oakwood.id, type: 'out', ...INSIDE } });
    check('field clock-out without a photo refused (rules enforced)', r.status === 400);
    r = await req('/api/punch', { method: 'POST', cookie: fieldCookie, body: { siteId: oakwood.id, type: 'out', photo: JPEG, ...INSIDE } });
    check('GC-mode field clock-out with NO tag tap succeeds', r.status === 200 && r.data.status === 'off');
    // Reports file fine in field mode.
    r = await req('/api/reports', { method: 'POST', cookie: fieldCookie, body: { siteId: oakwood.id, title: 'Field report from the boss', body: 'Filed from field mode.', photos: [] } });
    check('field session can file a field report', r.status === 200 && r.data.report.employeeId === fieldEmp.id, JSON.stringify(r.data));
    // GC mode: a work order assigned to the field profile can be worked end to end.
    r = await req('/api/manager/work-orders', { method: 'POST', cookie: mc, body: { siteId: oakwood.id, title: 'Field-mode job', assignedEmployeeId: fieldEmp.id } });
    const fieldWo = r.data.workOrder;
    check('manager creates a WO assigned to the field profile', r.status === 200 && !!fieldWo, JSON.stringify(r.data));
    r = await req('/api/me/work-orders', { cookie: fieldCookie });
    check('GC field session sees the assigned WO', r.status === 200 && r.data.workOrders.some((w) => w.id === fieldWo.id));
    r = await req(`/api/me/work-orders/${fieldWo.id}/job-in`, { method: 'POST', cookie: fieldCookie, body: { ...INSIDE } });
    check('GC field session job-in works', r.status === 200 && !!r.data.session, JSON.stringify(r.data));
    r = await req(`/api/me/work-orders/${fieldWo.id}/job-out`, { method: 'POST', cookie: fieldCookie, body: {} });
    check('GC field session job-out works', r.status === 200 && !!r.data.session.endAt);
    r = await req(`/api/me/work-orders/${fieldWo.id}/complete`, { method: 'POST', cookie: fieldCookie, body: { note: 'Done it myself in the field.' } });
    check('GC field session can complete the WO via Mark completed', r.status === 200 && r.data.workOrder.status === 'completed' && r.data.workOrder.completedBy === 'Rafael', JSON.stringify(r.data));
    // Janitor mode: a SECOND session for the same record — WOs are
    // blocked exactly like a Janitorial employee, punches/reports work,
    // and everything lands on the same single record.
    r = await req('/api/manager/field-session', { method: 'POST', cookie: mc, body: { mode: 'janitor' } });
    const janFieldCookie = (r.headers.get('set-cookie') || '').split(';')[0];
    check('janitor field session minted (mode in payload)', r.status === 200 && janFieldCookie.startsWith('emp=') && r.data.employee.fieldMode === 'janitor' && r.data.employee.canWorkOrders === false && r.data.employee.tagTapRequired === true, JSON.stringify(r.data));
    r = await req('/api/me', { cookie: janFieldCookie });
    check('janitor-mode /api/me: SAME record, canWorkOrders false', r.status === 200 && r.data.employee.id === fieldEmp.id && r.data.employee.canWorkOrders === false && r.data.employee.fieldMode === 'janitor');
    r = await req('/api/me/work-orders', { cookie: janFieldCookie });
    check('janitor-mode WO list is empty', r.status === 200 && r.data.workOrders.length === 0, JSON.stringify(r.data));
    r = await req(`/api/me/work-orders/${fieldWo.id}`, { cookie: janFieldCookie });
    check('janitor-mode WO detail → 404', r.status === 404);
    r = await req(`/api/me/work-orders/${fieldWo.id}/job-in`, { method: 'POST', cookie: janFieldCookie, body: {} });
    check('janitor-mode WO job-in → 403', r.status === 403);
    r = await req('/api/me/drafts', { cookie: janFieldCookie });
    check('janitor-mode drafts show no WO drafts', r.status === 200 && r.data.drafts.every((d) => d.workOrderId == null));
    r = await req('/api/punch', { method: 'POST', cookie: janFieldCookie, body: { siteId: oakwood.id, type: 'in', photo: JPEG, ...INSIDE } });
    check('janitor-mode clock-in without a tag tap → 403 tag_tap_required (the MODE is tap-gated)', r.status === 403 && r.data.code === 'tag_tap_required', JSON.stringify(r.data));
    await req('/api/tag-tap', { method: 'POST', cookie: janFieldCookie, body: { tag: oakwood.tagId } });
    r = await req('/api/punch', { method: 'POST', cookie: janFieldCookie, body: { siteId: oakwood.id, type: 'in', photo: JPEG, ...INSIDE } });
    check('janitor-mode punch works and lands on the SAME record', r.status === 200 && r.data.punch.employeeId === fieldEmp.id && r.data.punch.managerEntry === false, JSON.stringify(r.data));
    await req('/api/tag-tap', { method: 'POST', cookie: janFieldCookie, body: { tag: oakwood.tagId } });
    r = await req('/api/punch', { method: 'POST', cookie: janFieldCookie, body: { siteId: oakwood.id, type: 'out', photo: JPEG, ...INSIDE } });
    check('janitor-mode clock-out works', r.status === 200 && r.data.status === 'off');
    r = await req('/api/reports', { method: 'POST', cookie: janFieldCookie, body: { siteId: oakwood.id, title: 'Janitor-mode report', body: 'Reports still work in janitor mode.', photos: [] } });
    check('janitor-mode field session can file a report', r.status === 200);
    // Mode is per-session: the GC session minted earlier is unaffected.
    r = await req('/api/me/work-orders', { cookie: fieldCookie });
    check('GC field session still sees WOs after the janitor session was minted (per-session mode)', r.status === 200 && r.data.workOrders.some((w) => w.id === fieldWo.id));
    r = await req('/api/me', { cookie: fieldCookie });
    check('GC field session still reports GC mode', r.status === 200 && r.data.employee.fieldMode === 'gc' && r.data.employee.canWorkOrders === true);
    // Exit clears the session.
    r = await req('/api/employee/logout', { method: 'POST', cookie: janFieldCookie });
    check('field logout succeeds', r.status === 200);
    r = await req('/api/me', { cookie: janFieldCookie });
    check('after exit the field session is dead', r.status === 401);
    // His field name is editable by him only — saving it renames HIS
    // record (same id), and an empty name is refused.
    r = await req('/api/manager/field-profile', { method: 'POST', cookie: mc, body: { name: 'Rafael Ruelas' } });
    check('saving his field name renames his own record', r.status === 200 && r.data.fieldEmployee.id === fieldEmp.id && r.data.fieldEmployee.name === 'Rafael Ruelas' && r.data.fieldName === 'Rafael Ruelas' && r.data.ownProfile === true, JSON.stringify(r.data));
    r = await req('/api/manager/field-profile', { method: 'POST', cookie: mc, body: { name: 'Rafael' } });
    check('…and renaming back restores Rafael on the same record', r.status === 200 && r.data.fieldEmployee.id === fieldEmp.id && r.data.fieldEmployee.name === 'Rafael');
    r = await req('/api/manager/field-profile', { method: 'POST', cookie: mc, body: { name: '   ' } });
    check('an empty field name → 400', r.status === 400);
    // Repeated entries in both modes never duplicate his record.
    r = await req('/api/manager/field-session', { method: 'POST', cookie: mc, body: { mode: 'janitor' } });
    check('re-entering in janitor mode reuses the same record', r.status === 200 && r.data.employee.id === fieldEmp.id, JSON.stringify(r.data));
    await req('/api/employee/logout', { method: 'POST', cookie: (r.headers.get('set-cookie') || '').split(';')[0] });
    r = await req('/api/manager/field-session', { method: 'POST', cookie: mc, body: { mode: 'gc' } });
    check('re-entering in GC mode reuses the same record', r.status === 200 && r.data.employee.id === fieldEmp.id);
    await req('/api/employee/logout', { method: 'POST', cookie: (r.headers.get('set-cookie') || '').split(';')[0] });
    const rafaelRecords = (await req('/api/manager/employees', { cookie: mc })).data.employees.filter((e) => e.name === 'Rafael');
    check('exactly one Rafael record after repeated entries in both modes', rafaelRecords.length === 1 && rafaelRecords[0].id === fieldEmp.id, JSON.stringify(rafaelRecords.map((e) => e.id)));

    console.log('\n— NFC tap regression: GC must never be tap-gated —');
    // (1) Credential precedence: an explicit PIN-login session wins
    // over a device binding saved on the same phone. A phone bound to
    // the JANITORIAL Tap Worker must not shadow a GC login (before
    // this fix the device identity — and its tap gate — silently won).
    r = await req('/api/manager/employees', { method: 'POST', cookie: mc, body: { name: 'GC Pin Worker', pin: '4321' } });
    const gcPinEmp = r.data.employee;
    check('GC PIN employee created (team gc by default)', r.status === 200 && gcPinEmp.team === 'gc', JSON.stringify(gcPinEmp));
    r = await req('/api/employee/login', { method: 'POST', body: { name: 'GC Pin Worker', pin: '4321' } });
    const gcPinCookie = (r.headers.get('set-cookie') || '').split(';')[0];
    check('GC PIN login succeeds', r.status === 200 && gcPinCookie.startsWith('emp='), JSON.stringify(r.data));
    r = await req('/api/me', { device: tapDevice });
    check('device-only request still resolves to the janitorial device owner', r.status === 200 && r.data.employee.id === tapEmp.id && r.data.employee.tagTapRequired === true, JSON.stringify(r.data.employee));
    r = await req('/api/me', { cookie: gcPinCookie, device: tapDevice });
    check('session + device together: the SESSION (GC login) wins — identity and tap flag', r.status === 200 && r.data.employee.id === gcPinEmp.id && r.data.employee.tagTapRequired === false, JSON.stringify(r.data.employee));
    r = await req('/api/punch', { method: 'POST', cookie: gcPinCookie, device: tapDevice, body: { type: 'in', siteId: oakwood.id, ...INSIDE, photo: JPEG } });
    check('GC punch with a janitorial device token also present succeeds with NO tap, as the GC employee', r.status === 200 && r.data.punch.employeeId === gcPinEmp.id, JSON.stringify(r.data));
    r = await req('/api/punch', { method: 'POST', cookie: gcPinCookie, device: tapDevice, body: { type: 'out', siteId: oakwood.id, ...INSIDE, photo: JPEG } });
    check('…and the clock-out succeeds with NO tap too', r.status === 200 && r.data.status === 'off', JSON.stringify(r.data));
    // (2) Static shell is never cacheable-stale, and the served client
    // gates every NFC affordance on tagTapRequired.
    {
      const jsRes = await fetch(BASE + '/app.js');
      check('GET /app.js carries Cache-Control: no-cache', (jsRes.headers.get('cache-control') || '').includes('no-cache'), jsRes.headers.get('cache-control'));
      const htmlRes = await fetch(BASE + '/');
      check('GET / carries Cache-Control: no-cache', (htmlRes.headers.get('cache-control') || '').includes('no-cache'), htmlRes.headers.get('cache-control'));
      const servedJs = await jsRes.text();
      check('app.js: the Scan NFC button renders ONLY for tap-gated sessions', servedJs.includes('tagTapRequired ? `<div class="row"><button class="secondary" id="nfcBtn"'), '');
      check('app.js: boot checks the explicit session before the device binding', servedJs.indexOf("/api/employee/session") < servedJs.indexOf("localStorage.getItem('deviceToken')) return renderEmployee()"), '');
      const swText = fs.readFileSync(path.join(__dirname, '..', 'public', 'sw.js'), 'utf8');
      check('sw.js: versioned cache (clockin-v2) with activate cleanup of old caches', swText.includes("CACHE = 'clockin-v2'") && swText.includes('activate') && swText.includes('caches.delete'), '');
    }

    // Legacy state, on seeded servers: the field pointer sits on
    // SOMEONE ELSE's record (possible from the brief window a picker
    // existed). Field work must never run as that person.
    const seededFieldServer = async (port, employees, settings, sites = []) => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clockin-fieldseed-'));
      fs.writeFileSync(path.join(dir, 'db.json'), JSON.stringify({
        nextId: 100, seq: 0, managerPasswordHash: null,
        employees,
        customers: [], sites, punches: [], shifts: [], attempts: [], reports: [], workOrders: [], jobSessions: [], receipts: [], woPhotos: [], drafts: [], history: [], tagTaps: [],
        settings,
      }));
      const childS = spawn('node', [path.join(__dirname, '..', 'server.js')], {
        env: { ...process.env, PORT: String(port), DATA_DIR: dir, MANAGER_PASSWORD: 'legacy-pass', APP_TIMEZONE: 'America/Los_Angeles', PUBLIC_BASE_URL: `http://127.0.0.1:${port}`, NTFY_BASE_URL: NTFY_BASE, TRANSLATE_BASE_URL: TRANSLATE_BASE },

        stdio: ['ignore', 'pipe', 'pipe'],
      });
      childS.stderr.on('data', (d) => process.stderr.write('[seeded] ' + d));
      let upS = false;
      for (let i = 0; i < 50 && !upS; i++) { try { const rr = await fetch(`http://127.0.0.1:${port}/api/config`); upS = rr.ok; } catch { await new Promise((r) => setTimeout(r, 200)); } }
      const sreq = async (pathname, opts = {}) => {
        const headers = { 'Content-Type': 'application/json' };
        if (opts.cookie) headers.Cookie = opts.cookie;
        if (opts.device) headers.Authorization = 'Device ' + opts.device;
        const rr = await fetch(`http://127.0.0.1:${port}` + pathname, { method: opts.method || 'GET', headers, body: opts.body ? JSON.stringify(opts.body) : undefined });
        const text = await rr.text(); let data; try { data = JSON.parse(text); } catch { data = text; }
        return { status: rr.status, data, headers: rr.headers };
      };
      const login = await sreq('/api/manager/login', { method: 'POST', body: { password: 'legacy-pass' } });
      return { childS, sreq, upS, sCookie: (login.headers.get('set-cookie') || '').split(';')[0] };
    };
    const legacyEmps = [
      { id: 7, name: 'Other Person', role: '', team: 'gc', active: true, pinHash: null, linkToken: 'x7', deviceTokens: [], lang: 'en' },
      { id: 8, name: 'Crew Member', role: '', team: 'janitorial', active: true, pinHash: null, linkToken: 'x8', deviceTokens: [], lang: 'en' },
    ];
    // Scenario A — the Setup card path: notice state, saving a name
    // does NOT rename the other person, Switch creates his own.
    {
      const { childS, sreq, sCookie, upS } = await seededFieldServer(18745, legacyEmps, { fieldEmployeeId: 7 });
      try {
        check('legacy server A started and manager login works', upS && sCookie.startsWith('mgr='));
        let sr = await sreq('/api/manager/field-profile', { cookie: sCookie });
        check('legacy pointer: profile shows the OTHER person, ownProfile false', sr.status === 200 && sr.data.fieldEmployee && sr.data.fieldEmployee.name === 'Other Person' && sr.data.ownProfile === false && sr.data.fieldName === 'Rafael', JSON.stringify(sr.data));
        sr = await sreq('/api/manager/field-profile', { method: 'POST', cookie: sCookie, body: { name: 'Rafael' } });
        check('saving his name does NOT rename the other person or steal the pointer', sr.status === 200 && sr.data.fieldEmployee.name === 'Other Person' && sr.data.ownProfile === false, JSON.stringify(sr.data));
        sr = await sreq('/api/manager/field-profile', { method: 'POST', cookie: sCookie, body: { switchToOwn: true } });
        check('Switch to my own profile creates his own GC record named Rafael', sr.status === 200 && sr.data.ownProfile === true && sr.data.fieldEmployee.name === 'Rafael' && sr.data.fieldEmployee.team === 'gc' && sr.data.fieldEmployee.id !== 7, JSON.stringify(sr.data));
        const rafaelId = sr.data.fieldEmployee.id;
        sr = await sreq('/api/manager/employees', { cookie: sCookie });
        const other = sr.data.employees.find((e) => e.id === 7);
        check('the other record is untouched (still a normal employee)', !!other && other.name === 'Other Person' && other.team === 'gc' && sr.data.employees.filter((e) => e.name === 'Rafael').length === 1, JSON.stringify(sr.data.employees.map((e) => e.name)));
        sr = await sreq('/api/manager/field-session', { method: 'POST', cookie: sCookie, body: { mode: 'janitor' } });
        check('after switching, janitor mode acts as Rafael (not the other person)', sr.status === 200 && sr.data.employee.id === rafaelId && sr.data.employee.canWorkOrders === false, JSON.stringify(sr.data));
      } finally { childS.kill(); }
    }
    // Scenario B — direct entry protection: with the pointer still on
    // the other person, entering a field tab auto-creates HIS record
    // instead of ever minting a session as the other person.
    {
      const { childS, sreq, sCookie, upS } = await seededFieldServer(18746, legacyEmps, { fieldEmployeeId: 7 });
      try {
        check('legacy server B started', upS && sCookie.startsWith('mgr='));
        let sr = await sreq('/api/manager/field-session', { method: 'POST', cookie: sCookie, body: { mode: 'gc' } });
        check('direct field entry with the pointer on someone else mints as Rafael, never as them', sr.status === 200 && sr.data.employee.name === 'Rafael' && sr.data.employee.id !== 7 && sr.data.employee.fieldMode === 'gc', JSON.stringify(sr.data));
        sr = await sreq('/api/manager/field-profile', { cookie: sCookie });
        check('…and the pointer now sits on his own record', sr.status === 200 && sr.data.ownProfile === true && sr.data.fieldEmployee.name === 'Rafael');
        sr = await sreq('/api/manager/employees', { cookie: sCookie });
        check('the other record is still intact on server B', sr.data.employees.some((e) => e.id === 7 && e.name === 'Other Person') && sr.data.employees.filter((e) => e.name === 'Rafael').length === 1);
      } finally { childS.kill(); }
    }
    // Scenario D — his field record is on the JANITORIAL team (e.g.
    // its team was flipped while testing the janitor view). The field
    // MODE must govern the tap gate: GC mode punches with NO tap even
    // on a Janitorial-team record; janitor mode stays tap-gated.
    {
      const janRecordEmps = [
        { id: 5, name: 'Rafael', role: '', team: 'janitorial', active: true, pinHash: null, linkToken: 'x5', deviceTokens: [], lang: 'en', fieldSelf: true },
      ];
      const seedSites = [{ id: 3, name: 'Seeded Oakwood', address: '', lat: INSIDE.lat, lng: INSIDE.lng, radiusFt: 500, tagId: 'SEED-TAG', active: true, customerId: null }];
      const { childS, sreq, sCookie, upS } = await seededFieldServer(18748, janRecordEmps, { fieldEmployeeId: 5, fieldName: 'Rafael' }, seedSites);
      try {
        check('janitorial-record server started', upS && sCookie.startsWith('mgr='));
        let sr = await sreq('/api/manager/field-session', { method: 'POST', cookie: sCookie, body: { mode: 'gc' } });
        const gcSeedCookie = (sr.headers.get('set-cookie') || '').split(';')[0];
        check('GC mode on a JANITORIAL-team field record: tagTapRequired is false (the mode governs)', sr.status === 200 && sr.data.employee.tagTapRequired === false && sr.data.employee.fieldMode === 'gc', JSON.stringify(sr.data));
        sr = await sreq('/api/me', { cookie: gcSeedCookie });
        check('…/api/me agrees: tagTapRequired false in GC mode', sr.status === 200 && sr.data.employee.tagTapRequired === false, JSON.stringify(sr.data.employee));
        sr = await sreq('/api/punch', { method: 'POST', cookie: gcSeedCookie, body: { type: 'in', siteId: 3, ...INSIDE, photo: JPEG } });
        check('GC-mode clock-in at a tagged site with NO tap succeeds on the janitorial-team record', sr.status === 200 && sr.data.punch.employeeId === 5, JSON.stringify(sr.data));
        sr = await sreq('/api/punch', { method: 'POST', cookie: gcSeedCookie, body: { type: 'out', siteId: 3, ...INSIDE, photo: JPEG } });
        check('GC-mode clock-out with NO tap succeeds too', sr.status === 200 && sr.data.status === 'off', JSON.stringify(sr.data));
        sr = await sreq('/api/manager/field-session', { method: 'POST', cookie: sCookie, body: { mode: 'janitor' } });
        const janSeedCookie = (sr.headers.get('set-cookie') || '').split(';')[0];
        check('janitor mode on the same record: tagTapRequired is true', sr.status === 200 && sr.data.employee.tagTapRequired === true, JSON.stringify(sr.data));
        sr = await sreq('/api/punch', { method: 'POST', cookie: janSeedCookie, body: { type: 'in', siteId: 3, ...INSIDE, photo: JPEG } });
        check('janitor-mode clock-in without a tap → 403 tag_tap_required', sr.status === 403 && sr.data.code === 'tag_tap_required', JSON.stringify(sr.data));
      } finally { childS.kill(); }
    }
    // Served frontend carries the field-work UI.
    const appJsField = await (await fetch(BASE + '/app.js')).text();
    check('app.js: manager tab bar has Work as GC + Work as Janitor before Setup', appJsField.includes("fieldgc: 'Work as GC'") && appJsField.includes("fieldjanitor: 'Work as Janitor'") && appJsField.indexOf("'fieldgc'") < appJsField.indexOf("'setup'"));
    check('app.js: field tabs mint sessions and render the employee UI with a mode banner + exit', appJsField.includes('/api/manager/field-session') && appJsField.includes('/api/manager/field-profile') && appJsField.includes('id="exitField"') && appJsField.includes('Field work'));
    check('app.js: field UI has NO employee picker anywhere', !appJsField.includes('fpPick') && !appJsField.includes('fpUse') && !appJsField.includes('fpCreate') && !appJsField.includes('Work as an existing employee') && !appJsField.includes('Set up your field work profile'));
    check('app.js: Setup field card is his own name only (Your field name + Switch to my own profile)', appJsField.includes('Your field name') && appJsField.includes('id="fpName"') && appJsField.includes('Switch to my own profile') && appJsField.includes('fpSwitch'));
    check('app.js: no read-only preview endpoint remains', !appJsField.includes('/api/manager/preview'));

    console.log('\n— Viewable PINs (manager reveal) —');
    r = await req('/api/manager/employees', { method: 'POST', cookie: mc, body: { name: 'Pin Paula', pin: '2468', team: 'gc' } });
    const pinPaula = r.data.employee;
    check('employee created with a PIN reports pinViewable true', r.status === 200 && pinPaula.hasPin === true && pinPaula.pinViewable === true, JSON.stringify(pinPaula));
    check('employee payloads never carry pinEnc or a pin value', !('pinEnc' in pinPaula) && !('pin' in pinPaula) && !JSON.stringify(pinPaula).includes('2468'), JSON.stringify(pinPaula));
    r = await req(`/api/manager/employees/${pinPaula.id}/pin`, { cookie: mc });
    check('manager reveal returns the PIN', r.status === 200 && r.data.viewable === true && r.data.pin === '2468', JSON.stringify(r.data));
    r = await req(`/api/manager/employees/${pinPaula.id}/pin`, { cookie: empCookie });
    check('reveal with an EMPLOYEE session → 401', r.status === 401);
    r = await req(`/api/manager/employees/${pinPaula.id}/pin`, { device: gcDevice });
    check('reveal with a device token → 401', r.status === 401);
    r = await req(`/api/manager/employees/${pinPaula.id}/pin`);
    check('reveal with no credential → 401', r.status === 401);
    const diskDb = JSON.parse(fs.readFileSync(path.join(dataDir, 'db.json'), 'utf8'));
    const diskEmp = diskDb.employees.find((e) => e.id === pinPaula.id);
    check('pinEnc in db.json is ciphertext (iv.tag.data hex), never the plaintext PIN', !!diskEmp && typeof diskEmp.pinEnc === 'string' && diskEmp.pinEnc.split('.').length === 3 && diskEmp.pinEnc !== '2468' && !('pin' in diskEmp), JSON.stringify(diskEmp && diskEmp.pinEnc));
    check('the PIN encryption key persisted in settings (64 hex chars)', typeof diskDb.settings.pinKey === 'string' && diskDb.settings.pinKey.length === 64);
    r = await req(`/api/manager/employees/${pinPaula.id}`, { method: 'PUT', cookie: mc, body: { pin: '1357' } });
    check('PIN change succeeds', r.status === 200 && r.data.employee.hasPin === true && r.data.employee.pinViewable === true);
    r = await req(`/api/manager/employees/${pinPaula.id}/pin`, { cookie: mc });
    check('reveal after the change returns the NEW PIN', r.status === 200 && r.data.pin === '1357', JSON.stringify(r.data));
    r = await req('/api/employee/login', { method: 'POST', body: { name: 'Pin Paula', pin: '2468' } });
    check('the OLD PIN no longer logs in', r.status === 401);
    r = await req('/api/employee/login', { method: 'POST', body: { name: 'Pin Paula', pin: '1357' } });
    check('the NEW PIN logs in (hash verification unchanged)', r.status === 200);
    const histAll = (await req('/api/manager/history', { cookie: mc })).data.history;
    const pinHist = histAll.filter((h) => h.entityId === pinPaula.id || String(h.entityTitle || '').includes('Pin Paula'));
    check('no history entry for the employee contains a PIN value', !JSON.stringify(pinHist).includes('1357') && !JSON.stringify(pinHist).includes('2468'), JSON.stringify(pinHist).slice(0, 200));
    r = await req(`/api/manager/employees/${pinPaula.id}`, { method: 'PUT', cookie: mc, body: { clearPin: true } });
    check('clearing the PIN clears the hash and pinEnc', r.status === 200 && r.data.employee.hasPin === false && r.data.employee.pinViewable === false);
    r = await req(`/api/manager/employees/${pinPaula.id}/pin`, { cookie: mc });
    check('reveal after clearing reports no PIN', r.status === 200 && r.data.hasPin === false && r.data.pin === null);
    // Scenario C — a legacy PIN (hash only, set before pinEnc
    // existed) is not viewable; setting a fresh PIN makes it so.
    {
      const legacyPinEmps = [{ id: 9, name: 'Legacy Pin', role: '', team: 'gc', active: true, pinHash: { salt: 'testsalt', hash: sha256('testsalt:9999') }, linkToken: 'x9', deviceTokens: [], lang: 'en' }];
      const { childS, sreq, sCookie, upS } = await seededFieldServer(18747, legacyPinEmps, {});
      try {
        check('legacy-PIN server started', upS && sCookie.startsWith('mgr='));
        let sr = await sreq('/api/manager/employees', { cookie: sCookie });
        const lp = sr.data.employees.find((e) => e.id === 9);
        check('legacy employee: hasPin true, pinViewable false', !!lp && lp.hasPin === true && lp.pinViewable === false, JSON.stringify(lp));
        sr = await sreq('/api/manager/employees/9/pin', { cookie: sCookie });
        check('legacy reveal → not viewable (hash only, unrecoverable)', sr.status === 200 && sr.data.hasPin === true && sr.data.viewable === false && sr.data.legacy === true && sr.data.pin === null, JSON.stringify(sr.data));
        sr = await sreq('/api/manager/employees/pins', { cookie: sCookie });
        check('bulk reveal OMITS the legacy PIN (absent from the pairs, not null)', sr.status === 200 && Array.isArray(sr.data.pins) && !sr.data.pins.some((x) => x.id === 9), JSON.stringify(sr.data));
        sr = await sreq('/api/employee/login', { method: 'POST', body: { name: 'Legacy Pin', pin: '9999' } });
        check('legacy PIN still logs in via the hash', sr.status === 200, JSON.stringify(sr.data));
        sr = await sreq('/api/manager/employees/9', { method: 'PUT', cookie: sCookie, body: { pin: '5555' } });
        check('setting a fresh PIN on the legacy employee succeeds', sr.status === 200 && sr.data.employee.pinViewable === true);
        sr = await sreq('/api/manager/employees/9/pin', { cookie: sCookie });
        check('…and now the reveal returns the new PIN', sr.status === 200 && sr.data.viewable === true && sr.data.pin === '5555', JSON.stringify(sr.data));
        sr = await sreq('/api/manager/employees/pins', { cookie: sCookie });
        check('bulk reveal now INCLUDES the freshly set PIN', sr.status === 200 && sr.data.pins.some((x) => x.id === 9 && x.pin === '5555'), JSON.stringify(sr.data));
      } finally { childS.kill(); }
    }
    check('app.js: Crew rows carry the Show PIN reveal wiring + legacy note', appJsField.includes('data-showpin') && appJsField.includes("/pin')") && appJsField.includes('PIN not viewable (set before this update)'));

    // Bulk reveal (Show all PINs): every viewable PIN in ONE call;
    // employees with no PIN — or a cleared one — are simply absent.
    r = await req('/api/manager/employees', { method: 'POST', cookie: mc, body: { name: 'Bulk Bea', pin: '1122', team: 'gc' } });
    const bulkBea = r.data.employee;
    r = await req('/api/manager/employees', { method: 'POST', cookie: mc, body: { name: 'Bulk Ben', pin: '3344', team: 'janitorial' } });
    const bulkBen = r.data.employee;
    r = await req('/api/manager/employees', { method: 'POST', cookie: mc, body: { name: 'Bulk Nopin', team: 'gc' } });
    const bulkNopin = r.data.employee;
    r = await req('/api/manager/employees/pins', { cookie: mc });
    check('bulk reveal returns every viewable PIN at once', r.status === 200 && Array.isArray(r.data.pins)
      && r.data.pins.some((x) => x.id === bulkBea.id && x.pin === '1122')
      && r.data.pins.some((x) => x.id === bulkBen.id && x.pin === '3344'), JSON.stringify(r.data).slice(0, 200));
    check('bulk reveal omits no-PIN and cleared-PIN employees', !r.data.pins.some((x) => x.id === bulkNopin.id) && !r.data.pins.some((x) => x.id === pinPaula.id), JSON.stringify(r.data).slice(0, 200));
    check('bulk reveal entries carry ONLY id + pin', r.data.pins.length > 0 && r.data.pins.every((x) => Object.keys(x).sort().join(',') === 'id,pin'), JSON.stringify(r.data).slice(0, 200));
    r = await req('/api/manager/employees/pins', { cookie: empCookie });
    check('bulk reveal with an EMPLOYEE session → 401', r.status === 401);
    r = await req('/api/manager/employees/pins', { device: gcDevice });
    check('bulk reveal with a device token → 401', r.status === 401);
    r = await req('/api/manager/employees/pins');
    check('bulk reveal with no credential → 401', r.status === 401);
    r = await req(`/api/manager/employees/${bulkBea.id}/pin`, { cookie: mc });
    check('per-person reveal still works alongside the bulk endpoint', r.status === 200 && r.data.viewable === true && r.data.pin === '1122', JSON.stringify(r.data));
    check('app.js: Show all PINs button + reveal-all / hide-all wiring in the Team tab', appJsField.includes('id="showAllPins"') && appJsField.includes('Show all PINs') && appJsField.includes('Hide all PINs') && appJsField.includes('/api/manager/employees/pins'));

    console.log('\n— Single-site customers ADOPT an existing same-name site —');
    // (a) Create-with-single: an unassigned site with the same name is
    // LINKED, not duplicated — it keeps its tag + coordinates.
    r = await req('/api/manager/sites', { method: 'POST', cookie: mc, body: { name: 'Harbor Point', address: '9 Harbor Way', lat: 37.85, lng: -122.27, radiusFt: 400, tagId: 'HARBOR-TAG' } });
    const harborSite = r.data.site;
    check('unassigned Harbor Point site created with tag + coords', r.status === 200 && !harborSite.customerId && harborSite.tagId === 'HARBOR-TAG');
    r = await req('/api/manager/customers', { method: 'POST', cookie: mc, body: { name: 'Harbor Point', siteType: 'single' } });
    const harborCust = r.data.customer;
    check('single customer named like the site counts exactly 1 site', r.status === 200 && harborCust.siteCount === 1, JSON.stringify(harborCust));
    r = await req('/api/manager/sites', { cookie: mc });
    const harborSites = r.data.sites.filter((s) => s.name === 'Harbor Point');
    check('adoption: still exactly ONE Harbor Point site — the original, now assigned, tag/coords intact', harborSites.length === 1 && harborSites[0].id === harborSite.id && harborSites[0].customerId === harborCust.id && harborSites[0].tagId === 'HARBOR-TAG' && harborSites[0].lat === 37.85 && harborSites[0].lng === -122.27, JSON.stringify(harborSites));
    // (b) Switch multi→single with a same-name unassigned site → links.
    r = await req('/api/manager/sites', { method: 'POST', cookie: mc, body: { name: 'Maple Court', address: '3 Maple St', lat: 37.86, lng: -122.28, radiusFt: 500, tagId: 'MAPLE-TAG' } });
    const mapleSite = r.data.site;
    r = await req('/api/manager/customers', { method: 'POST', cookie: mc, body: { name: 'Maple Court', siteType: 'multi' } });
    const mapleCust = r.data.customer;
    check('Maple Court starts multi with no sites', r.status === 200 && mapleCust.siteCount === 0);
    r = await req(`/api/manager/customers/${mapleCust.id}`, { method: 'PUT', cookie: mc, body: { siteType: 'single' } });
    check('switch to single ADOPTS the same-name site (count 1, no duplicate)', r.status === 200 && r.data.customer.siteCount === 1, JSON.stringify(r.data.customer));
    r = await req(`/api/manager/customers/${mapleCust.id}/detail`, { cookie: mc });
    check('adopted-on-switch site is the original Maple Court site', r.data.sites.length === 1 && r.data.sites[0].id === mapleSite.id && r.data.sites[0].tagId === 'MAPLE-TAG' && r.data.sites[0].lat === 37.86, JSON.stringify(r.data.sites));
    // (c) Manual link: replaces a blank auto-site; unreferenced blank
    // is DELETED.
    r = await req('/api/manager/customers', { method: 'POST', cookie: mc, body: { name: 'Fresh Blank Co', siteType: 'single' } });
    const freshCust = r.data.customer;
    r = await req(`/api/manager/customers/${freshCust.id}/detail`, { cookie: mc });
    const freshBlank = r.data.sites[0];
    check('Fresh Blank Co starts with its blank auto site + unassigned list in detail', !!freshBlank && freshBlank.lat === null && Array.isArray(r.data.unassignedSites), JSON.stringify(r.data.sites));
    r = await req('/api/manager/sites', { method: 'POST', cookie: mc, body: { name: 'Real Depot', address: '44 Depot Rd', lat: 37.87, lng: -122.29, radiusFt: 500, tagId: 'DEPOT-TAG' } });
    const realDepot = r.data.site;
    r = await req(`/api/manager/customers/${freshCust.id}/adopt-site`, { method: 'POST', cookie: mc, body: { siteId: realDepot.id } });
    check('manual adopt links the real site and reports the blank removed', r.status === 200 && r.data.site.id === realDepot.id && r.data.site.customerId === freshCust.id && r.data.removedBlankSite === true && r.data.deactivatedBlankSite === false, JSON.stringify(r.data));
    r = await req('/api/manager/sites', { cookie: mc });
    check('unreferenced blank site is GONE from the site list', !r.data.sites.some((s) => s.id === freshBlank.id));
    r = await req(`/api/manager/customers/${freshCust.id}/detail`, { cookie: mc });
    check('customer now has exactly the adopted real site', r.data.sites.length === 1 && r.data.sites[0].id === realDepot.id && r.data.sites[0].lat === 37.87);
    // (d) Manual link with a REFERENCED blank → blank deactivated, kept.
    r = await req('/api/manager/customers', { method: 'POST', cookie: mc, body: { name: 'Referenced Blank Co', siteType: 'single' } });
    const refCust = r.data.customer;
    r = await req(`/api/manager/customers/${refCust.id}/detail`, { cookie: mc });
    const refBlank = r.data.sites[0];
    r = await req('/api/manager/shifts', { method: 'POST', cookie: mc, body: { employeeId: emp.id, siteId: refBlank.id, date: '2027-03-01', start: '08:00', end: '09:00' } });
    check('a shift referencing the blank site seeds the reference', r.status === 200, JSON.stringify(r.data));
    r = await req('/api/manager/sites', { method: 'POST', cookie: mc, body: { name: 'Depot Two', address: '45 Depot Rd', lat: 37.88, lng: -122.3, radiusFt: 500 } });
    const depotTwo = r.data.site;
    r = await req(`/api/manager/customers/${refCust.id}/adopt-site`, { method: 'POST', cookie: mc, body: { siteId: depotTwo.id } });
    check('manual adopt with a referenced blank reports deactivation, not removal', r.status === 200 && r.data.deactivatedBlankSite === true && r.data.removedBlankSite === false, JSON.stringify(r.data));
    r = await req('/api/manager/sites', { cookie: mc });
    const refBlankAfter = r.data.sites.find((s) => s.id === refBlank.id);
    check('referenced blank site still exists but is INACTIVE (never auto-removed)', !!refBlankAfter && refBlankAfter.active === false, JSON.stringify(refBlankAfter));
    // (e) Guards: multi customers and other customers' sites.
    r = await req('/api/manager/customers', { method: 'POST', cookie: mc, body: { name: 'Guard Multi Co', siteType: 'multi' } });
    const guardMulti = r.data.customer;
    r = await req(`/api/manager/customers/${guardMulti.id}/adopt-site`, { method: 'POST', cookie: mc, body: { siteId: depotTwo.id } });
    check('adopt-site for a MULTI-site customer → 400', r.status === 400, JSON.stringify(r.data).slice(0, 120));
    r = await req(`/api/manager/customers/${freshCust.id}/adopt-site`, { method: 'POST', cookie: mc, body: { siteId: mapleSite.id } });
    check('adopt-site with a site owned by another customer → 400', r.status === 400);
    check('app.js: customer detail carries the Use an existing site instead flow', appJsField.includes('Use an existing site instead') && appJsField.includes('adopt-site') && appJsField.includes('custAdopt'));
    // (f) THE Oakwood scenario, end-to-end on a fresh seeded server:
    // the seeded Oakwood Club site (tag + geofence) already exists and
    // is unassigned; a new single-site customer "Oakwood Club" must
    // end up with exactly that site — no blank duplicate.
    {
      const oakSeed = [{ id: 1, name: 'Oakwood Club', address: '4000 Mount Diablo Blvd, Lafayette, CA 94549', lat: 37.8901, lng: -122.1491, radiusFt: 500, tagId: '53:02:59:4D:74:00:01', active: true, customerId: null }];
      const { childS, sreq, sCookie, upS } = await seededFieldServer(18749, [], {}, oakSeed);
      try {
        check('Oakwood-scenario server started', upS && sCookie.startsWith('mgr='));
        let sr = await sreq('/api/manager/customers', { method: 'POST', cookie: sCookie, body: { name: 'Oakwood Club', siteType: 'single' } });
        const oakCust = sr.data.customer;
        check('Oakwood Club single-site customer created with siteCount 1', sr.status === 200 && oakCust.siteCount === 1, JSON.stringify(oakCust));
        sr = await sreq('/api/manager/sites', { cookie: sCookie });
        const oakSites = sr.data.sites.filter((s) => s.name === 'Oakwood Club');
        check('Oakwood: exactly ONE site exists afterwards — the seeded one, assigned, tag + coords intact', oakSites.length === 1 && oakSites[0].id === 1 && oakSites[0].customerId === oakCust.id && oakSites[0].tagId === '53:02:59:4D:74:00:01' && oakSites[0].lat === 37.8901 && oakSites[0].lng === -122.1491 && oakSites[0].radiusFt === 500, JSON.stringify(oakSites));
      } finally { childS.kill(); }
    }

    console.log('\n— Manager session: 30-minute SLIDING inactivity timeout —');
    {
      const idleDir = fs.mkdtempSync(path.join(os.tmpdir(), 'clockin-idle-'));
      fs.writeFileSync(path.join(idleDir, 'db.json'), JSON.stringify({
        nextId: 100, seq: 0, managerPasswordHash: null, employees: [], customers: [], sites: [], punches: [], shifts: [], attempts: [], reports: [], workOrders: [], jobSessions: [], receipts: [], woPhotos: [], drafts: [], history: [], tagTaps: [], settings: {},
      }));
      const idleChild = spawn('node', [path.join(__dirname, '..', 'server.js')], {
        env: { ...process.env, PORT: '18748', DATA_DIR: idleDir, MANAGER_PASSWORD: 'legacy-pass', MGR_IDLE_MS: '1200', APP_TIMEZONE: 'America/Los_Angeles', PUBLIC_BASE_URL: 'http://127.0.0.1:18748', NTFY_BASE_URL: NTFY_BASE, TRANSLATE_BASE_URL: TRANSLATE_BASE },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      idleChild.stderr.on('data', (d) => process.stderr.write('[idle] ' + d));
      let idleUp = false;
      for (let i = 0; i < 50 && !idleUp; i++) { try { const rr = await fetch('http://127.0.0.1:18748/api/config'); idleUp = rr.ok; } catch { await new Promise((r) => setTimeout(r, 200)); } }
      const ireq = async (pathname, opts = {}) => {
        const headers = { 'Content-Type': 'application/json' };
        if (opts.cookie) headers.Cookie = opts.cookie;
        const rr = await fetch('http://127.0.0.1:18748' + pathname, { method: opts.method || 'GET', headers, body: opts.body ? JSON.stringify(opts.body) : undefined });
        const text = await rr.text(); let data; try { data = JSON.parse(text); } catch { data = text; }
        return { status: rr.status, data, headers: rr.headers };
      };
      const nap = (ms) => new Promise((r) => setTimeout(r, ms));
      try {
        check('idle-test server started (1.2s window)', idleUp);
        let ir = await ireq('/api/manager/login', { method: 'POST', body: { password: 'legacy-pass' } });
        const idleSetCookie = ir.headers.get('set-cookie') || '';
        const idleCookie = idleSetCookie.split(';')[0];
        check('manager login cookie carries a generous Max-Age (7 days)', ir.status === 200 && idleSetCookie.includes('Max-Age=604800'), idleSetCookie);
        ir = await ireq('/api/manager/employees', { cookie: idleCookie });
        check('fresh manager session works', ir.status === 200);
        await nap(700);
        ir = await ireq('/api/manager/session', { cookie: idleCookie });
        check('session alive after 0.7s idle (inside the window)', ir.status === 200 && ir.data.authed === true);
        await nap(700);
        ir = await ireq('/api/manager/employees', { cookie: idleCookie });
        check('SLIDING: still valid after ~1.4s total with activity (past one full window)', ir.status === 200, JSON.stringify(ir.data).slice(0, 120));
        await nap(1700);
        ir = await ireq('/api/manager/session', { cookie: idleCookie });
        check('session expired after >window of true inactivity', ir.status === 200 && ir.data.authed === false, JSON.stringify(ir.data));
        ir = await ireq('/api/manager/employees', { cookie: idleCookie });
        check('manager API returns 401 after the idle expiry', ir.status === 401);
      } finally { idleChild.kill(); }
    }

    console.log('\n— Manager report corrections (edit / delete) —');
    // An English report filed by the tech, with a photo.
    r = await req('/api/reports', { method: 'POST', device: techDevice, body: { siteId: oakwood.id, title: 'Typo Titel', body: 'Details with a mistkae.', photos: [JPEG] } });
    const repFix = r.data.report;
    check('report to correct filed (with photo)', r.status === 200 && !!repFix && repFix.photoUrls.length === 1, JSON.stringify(r.data));
    const repPhotoUrl = repFix.photoUrls[0];
    const repPhotoPath = path.join(dataDir, 'photos', path.basename(repPhotoUrl));
    check('report photo exists on disk before delete', fs.existsSync(repPhotoPath), repPhotoPath);
    r = await req(`/api/manager/reports/${repFix.id}`, { method: 'PUT', cookie: empCookie, body: { title: 'Hacked' } });
    check('report edit with an EMPLOYEE session → 401', r.status === 401);
    r = await req(`/api/manager/reports/${repFix.id}`, { method: 'PUT', device: techDevice, body: { title: 'Hacked' } });
    check('report edit with a device token → 401 (employees cannot edit their own reports)', r.status === 401);
    r = await req(`/api/manager/reports/${repFix.id}`, { method: 'DELETE', device: techDevice });
    check('report delete with a device token → 401', r.status === 401);
    r = await req(`/api/manager/reports/${repFix.id}`, { method: 'PUT', cookie: mc, body: { title: 'Fixed Title', body: 'Corrected details.', siteId: 99999 } });
    check('report edit with an unknown site → 400', r.status === 400, JSON.stringify(r.data));
    r = await req(`/api/manager/reports/${repFix.id}`, { method: 'PUT', cookie: mc, body: { title: '  ', body: 'x' } });
    check('report edit with an empty title → 400', r.status === 400);
    r = await req(`/api/manager/reports/${repFix.id}`, { method: 'PUT', cookie: mc, body: { title: 'Fixed Title', body: 'Corrected details.', siteId: openSite.id } });
    check('manager report edit persists (title, body, site) with the edited marker', r.status === 200 && r.data.report.title === 'Fixed Title' && r.data.report.body === 'Corrected details.' && r.data.report.siteId === openSite.id && r.data.report.siteName === openSite.name && !!r.data.report.editedAt, JSON.stringify(r.data));
    const repHist = (await req('/api/manager/history', { cookie: mc })).data.history;
    const repEditEntry = repHist.find((h) => h.action === 'report_edited' && h.entityId === repFix.id);
    check('report_edited history-logged with field-level from→to', !!repEditEntry && repEditEntry.changes.title.from === 'Typo Titel' && repEditEntry.changes.title.to === 'Fixed Title' && repEditEntry.changes.body.from === 'Details with a mistkae.' && repEditEntry.changes.siteId.to === openSite.id, JSON.stringify(repEditEntry));
    // A Spanish report: the manager reads titleEn/bodyEn. Editing must
    // replace BOTH the canonical text and the stored translation.
    r = await req('/api/reports', { method: 'POST', device: techDevice, body: { siteId: oakwood.id, title: 'Fuga de agua', body: 'Hay agua en el piso.', photos: [], lang: 'es' } });
    const repEsFix = r.data.report;
    check('Spanish report filed with a stored English translation', r.status === 200 && !!repEsFix && repEsFix.titleEn === 'EN(Fuga de agua)' && repEsFix.bodyEn === 'EN(Hay agua en el piso.)', JSON.stringify(repEsFix));
    r = await req(`/api/manager/reports/${repEsFix.id}`, { method: 'PUT', cookie: mc, body: { title: 'Water leak — corrected', body: 'Water on the floor, mopped up.' } });
    check('Spanish report edit: canonical text AND translation both become the edited text', r.status === 200 && r.data.report.title === 'Water leak — corrected' && r.data.report.titleEn === 'Water leak — corrected' && r.data.report.bodyEn === 'Water on the floor, mopped up.' && r.data.report.translationPending === false && !!r.data.report.editedAt, JSON.stringify(r.data.report));
    // Delete: record gone, snapshot in history, photo file removed.
    r = await req(`/api/manager/reports/${repFix.id}`, { method: 'DELETE', cookie: mc });
    check('manager report delete succeeds', r.status === 200 && r.data.deleted === repFix.id, JSON.stringify(r.data));
    r = await req('/api/manager/reports', { cookie: mc });
    check('deleted report is gone from the manager list', r.status === 200 && !r.data.reports.some((x) => x.id === repFix.id));
    const repHist2 = (await req('/api/manager/history', { cookie: mc })).data.history;
    const repDelEntry = repHist2.find((h) => h.action === 'report_deleted' && h.entityId === repFix.id);
    check('report_deleted history-logged with the full snapshot (incl. photo file names)', !!repDelEntry && !!repDelEntry.snapshot && repDelEntry.snapshot.title === 'Fixed Title' && Array.isArray(repDelEntry.snapshot.photoFiles) && repDelEntry.snapshot.photoFiles.length === 1, JSON.stringify(repDelEntry && repDelEntry.snapshot));
    check('report photo file deleted from disk', !fs.existsSync(repPhotoPath), repPhotoPath);
    r = await req(`/api/manager/reports/${repFix.id}`, { method: 'DELETE', cookie: mc });
    check('deleting the same report again → 404', r.status === 404);
    const appJsRep = await (await fetch(BASE + '/app.js')).text();
    check('app.js: Reports tab has Edit + Delete + the Edited by manager marker', appJsRep.includes('data-editreport') && appJsRep.includes('data-delreport') && appJsRep.includes('Edited by manager') && appJsRep.includes('Save correction'));

    console.log('\n— On Site: live time on shift —');
    // Payload: the board carries the shift's clock-in instant
    // (shiftStart) plus `since` — the current status start, i.e. the
    // lunch/break start instant when on one. Both come from statusOf,
    // which walks the punches in recorded (seq) order.
    r = await req('/api/manager/employees', { method: 'POST', cookie: mc, body: { name: 'Duration Worker' } });
    const dw = r.data.employee;
    const dwIn = Date.now() - (3 * 3600 + 25 * 60) * 1000; // clocked in 3 hrs 25 min ago
    r = await req('/api/manager/punches', { method: 'POST', cookie: mc, body: { employeeId: dw.id, siteId: oakwood.id, type: 'in', ts: dwIn } });
    check('duration worker clock-in entered', r.status === 200, JSON.stringify(r.data));
    r = await req('/api/manager/board', { cookie: mc });
    let dwRow = r.data.onSite.find((o) => o.employee.id === dw.id);
    check('board payload: working employee carries shiftStart = the clock-in instant', !!dwRow && dwRow.status === 'working' && dwRow.shiftStart === dwIn && dwRow.since === dwIn, JSON.stringify(dwRow));
    const dwLunch = Date.now() - 18 * 60000; // on lunch for 18 min
    await req('/api/manager/punches', { method: 'POST', cookie: mc, body: { employeeId: dw.id, siteId: oakwood.id, type: 'lunch_start', ts: dwLunch } });
    r = await req('/api/manager/board', { cookie: mc });
    dwRow = r.data.onSite.find((o) => o.employee.id === dw.id);
    check('board payload: on lunch — since = the lunch start, shiftStart still the clock-in', !!dwRow && dwRow.status === 'on_lunch' && dwRow.since === dwLunch && dwRow.shiftStart === dwIn, JSON.stringify(dwRow));
    const dwLunchEnd = Date.now() - 12 * 60000;
    const dwBreak = Date.now() - 10 * 60000; // on break for 10 min
    await req('/api/manager/punches', { method: 'POST', cookie: mc, body: { employeeId: dw.id, siteId: oakwood.id, type: 'lunch_end', ts: dwLunchEnd } });
    await req('/api/manager/punches', { method: 'POST', cookie: mc, body: { employeeId: dw.id, siteId: oakwood.id, type: 'break_start', ts: dwBreak } });
    r = await req('/api/manager/board', { cookie: mc });
    dwRow = r.data.onSite.find((o) => o.employee.id === dw.id);
    check('board payload: on break — since = the break start, shiftStart still the clock-in', !!dwRow && dwRow.status === 'on_break' && dwRow.since === dwBreak && dwRow.shiftStart === dwIn, JSON.stringify(dwRow));
    // Overnight: clocked in 26 hrs 10 min ago (yesterday) and still on
    // the clock — shiftStart is that exact instant, no same-day reset.
    r = await req('/api/manager/employees', { method: 'POST', cookie: mc, body: { name: 'Overnight Duration' } });
    const ow = r.data.employee;
    const owIn = Date.now() - (26 * 3600 + 10 * 60) * 1000;
    await req('/api/manager/punches', { method: 'POST', cookie: mc, body: { employeeId: ow.id, siteId: oakwood.id, type: 'in', ts: owIn } });
    r = await req('/api/manager/board', { cookie: mc });
    const owRow = r.data.onSite.find((o) => o.employee.id === ow.id);
    check("board payload: overnight worker's shiftStart is yesterday's clock-in (no same-day reset)", !!owRow && owRow.status === 'working' && owRow.shiftStart === owIn, JSON.stringify(owRow));
    // Formatter unit checks — the real function, extracted from the
    // served app.js and evaluated.
    const appJsDur = await (await fetch(BASE + '/app.js')).text();
    const fdMatch = appJsDur.match(/function fmtDuration\(ms\) \{[\s\S]*?\n\}/);
    check('app.js: fmtDuration formatter present', !!fdMatch);
    if (fdMatch) {
      const fmtDuration = new Function(fdMatch[0] + '\nreturn fmtDuration;')();
      const MIN = 60000;
      check('fmtDuration: 0 → "0 min", 42 min, 59 min', fmtDuration(0) === '0 min' && fmtDuration(42 * MIN) === '42 min' && fmtDuration(59 * MIN) === '59 min', fmtDuration(42 * MIN));
      check('fmtDuration: 1 hr 0 min / 1 hr 5 min (singular "hr")', fmtDuration(60 * MIN) === '1 hr 0 min' && fmtDuration(65 * MIN) === '1 hr 5 min', fmtDuration(65 * MIN));
      check('fmtDuration: 3 hrs 25 min', fmtDuration((3 * 60 + 25) * MIN) === '3 hrs 25 min', fmtDuration((3 * 60 + 25) * MIN));
      check('fmtDuration: >24h keeps accumulating hours (26 hrs 10 min)', fmtDuration((26 * 60 + 10) * MIN) === '26 hrs 10 min', fmtDuration((26 * 60 + 10) * MIN));
      check('fmtDuration: floors partial minutes and clamps negatives', fmtDuration(90 * 1000) === '1 min' && fmtDuration(-5 * MIN) === '0 min');
    }
    check('app.js: On Site rows render the live duration spans (on shift + on lunch / on break)', appJsDur.includes('onsite-dur') && appJsDur.includes('onSiteDurations') && appJsDur.includes('data-label="on shift"') && appJsDur.includes('data-label="on lunch"') && appJsDur.includes('data-label="on break"'));
    check('app.js: a 30s ticker rewrites only the duration text (updateOnSiteDurations / startBoardTicker)', appJsDur.includes('updateOnSiteDurations') && appJsDur.includes('setInterval(updateOnSiteDurations, 30000)') && appJsDur.includes('startBoardTicker'));

    console.log('\n— Individual hours reports (custom range, CSV + PDF) + GC/Janitor Hours tabs —');
    // Fixtures (Jan 2027, PST). Workweek Sun Jan 10 – Sat Jan 16.
    // Rita (GC) works Mon–Wed 8h (pre-range), then Thu Jan 14 with a
    // 30-min lunch (in 8:00, out 4:30 -> 8 paid), Fri Jan 15 8h, and
    // Sat Jan 16 8h. Her Mon–Fri regular hours fill the weekly 40, so
    // Saturday classifies 0 reg / 8 OT — a report range starting
    // mid-workweek (Thu Jan 14) must still show that: paid 24,
    // reg 16, OT 8 over Jan 14–16.
    const RT = (date, hm) => Date.parse(`${date}T${hm}:00-08:00`);
    const addPunch = async (empId, type, ts) => {
      const rr = await req('/api/manager/punches', { method: 'POST', cookie: mc, body: { employeeId: empId, siteId: oakwood.id, type, ts } });
      if (rr.status !== 200) throw new Error('addPunch failed ' + JSON.stringify(rr.data));
    };
    const addShift8 = async (empId, date) => { await addPunch(empId, 'in', RT(date, '08:00')); await addPunch(empId, 'out', RT(date, '16:00')); };
    r = await req('/api/manager/employees', { method: 'POST', cookie: mc, body: { name: 'Report Rita' } });
    const rita = r.data.employee;
    for (const d of ['2027-01-11', '2027-01-12', '2027-01-13', '2027-01-15', '2027-01-16']) await addShift8(rita.id, d);
    await addPunch(rita.id, 'in', RT('2027-01-14', '08:00'));
    await addPunch(rita.id, 'lunch_start', RT('2027-01-14', '12:00'));
    await addPunch(rita.id, 'lunch_end', RT('2027-01-14', '12:30'));
    await addPunch(rita.id, 'out', RT('2027-01-14', '16:30'));
    r = await req('/api/manager/employees', { method: 'POST', cookie: mc, body: { name: 'Janitor Joe', team: 'janitorial' } });
    const joe = r.data.employee;
    await addShift8(joe.id, '2027-01-14');

    // CSV: header block, per-day rows with the split, totals, shift detail.
    r = await req(`/api/manager/reports/employee-hours?employeeId=${rita.id}&from=2027-01-14&to=2027-01-16&format=csv`, { cookie: mc });
    check('individual CSV downloads with the lastname filename', r.status === 200 && (r.headers.get('content-type') || '').includes('text/csv') && (r.headers.get('content-disposition') || '').includes('Rita-hours-2027-01-14-to-2027-01-16.csv'), JSON.stringify(r.headers));
    check('individual CSV header block (employee, US-format range, workweek start)', typeof r.data === 'string' && r.data.includes('Employee,Report Rita') && r.data.includes('Range,1/14/2027 to 1/16/2027') && r.data.includes('Workweek Starts,Sunday'));
    check('individual CSV day row Jan 14 (lunch 30, 8 paid, 8 reg)', typeof r.data === 'string' && r.data.includes('2027-01-14,Oakwood Club,8:00 AM,4:30 PM,30,8,8,0,0'), String(r.data).slice(0, 400));
    check('individual CSV day row Jan 16 splits 0 reg / 8 OT (range starts mid-workweek, weekly 40 already filled)', typeof r.data === 'string' && r.data.includes('2027-01-16,Oakwood Club,8:00 AM,4:00 PM,0,8,0,8,0'), String(r.data).slice(0, 400));
    check('individual CSV TOTAL row (lunch 30, paid 24, reg 16, OT 8, DT 0)', typeof r.data === 'string' && r.data.includes('TOTAL,,,,30,24,16,8,0'));
    check('individual CSV has the Shift Detail section with per-shift rows', typeof r.data === 'string' && r.data.includes('Shift Detail') && r.data.includes('2027-01-14,Oakwood Club,8:00 AM,4:30 PM,30,8'));
    // The numbers agree with the Pay Period sheet for the same days.
    r = await req('/api/manager/payperiod?start=2027-01-14&end=2027-01-16', { cookie: mc });
    const ritaRow = r.data.employees.find((e) => e.employeeId === rita.id);
    check('individual report totals match the Pay Period tab for the same days (24 / 16 / 8 / 0)',
      !!ritaRow && ritaRow.paidH === 24 && ritaRow.regularH === 16 && ritaRow.overtimeH === 8 && ritaRow.doubleTimeH === 0, JSON.stringify(ritaRow));

    // PDF: same numbers, real PDF bytes.
    const irPdfRes = await fetch(BASE + `/api/manager/reports/employee-hours?employeeId=${rita.id}&from=2027-01-14&to=2027-01-16&format=pdf`, { headers: { Cookie: mc } });
    const irPdfBuf = Buffer.from(await irPdfRes.arrayBuffer());
    const irPdfText = irPdfBuf.toString('latin1');
    check('individual PDF downloads (application/pdf, %PDF, non-trivial size)', irPdfRes.status === 200 && (irPdfRes.headers.get('content-type') || '').includes('application/pdf') && irPdfBuf.slice(0, 5).toString() === '%PDF-' && irPdfBuf.length > 800, 'size ' + irPdfBuf.length);
    check('individual PDF filename uses the lastname stem', (irPdfRes.headers.get('content-disposition') || '').includes('Rita-hours-2027-01-14-to-2027-01-16.pdf'));
    check('individual PDF contains the employee name, US range, and totals', irPdfText.includes('Report Rita') && irPdfText.includes('1/14/2027') && irPdfText.includes('24.00') && irPdfText.includes('DAILY SUMMARY') && irPdfText.includes('SHIFT DETAIL'));

    // A janitor's individual report works too (endpoint is team-agnostic).
    r = await req(`/api/manager/reports/employee-hours?employeeId=${joe.id}&from=2027-01-14&to=2027-01-16&format=csv`, { cookie: mc });
    check("janitor's individual CSV totals (paid 8, reg 8)", r.status === 200 && typeof r.data === 'string' && r.data.includes('TOTAL,,,,0,8,8,0,0'), String(r.data).slice(0, 300));

    // Empty range: a valid zero report, not an error.
    r = await req(`/api/manager/reports/employee-hours?employeeId=${rita.id}&from=2027-03-01&to=2027-03-07&format=csv`, { cookie: mc });
    check('no-punch range CSV is a valid zero report', r.status === 200 && typeof r.data === 'string' && r.data.includes('No hours recorded in this range.'), String(r.data).slice(0, 200));
    const irEmptyRes = await fetch(BASE + `/api/manager/reports/employee-hours?employeeId=${rita.id}&from=2027-03-01&to=2027-03-07&format=pdf`, { headers: { Cookie: mc } });
    const irEmptyText = Buffer.from(await irEmptyRes.arrayBuffer()).toString('latin1');
    check('no-punch range PDF is a valid zero report', irEmptyRes.status === 200 && irEmptyText.includes('%PDF') && irEmptyText.includes('No hours recorded in this range.'));

    // Validation + auth.
    r = await req(`/api/manager/reports/employee-hours?employeeId=${rita.id}&from=2027-01-16&to=2027-01-14&format=csv`, { cookie: mc });
    check('individual report: from after to → 400', r.status === 400);
    r = await req('/api/manager/reports/employee-hours?employeeId=999999&from=2027-01-14&to=2027-01-16&format=csv', { cookie: mc });
    check('individual report: unknown employee → 404', r.status === 404);
    r = await req(`/api/manager/reports/employee-hours?employeeId=${rita.id}&from=2027-13-40&to=2027-01-16&format=csv`, { cookie: mc });
    check('individual report: impossible date → 400', r.status === 400);
    r = await req(`/api/manager/reports/employee-hours?employeeId=${rita.id}&from=2027-01-14&to=2027-01-16`, { cookie: mc });
    check('individual report: missing format → 400', r.status === 400);
    r = await req(`/api/manager/reports/employee-hours?employeeId=${rita.id}&from=2027-01-14&to=2027-01-16&format=xml`, { cookie: mc });
    check('individual report: format=xml → 400', r.status === 400);
    r = await req(`/api/manager/reports/employee-hours?employeeId=${rita.id}&from=2027-01-01&to=2028-01-02&format=csv`, { cookie: mc });
    check('individual report: 367-day range → 400', r.status === 400);
    r = await req(`/api/manager/reports/employee-hours?employeeId=${rita.id}&from=2027-01-01&to=2028-01-01&format=csv`, { cookie: mc });
    check('individual report: exactly 366 days is allowed', r.status === 200);
    r = await req(`/api/manager/reports/employee-hours?employeeId=${rita.id}&from=2027-01-14&to=2027-01-16&format=csv`);
    check('individual report requires manager login (401)', r.status === 401);
    r = await req(`/api/manager/reports/employee-hours?employeeId=${rita.id}&from=2027-01-14&to=2027-01-16&format=csv`, { device: techDevice });
    check('individual report rejects an employee device (401)', r.status === 401);

    // Team scoping on the pay-period payload: rows carry their team,
    // ?team= filters rows AND totals, and the CSV follows.
    const sumPaid = (rows) => Math.round(rows.reduce((a, e) => a + e.paidH, 0) * 100) / 100;
    r = await req('/api/manager/payperiod?start=2027-01-14&end=2027-01-16&team=gc', { cookie: mc });
    check('GC Hours payload: only GC rows, Rita present, Joe absent, totals = sum of rows',
      r.status === 200 && r.data.employees.every((e) => e.team === 'gc') && !!r.data.employees.find((e) => e.employeeId === rita.id) && !r.data.employees.find((e) => e.employeeId === joe.id) && Math.abs(r.data.totals.paidH - sumPaid(r.data.employees)) < 0.001,
      JSON.stringify(r.data.totals));
    r = await req('/api/manager/payperiod?start=2027-01-14&end=2027-01-16&team=janitorial', { cookie: mc });
    check('Janitor Hours payload: only janitorial rows, Joe present (8 paid), Rita absent, totals = sum of rows',
      r.status === 200 && r.data.employees.every((e) => e.team === 'janitorial') && !!r.data.employees.find((e) => e.employeeId === joe.id && e.paidH === 8) && !r.data.employees.find((e) => e.employeeId === rita.id) && Math.abs(r.data.totals.paidH - sumPaid(r.data.employees)) < 0.001,
      JSON.stringify(r.data.totals));
    r = await req('/api/manager/payperiod?start=2027-01-14&end=2027-01-16', { cookie: mc });
    check('unfiltered pay period still shows both teams (back-compat)', r.status === 200 && !!r.data.employees.find((e) => e.employeeId === rita.id) && !!r.data.employees.find((e) => e.employeeId === joe.id));
    r = await req('/api/manager/payperiod?start=2027-01-14&end=2027-01-16&format=csv&team=gc', { cookie: mc });
    check('GC Hours CSV contains Rita + GC TOTAL, never Joe', typeof r.data === 'string' && r.data.includes('Report Rita') && r.data.includes('GC TOTAL') && !r.data.includes('Janitor Joe'));
    r = await req('/api/manager/payperiod?start=2027-01-14&end=2027-01-16&format=csv&team=janitorial', { cookie: mc });
    check('Janitor Hours CSV contains Joe + JANITORIAL TOTAL, never Rita', typeof r.data === 'string' && r.data.includes('Janitor Joe') && r.data.includes('JANITORIAL TOTAL') && !r.data.includes('Report Rita'));

    // Frontend wiring for the split + the Individual report card.
    const appJsHours = await (await fetch(BASE + '/app.js')).text();
    check('app.js: tab bar has GC Hours + Janitor Hours where Pay Period was, in order',
      appJsHours.includes("hoursgc: 'GC Hours'") && appJsHours.includes("hoursjanitor: 'Janitor Hours'") && !appJsHours.includes("payperiod: 'Pay Period'")
      && appJsHours.indexOf("'team'") < appJsHours.indexOf("'hoursgc'") && appJsHours.indexOf("'hoursgc'") < appJsHours.indexOf("'hoursjanitor'") && appJsHours.indexOf("'hoursjanitor'") < appJsHours.indexOf("'schedulegc'"));
    check('app.js: Hours tabs dispatch per team and scope the fetch + CSV by team',
      appJsHours.includes("hoursgc: () => drawPayPeriod('gc')") && appJsHours.includes("hoursjanitor: () => drawPayPeriod('janitorial')") && appJsHours.includes('&team=${team}'));
    check('app.js: Individual report card lives in the Hours tabs with a team-scoped dropdown',
      appJsHours.includes('Individual report') && appJsHours.includes('id="irEmp"') && appJsHours.includes('e.team === team') && appJsHours.includes('id="irFrom"') && appJsHours.includes('id="irTo"')
      && appJsHours.includes('/api/manager/reports/employee-hours') && appJsHours.includes('Download CSV') && appJsHours.includes('Download PDF'));

    console.log('\n— Frontend serves —');
    const home = await fetch(BASE + '/');
    const html = await home.text();
    check('GET / returns the app page', home.status === 200 && html.includes('Employee Clock In'));
    const tagPage = await fetch(BASE + '/?tag=' + encodeURIComponent(oakwood.tagId));
    check('GET /?tag=… returns the app page (tag-tap URL)', tagPage.status === 200);
    const mgrPage = await fetch(BASE + '/manager');
    const mgrHtml = await mgrPage.text();
    check('GET /manager returns the app page (manager entrance, 200 HTML — not the JSON 404)', mgrPage.status === 200 && mgrHtml.includes('Employee Clock In'), 'got ' + mgrPage.status);
    const mgrSlash = await fetch(BASE + '/manager/');
    check('GET /manager/ returns the app page too', mgrSlash.status === 200);
    const mgrTag = await fetch(BASE + '/manager?tag=' + encodeURIComponent(oakwood.tagId));
    check('GET /manager?tag=… still serves the app page', mgrTag.status === 200);

    console.log(`\n==== ${passed} passed, ${failed} failed ====`);
  } finally {
    child.kill();
  }
  process.exit(failed ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
