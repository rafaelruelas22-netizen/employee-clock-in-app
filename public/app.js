'use strict';
/* Employee Clock In and Out — frontend.
   Employee side: this phone binds once via a personal link (?me=token),
   stored in localStorage; no name typing ever after that.
   Manager side: password login (cookie session). */
const $ = (sel) => document.querySelector(sel);
const app = $('#app');
const qs = new URLSearchParams(location.search);
let CONFIG = { publicBaseUrl: '' };
let me = null;            // /api/me payload
let sites = [];
let selSiteId = null;
let pendingPhoto = null;  // base64 jpeg after capture+confirm
let pendingType = null;

function toast(msg, ms = 4200) {
  const t = $('#toast'); t.textContent = msg; t.hidden = false;
  setTimeout(() => { t.hidden = true; }, ms);
}
async function api(path, opts = {}) {
  const headers = { 'Content-Type': 'application/json', ...(opts.headers || {}) };
  const dev = localStorage.getItem('deviceToken');
  if (dev && !path.startsWith('/api/manager')) headers.Authorization = 'Device ' + dev;
  const r = await fetch(path, { ...opts, headers, body: opts.body ? JSON.stringify(opts.body) : undefined });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data.error || ('HTTP ' + r.status));
  return data;
}
const fmtTime = (ts) => new Date(ts).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
const fmtDT = (ts) => new Date(ts).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
function dateKey(d) { return d.toLocaleDateString('en-CA'); } // YYYY-MM-DD local
function mondayOf(d) { const x = new Date(d); const day = (x.getDay() + 6) % 7; x.setDate(x.getDate() - day); x.setHours(0, 0, 0, 0); return x; }

// ---------------- boot ----------------
async function boot() {
  CONFIG = await api('/api/config').catch(() => CONFIG);
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});
  if (qs.get('me')) {
    try {
      const r = await api('/api/bind', { method: 'POST', body: { token: qs.get('me') } });
      localStorage.setItem('deviceToken', r.deviceToken);
      toast('Phone linked to ' + r.employee.name + '. You won\'t need this link again.');
    } catch (e) { toast(e.message, 6000); }
    history.replaceState({}, '', location.pathname + (qs.get('tag') ? '?tag=' + qs.get('tag') : ''));
  }
  if (localStorage.getItem('deviceToken')) return renderEmployee();
  return renderUnlinked();
}

function renderUnlinked() {
  $('#whoami').textContent = '';
  app.innerHTML = `
    <div class="card"><h2>This phone isn't linked yet</h2>
    <p>Ask your manager for your personal clock-in link and open it on this phone, once.
    After that, this app opens as you — no name to type, ever.</p></div>
    <div class="card"><h3>Manager?</h3><button id="mgrBtn">Open Manager view</button></div>`;
  $('#mgrBtn').onclick = renderManagerGate;
}

// ---------------- employee ----------------
async function renderEmployee() {
  try { me = await api('/api/me'); } catch { localStorage.removeItem('deviceToken'); return renderUnlinked(); }
  sites = (await api('/api/sites')).sites;
  $('#whoami').textContent = me.employee.name;
  // Tag from URL (NFC tap) selects the site
  const tag = new URLSearchParams(location.search).get('tag');
  if (tag) {
    try { const r = await api('/api/resolve-tag?tag=' + encodeURIComponent(tag)); selSiteId = r.site.id; toast('Tag scanned — ' + r.site.name); }
    catch (e) { toast(e.message, 5000); }
  }
  if (!selSiteId && me.siteId) selSiteId = me.siteId;
  drawEmployee();
  loadMySchedule();
}
const STATUS_LABEL = { off: 'Off the clock', working: 'Working', on_lunch: 'On lunch', on_break: 'On break' };
const NEXT = { off: [['in', 'Clock In']], working: [['lunch_start', 'Start Lunch'], ['break_start', 'Start Break'], ['out', 'Clock Out']], on_lunch: [['lunch_end', 'End Lunch']], on_break: [['break_end', 'End Break']] };

