'use strict';
// HTTP-level verification for the standalone clock-in app.
// Spawns the real server on a test port with a throwaway DATA_DIR,
// then drives it exactly the way phones and the manager browser would.
const { spawn } = require('child_process');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const PORT = 18741;
const BASE = `http://127.0.0.1:${PORT}`;
const NTFY_PORT = 18742;
const NTFY_BASE = `http://127.0.0.1:${NTFY_PORT}`;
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

  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'clockin-test-'));
  const child = spawn('node', [path.join(__dirname, '..', 'server.js')], {
    env: { ...process.env, PORT: String(PORT), DATA_DIR: dataDir, MANAGER_PASSWORD: 'test-pass-123', PUBLIC_BASE_URL: BASE, APP_TIMEZONE: 'America/Los_Angeles', NTFY_BASE_URL: NTFY_BASE },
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
    r = await punch({ type: 'in', siteId: oakwood.id, ...INSIDE });
    check('punch without photo rejected', r.status === 400 && /photo/i.test(r.data.error));
    r = await punch({ type: 'in', siteId: oakwood.id, ...OUTSIDE, photo: JPEG });
    check('clock-in OUTSIDE geofence rejected', r.status === 403 && /Outside the geofence/.test(r.data.error), JSON.stringify(r.data));
    r = await punch({ type: 'in', siteId: oakwood.id, photo: JPEG });
    check('punch without GPS rejected', r.status === 400);
    r = await punch({ type: 'in', siteId: oakwood.id, ...INSIDE, photo: JPEG });
    check('clock-in inside fence with photo succeeds', r.status === 200 && r.data.punch.withinFence === true && !!r.data.punch.photoUrl, JSON.stringify(r.data));
    r = await punch({ type: 'in', siteId: oakwood.id, ...INSIDE, photo: JPEG });
    check('double clock-in rejected by state machine', r.status === 409);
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
    r = await punch({ type: 'in', siteId: oakwood.id, ...INSIDE, photo: JPEG });
    check('inside-fence clock-in still succeeds after alerts checks', r.status === 200);
    r = await req('/api/manager/attempts', { cookie });
    check('inside-fence punch created NO new attempt', r.data.attempts.length === 1, 'got ' + r.data.attempts.length);
    r = await req('/api/manager/clock-out', { method: 'POST', cookie, body: { employeeId: emp.id, ts: Date.now() + 60000 } });
    check('cleanup manager clock-out succeeds', r.status === 200);

    console.log('\n— Manager clock-out (forgot to clock out) —');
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

    console.log('\n— PIN enforcement —');
    r = await req('/api/manager/employees', { method: 'POST', cookie, body: { name: 'Pin Worker', pin: '1234' } });
    const pinEmp = r.data.employee;
    check('PIN not exposed in employee record', pinEmp.hasPin === true && !('pinHash' in pinEmp) && !('pin' in pinEmp));
    r = await req(`/api/manager/employees/${pinEmp.id}/link`, { cookie });
    const pinToken = new URL(r.data.link).searchParams.get('me');
    r = await req('/api/bind', { method: 'POST', body: { token: pinToken } });
    const pinDevice = r.data.deviceToken;
    r = await req('/api/punch', { method: 'POST', device: pinDevice, body: { type: 'in', siteId: oakwood.id, ...INSIDE, photo: JPEG } });
    check('punch without PIN rejected when PIN set', r.status === 401);
    r = await req('/api/punch', { method: 'POST', device: pinDevice, body: { type: 'in', siteId: oakwood.id, ...INSIDE, photo: JPEG, pin: '1234' } });
    check('punch with correct PIN succeeds', r.status === 200);
    r = await req('/api/manager/clock-out', { method: 'POST', cookie, body: { employeeId: pinEmp.id, ts: Date.now() + 60000 } });
    check('manager clock-out for PIN employee succeeds', r.status === 200);

    console.log('\n— Scheduler CRUD + validation —');
    const today = new Date().toLocaleDateString('en-CA');
    r = await req('/api/manager/shifts', { method: 'POST', cookie, body: { employeeId: emp.id, siteId: oakwood.id, date: today, start: '17:00', end: '08:00' } });
    check('shift with end before start rejected', r.status === 400);
    r = await req('/api/manager/shifts', { method: 'POST', cookie, body: { employeeId: emp.id, siteId: oakwood.id, date: today, start: '08:00', end: '17:00', note: 'Gate duty' } });
    const shift = r.data.shift;
    check('shift created with names resolved', r.status === 200 && shift.employeeName === 'Test Worker' && shift.siteName === 'Oakwood Club');
    r = await req(`/api/me/schedule?from=${today}&to=${today}`, { device });
    check('employee sees own scheduled shift', r.data.shifts.some((s) => s.id === shift.id));
    r = await req(`/api/manager/shifts/${shift.id}`, { method: 'PUT', cookie, body: { employeeId: emp.id, siteId: oakwood.id, date: today, start: '09:00', end: '18:00', note: 'Moved' } });
    check('shift update works', r.status === 200 && r.data.shift.start === '09:00');
    r = await req(`/api/manager/shifts/${shift.id}`, { method: 'DELETE', cookie });
    check('shift delete works', r.status === 200);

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

    console.log('\n— Frontend serves —');
    const home = await fetch(BASE + '/');
    const html = await home.text();
    check('GET / returns the app page', home.status === 200 && html.includes('Employee Clock In'));
    const tagPage = await fetch(BASE + '/?tag=' + encodeURIComponent(oakwood.tagId));
    check('GET /?tag=… returns the app page (tag-tap URL)', tagPage.status === 200);

    console.log(`\n==== ${passed} passed, ${failed} failed ====`);
  } finally {
    child.kill();
  }
  process.exit(failed ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