function drawEmployee() {
  const siteOpts = sites.map((s) => `<option value="${s.id}" ${s.id === selSiteId ? 'selected' : ''}>${esc(s.name)}</option>`).join('');
  const site = sites.find((s) => s.id === selSiteId);
  app.innerHTML = `
    <div class="card">
      <div class="row"><div><strong>${esc(me.employee.name)}</strong><br><span class="pill ${me.status}">${STATUS_LABEL[me.status]}</span>
      ${me.status !== 'off' ? `<span class="muted"> since ${fmtTime(me.statusSince)}</span>` : ''}</div>
      <div class="fix"><button class="secondary small" id="mgrBtn">Manager</button></div></div>
    </div>
    <div class="card">
      <label>Job site (tap the site's NFC tag, scan, or pick)</label>
      <select id="siteSel">${siteOpts || '<option value="">No sites yet</option>'}</select>
      ${site ? `<p class="muted">Geofence: you must be within ${site.radiusFt} ft of ${esc(site.name)} to punch — punches outside are refused.</p>` : ''}
      <div class="row"><button class="secondary" id="nfcBtn">Scan NFC tag</button></div>
      <p class="muted" id="nfcMsg"></p>
    </div>
    <div class="card" id="punchCard">
      ${me.employee.hasPin ? '<label>Your PIN</label><input id="pin" inputmode="numeric" type="password" autocomplete="off">' : ''}
      ${(NEXT[me.status] || []).map(([t, label]) => `<button class="big" data-punch="${t}">${label}</button>`).join('')}
      <p class="muted">Every punch needs a photo and your phone's location.</p>
      <div id="photoBox"></div>
    </div>
    <div class="card"><h3>Today's punches</h3>
      ${me.todaysPunches.length ? me.todaysPunches.map((p) => `<div>${fmtTime(p.ts)} — <strong>${esc(p.type.replace('_', ' '))}</strong> · ${esc(p.siteName)}${p.distanceFt != null ? ` · ${p.distanceFt} ft` : ''}${p.managerEntry ? ' · <span class="pill">MANAGER OVERRIDE — no photo</span>' : ''}</div>`).join('') : '<p class="muted">None yet today.</p>'}
    </div>
    <div class="card"><h3>Your schedule this week</h3><div id="mySched"><p class="muted">Loading…</p></div></div>`;
  $('#siteSel').onchange = (e) => { selSiteId = Number(e.target.value); drawEmployee(); loadMySchedule(); };
  $('#mgrBtn').onclick = renderManagerGate;
  $('#nfcBtn').onclick = scanNfc;
  app.querySelectorAll('[data-punch]').forEach((b) => { b.onclick = () => startPhoto(b.dataset.punch); });
}
async function loadMySchedule() {
  const el = $('#mySched'); if (!el) return;
  const mon = mondayOf(new Date()); const sun = new Date(mon); sun.setDate(sun.getDate() + 6);
  try {
    const r = await api(`/api/me/schedule?from=${dateKey(mon)}&to=${dateKey(sun)}`);
    el.innerHTML = r.shifts.length ? r.shifts.map((s) => `<div><strong>${s.date}</strong> · ${esc(s.siteName)} · ${s.start}–${s.end}${s.note ? ' · ' + esc(s.note) : ''}</div>`).join('') : '<p class="muted">No shifts scheduled this week.</p>';
  } catch { el.innerHTML = '<p class="muted">Could not load schedule.</p>'; }
}
async function scanNfc() {
  const msg = $('#nfcMsg');
  if (!('NDEFReader' in window)) { msg.textContent = 'NFC scanning in the browser works on Android Chrome. On iPhone, tap the tag to open this page, or pick the site above.'; return; }
  try {
    const reader = new NDEFReader();
    await reader.scan();
    msg.textContent = 'Hold your phone to the site tag…';
    reader.onreading = (ev) => {
      const serial = ev.serialNumber || '';
      const site = sites.find((s) => s.tagId && (s.tagId === serial || s.tagId.toUpperCase() === serial.toUpperCase()));
      if (site) { selSiteId = site.id; toast('Tag scanned — ' + site.name); drawEmployee(); loadMySchedule(); }
      else msg.textContent = 'That tag (' + serial + ') doesn\'t match a job site. Pick the site above instead.';
    };
  } catch (e) { msg.textContent = 'NFC scan failed: ' + e.message; }
}

// photo capture: front camera, downscale, preview, confirm, then punch
function startPhoto(type) {
  if (!selSiteId) { toast('Pick the job site first (or tap its NFC tag).', 5000); return; }
  pendingType = type;
  const input = $('#photoInput');
  input.onchange = () => {
    const file = input.files[0]; input.value = '';
    if (!file) return;
    const img = new Image();
    img.onload = () => {
      const scale = Math.min(1, 800 / Math.max(img.width, img.height));
      const c = document.createElement('canvas');
      c.width = Math.round(img.width * scale); c.height = Math.round(img.height * scale);
      c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
      pendingPhoto = c.toDataURL('image/jpeg', 0.72);
      $('#photoBox').innerHTML = `
        <p><strong>Photo for ${type.replace('_', ' ')}</strong> — check it, then confirm.</p>
        <img src="${pendingPhoto}" style="width:100%;border-radius:10px">
        <div class="row"><button class="secondary" id="retake">Retake</button><button id="confirmPunch">Confirm ${type.replace('_', ' ')}</button></div>
        <p class="err" id="punchErr"></p>`;
      $('#retake').onclick = () => startPhoto(type);
      $('#confirmPunch').onclick = submitPunch;
      URL.revokeObjectURL(img.src);
    };
    img.src = URL.createObjectURL(file);
  };
  input.click();
}
function submitPunch() {
  const errEl = $('#punchErr');
  errEl.textContent = 'Getting your location…';
  navigator.geolocation.getCurrentPosition(async (pos) => {
    try {
      const r = await api('/api/punch', { method: 'POST', body: {
        type: pendingType, siteId: selSiteId,
        lat: pos.coords.latitude, lng: pos.coords.longitude,
        pin: me.employee.hasPin ? $('#pin').value : undefined,
        photo: pendingPhoto,
      } });
      pendingPhoto = null;
      toast('Punched: ' + pendingType.replace('_', ' ') + ' ✓');
      me = await api('/api/me'); drawEmployee(); loadMySchedule();
    } catch (e) { errEl.textContent = e.message; }
  }, (e) => { errEl.textContent = 'Location is required — allow GPS for this site in your browser and try again. (' + e.message + ')'; },
  { enableHighAccuracy: true, timeout: 15000 });
}

// ---------------- manager ----------------
let mgrTab = 'board';
let weekOffset = 0, periodOffset = 0;
async function renderManagerGate() {
  const s = await api('/api/manager/session').catch(() => ({ authed: false }));
  if (s.authed) return renderManager();
  app.innerHTML = `<div class="card"><h2>Manager</h2>
    ${s.setupNeeded ? '<p>No manager password is set yet. Set one now — you\'ll use it to open the Manager view.</p>' : ''}
    <label>${s.setupNeeded ? 'Set manager password' : 'Manager password'}</label>
    <input id="mgrPw" type="password" autocomplete="current-password">
    <button class="big" id="mgrGo">${s.setupNeeded ? 'Set password & open' : 'Log in'}</button>
    <p class="err" id="mgrErr"></p>
    <button class="secondary" id="backBtn">Back</button></div>`;
  $('#backBtn').onclick = () => (localStorage.getItem('deviceToken') ? renderEmployee() : renderUnlinked());
  $('#mgrGo').onclick = async () => {
    try {
      await api(s.setupNeeded ? '/api/manager/setup' : '/api/manager/login', { method: 'POST', body: { password: $('#mgrPw').value } });
      renderManager();
    } catch (e) { $('#mgrErr').textContent = e.message; }
  };
}
function tabs() {
  return `<div class="tabs">${['board', 'payperiod', 'schedule', 'setup'].map((t) => `<button data-tab="${t}" class="${mgrTab === t ? 'on' : ''}">${{ board: 'On Site / Punches', payperiod: 'Pay Period', schedule: 'Schedule', setup: 'Setup' }[t]}</button>`).join('')}</div>`;
}
async function renderManager() {
  $('#whoami').textContent = 'Manager';
  app.innerHTML = tabs() + '<div id="mgrBody"><p class="muted">Loading…</p></div>';
  app.querySelectorAll('[data-tab]').forEach((b) => { b.onclick = () => { mgrTab = b.dataset.tab; renderManager(); }; });
  ({ board: drawBoard, payperiod: drawPayPeriod, schedule: drawSchedule, setup: drawSetup })[mgrTab]();
}
function enlarge(url) {
  const d = document.createElement('div'); d.id = 'lightbox';
  d.innerHTML = `<img src="${url}">`; d.onclick = () => d.remove();
  document.body.appendChild(d);
}
window.enlarge = enlarge;

async function drawBoard() {
  const body = $('#mgrBody');
  const [board, emps, sts, alr] = await Promise.all([api('/api/manager/board'), api('/api/manager/employees'), api('/api/manager/sites'), api('/api/manager/attempts')]);
  const empOpts = emps.employees.map((e) => `<option value="${e.id}">${esc(e.name)}</option>`).join('');
  const siteOpts = sts.sites.map((s) => `<option value="${s.id}">${esc(s.name)}</option>`).join('');
  body.innerHTML = `
    <div class="card"><h3>On site now</h3>
      ${board.onSite.length ? board.onSite.map((o) => `<div class="row">
        ${o.clockInPhotoUrl ? `<img class="thumb" src="${o.clockInPhotoUrl}" onclick="enlarge('${o.clockInPhotoUrl}')">` : '<span class="thumb"></span>'}
        <div><strong>${esc(o.employee.name)}</strong> — ${STATUS_LABEL[o.status]} since ${fmtTime(o.since)}<br><span class="muted">${esc((sts.sites.find((s) => s.id === o.siteId) || {}).name || '')}</span></div>
        <div class="fix"><button class="small" data-clockout="${o.employee.id}">Clock out</button></div></div>`).join('') : '<p class="muted">Nobody is on the clock right now.</p>'}
    </div>
    <div class="card"><h3>Outside-fence attempts</h3>
      ${alr.attempts.length ? alr.attempts.map((a) => `<div class="row">
        ${a.photoUrl ? `<img class="thumb" src="${a.photoUrl}" onclick="enlarge('${a.photoUrl}')">` : '<span class="thumb muted" title="No photo">🚫</span>'}
        <div><strong>${esc(a.employeeName)}</strong> — ${esc(a.type.replace('_', ' '))} refused<br>
        <span class="muted">${fmtDT(a.at)} · ${esc(a.siteName)} · ${a.distanceFt.toLocaleString()} ft away (fence ${a.radiusFt} ft)</span></div></div>`).join('') : '<p class="muted">No outside-fence attempts recorded. When a punch is refused for being outside a geofence, it will show up here.</p>'}
    </div>
    <div class="card"><h3>Phone alerts</h3>
      <p>Get a push on your phone the moment a punch is refused for being outside the geofence.</p>
      <p>Your private alert topic:<br><strong>${esc(alr.alertTopic)}</strong></p>
      <p class="muted">To subscribe: 1) Install the free <strong>ntfy</strong> app (App Store or Google Play). 2) Open it and tap <strong>+</strong> (“Subscribe to topic”). 3) Type the topic name above exactly and subscribe. Done — outside-fence attempts will ping this phone. Keep the topic private: anyone who knows it can read the alerts.</p>
      <div class="row"><button id="testAlert">Send test alert</button><span id="testAlertMsg"></span></div>
    </div>
    <div class="card"><h3>Add a missed punch <span class="pill">MANAGER OVERRIDE — no photo</span></h3>
      <label>Employee</label><select id="mpEmp">${empOpts}</select>
      <label>Site</label><select id="mpSite">${siteOpts}</select>
      <label>Type</label><select id="mpType"><option value="in">Clock in</option><option value="out">Clock out</option><option value="lunch_start">Lunch start</option><option value="lunch_end">Lunch end</option><option value="break_start">Break start</option><option value="break_end">Break end</option></select>
      <label>Date & time</label><input id="mpWhen" type="datetime-local">
      <label>Note</label><input id="mpNote" placeholder="Why (e.g. forgot to clock out)">
      <button id="mpAdd">Add punch</button></div>
    <div class="card"><h3>Recent punches</h3>
      ${board.recent.map((p) => `<div class="row">
        ${p.photoUrl ? `<img class="thumb" src="${p.photoUrl}" onclick="enlarge('${p.photoUrl}')">` : '<span class="thumb muted" title="No photo">🚫</span>'}
        <div><strong>${esc(p.employeeName)}</strong> — ${esc(p.type.replace('_', ' '))}<br>
        <span class="muted">${fmtDT(p.ts)} · ${esc(p.siteName)}${p.distanceFt != null ? ` · ${p.distanceFt} ft ${p.withinFence ? '(inside)' : '(OUTSIDE)'}` : ''}</span>
        ${p.managerEntry ? '<br><span class="pill">MANAGER OVERRIDE — no photo</span>' : ''}${p.note ? `<br><span class="muted">${esc(p.note)}</span>` : ''}</div>
        <div class="fix"><button class="small secondary" data-editpunch="${p.id}">Edit</button></div></div>
        <div id="edit-${p.id}"></div>`).join('') || '<p class="muted">No punches yet.</p>'}
    </div>`;
  $('#testAlert').onclick = async () => {
    const msg = $('#testAlertMsg');
    msg.textContent = 'Sending…'; msg.className = '';
    try { await api('/api/manager/test-alert', { method: 'POST' }); msg.textContent = '✓ Test alert sent — check your phone.'; }
    catch (e) { msg.textContent = '✗ ' + e.message; msg.className = 'err'; }
  };
  body.querySelectorAll('[data-clockout]').forEach((b) => { b.onclick = async () => {
    const when = prompt('Clock-out time (leave blank for now). Format: 2026-11-10 17:00', '');
    let ts;
    if (when) { const d = new Date(when.replace(' ', 'T')); if (isNaN(d)) { toast('Could not read that time.'); return; } ts = d.getTime(); }
    try { await api('/api/manager/clock-out', { method: 'POST', body: { employeeId: Number(b.dataset.clockout), ts } }); toast('Clocked out ✓'); drawBoard(); }
    catch (e) { toast(e.message, 6000); }
  }; });
  $('#mpAdd').onclick = async () => {
    const when = $('#mpWhen').value; if (!when) { toast('Pick the date & time.'); return; }
    try { await api('/api/manager/punches', { method: 'POST', body: { employeeId: Number($('#mpEmp').value), siteId: Number($('#mpSite').value), type: $('#mpType').value, ts: new Date(when).getTime(), note: $('#mpNote').value } }); toast('Punch added ✓'); drawBoard(); }
    catch (e) { toast(e.message, 6000); }
  };
  body.querySelectorAll('[data-editpunch]').forEach((b) => { b.onclick = () => {
    const p = board.recent.find((x) => x.id === Number(b.dataset.editpunch));
    const box = $('#edit-' + p.id);
    const local = new Date(p.ts - new Date(p.ts).getTimezoneOffset() * 60000).toISOString().slice(0, 16);
    box.innerHTML = `<div class="card">
      <label>Employee</label><select id="epEmp">${emps.employees.map((e) => `<option value="${e.id}" ${e.id === p.employeeId ? 'selected' : ''}>${esc(e.name)}</option>`).join('')}</select>
      <label>Site</label><select id="epSite">${sts.sites.map((s) => `<option value="${s.id}" ${s.id === p.siteId ? 'selected' : ''}>${esc(s.name)}</option>`).join('')}</select>
      <label>Type</label><select id="epType">${['in', 'out', 'lunch_start', 'lunch_end', 'break_start', 'break_end'].map((t) => `<option ${t === p.type ? 'selected' : ''}>${t}</option>`).join('')}</select>
      <label>Date & time</label><input id="epWhen" type="datetime-local" value="${local}">
      <label>Note</label><input id="epNote" value="${esc(p.note)}">
      <div class="row"><button id="epSave">Save correction</button><button class="danger" id="epDel">Delete punch</button></div></div>`;
    $('#epSave').onclick = async () => { try { await api('/api/manager/punches/' + p.id, { method: 'PUT', body: { employeeId: Number($('#epEmp').value), siteId: Number($('#epSite').value), type: $('#epType').value, ts: new Date($('#epWhen').value).getTime(), note: $('#epNote').value } }); toast('Corrected ✓'); drawBoard(); } catch (e) { toast(e.message, 6000); } };
    $('#epDel').onclick = async () => { if (confirm('Delete this punch and its photo?')) { await api('/api/manager/punches/' + p.id, { method: 'DELETE' }); drawBoard(); } };
  }; });
}

// pay periods: 1st–15th and 16th–end of month
function periodFor(offset) {
  const now = new Date();
  let y = now.getFullYear(), m = now.getMonth(), half = now.getDate() <= 15 ? 0 : 1;
  let idx = (y * 12 + m) * 2 + half + offset;
  const halfIdx = ((idx % 2) + 2) % 2; const monthIdx = Math.floor(idx / 2);
  y = Math.floor(monthIdx / 12); m = ((monthIdx % 12) + 12) % 12;
  const start = new Date(y, m, halfIdx === 0 ? 1 : 16);
  const end = halfIdx === 0 ? new Date(y, m, 15) : new Date(y, m + 1, 0);
  return { start: dateKey(start), end: dateKey(end), label: start.toLocaleDateString([], { month: 'long', year: 'numeric' }) + (halfIdx === 0 ? ' · 1st–15th' : ' · 16th–end') };
}
async function drawPayPeriod() {
  const body = $('#mgrBody');
  const per = periodFor(periodOffset);
  const r = await api(`/api/manager/payperiod?start=${per.start}&end=${per.end}`);
  body.innerHTML = `<div class="card"><h3>Pay period — ${per.label}</h3>
    <p class="muted">${per.start} to ${per.end} · Paid = shift − lunch · Breaks are paid and shown separately</p>
    <div class="row"><button class="secondary" id="ppPrev">← Prev</button><button class="secondary" id="ppNext">Next →</button>
    <button id="ppCsv">Export CSV</button></div>
    ${r.employees.length ? `<table><tr><th>Employee</th><th>Gross</th><th>Lunch</th><th>Break</th><th>Paid</th></tr>
      ${r.employees.map((e) => `<tr><td><strong>${esc(e.name)}</strong>${e.days.map((d) => `<br><span class="muted">${d.date}: ${d.paidH}h paid (gross ${d.grossH}, lunch ${d.lunchH}, break ${d.breakH})</span>`).join('')}</td><td>${e.grossH}</td><td>${e.lunchH}</td><td>${e.breakH}</td><td><strong>${e.paidH}</strong></td></tr>`).join('')}
      <tr><td><strong>CREW TOTAL</strong></td><td>${r.totals.grossH}</td><td>${r.totals.lunchH}</td><td>${r.totals.breakH}</td><td><strong>${r.totals.paidH}</strong></td></tr></table>`
      : '<p class="muted">No completed shifts in this period yet.</p>'}
    </div>`;
  $('#ppPrev').onclick = () => { periodOffset--; drawPayPeriod(); };
  $('#ppNext').onclick = () => { periodOffset++; drawPayPeriod(); };
  $('#ppCsv').onclick = () => { location.href = `/api/manager/payperiod?start=${per.start}&end=${per.end}&format=csv`; };
}

async function drawSchedule() {
  const body = $('#mgrBody');
  const mon = mondayOf(new Date()); mon.setDate(mon.getDate() + weekOffset * 7);
  const sun = new Date(mon); sun.setDate(sun.getDate() + 6);
  const [sch, emps, sts] = await Promise.all([
    api(`/api/manager/shifts?from=${dateKey(mon)}&to=${dateKey(sun)}`),
    api('/api/manager/employees'), api('/api/manager/sites')]);
  const days = [...Array(7)].map((_, i) => { const d = new Date(mon); d.setDate(d.getDate() + i); return d; });
  body.innerHTML = `<div class="card"><h3>Schedule — week of ${dateKey(mon)}</h3>
    <div class="row"><button class="secondary" id="wkPrev">← Prev week</button><button class="secondary" id="wkThis">This week</button><button class="secondary" id="wkNext">Next week →</button></div>
    <div class="week">${days.map((d) => `<div class="day"><div class="d">${d.toLocaleDateString([], { weekday: 'short' })} ${d.getDate()}</div>
      ${sch.shifts.filter((s) => s.date === dateKey(d)).map((s) => `<div class="shift" data-shift="${s.id}"><strong>${esc(s.employeeName)}</strong><br>${s.start}–${s.end}<br>${esc(s.siteName)}${s.note ? '<br>' + esc(s.note) : ''}</div>`).join('') || '<span class="muted">—</span>'}
    </div>`).join('')}</div>
    <p class="muted">Tap a shift to edit or remove it.</p></div>
    <div class="card"><h3>Add a shift</h3>
      <label>Employee</label><select id="shEmp">${emps.employees.filter((e) => e.active).map((e) => `<option value="${e.id}">${esc(e.name)}</option>`).join('')}</select>
      <label>Site</label><select id="shSite">${sts.sites.map((s) => `<option value="${s.id}">${esc(s.name)}</option>`).join('')}</select>
      <label>Date</label><input id="shDate" type="date" value="${dateKey(new Date())}">
      <div class="row"><div><label>Start</label><input id="shStart" type="time" value="08:00"></div><div><label>End</label><input id="shEnd" type="time" value="17:00"></div></div>
      <label>Note</label><input id="shNote">
      <button id="shAdd">Add shift</button> <span class="err" id="shErr"></span></div>
    <div id="shiftEdit"></div>`;
  $('#wkPrev').onclick = () => { weekOffset--; drawSchedule(); };
  $('#wkThis').onclick = () => { weekOffset = 0; drawSchedule(); };
  $('#wkNext').onclick = () => { weekOffset++; drawSchedule(); };
  $('#shAdd').onclick = async () => {
    try { await api('/api/manager/shifts', { method: 'POST', body: { employeeId: Number($('#shEmp').value), siteId: Number($('#shSite').value), date: $('#shDate').value, start: $('#shStart').value, end: $('#shEnd').value, note: $('#shNote').value } }); drawSchedule(); }
    catch (e) { $('#shErr').textContent = e.message; }
  };
  body.querySelectorAll('[data-shift]').forEach((el) => { el.onclick = () => {
    const s = sch.shifts.find((x) => x.id === Number(el.dataset.shift));
    $('#shiftEdit').innerHTML = `<div class="card"><h3>Edit shift — ${esc(s.employeeName)}, ${s.date}</h3>
      <label>Employee</label><select id="seEmp">${emps.employees.map((e) => `<option value="${e.id}" ${e.id === s.employeeId ? 'selected' : ''}>${esc(e.name)}</option>`).join('')}</select>
      <label>Site</label><select id="seSite">${sts.sites.map((x) => `<option value="${x.id}" ${x.id === s.siteId ? 'selected' : ''}>${esc(x.name)}</option>`).join('')}</select>
      <label>Date</label><input id="seDate" type="date" value="${s.date}">
      <div class="row"><div><label>Start</label><input id="seStart" type="time" value="${s.start}"></div><div><label>End</label><input id="seEnd" type="time" value="${s.end}"></div></div>
      <label>Note</label><input id="seNote" value="${esc(s.note)}">
      <div class="row"><button id="seSave">Save</button><button class="danger" id="seDel">Remove shift</button></div></div>`;
    $('#seSave').onclick = async () => { try { await api('/api/manager/shifts/' + s.id, { method: 'PUT', body: { employeeId: Number($('#seEmp').value), siteId: Number($('#seSite').value), date: $('#seDate').value, start: $('#seStart').value, end: $('#seEnd').value, note: $('#seNote').value } }); drawSchedule(); } catch (e) { toast(e.message, 6000); } };
    $('#seDel').onclick = async () => { await api('/api/manager/shifts/' + s.id, { method: 'DELETE' }); drawSchedule(); };
  }; });
}

async function drawSetup() {
  const body = $('#mgrBody');
  const [emps, sts, cfg] = await Promise.all([api('/api/manager/employees'), api('/api/manager/sites'), api('/api/config')]);
  const base = cfg.publicBaseUrl || location.origin;
  body.innerHTML = `
    <div class="card"><h3>Crew</h3>
      ${emps.employees.map((e) => `<div class="row"><div><strong>${esc(e.name)}</strong> ${e.role ? '· ' + esc(e.role) : ''} ${e.hasPin ? '· PIN set' : ''} ${e.active ? '' : '· <span class="err">inactive</span>'}<br>
      <span class="muted" id="link-${e.id}"></span></div>
      <div class="fix"><button class="small secondary" data-link="${e.id}">Show personal link</button> <button class="small secondary" data-editemp="${e.id}">Edit</button></div></div>
      <div id="empedit-${e.id}"></div>`).join('')}
      <h4>Add employee</h4>
      <label>Name</label><input id="neName"><label>Role</label><input id="neRole"><label>PIN (optional)</label><input id="nePin" inputmode="numeric">
      <button id="neAdd">Add employee</button></div>
    <div class="card"><h3>Job sites & NFC tags</h3>
      <p class="muted">How the tags work: entering a Tag ID here does <strong>not</strong> program the tag.
      Tap <strong>Copy site link</strong>, then in the free NFC Tools app: Write → Add a record → URL/URI → paste → Write → hold the tag to your phone.
      After that one write, tapping the tag opens this app set to that site.</p>
      ${sts.sites.map((s) => `<div class="card"><strong>${esc(s.name)}</strong> — ${esc(s.address)}<br>
        <span class="muted">Tag ID: ${esc(s.tagId || '(none)')} · Fence: ${s.radiusFt} ft around ${s.lat}, ${s.lng} ${s.active ? '' : '· <span class="err">inactive</span>'}</span><br>
        <span class="muted">${base}/?tag=${encodeURIComponent(s.tagId || '')}</span>
        <div class="row"><button class="small" data-copysite="${s.id}" data-link="${base}/?tag=${encodeURIComponent(s.tagId || '')}" ${s.tagId ? '' : 'disabled'}>Copy site link</button>
        <button class="small secondary" data-editsite="${s.id}">Edit site</button></div>
        <div id="siteedit-${s.id}"></div></div>`).join('')}
      <h4>Add a site</h4>
      <label>Name</label><input id="nsName"><label>Address</label><input id="nsAddr">
      <div class="row"><div><label>Latitude</label><input id="nsLat" inputmode="decimal"></div><div><label>Longitude (negative in California!)</label><input id="nsLng" inputmode="decimal"></div></div>
      <div class="row"><button class="secondary" id="nsHere" type="button">Use my current location</button></div>
      <label>Geofence radius (ft)</label><input id="nsRad" type="number" value="500">
      <label>NFC Tag ID</label><input id="nsTag">
      <button id="nsAdd">Add site</button></div>`;
  $('#neAdd').onclick = async () => { try { await api('/api/manager/employees', { method: 'POST', body: { name: $('#neName').value, role: $('#neRole').value, pin: $('#nePin').value || undefined } }); drawSetup(); } catch (e) { toast(e.message, 6000); } };
  $('#nsHere').onclick = () => navigator.geolocation.getCurrentPosition((pos) => { $('#nsLat').value = pos.coords.latitude.toFixed(6); $('#nsLng').value = pos.coords.longitude.toFixed(6); }, (e) => toast('GPS failed: ' + e.message));
  $('#nsAdd').onclick = async () => { try { await api('/api/manager/sites', { method: 'POST', body: { name: $('#nsName').value, address: $('#nsAddr').value, lat: Number($('#nsLat').value), lng: Number($('#nsLng').value), radiusFt: Number($('#nsRad').value), tagId: $('#nsTag').value } }); drawSetup(); } catch (e) { toast(e.message, 6000); } };
  body.querySelectorAll('[data-copysite]').forEach((b) => { b.onclick = async () => { try { await navigator.clipboard.writeText(b.dataset.link); toast('Site link copied ✓'); } catch { toast('Copy blocked — the link is shown above; copy it by hand.', 6000); } }; });
  body.querySelectorAll('[data-link]').forEach((b) => { b.onclick = async () => {
    const r = await api('/api/manager/employees/' + b.dataset.link + '/link');
    const el = $('#link-' + b.dataset.link);
    el.innerHTML = `Personal link (single-use — text it to the employee):<br><strong>${esc(r.link)}</strong> `;
    const cp = document.createElement('button'); cp.className = 'small secondary'; cp.textContent = 'Copy';
    cp.onclick = async () => { try { await navigator.clipboard.writeText(r.link); toast('Personal link copied ✓'); } catch { toast('Copy it by hand from the screen.', 5000); } };
    const rs = document.createElement('button'); rs.className = 'small secondary'; rs.textContent = 'New link (kills old)';
    rs.onclick = async () => { await api('/api/manager/employees/' + b.dataset.link + '/link/reset', { method: 'POST' }); toast('New link issued — tap Show personal link again.'); el.textContent = ''; };
    el.append(cp, ' ', rs);
  }; });
  body.querySelectorAll('[data-editemp]').forEach((b) => { b.onclick = () => {
    const e = emps.employees.find((x) => x.id === Number(b.dataset.editemp));
    const box = $('#empedit-' + e.id);
    box.innerHTML = `<div class="card"><label>Name</label><input id="eeName" value="${esc(e.name)}">
      <label>Role</label><input id="eeRole" value="${esc(e.role)}">
      <label>New PIN (blank = keep${e.hasPin ? ', current PIN is set' : ''})</label><input id="eePin" inputmode="numeric">
      <label class="row"><input type="checkbox" id="eeClear" style="width:auto"> Remove PIN</label>
      <label class="row"><input type="checkbox" id="eeActive" style="width:auto" ${e.active ? 'checked' : ''}> Active</label>
      <button id="eeSave">Save</button></div>`;
    $('#eeSave').onclick = async () => { await api('/api/manager/employees/' + e.id, { method: 'PUT', body: { name: $('#eeName').value, role: $('#eeRole').value, pin: $('#eePin').value || undefined, clearPin: $('#eeClear').checked, active: $('#eeActive').checked } }); toast('Employee updated ✓ — applies everywhere'); drawSetup(); };
  }; });
  body.querySelectorAll('[data-editsite]').forEach((b) => { b.onclick = () => {
    const s = sts.sites.find((x) => x.id === Number(b.dataset.editsite));
    const box = $('#siteedit-' + s.id);
    box.innerHTML = `<label>Name</label><input id="esName" value="${esc(s.name)}">
      <label>Address</label><input id="esAddr" value="${esc(s.address)}">
      <div class="row"><div><label>Latitude</label><input id="esLat" value="${s.lat}"></div><div><label>Longitude (negative in CA)</label><input id="esLng" value="${s.lng}"></div></div>
      <label>Radius (ft)</label><input id="esRad" type="number" value="${s.radiusFt}">
      <label>Tag ID</label><input id="esTag" value="${esc(s.tagId)}">
      <label class="row"><input type="checkbox" id="esActive" style="width:auto" ${s.active ? 'checked' : ''}> Active</label>
      <button id="esSave">Save site</button>`;
    $('#esSave').onclick = async () => { await api('/api/manager/sites/' + s.id, { method: 'PUT', body: { name: $('#esName').value, address: $('#esAddr').value, lat: Number($('#esLat').value), lng: Number($('#esLng').value), radiusFt: Number($('#esRad').value), tagId: $('#esTag').value, active: $('#esActive').checked } }); toast('Site updated ✓'); drawSetup(); };
  }; });
}

boot().catch((e) => { app.innerHTML = '<div class="card"><p class="err">' + esc(e.message) + '</p></div>'; });
