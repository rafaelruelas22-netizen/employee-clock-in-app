'use strict';
/* Employee Clock In and Out — frontend.
   Employee side: this phone binds once via a personal link (?me=token),
   stored in localStorage; no name typing ever after that. The default
   entry ('/', personal links, NFC tag links) is EMPLOYEE-ONLY: it
   shows no Manager option anywhere.
   Manager side: a separate private entrance at /manager — password
   login (cookie session). The Manager UI exists in this file but is
   only ever rendered when the app is opened at /manager. */
const $ = (sel) => document.querySelector(sel);
const app = $('#app');
// While the manager is in a field-work tab (Work as GC / Work as
// Janitor at /manager), the employee UI renders into the manager body
// — under the manager tab bar — instead of taking over the whole page.
let fieldMode = null; // 'gc' | 'janitor' while a field-work session is on screen
const empRoot = () => (fieldMode ? ($('#mgrBody') || app) : app);
const qs = new URLSearchParams(location.search);
let CONFIG = { publicBaseUrl: '' };
let me = null;            // /api/me payload
let empTab = 'clockin';   // employee home tab: clockin | workorders | reports | schedule | hours
let sessionMode = false;  // true when the employee is in via PIN login (emp= cookie) rather than a device binding
// The manager's private entrance. At /manager the app boots straight
// into the Manager gate; everywhere else it is the employee app.
const MANAGER_ENTRY = location.pathname.replace(/\/+$/, '') === '/manager';
// Employees never see team names or team options: the server sends
// only canWorkOrders (whether work orders are available to this
// person). No work orders -> no Work Orders tab. (The server enforces
// the underlying team rule on every WO route regardless.)
const isJanitorialMe = () => !!me && me.employee.canWorkOrders === false;
let sites = [];
let selSiteId = null;
let pendingPhoto = null;  // base64 jpeg after capture+confirm
let pendingType = null;
// Guided tag flow ("quick punch"): armed by an NFC tag event — a page
// load with a ?tag= that resolves, or an in-page NFC scan. Steps:
// photo -> action -> done. (The PIN is a login credential only — it is
// never asked for inside the app.) Every tag event also registers the
// tap server-side (POST /api/tag-tap): at a tagged site a fresh tap is
// what authorizes one clock-in / clock-out.
// tagFlowTagSeen makes a ?tag= arm the flow only once per page load,
// so redraws (language switch, back from Manager) never re-trigger it.
let tagFlow = null;       // {id, siteId, siteName, step, photo, type, error, busy, doneTs}
let tagFlowTagSeen = null;
const TYPE_LABEL = { in: 'punchIn', lunch_start: 'lunchStart', lunch_end: 'lunchEnd', break_start: 'breakStart', break_end: 'breakEnd', out: 'punchOut' };

// ---------------- i18n (employee side only; Manager stays English) ----------------
let uiLang = localStorage.getItem('uiLang') || 'en';
const STR = {
  en: { jobSite: 'Job site', geofenceNote: (n, f) => `Geofence: you must be within ${f} ft of ${n} to punch — punches outside are refused.`, scanNfc: 'Scan NFC tag', photoNote: "Every punch needs a photo and your phone's location.", todaysPunches: "Today's punches", noneYet: 'None yet today.', schedWeek: 'Your schedule this week', noShifts: 'No shifts scheduled this week.', nextDay: 'next day', off: 'Off the clock', working: 'Working', on_lunch: 'On lunch', on_break: 'On break', since: 'since', punchIn: 'Clock In', lunchStart: 'Start Lunch', lunchEnd: 'End Lunch', breakStart: 'Start Break', breakEnd: 'End Break', punchOut: 'Clock Out', work: 'Work', myWorkOrders: 'My Work Orders', fileReport: 'File a Report', myReports: 'My Reports', reportTitle: 'Title', reportDetails: 'Details', reportPhotos: 'Photos', submitReport: 'Submit report', addPhotos: 'Add photos', photosSelected: (n) => `${n} photo(s) selected`, site: 'Site', due: 'Due', overdue: 'OVERDUE', totalTime: 'Total job time', jobIn: 'Job clock in', jobOut: 'Job clock out', start: 'Start work', view: 'Open', markCompleted: 'Mark completed', completionNote: 'Completion note (what was done)', completionPhoto: 'Completion photo (optional)', confirmCompletion: 'Confirm completion', cancel: 'Cancel', details: 'Details', time: 'Time', receipts: 'Receipts', sessions: 'Job clock sessions', noSessions: 'No job clock sessions yet.', amount: 'Amount ($)', vendor: 'Vendor', note: 'Note', addReceipt: 'Add receipt', receiptPhoto: 'Receipt photo', materialsSubtotal: 'Materials subtotal', delete: 'Delete', status: 'Status', priority: 'Priority', description: 'Description', completed: 'Completed', created: 'Created', draftSaved: 'Draft saved ✓', reportSubmitted: 'Report submitted ✓', woCompleted: 'Work order completed ✓', receiptAdded: 'Receipt added ✓', jobClockInOk: 'Job clock started ✓', jobClockOutOk: 'Job clock stopped ✓', started: 'Work started ✓', submitted: 'Submitted', reviewed: 'Reviewed', open: 'Open', inProgress: 'In progress', cancelled: 'Cancelled', onTheJob: 'On the job clock', running: 'running', back: 'Back', photoFor: 'Photo for', checkPhoto: 'check it, then confirm.', retake: 'Retake', confirm: 'Confirm', gettingLocation: 'Getting your location…', noWorkOrders: 'No work orders assigned to you.', noReports: 'No reports yet.', titleRequired: 'Give the report a title.', noteRequired: 'A completion note is required.', amountRequired: 'Enter the receipt amount.', receiptPhotoRequired: 'Take a photo of the receipt.', pickSite: 'Pick the job site first (or tap its NFC tag).', low: 'Low', normal: 'Normal', high: 'High', urgent: 'Urgent', showInEnglish: 'Show in English', showInSpanish: 'Mostrar en español', translationPending: 'translation pending — showing English', photos: 'Photos', caption: 'Caption', photoRequired: 'Add at least one photo.', crewNote: 'Completing this work order completes it for the whole crew.', autoClosed: 'auto-closed', managerClosed: 'manager-closed', hours: 'hours', refPhotos: 'Reference photos (from client)', jobPhotos: 'Job photos', logout: 'Log out', myPayPeriod: 'My pay period', regular: 'regular', overtime: 'overtime', doubleTime: 'double time', noHoursYet: 'No completed shifts yet this pay period.', tabClockIn: 'Clock In', tabWorkOrders: 'Work Orders', tabReports: 'Reports', tabSchedule: 'Schedule', tabHours: 'My Hours', takePhoto: 'Take photo', pickAction: "Now tap what you're doing:", doneBtn: 'Done', photoFailed: "That photo couldn't be read — please retake it.", tagTapNote: "Clock in and clock out need a fresh tap of the site's NFC tag — the tap proves you're on site.", tagTapDone: 'Next clock in or out starts with a tap of the site tag.' },
  es: { jobSite: 'Sitio de trabajo', geofenceNote: (n, f) => `Geocerca: debes estar a menos de ${f} pies de ${n} para fichar — los fichajes fuera de la geocerca se rechazan.`, scanNfc: 'Escanear etiqueta NFC', photoNote: 'Cada fichaje necesita una foto y la ubicación de tu teléfono.', todaysPunches: 'Fichajes de hoy', noneYet: 'Ninguno hoy todavía.', schedWeek: 'Tu horario esta semana', noShifts: 'Sin turnos programados esta semana.', nextDay: 'día siguiente', off: 'Fuera de turno', working: 'Trabajando', on_lunch: 'En almuerzo', on_break: 'En descanso', since: 'desde', punchIn: 'Fichar entrada', lunchStart: 'Iniciar almuerzo', lunchEnd: 'Terminar almuerzo', breakStart: 'Iniciar descanso', breakEnd: 'Terminar descanso', punchOut: 'Fichar salida', work: 'Trabajo', myWorkOrders: 'Mis órdenes de trabajo', fileReport: 'Enviar un informe', myReports: 'Mis informes', reportTitle: 'Título', reportDetails: 'Detalles', reportPhotos: 'Fotos', submitReport: 'Enviar informe', addPhotos: 'Agregar fotos', photosSelected: (n) => `${n} foto(s) seleccionada(s)`, site: 'Sitio', due: 'Vence', overdue: 'VENCIDA', totalTime: 'Tiempo total del trabajo', jobIn: 'Iniciar tiempo del trabajo', jobOut: 'Detener tiempo del trabajo', start: 'Empezar trabajo', view: 'Abrir', markCompleted: 'Marcar completado', completionNote: 'Nota de finalización (qué se hizo)', completionPhoto: 'Foto de finalización (opcional)', confirmCompletion: 'Confirmar finalización', cancel: 'Cancelar', details: 'Detalles', time: 'Tiempo', receipts: 'Recibos', sessions: 'Sesiones de tiempo del trabajo', noSessions: 'Aún no hay sesiones de tiempo.', amount: 'Cantidad ($)', vendor: 'Tienda / proveedor', note: 'Nota', addReceipt: 'Agregar recibo', receiptPhoto: 'Foto del recibo', materialsSubtotal: 'Subtotal de materiales', delete: 'Eliminar', status: 'Estado', priority: 'Prioridad', description: 'Descripción', completed: 'Completado', created: 'Creado', draftSaved: 'Borrador guardado ✓', reportSubmitted: 'Informe enviado ✓', woCompleted: 'Orden de trabajo completada ✓', receiptAdded: 'Recibo agregado ✓', jobClockInOk: 'Tiempo del trabajo iniciado ✓', jobClockOutOk: 'Tiempo del trabajo detenido ✓', started: 'Trabajo iniciado ✓', submitted: 'Enviado', reviewed: 'Revisado', open: 'Abierta', inProgress: 'En curso', cancelled: 'Cancelada', onTheJob: 'En el tiempo del trabajo', running: 'en curso', back: 'Atrás', photoFor: 'Foto para', checkPhoto: 'revísala y luego confirma.', retake: 'Repetir', confirm: 'Confirmar', gettingLocation: 'Obteniendo tu ubicación…', noWorkOrders: 'No tienes órdenes de trabajo asignadas.', noReports: 'Aún no hay informes.', titleRequired: 'Ponle un título al informe.', noteRequired: 'Se requiere una nota de finalización.', amountRequired: 'Ingresa la cantidad del recibo.', receiptPhotoRequired: 'Toma una foto del recibo.', pickSite: 'Primero elige el sitio de trabajo (o toca su etiqueta NFC).', low: 'Baja', normal: 'Normal', high: 'Alta', urgent: 'Urgente', showInEnglish: 'Show in English', showInSpanish: 'Mostrar en español', translationPending: 'traducción pendiente — mostrando inglés', photos: 'Fotos', caption: 'Pie de foto', photoRequired: 'Agrega al menos una foto.', crewNote: 'Completar esta orden la completa para todo el equipo.', autoClosed: 'cierre automático', managerClosed: 'cerrado por el gerente', hours: 'horas', refPhotos: 'Fotos de referencia (del cliente)', jobPhotos: 'Fotos del trabajo', logout: 'Cerrar sesión', myPayPeriod: 'Mi período de pago', regular: 'regulares', overtime: 'extra (1.5×)', doubleTime: 'doble tiempo (2×)', noHoursYet: 'Aún no hay turnos completados en este período de pago.', tabClockIn: 'Fichar', tabWorkOrders: 'Órdenes de trabajo', tabReports: 'Informes', tabSchedule: 'Horario', tabHours: 'Mis horas', takePhoto: 'Tomar foto', pickAction: 'Ahora toca lo que vas a hacer:', doneBtn: 'Listo', photoFailed: 'Esa foto no se pudo leer — tómala de nuevo.', tagTapNote: 'Para fichar entrada y salida necesitas tocar la etiqueta NFC del sitio — el toque prueba que estás en el sitio.', tagTapDone: 'La próxima entrada o salida empieza tocando la etiqueta del sitio.' },
};
function t(k, ...a) {
  const v = (STR[uiLang] && STR[uiLang][k]) ?? STR.en[k] ?? k;
  return typeof v === 'function' ? v(...a) : v;
}
function woStatusLabel(s) {
  return t({ open: 'open', in_progress: 'inProgress', completed: 'completed', cancelled: 'cancelled' }[s] || 'open');
}
function fmtElapsed(ms) {
  const sec = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
  return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}
// Live elapsed timers: any element with .elapsed-live + data-start ticks every second.
setInterval(() => {
  document.querySelectorAll('.elapsed-live').forEach((el) => { el.textContent = fmtElapsed(Date.now() - Number(el.dataset.start)); });
}, 1000);
// Friendly elapsed duration for the manager board: "42 min",
// "1 hr 5 min", "3 hrs 25 min" — hours keep accumulating past 24
// ("26 hrs 10 min"), so an overnight shift shows its true length.
function fmtDuration(ms) {
  const mins = Math.max(0, Math.floor(ms / 60000));
  if (mins < 60) return `${mins} min`;
  const h = Math.floor(mins / 60), m = mins % 60;
  return `${h} hr${h === 1 ? '' : 's'} ${m} min`;
}
// Live "time on shift" for the Manager On Site list: spans with
// .onsite-dur carry data-start (epoch ms of the instant) + data-label
// ("on shift" / "on lunch" / "on break"). A 30-second ticker rewrites
// ONLY those spans' text — no full redraw, no scroll jump, nothing the
// manager is doing gets clobbered. The ticker stops itself when the
// board is no longer on screen.
let boardTicker = null;
function updateOnSiteDurations() {
  const els = document.querySelectorAll('.onsite-dur');
  if (!els.length) { if (boardTicker) { clearInterval(boardTicker); boardTicker = null; } return; }
  const now = Date.now();
  els.forEach((el) => { el.textContent = `${el.dataset.label} ${fmtDuration(now - Number(el.dataset.start))}`; });
}
function startBoardTicker() {
  if (boardTicker) clearInterval(boardTicker);
  boardTicker = setInterval(updateOnSiteDurations, 30000);
}
// The live-duration spans for one On Site row: always the shift
// elapsed, plus the current lunch/break elapsed when on one. `since`
// is the current status start (the lunch_start/break_start instant
// when on lunch/break); `shiftStart` is the shift's clock-in instant.
function onSiteDurations(o) {
  const now = Date.now();
  let h = '';
  if (o.shiftStart != null) h += ` · <span class="onsite-dur" data-start="${o.shiftStart}" data-label="on shift">on shift ${fmtDuration(now - o.shiftStart)}</span>`;
  if (o.status === 'on_lunch') h += ` · <span class="onsite-dur" data-start="${o.since}" data-label="on lunch">on lunch ${fmtDuration(now - o.since)}</span>`;
  if (o.status === 'on_break') h += ` · <span class="onsite-dur" data-start="${o.since}" data-label="on break">on break ${fmtDuration(now - o.since)}</span>`;
  return h;
}
async function setUiLang(l) {
  uiLang = l;
  localStorage.setItem('uiLang', l);
  try { await api('/api/me/lang', { method: 'PUT', body: { lang: l } }); } catch {} // persisted on the employee record too
  if (me) { me.employee.lang = l; renderEmployee(); }
}
// Downscale a picked photo file to a base64 JPEG (same as the punch flow).
function fileToDataUrl(file) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      const scale = Math.min(1, 800 / Math.max(img.width, img.height));
      const c = document.createElement('canvas');
      c.width = Math.round(img.width * scale); c.height = Math.round(img.height * scale);
      c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
      URL.revokeObjectURL(img.src);
      resolve(c.toDataURL('image/jpeg', 0.72));
    };
    img.onerror = reject;
    img.src = URL.createObjectURL(file);
  });
}
// Best-effort GPS for the job clock (never blocks: travel time counts).
function gpsBestEffort() {
  return new Promise((resolve) => {
    if (!navigator.geolocation) return resolve({});
    const timer = setTimeout(() => resolve({}), 6000);
    navigator.geolocation.getCurrentPosition(
      (pos) => { clearTimeout(timer); resolve({ lat: pos.coords.latitude, lng: pos.coords.longitude }); },
      () => { clearTimeout(timer); resolve({}); },
      { enableHighAccuracy: true, timeout: 5000 });
  });
}

function toast(msg, ms = 4200) {
  const t = $('#toast'); t.textContent = msg; t.hidden = false;
  setTimeout(() => { t.hidden = true; }, ms);
}
async function api(path, opts = {}) {
  const headers = { 'Content-Type': 'application/json', ...(opts.headers || {}) };
  const dev = localStorage.getItem('deviceToken');
  // In field-work mode the emp= cookie (the field session) is the
  // credential — a device token saved on the manager's own phone must
  // not shadow it and turn him into somebody else.
  if (dev && !path.startsWith('/api/manager') && !fieldMode) headers.Authorization = 'Device ' + dev;
  const r = await fetch(path, { ...opts, headers, body: opts.body ? JSON.stringify(opts.body) : undefined });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) { const e = new Error(data.error || ('HTTP ' + r.status)); if (data.code) e.code = data.code; throw e; }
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
  // The manager entrance boots straight into the Manager gate. The
  // employee flow below (personal links, tag links, PIN sessions) is
  // never offered a Manager option.
  if (MANAGER_ENTRY) return renderManagerGate();
  if (qs.get('me')) {
    try {
      const r = await api('/api/bind', { method: 'POST', body: { token: qs.get('me') } });
      localStorage.setItem('deviceToken', r.deviceToken);
      toast('Phone linked to ' + r.employee.name + '. You won\'t need this link again.');
    } catch (e) { toast(e.message, 6000); }
    history.replaceState({}, '', location.pathname + (qs.get('tag') ? '?tag=' + qs.get('tag') : ''));
  }
  // An explicit session (PIN login / field-work mint) is the most
  // recent deliberate sign-in and wins over a saved device binding —
  // the server resolves credentials the same way, so check it first.
  try {
    const s = await api('/api/employee/session');
    if (s.authed) { sessionMode = true; return renderEmployee(); }
  } catch {}
  if (localStorage.getItem('deviceToken')) return renderEmployee();
  return renderUnlinked();
}

function renderUnlinked() {
  empTab = 'clockin'; // a fresh login always lands on the Clock In tab
  $('#whoami').textContent = '';
  app.innerHTML = `
    <div class="card"><h2>This phone isn't linked yet</h2>
    <p>Ask your manager for your personal clock-in link and open it on this phone, once.
    After that, this app opens as you — no name to type, ever.</p>
    <p>Or, if a PIN has been set for you, log in below with your name and PIN from any phone.</p></div>
    <div class="card">
      <h3>Employee login</h3>
      <label>Your name</label><input id="empLoginName" autocomplete="name">
      <label>Your PIN</label><input id="empLoginPin" inputmode="numeric" type="password" autocomplete="off">
      <button class="big" id="empLoginBtn">Log in</button>
      <p class="err" id="empLoginErr"></p>
      <p class="muted">Type your name the way it is on file for you. Your PIN is set for you by your manager. Logging in with a PIN does not link this phone — your personal link still works as before.</p>
    </div>`;
  $('#empLoginBtn').onclick = async () => {
    const errEl = $('#empLoginErr');
    errEl.textContent = '';
    try {
      await api('/api/employee/login', { method: 'POST', body: { name: $('#empLoginName').value, pin: $('#empLoginPin').value } });
      sessionMode = true;
      toast('Logged in ✓');
      renderEmployee();
    } catch (e) { errEl.textContent = e.message; }
  };
}

// ---------------- employee ----------------
// Leave field-work mode: end the field session and go back to the
// Manager board (at /manager) or the employee login (anywhere else).
async function exitFieldWork() {
  flushAllDrafts();
  try { await api('/api/employee/logout', { method: 'POST' }); } catch {}
  sessionMode = false;
  me = null;
  fieldMode = null;
  if (MANAGER_ENTRY) { mgrTab = 'board'; renderManager(); } else renderUnlinked();
}

async function renderEmployee() {
  try { me = await api('/api/me'); } catch {
    if (fieldMode) { // field session died (expired/restart) — fall back to the Manager board, never the employee login
      fieldMode = null; sessionMode = false; toast('Field session ended — open the field tab again to keep working.', 5000);
      mgrTab = 'board'; return renderManager();
    }
    localStorage.removeItem('deviceToken'); sessionMode = false; return renderUnlinked();
  }
  woView = null;
  if (me.employee.lang && me.employee.lang !== uiLang) { // saved preference on the record wins
    uiLang = me.employee.lang;
    localStorage.setItem('uiLang', uiLang);
  }
  sites = (await api('/api/sites')).sites;
  $('#whoami').textContent = me.employee.name;
  // Tag from URL (NFC tap) selects the site
  const tag = new URLSearchParams(location.search).get('tag');
  if (tag) {
    try {
      const r = await api('/api/resolve-tag?tag=' + encodeURIComponent(tag));
      selSiteId = r.site.id; toast('Tag scanned — ' + r.site.name);
      // A resolved tag arms the guided quick-punch flow — once per tag
      // per page load. This also covers the not-linked path: the tag
      // stays in the URL on the login screen, so after a successful PIN
      // login renderEmployee runs again and the flow starts on its own.
      if (tagFlowTagSeen !== tag) {
        tagFlowTagSeen = tag;
        // Register the tap server-side: at a tagged site, a fresh tap
        // is what authorizes the coming clock-in / clock-out.
        try { await api('/api/tag-tap', { method: 'POST', body: { tag } }); } catch {}
        armTagFlow(r.site);
      }
    }
    catch (e) { toast(e.message, 5000); }
  }
  if (!selSiteId && me.siteId) selSiteId = me.siteId;
  drawEmployee();
  loadMySchedule();
  loadWork();
}
const STATUS_LABEL = { off: 'off', working: 'working', on_lunch: 'on_lunch', on_break: 'on_break' }; // keys into STR via t()
const STATUS_LABEL_EN = { off: 'Off the clock', working: 'Working', on_lunch: 'On lunch', on_break: 'On break' }; // Manager view (always English)
const NEXT = { off: [['in', 'punchIn']], working: [['lunch_start', 'lunchStart'], ['break_start', 'breakStart'], ['out', 'punchOut']], on_lunch: [['lunch_end', 'lunchEnd']], on_break: [['break_end', 'breakEnd']] };

// Employee home tabs. Switching only shows/hides the sections — the
// DOM (and any half-typed form in it) is never rebuilt on a tab switch,
// so in-progress report/WO form state survives; WO and report drafts
// also autosave server-side as before. The Work Orders tab exists ONLY
// for the GC team: janitorial employees never get the button or the
// section (and the server refuses their WO requests regardless).
const EMP_TABS = ['clockin', 'workorders', 'reports', 'schedule', 'hours'];
function showEmpTab(name) {
  if (name === 'workorders' && isJanitorialMe()) name = 'clockin';
  if (!EMP_TABS.includes(name)) name = 'clockin';
  empTab = name;
  empRoot().querySelectorAll('[data-etab]').forEach((b) => b.classList.toggle('on', b.dataset.etab === name));
  for (const k of EMP_TABS) {
    const el = $('#etab-' + k);
    if (el) el.hidden = k !== name;
  }
}
function drawEmployee() {
  const siteOpts = sites.map((s) => `<option value="${s.id}" ${s.id === selSiteId ? 'selected' : ''}>${esc(siteLabel(s))}</option>`).join('');
  const site = sites.find((s) => s.id === selSiteId);
  const jan = isJanitorialMe();
  empRoot().innerHTML = `
    ${me.employee.fieldMode ? `<div class="card" style="padding:10px 14px;margin-bottom:8px;border:2px solid var(--brand)">
      <strong>Field work</strong> — working as ${esc(me.employee.name)} (${me.employee.fieldMode === 'janitor' ? 'Janitor' : 'GC'} mode).
      Punches, reports and job time here are real, under the normal employee rules — not manager overrides.
      <div class="row" style="margin-top:6px"><button class="small secondary" id="exitField">Exit field work</button></div></div>` : ''}
    <div class="card" style="padding:10px 14px;margin-bottom:8px">
      <div class="row"><div><strong>${esc(me.employee.name)}</strong></div>
      ${sessionMode ? `<div class="fix"><button class="secondary small" id="empLogout">${t('logout')}</button></div>` : ''}</div>
      <div class="row" style="margin-top:6px"><span class="muted" style="font-size:13px">EN | ES</span>
      <button class="small ${uiLang === 'en' ? '' : 'secondary'}" id="langEn">English</button>
      <button class="small ${uiLang === 'es' ? '' : 'secondary'}" id="langEs">Español</button></div>
    </div>
    <div class="tabs" id="empTabs"><button data-etab="clockin">${t('tabClockIn')}</button>${jan ? '' : `<button data-etab="workorders">${t('tabWorkOrders')}</button>`}<button data-etab="reports">${t('tabReports')}</button><button data-etab="schedule">${t('tabSchedule')}</button><button data-etab="hours">${t('tabHours')}</button></div>
    <div id="etab-clockin">
    ${tagFlow ? tagFlowHtml(tagFlow) : `
    <div class="card" style="padding:10px 14px"><span class="pill ${me.status}">${t(STATUS_LABEL[me.status])}</span>
      ${me.status !== 'off' ? `<span class="muted"> ${t('since')} ${fmtTime(me.statusSince)}</span>` : ''}</div>
    <div class="card">
      <label>${t('jobSite')}</label>
      <select id="siteSel">${siteOpts || '<option value="">—</option>'}</select>
      ${site ? `<p class="muted">${t('geofenceNote', esc(site.name), site.radiusFt)}</p>` : ''}
      ${me.employee.tagTapRequired ? `<div class="row"><button class="secondary" id="nfcBtn">${t('scanNfc')}</button></div>
      <p class="muted" id="nfcMsg"></p>` : ''}
    </div>
    <div class="card" id="punchCard">
      ${(NEXT[me.status] || []).map(([ty, key]) => `<button class="big" data-punch="${ty}">${t(key)}</button>`).join('')}
      <p class="muted">${t('photoNote')}</p>
      ${site && site.tagId && me.employee.tagTapRequired ? `<p class="muted">${t('tagTapNote')}</p>` : ''}
      <div id="photoBox"></div>
    </div>`}
    <div class="card"><h3>${t('todaysPunches')}</h3>
      ${me.todaysPunches.length ? me.todaysPunches.map((p) => `<div>${fmtTime(p.ts)} — <strong>${esc(p.type.replace('_', ' '))}</strong> · ${esc(p.siteName)}${p.distanceFt != null ? ` · ${p.distanceFt} ft` : ''}${p.managerEntry ? ' · <span class="pill">MANAGER OVERRIDE — no photo</span>' : ''}</div>`).join('') : `<p class="muted">${t('noneYet')}</p>`}
    </div>
    ${tagFlow ? '' : '<div id="jobBanner"></div>'}
    </div>
    ${jan ? '' : '<div id="etab-workorders" hidden><div id="woListArea"></div></div>'}
    <div id="etab-reports" hidden><div id="reportArea"></div></div>
    <div id="etab-schedule" hidden><div class="card"><h3>${t('schedWeek')}</h3><div id="mySched"><p class="muted">Loading…</p></div></div></div>
    <div id="etab-hours" hidden><div class="card"><h3>${t('myPayPeriod')}</h3><div id="myPay"><p class="muted">Loading…</p></div></div></div>`;
  empRoot().querySelectorAll('[data-etab]').forEach((b) => { b.onclick = () => showEmpTab(b.dataset.etab); });
  showEmpTab(empTab);
  loadMyPayPeriod();
  bindTagFlow();
  const siteSelEl = $('#siteSel'); // absent while the tag flow is up
  if (siteSelEl) siteSelEl.onchange = (e) => { selSiteId = Number(e.target.value); drawEmployee(); loadMySchedule(); loadWork(); };
  const xf = $('#exitField');
  if (xf) xf.onclick = () => exitFieldWork();
  const lo = $('#empLogout');
  if (lo) lo.onclick = async () => {
    flushAllDrafts();
    try { await api('/api/employee/logout', { method: 'POST' }); } catch {}
    sessionMode = false;
    me = null;
    if (fieldMode) { fieldMode = null; mgrTab = 'board'; return renderManager(); }
    renderUnlinked();
  };
  const nfcBtnEl = $('#nfcBtn'); // absent while the tag flow is up
  if (nfcBtnEl) nfcBtnEl.onclick = scanNfc;
  $('#langEn').onclick = () => setUiLang('en');
  $('#langEs').onclick = () => setUiLang('es');
  empRoot().querySelectorAll('[data-punch]').forEach((b) => { b.onclick = () => startPhoto(b.dataset.punch); });
}
// ---------- scheduled-shift time helpers (same-day + night shifts) ----------
// A shift whose end is earlier than its start is a night shift ending
// the NEXT day (22:00–06:00 = 8 hrs). The server stores overnight +
// endDate + durationMinutes; the client derives the same from the
// times when a payload ever lacks them.
const hmMin = (t) => { const [h, m] = String(t || '').split(':').map(Number); return (h || 0) * 60 + (m || 0); };
const shiftIsOn = (s) => s.overnight === true || (!!s.end && !!s.start && s.end < s.start);
const shiftDurMin = (s) => (typeof s.durationMinutes === 'number' ? s.durationMinutes : hmMin(s.end) - hmMin(s.start) + (shiftIsOn(s) ? 1440 : 0));
const hrsText = (mins) => { const h = mins / 60; return (Number.isInteger(h) ? String(h) : h.toFixed(1)) + ' hrs'; };
const shiftRangeText = (s, nextDayLabel) => `${s.start}–${s.end}${shiftIsOn(s) ? ' ' + (nextDayLabel ? '(' + nextDayLabel + ')' : '(next day)') : ''}`;
// Live hint under the Add/Edit Shift time fields, updated as the
// manager types: an end earlier than the start is a night shift.
const shiftHintText = (start, end) => {
  if (!start || !end) return '';
  if (start === end) return 'End time can\'t be the same as the start time.';
  const mins = hmMin(end) - hmMin(start);
  return mins < 0 ? `Ends next day — ${hrsText(mins + 1440)} total` : `${hrsText(mins)} total`;
};

async function loadMySchedule() {
  const el = $('#mySched'); if (!el) return;
  const mon = mondayOf(new Date()); const sun = new Date(mon); sun.setDate(sun.getDate() + 6);
  try {
    const r = await api(`/api/me/schedule?from=${dateKey(mon)}&to=${dateKey(sun)}`);
    el.innerHTML = r.shifts.length ? r.shifts.map((s) => `<div><strong>${s.date}</strong> · ${esc(s.siteName)} · ${shiftRangeText(s, t('nextDay'))}${s.note ? ' · ' + esc(s.note) : ''}</div>`).join('') : `<p class="muted">${t('noShifts')}</p>`;
  } catch { el.innerHTML = '<p class="muted">Could not load schedule.</p>'; }
}
async function loadMyPayPeriod() {
  const el = $('#myPay'); if (!el) return;
  try {
    const r = await api('/api/me/payperiod');
    if (!r.me) { el.innerHTML = `<p class="muted">${t('noHoursYet')}</p>`; return; }
    const m = r.me;
    const splitTxt = (d) => `${d.regularH}h ${t('regular')} · ${d.overtimeH}h ${t('overtime')} · ${d.doubleTimeH}h ${t('doubleTime')}`;
    el.innerHTML = `<p class="muted">${r.startDate} – ${r.endDate}</p>`
      + m.days.map((d) => `<div><strong>${d.date}</strong> · ${d.paidH}h — ${splitTxt(d)}</div>`).join('')
      + `<div style="margin-top:6px"><strong>${m.paidH}h</strong> — ${splitTxt(m)}</div>`;
  } catch { el.innerHTML = '<p class="muted">Could not load pay period.</p>'; }
}
async function scanNfc() {
  const msg = $('#nfcMsg');
  if (!('NDEFReader' in window)) { msg.textContent = 'NFC scanning in the browser works on Android Chrome. On iPhone, tap the tag to open this page, or pick the site above.'; return; }
  try {
    const reader = new NDEFReader();
    await reader.scan();
    msg.textContent = 'Hold your phone to the site tag…';
    reader.onreading = async (ev) => {
      const serial = ev.serialNumber || '';
      const site = sites.find((s) => s.tagId && (s.tagId === serial || s.tagId.toUpperCase() === serial.toUpperCase()));
      if (site) {
        selSiteId = site.id; toast('Tag scanned — ' + site.name);
        // Register the tap server-side — it authorizes one clock-in/out.
        try { await api('/api/tag-tap', { method: 'POST', body: { tag: serial } }); } catch {}
        armTagFlow(site); drawEmployee(); loadMySchedule(); loadWork();
      }
      else msg.textContent = 'That tag (' + serial + ') doesn\'t match a job site. Pick the site above instead.';
    };
  } catch (e) { msg.textContent = 'NFC scan failed: ' + e.message; }
}

// photo capture: front camera, downscale, preview, confirm, then punch
function startPhoto(type) {
  if (!selSiteId) { toast(me && me.employee.tagTapRequired ? 'Pick the job site first (or tap its NFC tag).' : 'Pick the job site first.', 5000); return; }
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
        <p><strong>${t('photoFor')} ${type.replace('_', ' ')}</strong> — ${t('checkPhoto')}</p>
        <img src="${pendingPhoto}" style="width:100%;border-radius:10px">
        <div class="row"><button class="secondary" id="retake">${t('retake')}</button><button id="confirmPunch">${t('confirm')} ${type.replace('_', ' ')}</button></div>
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
  errEl.textContent = t('gettingLocation');
  navigator.geolocation.getCurrentPosition(async (pos) => {
    try {
      const r = await api('/api/punch', { method: 'POST', body: {
        type: pendingType, siteId: selSiteId,
        lat: pos.coords.latitude, lng: pos.coords.longitude,
        photo: pendingPhoto,
      } });
      pendingPhoto = null;
      toast('Punched: ' + pendingType.replace('_', ' ') + ' ✓');
      me = await api('/api/me'); drawEmployee(); loadMySchedule(); loadWork();
    } catch (e) {
      errEl.textContent = e.message;
      // A tagged site refused the punch for want of a fresh tag tap:
      // offer the in-page tag scan right here (Android Chrome / Web NFC).
      if (e.code === 'tag_tap_required' && 'NDEFReader' in window && !$('#punchScanBtn')) {
        const sb = document.createElement('button');
        sb.className = 'secondary'; sb.id = 'punchScanBtn'; sb.textContent = t('scanNfc');
        sb.onclick = scanNfc;
        errEl.after(sb);
      }
    }
  }, (e) => { errEl.textContent = 'Location is required — allow GPS for this site in your browser and try again. (' + e.message + ')'; },
  { enableHighAccuracy: true, timeout: 15000 });
}

// ---------------- guided tag flow (quick punch) ----------------
// Armed by a tag event (see renderEmployee + scanNfc). While tagFlow is
// set, the Clock In tab renders ONLY the flow card (+ today's punches):
// Step 1 photo, Step 2 pick the action, then submit — the same
// /api/punch contract as the manual flow
// (photo required, GPS read at submit, geofence enforced server-side).
// The camera cannot be auto-launched by a web page, so Step 1's one big
// Take photo button is the trigger; capturing advances automatically.
function armTagFlow(site) {
  tagFlow = { id: Date.now(), siteId: site.id, siteName: site.name, step: 'photo', photo: null, type: null, error: '', busy: false, doneTs: null };
  empTab = 'clockin';
}
function tagFlowHtml(f) {
  if (f.step === 'done') {
    return `<div class="card" id="tagFlowCard" style="text-align:center;padding:26px 16px">
      <div style="font-size:44px">✅</div>
      <h2 style="margin:8px 0">${t(TYPE_LABEL[f.type])} — ${esc(f.siteName)}</h2>
      <p class="muted">${fmtTime(f.doneTs)}</p>
      ${me.employee.tagTapRequired ? `<p class="muted">${t('tagTapDone')}</p>` : ''}
      <button class="big" data-flow-done="1">${t('doneBtn')}</button></div>`;
  }
  const head = `<div class="card" id="tagFlowCard">
    <p class="muted" style="margin:0">${t('jobSite')}</p>
    <h2 style="margin:2px 0 6px">${esc(f.siteName)}</h2>
    <span class="pill ${me.status}">${t(STATUS_LABEL[me.status])}</span>
    ${f.error ? `<p class="err">${esc(f.error)}</p>` : ''}`;
  if (f.step === 'photo') {
    return head + `
      <p class="muted">${t('photoNote')}</p>
      <button class="big" data-flow-photo="1" style="padding:26px;font-size:22px">📸 ${t('takePhoto')}</button>
      <button class="secondary" data-flow-cancel="1">${t('cancel')}</button></div>`;
  }
  const thumb = f.photo ? `<img src="${f.photo}" style="width:100%;border-radius:10px;margin-top:10px">` : '';
  // step 'action' — picking an action submits right away (no PIN step:
  // the PIN is only for logging in, never for punching).
  const btns = (NEXT[me.status] || []).map(([ty, key]) => `<button class="big" data-flow-action="${ty}" ${f.busy ? 'disabled' : ''}>${t(key)}</button>`).join('');
  return head + thumb + `
    <p><strong>${t('pickAction')}</strong></p>${btns}
    ${f.busy ? `<p class="muted">${t('gettingLocation')}</p>` : ''}
    <div class="row"><button class="secondary" data-flow-retake="1">${t('retake')}</button><button class="secondary" data-flow-cancel="1">${t('cancel')}</button></div></div>`;
}
function bindTagFlow() {
  if (!tagFlow) return;
  const photoBtn = app.querySelector('[data-flow-photo]');
  if (photoBtn) photoBtn.onclick = flowTakePhoto;
  empRoot().querySelectorAll('[data-flow-cancel]').forEach((b) => { b.onclick = cancelTagFlow; });
  const retake = app.querySelector('[data-flow-retake]');
  if (retake) retake.onclick = () => { tagFlow.step = 'photo'; tagFlow.photo = null; tagFlow.type = null; tagFlow.error = ''; drawEmployee(); };
  empRoot().querySelectorAll('[data-flow-action]').forEach((b) => { b.onclick = () => flowPickAction(b.dataset.flowAction); });
  const done = app.querySelector('[data-flow-done]');
  if (done) done.onclick = finishTagFlow;
}
function flowTakePhoto() {
  const input = $('#photoInput');
  input.onchange = () => {
    const file = input.files[0]; input.value = '';
    if (!file || !tagFlow) return; // camera cancelled — stay on the photo step, never submit without a photo
    const img = new Image();
    img.onload = () => {
      const scale = Math.min(1, 800 / Math.max(img.width, img.height));
      const c = document.createElement('canvas');
      c.width = Math.round(img.width * scale); c.height = Math.round(img.height * scale);
      c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
      URL.revokeObjectURL(img.src);
      if (!tagFlow) return;
      tagFlow.photo = c.toDataURL('image/jpeg', 0.72);
      tagFlow.step = 'action';
      tagFlow.error = '';
      drawEmployee();
    };
    img.onerror = () => { if (tagFlow) { tagFlow.error = t('photoFailed'); drawEmployee(); } };
    img.src = URL.createObjectURL(file);
  };
  input.click();
}
function flowPickAction(type) {
  if (!tagFlow || !tagFlow.photo || tagFlow.busy) return;
  tagFlow.type = type;
  tagFlow.error = '';
  submitTagFlow();
}
function submitTagFlow() {
  if (!tagFlow || !tagFlow.photo || !tagFlow.type || tagFlow.busy) return;
  tagFlow.busy = true;
  tagFlow.error = '';
  drawEmployee();
  navigator.geolocation.getCurrentPosition(async (pos) => {
    try {
      const r = await api('/api/punch', { method: 'POST', body: {
        type: tagFlow.type, siteId: tagFlow.siteId,
        lat: pos.coords.latitude, lng: pos.coords.longitude,
        photo: tagFlow.photo,
      } });
      const fid = tagFlow.id;
      try { me = await api('/api/me'); } catch {}
      if (!tagFlow || tagFlow.id !== fid) return;
      tagFlow.busy = false;
      tagFlow.step = 'done';
      tagFlow.doneTs = r.punch.ts;
      tagFlow.photo = null; // the punch is recorded — don't hold the image any longer
      drawEmployee(); loadMySchedule(); loadWork();
      // Settle back to the normal Clock In tab on its own; the Done
      // button does the same thing immediately.
      setTimeout(() => { if (tagFlow && tagFlow.id === fid && tagFlow.step === 'done') finishTagFlow(); }, 6000);
    } catch (e) {
      if (!tagFlow) return;
      tagFlow.busy = false;
      tagFlow.error = e.message;
      // A refusal (e.g. outside the fence — the attempt was logged with
      // the photo server-side) stays on the action step, with the photo
      // still held so they can retry or cancel.
      drawEmployee();
    }
  }, (e) => {
    if (!tagFlow) return;
    tagFlow.busy = false;
    tagFlow.error = 'Location is required — allow GPS for this site in your browser and try again. (' + e.message + ')';
    drawEmployee();
  }, { enableHighAccuracy: true, timeout: 15000 });
}
function cancelTagFlow() {
  tagFlow = null; // the held photo is discarded with the flow state
  drawEmployee();
  loadWork();
}
function finishTagFlow() {
  tagFlow = null;
  drawEmployee();
  loadMySchedule();
  loadWork();
}

// ---------------- drafts (server-side autosave) ----------------
// Typed-but-unsubmitted text is saved to the server ~1s after typing,
// and immediately when switching away or when the page is hidden. It is
// restored when the employee comes back, and cleared by the server only
// when the item is actually submitted.
const draftTimers = {};
const draftPending = {}; // key -> {workOrderId, kind, fields}
const draftKey = (workOrderId, kind) => `${workOrderId || 'none'}:${kind}`;
function queueDraft(workOrderId, kind, fields) {
  const key = draftKey(workOrderId, kind);
  draftPending[key] = { workOrderId, kind, fields };
  clearTimeout(draftTimers[key]);
  draftTimers[key] = setTimeout(() => flushDraft(key), 1000);
}
async function flushDraft(key) {
  const d = draftPending[key];
  if (!d) return;
  delete draftPending[key];
  try {
    await api('/api/me/drafts', { method: 'PUT', body: { workOrderId: d.workOrderId, kind: d.kind, fields: d.fields } });
    document.querySelectorAll(`[data-draft-status="${key}"]`).forEach((el) => { el.textContent = t('draftSaved'); });
  } catch {}
}
function flushAllDrafts() {
  Object.keys(draftPending).forEach((k) => { clearTimeout(draftTimers[k]); flushDraft(k); });
}
document.addEventListener('visibilitychange', () => { if (document.hidden) flushAllDrafts(); });
window.addEventListener('pagehide', flushAllDrafts);
async function fetchDraft(workOrderId, kind) {
  try {
    const q = new URLSearchParams({ kind });
    if (workOrderId) q.set('workOrderId', workOrderId);
    const r = await api('/api/me/drafts?' + q);
    return r.drafts[0] || null;
  } catch { return null; }
}

// ---------------- employee: work orders + field reports ----------------
let myWos = [], myReports = [];
let reportPhotoData = [];
async function loadWork() {
  if (!$('#reportArea')) return;
  const jan = isJanitorialMe();
  try {
    const [w, r] = await Promise.all([
      jan ? Promise.resolve({ workOrders: [] }) : api('/api/me/work-orders'), // janitorial: never even fetched
      api('/api/me/reports'),
    ]);
    myWos = w.workOrders; myReports = r.reports;
  } catch { return; }
  drawWork();
  const d = await fetchDraft(null, 'report');
  if (d && $('#repTitle')) {
    if (!$('#repTitle').value) $('#repTitle').value = d.fields.title || '';
    if (!$('#repBody').value) $('#repBody').value = d.fields.body || '';
    const sel = $('#repSite'); if (sel && d.fields.siteId) sel.value = d.fields.siteId;
  }
}
function drawWork() {
  const jan = isJanitorialMe();
  // Clock In tab: the running job-session banner (GC only — the server
  // already nulls activeJobSession for janitorial employees).
  const banner = $('#jobBanner');
  if (banner) {
    const active = jan ? null : me.activeJobSession;
    banner.innerHTML = active ? `<div class="card" style="border-color:var(--brand2)"><strong>${t('onTheJob')}:</strong> ${esc(active.workOrderTitle)}<br>
      <span class="muted">${t('since')} ${fmtTime(active.since)} · </span><strong class="elapsed-live" data-start="${active.since}">${fmtElapsed(Date.now() - active.since)}</strong>
      <div class="row"><button class="small" data-openwo="${active.workOrderId}">${t('view')}</button></div></div>` : '';
  }
  // Work Orders tab: GC only — the section doesn't exist for janitorial.
  const woArea = $('#woListArea');
  if (woArea && !jan) {
    woArea.innerHTML = `
    <div class="card"><h3>${t('myWorkOrders')}</h3>
      ${myWos.length ? myWos.map((w) => `<div class="row" style="border-bottom:1px solid var(--line);padding:6px 0">
        <div><strong>${esc(w.title)}</strong> <span class="pill ${w.status}">${woStatusLabel(w.status)}</span><br>
        <span class="muted">${esc(w.siteName)}${w.dueDate ? ` · ${t('due')} ${w.dueDate}` : ''}${w.overdue ? ` · <span class="overdue">${t('overdue')}</span>` : ''} · ${t('totalTime')}: ${w.totalHours} ${t('hours')}</span></div>
        <div class="fix"><button class="small" data-openwo="${w.id}">${t('view')}</button></div></div>`).join('') : `<p class="muted">${t('noWorkOrders')}</p>`}
    </div>`;
  }
  // Reports tab: everyone (field reports are not work orders).
  const area = $('#reportArea');
  if (!area) return;
  area.innerHTML = `
    <div class="card"><h3>${t('fileReport')}</h3>
      <label>${t('site')}</label><select id="repSite">${sites.map((s) => `<option value="${s.id}">${esc(siteLabel(s))}</option>`).join('')}</select>
      <label>${t('reportTitle')}</label><input id="repTitle">
      <label>${t('reportDetails')}</label><textarea id="repBody" rows="3"></textarea>
      <label>${t('reportPhotos')}</label>
      <div class="row"><button class="secondary" id="repAddPhotos">${t('addPhotos')}</button><span class="muted" id="repPhotoCount"></span></div>
      <div id="repPhotoThumbs"></div>
      <button class="big" id="repSubmit">${t('submitReport')}</button>
      <p class="muted"><span data-draft-status="none:report"></span></p>
      <p class="err" id="repErr"></p>
    </div>
    <div class="card"><h3>${t('myReports')}</h3>
      ${myReports.length ? myReports.map((r) => `<div style="border-bottom:1px solid var(--line);padding:6px 0"><strong>${esc(r.title)}</strong> <span class="pill ${r.status}">${r.status === 'reviewed' ? t('reviewed') : t('submitted')}</span><br>
        <span class="muted">${esc(r.siteName)} · ${fmtDT(r.createdAt)}</span>${r.body ? `<br>${esc(r.body)}` : ''}</div>`).join('') : `<p class="muted">${t('noReports')}</p>`}
    </div>`;
  // "Open" buttons live in the Clock In banner and the Work Orders tab.
  empRoot().querySelectorAll('[data-openwo]').forEach((b) => { b.onclick = () => renderEmpWo(Number(b.dataset.openwo)); });
  const queueReportDraft = () => queueDraft(null, 'report', { title: $('#repTitle').value, body: $('#repBody').value, siteId: Number($('#repSite').value) || null });
  $('#repTitle').oninput = queueReportDraft;
  $('#repBody').oninput = queueReportDraft;
  $('#repSite').onchange = queueReportDraft;
  $('#repAddPhotos').onclick = () => {
    const input = document.createElement('input');
    input.type = 'file'; input.accept = 'image/*'; input.multiple = true;
    input.onchange = async () => {
      for (const f of input.files) { if (reportPhotoData.length < 6) reportPhotoData.push(await fileToDataUrl(f)); }
      $('#repPhotoCount').textContent = t('photosSelected', reportPhotoData.length);
      $('#repPhotoThumbs').innerHTML = reportPhotoData.map((p) => `<img class="thumb" src="${p}">`).join('');
    };
    input.click();
  };
  $('#repSubmit').onclick = async () => {
    const errEl = $('#repErr');
    if (!$('#repSite').value) { errEl.textContent = t('pickSite'); return; }
    if (!$('#repTitle').value.trim()) { errEl.textContent = t('titleRequired'); return; }
    try {
      await api('/api/reports', { method: 'POST', body: { siteId: Number($('#repSite').value), title: $('#repTitle').value, body: $('#repBody').value, photos: reportPhotoData, lang: uiLang } });
      reportPhotoData = [];
      delete draftPending[draftKey(null, 'report')];
      toast(t('reportSubmitted'));
      me = await api('/api/me'); drawEmployee(); loadMySchedule(); loadWork();
    } catch (e) { errEl.textContent = e.message; }
  };
}

// ---------------- employee: work order detail ----------------
let woView = null; // {wo, tab, viewLang, completionPhoto, receiptPhoto}
async function renderEmpWo(id) {
  flushAllDrafts();
  try {
    const r = await api('/api/me/work-orders/' + id);
    empTab = 'workorders'; // opening a work order lands on the Work Orders tab (Back returns there)
    woView = { wo: r.workOrder, tab: 'details', viewLang: uiLang, completionPhotos: [], receiptPhoto: null, pendingPhotos: [] };
  } catch (e) { toast(e.message, 5000); return; }
  drawEmpWo();
  const cd = await fetchDraft(id, 'completion');
  if (cd && woView && woView.wo.id === id) { const el = $('#compNote'); if (el && !el.value) el.value = cd.fields.note || ''; }
  const rd = await fetchDraft(id, 'receipt');
  if (rd && woView && woView.wo.id === id) {
    if ($('#rcAmount') && !$('#rcAmount').value) $('#rcAmount').value = rd.fields.amount || '';
    if ($('#rcVendor') && !$('#rcVendor').value) $('#rcVendor').value = rd.fields.vendor || '';
    if ($('#rcNote') && !$('#rcNote').value) $('#rcNote').value = rd.fields.note || '';
  }
}
async function refreshEmpWo(tab) {
  const id = woView.wo.id;
  const r = await api('/api/me/work-orders/' + id);
  woView.wo = r.workOrder;
  if (tab) woView.tab = tab;
  drawEmpWo();
}
function drawEmpWo() {
  const wo = woView.wo;
  const L = woView.viewLang;
  const tt = (k, ...a) => { const v = (STR[L] && STR[L][k]) ?? STR.en[k] ?? k; return typeof v === 'function' ? v(...a) : v; };
  const statusLbl = tt({ open: 'open', in_progress: 'inProgress', completed: 'completed', cancelled: 'cancelled' }[wo.status] || 'open');
  // Per-view toggle renders ONLY from stored data (English original +
  // cached Spanish) — no network call, works offline, and never touches
  // the saved language preference.
  const title = L === 'es' ? (wo.titleEs || wo.titleEn) : wo.titleEn;
  const desc = L === 'es' ? (wo.descriptionEs || wo.descriptionEn) : wo.descriptionEn;
  const compNote = L === 'es' ? (wo.completionNote || wo.completionNoteEn) : (wo.completionNoteEn || wo.completionNote);
  const pendingNote = L === 'es' && wo.translationPending ? `<p class="muted">⚠ ${tt('translationPending')}</p>` : '';
  const myActiveHere = me.activeJobSession && me.activeJobSession.workOrderId === wo.id;
  const canWork = wo.status === 'open' || wo.status === 'in_progress';
  const tabBtn = (tab, label) => `<button data-wotab="${tab}" class="${woView.tab === tab ? 'on' : ''}">${label}</button>`;
  let bodyHtml = '';
  if (woView.tab === 'details') {
    bodyHtml = `
      ${desc ? `<label>${tt('description')}</label><p>${esc(desc)}</p>` : ''}
      <p><span class="muted">${tt('status')}:</span> <span class="pill ${wo.status}">${statusLbl}</span>
      <span class="muted"> · ${tt('priority')}:</span> ${tt(wo.priority)}
      ${wo.dueDate ? `<br><span class="muted">${tt('due')}:</span> ${wo.dueDate}${wo.overdue ? ` · <span class="overdue">${tt('overdue')}</span>` : ''}` : ''}
      <br><span class="muted">${tt('totalTime')}:</span> <strong>${wo.totalHours} ${tt('hours')}</strong>${wo.hasActiveSession ? ` (${tt('running')})` : ''}
      <br><span class="muted">${tt('created')}:</span> ${fmtDT(wo.createdAt)}</p>
      ${wo.status === 'completed' ? `<label>${tt('completionNote')}</label><p>${esc(compNote || '')}</p>
        ${wo.completionPhotoUrl ? `<img class="thumb" src="${wo.completionPhotoUrl}" onclick="enlarge('${wo.completionPhotoUrl}')">` : ''}` : ''}
      ${canWork ? `<div class="row">
        ${wo.status === 'open' ? `<button id="woStart">${tt('start')}</button>` : ''}
        ${myActiveHere ? `<button id="woJobOut">${tt('jobOut')}</button>` : `<button id="woJobIn">${tt('jobIn')}</button>`}
      </div>
      <button class="big" id="woCompleteBtn" style="background:var(--ok)">${tt('markCompleted')}</button>
      <div id="compForm" hidden>
        <label>${tt('completionNote')}</label><textarea id="compNote" rows="3"></textarea>
        <label>${tt('completionPhoto')}</label>
        <div class="row"><button class="secondary" id="compPhotoBtn">${tt('addPhotos')}</button><span id="compPhotoName" class="muted"></span></div>
        <p class="muted">${tt('crewNote')}</p>
        <div class="row"><button id="compConfirm" style="background:var(--ok)">${tt('confirmCompletion')}</button><button class="secondary" id="compCancel">${tt('cancel')}</button></div>
        <p class="muted"><span data-draft-status="${wo.id}:completion"></span></p>
        <p class="err" id="compErr"></p>
      </div>` : ''}`;
  } else if (woView.tab === 'time') {
    bodyHtml = `
      <h4>${tt('sessions')}</h4>
      ${wo.sessions && wo.sessions.length ? wo.sessions.map((s) => `<div style="border-bottom:1px solid var(--line);padding:5px 0">
        <strong>${new Date(s.startAt).toLocaleDateString()}</strong> · ${fmtTime(s.startAt)} → ${s.endAt ? fmtTime(s.endAt) : tt('running')}<br>
        <span class="muted">${s.endAt ? `${s.durationMinutes} min` : `<span class="elapsed-live" data-start="${s.startAt}">${fmtElapsed(Date.now() - s.startAt)}</span>`}${s.autoClosed ? ` · ${tt('autoClosed')}` : ''}${s.managerClosed ? ` · ${tt('managerClosed')}` : ''}${s.note ? ` · ${esc(s.note)}` : ''}</span></div>`).join('') : `<p class="muted">${tt('noSessions')}</p>`}
      <p><strong>${tt('totalTime')}: ${wo.totalHours} ${tt('hours')}</strong></p>
      ${canWork ? (myActiveHere ? `<button class="big" id="woJobOut">${tt('jobOut')}</button>` : `<button class="big" id="woJobIn">${tt('jobIn')}</button>`) : ''}`;
  } else if (woView.tab === 'photos') {
    bodyHtml = `
      <h4>${tt('refPhotos')}</h4>
      ${wo.refPhotos && wo.refPhotos.length ? wo.refPhotos.map((p) => `<div class="row" style="border-bottom:1px solid var(--line);padding:6px 0">
        <img class="thumb" src="${p.photoUrl}" onclick="enlarge('${p.photoUrl}')">
        <div>${p.caption ? esc(p.caption) + '<br>' : ''}<span class="muted">${esc(p.addedBy)} · ${fmtDT(p.at)}</span></div>
      </div>`).join('') : `<p class="muted">—</p>`}
      <h4>${tt('jobPhotos')}</h4>
      ${wo.photos && wo.photos.length ? wo.photos.map((p) => `<div class="row" style="border-bottom:1px solid var(--line);padding:6px 0">
        <img class="thumb" src="${p.photoUrl}" onclick="enlarge('${p.photoUrl}')">
        <div>${p.caption ? esc(p.caption) + '<br>' : ''}<span class="muted">${esc(p.uploaderName)} · ${fmtDT(p.createdAt)}</span></div>
        ${p.employeeId === me.employee.id ? `<div class="fix"><button class="small danger" data-delphoto="${p.id}">${tt('delete')}</button></div>` : ''}
      </div>`).join('') : `<p class="muted">—</p>`}
      ${wo.status !== 'cancelled' ? `<h4>${tt('addPhotos')}</h4>
      <div class="row"><button class="secondary" id="phAddBtn">${tt('addPhotos')}</button><span id="phCount" class="muted"></span></div>
      <div id="phThumbs"></div>
      <label>${tt('caption')}</label><input id="phCaption">
      <button class="big" id="phSubmit">${tt('addPhotos')}</button>
      <p class="err" id="phErr"></p>` : ''}`;
  } else {
    bodyHtml = `
      ${wo.receipts && wo.receipts.length ? wo.receipts.map((r) => `<div class="row" style="border-bottom:1px solid var(--line);padding:6px 0">
        ${r.photoUrl ? `<img class="thumb" src="${r.photoUrl}" onclick="enlarge('${r.photoUrl}')">` : '<span class="thumb"></span>'}
        <div><strong>$${r.amount.toFixed(2)}</strong> ${esc(r.vendor || '')}<br><span class="muted">${fmtDT(r.date)}${(L === 'es' ? r.note : (r.noteEn || r.note)) ? ` · ${esc(L === 'es' ? r.note : (r.noteEn || r.note))}` : ''} · ${esc(r.creatorName)}</span></div>
        ${r.employeeId === me.employee.id ? `<div class="fix"><button class="small danger" data-delrcpt="${r.id}">${tt('delete')}</button></div>` : ''}
      </div>`).join('') : `<p class="muted">—</p>`}
      <p><strong>${tt('materialsSubtotal')}: $${wo.materialsSubtotal.toFixed(2)}</strong></p>
      ${canWork ? `<h4>${tt('addReceipt')}</h4>
      <label>${tt('receiptPhoto')}</label>
      <div class="row"><button class="secondary" id="rcPhotoBtn">${tt('addPhotos')}</button><span id="rcPhotoName" class="muted"></span></div>
      <label>${tt('amount')}</label><input id="rcAmount" inputmode="decimal" type="number" step="0.01" min="0">
      <label>${tt('vendor')}</label><input id="rcVendor">
      <label>${tt('note')}</label><input id="rcNote">
      <button class="big" id="rcAdd">${tt('addReceipt')}</button>
      <p class="muted"><span data-draft-status="${wo.id}:receipt"></span></p>
      <p class="err" id="rcErr"></p>` : ''}`;
  }
  empRoot().innerHTML = `
    <div class="card">
      <div class="row"><div class="fix"><button class="secondary small" id="woBack">← ${tt('back')}</button></div>
      <div style="text-align:right"><span class="muted" style="font-size:12px">EN | ES</span><br>
      <button class="small ${L === 'en' ? '' : 'secondary'}" id="viewEn">${tt('showInEnglish')}</button>
      <button class="small ${L === 'es' ? '' : 'secondary'}" id="viewEs">${tt('showInSpanish')}</button></div></div>
      <h3 style="margin:8px 0 2px">${esc(title)}</h3>
      <span class="muted">${esc(wo.siteName)}</span> <span class="pill ${wo.status}">${statusLbl}</span>
      ${pendingNote}
    </div>
    <div class="tabs">${tabBtn('details', tt('details'))}${tabBtn('time', tt('time'))}${tabBtn('receipts', tt('receipts'))}${tabBtn('photos', tt('photos'))}</div>
    <div class="card">${bodyHtml}</div>`;
  $('#woBack').onclick = () => { flushAllDrafts(); woView = null; renderEmployee(); };
  $('#viewEn').onclick = () => { woView.viewLang = 'en'; drawEmpWo(); }; // temporary, per-view only
  $('#viewEs').onclick = () => { woView.viewLang = 'es'; drawEmpWo(); };
  empRoot().querySelectorAll('[data-wotab]').forEach((b) => { b.onclick = () => { flushAllDrafts(); woView.tab = b.dataset.wotab; drawEmpWo(); }; });
  const jobIn = async () => {
    const gps = await gpsBestEffort();
    try { await api(`/api/me/work-orders/${wo.id}/job-in`, { method: 'POST', body: gps }); toast(tt('jobClockInOk')); me = await api('/api/me'); refreshEmpWo(); }
    catch (e) { toast(e.message, 6000); }
  };
  const jobOut = async () => {
    const gps = await gpsBestEffort();
    try { await api(`/api/me/work-orders/${wo.id}/job-out`, { method: 'POST', body: gps }); toast(tt('jobClockOutOk')); me = await api('/api/me'); refreshEmpWo(); }
    catch (e) { toast(e.message, 6000); }
  };
  const ji = $('#woJobIn'); if (ji) ji.onclick = jobIn;
  const jo = $('#woJobOut'); if (jo) jo.onclick = jobOut;
  const st = $('#woStart'); if (st) st.onclick = async () => {
    try { await api(`/api/me/work-orders/${wo.id}/start`, { method: 'POST', body: {} }); toast(tt('started')); refreshEmpWo(); }
    catch (e) { toast(e.message, 6000); }
  };
  const cb = $('#woCompleteBtn');
  if (cb) cb.onclick = () => { $('#compForm').hidden = false; cb.hidden = true; };
  const cc = $('#compCancel'); if (cc) cc.onclick = () => { $('#compForm').hidden = true; cb.hidden = false; };
  const cn = $('#compNote');
  if (cn) cn.oninput = () => queueDraft(wo.id, 'completion', { note: cn.value });
  const cpb = $('#compPhotoBtn');
  if (cpb) cpb.onclick = () => {
    const input = document.createElement('input');
    input.type = 'file'; input.accept = 'image/*'; input.multiple = true;
    input.onchange = async () => { for (const f of input.files) { if (woView.completionPhotos.length < 10) woView.completionPhotos.push(await fileToDataUrl(f)); } $('#compPhotoName').textContent = woView.completionPhotos.length ? `✓ ${woView.completionPhotos.length}` : ''; };
    input.click();
  };
  const cf = $('#compConfirm');
  if (cf) cf.onclick = async () => {
    const note = $('#compNote').value.trim();
    if (!note) { $('#compErr').textContent = tt('noteRequired'); return; }
    try {
      await api(`/api/me/work-orders/${wo.id}/complete`, { method: 'POST', body: { note, photos: woView.completionPhotos.length ? woView.completionPhotos : undefined, lang: uiLang } });
      delete draftPending[draftKey(wo.id, 'completion')];
      toast(tt('woCompleted'));
      woView = null;
      me = await api('/api/me'); renderEmployee();
    } catch (e) { $('#compErr').textContent = e.message; }
  };
  const rpb = $('#rcPhotoBtn');
  if (rpb) rpb.onclick = () => {
    const input = document.createElement('input');
    input.type = 'file'; input.accept = 'image/*'; input.capture = 'environment';
    input.onchange = async () => { if (input.files[0]) { woView.receiptPhoto = await fileToDataUrl(input.files[0]); $('#rcPhotoName').textContent = '✓'; } };
    input.click();
  };
  const queueRcDraft = () => queueDraft(wo.id, 'receipt', { amount: $('#rcAmount').value, vendor: $('#rcVendor').value, note: $('#rcNote').value });
  if ($('#rcAmount')) { $('#rcAmount').oninput = queueRcDraft; $('#rcVendor').oninput = queueRcDraft; $('#rcNote').oninput = queueRcDraft; }
  const ra = $('#rcAdd');
  if (ra) ra.onclick = async () => {
    const errEl = $('#rcErr');
    const amount = Number($('#rcAmount').value);
    if (!amount || amount <= 0) { errEl.textContent = tt('amountRequired'); return; }
    if (!woView.receiptPhoto) { errEl.textContent = tt('receiptPhotoRequired'); return; }
    try {
      await api(`/api/me/work-orders/${wo.id}/receipts`, { method: 'POST', body: { amount, vendor: $('#rcVendor').value, note: $('#rcNote').value, photo: woView.receiptPhoto, lang: uiLang } });
      delete draftPending[draftKey(wo.id, 'receipt')];
      woView.receiptPhoto = null;
      toast(tt('receiptAdded'));
      refreshEmpWo('receipts');
    } catch (e) { errEl.textContent = e.message; }
  };
  empRoot().querySelectorAll('[data-delrcpt]').forEach((b) => { b.onclick = async () => {
    try { await api(`/api/me/work-orders/${wo.id}/receipts/${b.dataset.delrcpt}`, { method: 'DELETE' }); refreshEmpWo('receipts'); }
    catch (e) { toast(e.message, 6000); }
  }; });
  const pab = $('#phAddBtn');
  if (pab) pab.onclick = () => {
    const input = document.createElement('input');
    input.type = 'file'; input.accept = 'image/*'; input.multiple = true;
    input.onchange = async () => {
      for (const f of input.files) { if (woView.pendingPhotos.length < 10) woView.pendingPhotos.push(await fileToDataUrl(f)); }
      $('#phCount').textContent = woView.pendingPhotos.length ? `✓ ${woView.pendingPhotos.length}` : '';
      $('#phThumbs').innerHTML = woView.pendingPhotos.map((p) => `<img class="thumb" src="${p}">`).join('');
    };
    input.click();
  };
  const psb = $('#phSubmit');
  if (psb) psb.onclick = async () => {
    if (!woView.pendingPhotos.length) { $('#phErr').textContent = tt('photoRequired'); return; }
    try {
      await api(`/api/me/work-orders/${wo.id}/photos`, { method: 'POST', body: { photos: woView.pendingPhotos, caption: $('#phCaption').value } });
      woView.pendingPhotos = [];
      refreshEmpWo('photos');
    } catch (e) { $('#phErr').textContent = e.message; }
  };
  empRoot().querySelectorAll('[data-delphoto]').forEach((b) => { b.onclick = async () => {
    try { await api(`/api/me/work-orders/${wo.id}/photos/${b.dataset.delphoto}`, { method: 'DELETE' }); refreshEmpWo('photos'); }
    catch (e) { toast(e.message, 6000); }
  }; });
}

// ---------------- manager ----------------
let mgrTab = 'board';
let createRefPhotos = []; // staged client reference photos for the create-WO form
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
  $('#backBtn').onclick = () => { location.href = '/'; }; // back to the employee app (the manager entrance is /manager only)
  $('#mgrGo').onclick = async () => {
    try {
      await api(s.setupNeeded ? '/api/manager/setup' : '/api/manager/login', { method: 'POST', body: { password: $('#mgrPw').value } });
      renderManager();
    } catch (e) { $('#mgrErr').textContent = e.message; }
  };
}
let mgrUnreviewed = 0; // unreviewed field-report count, shown on the Reports tab label
function reportsTabLabel() { return mgrUnreviewed > 0 ? `Reports (${mgrUnreviewed})` : 'Reports'; }
function tabs() {
  const labels = { board: 'On Site / Punches', workorders: 'Work Orders', reports: reportsTabLabel(), customers: 'Customers', team: 'Team', hoursgc: 'GC Hours', hoursjanitor: 'Janitor Hours', schedulegc: 'GC Schedule', schedulejanitor: 'Janitor Schedule', fieldgc: 'Work as GC', fieldjanitor: 'Work as Janitor', setup: 'Setup' };
  return `<div class="tabs">${['board', 'workorders', 'reports', 'customers', 'team', 'hoursgc', 'hoursjanitor', 'schedulegc', 'schedulejanitor', 'fieldgc', 'fieldjanitor', 'setup'].map((t) => `<button data-tab="${t}" class="${mgrTab === t ? 'on' : ''}">${labels[t]}</button>`).join('')}</div>`;
}
// Display label for a site that belongs to a customer: "Customer — Site".
const siteLabel = (s) => (s && s.customerName ? `${s.customerName} — ${s.name}` : (s ? s.name : ''));
// Badge for a site whose map location was never set (the auto-created
// site of a single-site customer): coordinates are null until the
// manager sets them, and punches there are refused until then.
const locBadge = (s) => (s && (s.lat == null || s.lng == null)) ? ' <span class="pill">Location not set</span>' : '';
const custPrefix = (customerName) => (customerName ? esc(customerName) + ' — ' : '');
async function renderManager() {
  $('#whoami').textContent = 'Manager';
  if (mgrTab !== 'fieldgc' && mgrTab !== 'fieldjanitor') fieldMode = null; // leaving the field tabs ends field rendering (the session itself can be reused on return)
  app.innerHTML = tabs() + '<div id="mgrBody"><p class="muted">Loading…</p></div>';
  app.querySelectorAll('[data-tab]').forEach((b) => { b.onclick = () => { mgrTab = b.dataset.tab; renderManager(); }; });
  ({ board: drawBoard, workorders: drawWorkOrders, reports: drawReports, customers: drawCustomers, team: drawTeam, hoursgc: () => drawPayPeriod('gc'), hoursjanitor: () => drawPayPeriod('janitorial'), schedulegc: () => drawSchedule('gc'), schedulejanitor: () => drawSchedule('janitorial'), fieldgc: () => enterFieldTab('gc'), fieldjanitor: () => enterFieldTab('janitor'), setup: drawSetup })[mgrTab]();
  // Keep the Reports tab label's unreviewed count fresh in the background.
  api('/api/manager/reports').then((r) => {
    if (r.unreviewedCount !== mgrUnreviewed) {
      mgrUnreviewed = r.unreviewedCount;
      const btn = app.querySelector('[data-tab="reports"]');
      if (btn) btn.textContent = reportsTabLabel();
    }
  }).catch(() => {});
}
// ----- field work (manager works as an employee, under the real rules) -----
// Field work ALWAYS runs under Rafael's own name — there is no way
// to pick another employee's record. His field profile is created
// automatically (GC team) the first time he opens a field tab.
// The warning shown when HIS OWN record sits on the Janitorial
// team: the server's team rule still applies to the record, so work
// orders stay blocked for it even in GC mode.
function fieldProfileWarning(emp) {
  return emp && emp.team === 'janitorial'
    ? `<p class="err">Heads up: ${esc(emp.name)} is on the Janitorial team — work orders will stay blocked for this record (even in GC mode) until you change its team in the Team tab.</p>` : '';
}
// The Setup → Field work profile card: his name, and nothing else.
// If the field pointer somehow sits on someone else's record (from
// the brief window a picker existed), show the notice + the one
// button that switches field work back to his own profile.
function fieldProfileCardHtml(fprof) {
  const emp = fprof.fieldEmployee;
  const nameForm = `
    <label>Your field name</label>
    <div class="row"><input id="fpName" value="${esc(emp && fprof.ownProfile ? emp.name : (fprof.fieldName || 'Rafael'))}"><button id="fpSave">Save</button></div>
    <span class="err" id="fpErr"></span>`;
  if (emp && !fprof.ownProfile) {
    return `
      <p class="err">Field work is currently set to <strong>${esc(emp.name)}</strong>'s record. Field work should only ever run under your own name.</p>
      <button id="fpSwitch">Switch to my own profile</button>
      ${nameForm}
      <p class="muted">Switching creates your own field profile (GC team) under your field name and leaves ${esc(emp.name)}'s record untouched, as a normal employee.</p>`;
  }
  return `
    <p class="muted">${emp
      ? `Field work runs under your own name: <strong>${esc(emp.name)}</strong> <span class="pill">${emp.team === 'janitorial' ? 'Janitorial team' : 'GC team'}</span>. Your field punches, reports, job time and hours land on this record, under the normal rules (photo, GPS fence, tag tap) — not as manager overrides.`
      : 'Field work runs under your own name. Your field profile (GC team) is created automatically the first time you open Work as GC or Work as Janitor.'}</p>
    ${fieldProfileWarning(emp)}
    ${nameForm}`;
}
function bindFieldProfileForm(fprof, onSaved) {
  const save = async (extra) => {
    try { await api('/api/manager/field-profile', { method: 'POST', body: { name: $('#fpName').value, ...extra } }); toast('Field profile saved ✓'); onSaved(); }
    catch (e) { $('#fpErr').textContent = e.message; }
  };
  $('#fpSave').onclick = () => save({});
  const sw = $('#fpSwitch');
  if (sw) sw.onclick = () => save({ switchToOwn: true });
}
// Enter a field-work tab: mint (or reuse) a field session for the
// chosen mode, then render the REAL employee UI inside the manager
// body. The first tap goes straight in — the server auto-creates
// his own field profile if there isn't one yet.
async function enterFieldTab(mode) {
  const body = $('#mgrBody');
  body.innerHTML = '<p class="muted">Loading…</p>';
  let prof;
  try { prof = await api('/api/manager/field-profile'); } catch (e) { body.innerHTML = `<p class="err">${esc(e.message)}</p>`; return; }
  // Reuse a live field session for the same profile + mode if one is
  // already minted (e.g. flipping between manager tabs and back).
  // Only possible when his own profile already exists.
  let reuse = false;
  if (prof.fieldEmployee && prof.ownProfile) {
    try {
      const s = await api('/api/employee/session');
      reuse = !!(s.authed && s.employee && s.employee.id === prof.fieldEmployee.id && s.employee.fieldMode === mode);
    } catch {}
  }
  if (!reuse) {
    try { await api('/api/manager/field-session', { method: 'POST', body: { mode } }); }
    catch (e) { body.innerHTML = `<p class="err">${esc(e.message)}</p>`; return; }
    // The mint may have just auto-created his profile — refresh so
    // the team warning below reflects the real record.
    try { prof = await api('/api/manager/field-profile'); } catch {}
  }
  if (prof.fieldEmployee && prof.fieldEmployee.team === 'janitorial') toast(`Heads up: ${prof.fieldEmployee.name} is on the Janitorial team — work orders stay blocked for this record (even in GC mode) until you change its team in the Team tab.`, 7000);
  fieldMode = mode;
  sessionMode = true;
  empTab = 'clockin';
  woView = null;
  renderEmployee();
}

function enlarge(url) {
  const d = document.createElement('div'); d.id = 'lightbox';
  d.innerHTML = `<img src="${url}">`; d.onclick = () => d.remove();
  document.body.appendChild(d);
}
window.enlarge = enlarge;

// ----- punch corrections (shared by the Board and the Pay Period view) -----
const PUNCH_TYPES_ALL = ['in', 'out', 'lunch_start', 'lunch_end', 'break_start', 'break_end'];
const PUNCH_TYPE_LABEL = { in: 'Clock in', out: 'Clock out', lunch_start: 'Lunch start', lunch_end: 'Lunch end', break_start: 'Break start', break_end: 'Break end' };
// Badges that mark a punch as fixed by the manager rather than raw.
function correctionPills(p) {
  return `${p.managerEntry ? '<br><span class="pill">MANAGER OVERRIDE — no photo</span>' : ''}${p.editedByManager ? '<br><span class="pill">Manager correction</span>' : ''}`;
}
// Manager-facing punch location: the phone's recorded GPS coordinates
// plus the distance from the site centre — " · 37.8901, -122.1491 ·
// 120 ft from site". Empty for punches with no recorded location
// (manager-entered punches, records from before GPS was stored).
const punchLocText = (p) => `${p.lat != null && p.lng != null ? ` · ${p.lat.toFixed(4)}, ${p.lng.toFixed(4)}` : ''}${p.distanceFt != null ? ` · ${p.distanceFt} ft from site` : ''}`;
const toLocalInput = (ts) => new Date(ts - new Date(ts).getTimezoneOffset() * 60000).toISOString().slice(0, 16);
// Full punch editor (employee, site, type, date & time, note + delete),
// rendered into `box`. Calls onDone() after a successful save/delete.
function openPunchEditor(box, p, emps, sts, onDone) {
  box.innerHTML = `<div class="card">
    <label>Employee</label><select class="epEmp">${emps.map((e) => `<option value="${e.id}" ${e.id === p.employeeId ? 'selected' : ''}>${esc(e.name)}</option>`).join('')}</select>
    <label>Site</label><select class="epSite">${sts.map((s) => `<option value="${s.id}" ${s.id === p.siteId ? 'selected' : ''}>${esc(s.name)}</option>`).join('')}</select>
    <label>Type</label><select class="epType">${PUNCH_TYPES_ALL.map((t) => `<option value="${t}" ${t === p.type ? 'selected' : ''}>${PUNCH_TYPE_LABEL[t]}</option>`).join('')}</select>
    <label>Date & time</label><input class="epWhen" type="datetime-local" value="${toLocalInput(p.ts)}">
    <label>Note</label><input class="epNote" value="${esc(p.note || '')}">
    <div class="row"><button class="epSave">Save correction</button><button class="danger epDel">Delete punch</button><button class="secondary epCancel">Cancel</button></div></div>`;
  box.querySelector('.epCancel').onclick = () => { box.innerHTML = ''; };
  box.querySelector('.epSave').onclick = async () => {
    const when = box.querySelector('.epWhen').value;
    if (!when) { toast('Pick the date & time.'); return; }
    try {
      await api('/api/manager/punches/' + p.id, { method: 'PUT', body: { employeeId: Number(box.querySelector('.epEmp').value), siteId: Number(box.querySelector('.epSite').value), type: box.querySelector('.epType').value, ts: new Date(when).getTime(), note: box.querySelector('.epNote').value } });
      toast('Corrected ✓'); onDone();
    } catch (e) { toast(e.message, 6000); }
  };
  box.querySelector('.epDel').onclick = async () => {
    if (!confirm('Delete this punch and its photo?')) return;
    try { await api('/api/manager/punches/' + p.id, { method: 'DELETE' }); toast('Punch deleted ✓'); onDone(); }
    catch (e) { toast(e.message, 6000); }
  };
}

async function drawBoard() {
  const body = $('#mgrBody');
  const [board, emps, sts, alr, mon] = await Promise.all([api('/api/manager/board'), api('/api/manager/employees'), api('/api/manager/sites'), api('/api/manager/attempts'), api('/api/manager/monitor')]);
  const empOpts = emps.employees.map((e) => `<option value="${e.id}">${esc(e.name)}</option>`).join('');
  const siteOpts = sts.sites.map((s) => `<option value="${s.id}">${esc(s.name)}</option>`).join('');
  body.innerHTML = `
    <div class="card"><h3>On site now</h3>
      ${board.onSite.length ? board.onSite.map((o) => `<div class="row">
        ${o.clockInPhotoUrl ? `<img class="thumb" src="${o.clockInPhotoUrl}" onclick="enlarge('${o.clockInPhotoUrl}')">` : '<span class="thumb"></span>'}
        <div><strong>${esc(o.employee.name)}</strong> — ${STATUS_LABEL_EN[o.status]} since ${fmtTime(o.since)}${onSiteDurations(o)}<br><span class="muted">${esc((sts.sites.find((s) => s.id === o.siteId) || {}).name || '')}</span></div>
        <div class="fix"><button class="small" data-clockout="${o.employee.id}">Close shift</button></div></div>
        <div id="close-${o.employee.id}"></div>`).join('') : '<p class="muted">Nobody is on the clock right now.</p>'}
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
    <div class="card"><h3>Muse monitoring</h3>
      <p>Muse checks this app on a schedule and messages you about new reports, unfinished work orders, and unreviewed reports.</p>
      <p>Your monitor key:<br><strong>${esc(mon.monitorKey)}</strong></p>
      <p class="muted">Give this key to Muse to turn on monitoring. It only allows reading a summary (counts and lists) — it cannot change anything. Keep it private.</p>
    </div>
    <div class="card"><h3>Manager entrance</h3>
      <p>Bookmark this address — it is the only way into the Manager view:<br><strong>${esc(CONFIG.publicBaseUrl || location.origin)}/manager</strong></p>
      <p class="muted">The employee app (personal links, tag links, the home page) no longer shows a Manager option, so keep this address for yourself.</p>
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
        <span class="muted">${fmtDT(p.ts)} · ${esc(p.siteName)}${punchLocText(p)}${p.distanceFt != null ? (p.withinFence ? ' (inside)' : ' (OUTSIDE)') : ''}</span>
        ${correctionPills(p)}${p.note ? `<br><span class="muted">${esc(p.note)}</span>` : ''}</div>
        <div class="fix"><button class="small secondary" data-editpunch="${p.id}">Edit</button></div></div>
        <div id="edit-${p.id}"></div>`).join('') || '<p class="muted">No punches yet.</p>'}
    </div>`;
  $('#testAlert').onclick = async () => {
    const msg = $('#testAlertMsg');
    msg.textContent = 'Sending…'; msg.className = '';
    try { await api('/api/manager/test-alert', { method: 'POST' }); msg.textContent = '✓ Test alert sent — check your phone.'; }
    catch (e) { msg.textContent = '✗ ' + e.message; msg.className = 'err'; }
  };
  body.querySelectorAll('[data-clockout]').forEach((b) => { b.onclick = () => {
    const box = document.getElementById('close-' + b.dataset.clockout);
    if (!box) return;
    box.innerHTML = `<div class="card"><h4>Close this shift <span class="pill">MANAGER CORRECTION — no photo</span></h4>
      <label>Clock-out date & time</label><input class="coWhen" type="datetime-local" value="${toLocalInput(Date.now())}">
      <div class="row"><button class="coGo">Close shift</button><button class="secondary coCancel">Cancel</button></div></div>`;
    box.querySelector('.coCancel').onclick = () => { box.innerHTML = ''; };
    box.querySelector('.coGo').onclick = async () => {
      const when = box.querySelector('.coWhen').value;
      if (!when) { toast('Pick the clock-out date & time.'); return; }
      try { await api('/api/manager/clock-out', { method: 'POST', body: { employeeId: Number(b.dataset.clockout), ts: new Date(when).getTime() } }); toast('Shift closed ✓'); drawBoard(); }
      catch (e) { toast(e.message, 6000); }
    };
  }; });
  $('#mpAdd').onclick = async () => {
    const when = $('#mpWhen').value; if (!when) { toast('Pick the date & time.'); return; }
    try { await api('/api/manager/punches', { method: 'POST', body: { employeeId: Number($('#mpEmp').value), siteId: Number($('#mpSite').value), type: $('#mpType').value, ts: new Date(when).getTime(), note: $('#mpNote').value } }); toast('Punch added ✓'); drawBoard(); }
    catch (e) { toast(e.message, 6000); }
  };
  body.querySelectorAll('[data-editpunch]').forEach((b) => { b.onclick = () => {
    const p = board.recent.find((x) => x.id === Number(b.dataset.editpunch));
    openPunchEditor($('#edit-' + p.id), p, emps.employees, sts.sites, drawBoard);
  }; });
  if (board.onSite.length) startBoardTicker();
}

async function drawWorkOrders() {
  const body = $('#mgrBody');
  const [emps, sts, wos] = await Promise.all([api('/api/manager/employees'), api('/api/manager/sites'), api('/api/manager/work-orders')]);
  const siteOpts = sts.sites.map((s) => `<option value="${s.id}">${esc(siteLabel(s))}</option>`).join('');
  body.innerHTML = `
    <div class="card"><h3>Work Orders</h3>
      ${wos.workOrders.length ? wos.workOrders.map((w) => `<div class="row" style="border-bottom:1px solid var(--line);padding:6px 0">
        <div><strong>${esc(w.title)}</strong> <span class="pill ${w.status}">${w.status.replace('_', ' ')}</span>${w.status === 'completed' && w.closedByManager ? ' <span class="pill">Closed by manager</span>' : ''}<br>
        <span class="muted">${custPrefix(w.customerName)}${esc(w.siteName)} · ${esc(w.assigneeName)}${w.dueDate ? ` · due ${w.dueDate}` : ''}${w.overdue ? ` · <span class="overdue">OVERDUE</span>` : ''} · ${w.totalHours} h · $${w.materialsSubtotal.toFixed(2)} materials</span></div>
        <div class="fix"><button class="small" data-openmwo="${w.id}">Open</button></div></div>`).join('') : '<p class="muted">No work orders yet.</p>'}
      <h4>New work order</h4>
      <div class="tabs" id="woCreateTabs"><button data-wctab="details" class="on">Details</button><button data-wctab="assign">Assign to</button><button data-wctab="photos">Reference photos</button></div>
      <div id="woTab-details">
        <label>Title</label><input id="woTitle">
        <label>Description</label><textarea id="woDesc" rows="2"></textarea>
        <label>Site</label><select id="woSite">${siteOpts}</select>
        <div class="row"><div><label>Due date (optional)</label><input id="woDue" type="date"></div>
        <div><label>Priority</label><select id="woPrio"><option value="low">Low</option><option value="normal" selected>Normal</option><option value="high">High</option><option value="urgent">Urgent</option></select></div></div>
      </div>
      <div id="woTab-assign" hidden>
        <p class="muted">Pick everyone who should work this order — it shows up on each of their phones. At least one person is required.</p>
        <div id="woEmps">${emps.employees.filter((e) => e.active && e.team !== 'janitorial').map((e) => `<label class="row" style="font-weight:400;color:var(--ink)"><input type="checkbox" class="woEmpChk" value="${e.id}" style="width:auto"> ${esc(e.name)}</label>`).join('')}</div>
        <p class="muted">GC team only — Janitorial team members never see work orders, so they aren't listed here.</p>
        <p><strong id="woAssignSummary">0 people assigned</strong></p>
      </div>
      <div id="woTab-photos" hidden>
        <p class="muted">Reference photos from the client — the crew sees these on the work order, so they know what to look for.</p>
        <div class="row"><button class="secondary" id="woRefBtn" type="button">Add photos</button><span id="woRefName" class="muted"></span></div>
        <div id="woRefThumbs"></div>
      </div>
      <button id="woCreate">Create work order</button> <span class="err" id="woErr"></span>
    </div>`;
  // Create-work-order sections: Details | Assign to | Reference photos.
  createRefPhotos = [];
  body.querySelectorAll('[data-wctab]').forEach((b) => { b.onclick = () => {
    body.querySelectorAll('[data-wctab]').forEach((x) => x.classList.toggle('on', x === b));
    ['details', 'assign', 'photos'].forEach((k) => { $('#woTab-' + k).hidden = k !== b.dataset.wctab; });
  }; });
  const updAssignSummary = () => {
    const n = body.querySelectorAll('.woEmpChk:checked').length;
    $('#woAssignSummary').textContent = `${n} ${n === 1 ? 'person' : 'people'} assigned`;
  };
  body.querySelectorAll('.woEmpChk').forEach((c) => { c.onchange = updAssignSummary; });
  updAssignSummary();
  $('#woRefBtn').onclick = () => {
    const input = document.createElement('input');
    input.type = 'file'; input.accept = 'image/*'; input.multiple = true;
    input.onchange = async () => {
      for (const f of input.files) { if (createRefPhotos.length < 10) createRefPhotos.push(await fileToDataUrl(f)); }
      $('#woRefName').textContent = createRefPhotos.length ? `✓ ${createRefPhotos.length}` : '';
      $('#woRefThumbs').innerHTML = createRefPhotos.map((p) => `<img class="thumb" src="${p}">`).join('');
    };
    input.click();
  };
  $('#woCreate').onclick = async () => {
    try {
      const empIds = [...body.querySelectorAll('.woEmpChk:checked')].map((c) => Number(c.value));
      if (!empIds.length) { $('#woErr').textContent = 'Assign at least one employee — open the Assign to tab.'; return; }
      await api('/api/manager/work-orders', { method: 'POST', body: { title: $('#woTitle').value, description: $('#woDesc').value, siteId: Number($('#woSite').value), assignedEmployeeIds: empIds, dueDate: $('#woDue').value || undefined, priority: $('#woPrio').value, refPhotos: createRefPhotos.length ? createRefPhotos : undefined } });
      createRefPhotos = [];
      toast('Work order created ✓'); drawWorkOrders();
    } catch (e) { $('#woErr').textContent = e.message; }
  };
  body.querySelectorAll('[data-openmwo]').forEach((b) => { b.onclick = () => renderMgrWo(Number(b.dataset.openmwo)); });
}

async function drawReports() {
  const body = $('#mgrBody');
  const [reps, sts] = await Promise.all([api('/api/manager/reports'), api('/api/manager/sites')]);
  mgrUnreviewed = reps.unreviewedCount || 0;
  const rbtn = app.querySelector('[data-tab="reports"]');
  if (rbtn) rbtn.textContent = reportsTabLabel();
  body.innerHTML = `
    <div class="card"><h3>Field reports ${reps.unreviewedCount ? `<span class="pill" style="background:#fdeec9;color:#8a6100">${reps.unreviewedCount} unreviewed</span>` : ''}</h3>
      ${reps.reports.length ? reps.reports.map((r) => `<div style="border-bottom:1px solid var(--line);padding:7px 0">
        <strong>${esc(r.lang === 'es' && r.titleEn ? r.titleEn : r.title)}</strong> <span class="pill ${r.status}">${r.status}</span>${r.editedAt ? ' <span class="pill">Edited by manager</span>' : ''}<br>
        <span class="muted">${esc(r.employeeName)} · ${custPrefix(r.customerName)}${esc(r.siteName)} · ${fmtDT(r.createdAt)}${r.translationPending ? ' · translation pending' : ''}${r.editedAt ? ` · corrected ${fmtDT(r.editedAt)}` : ''}</span>
        <div data-report-body="${r.id}">${esc(r.lang === 'es' && r.bodyEn ? r.bodyEn : r.body || '')}</div>
        ${r.lang === 'es' ? `<button class="small secondary" data-origreport="${r.id}">View original (Spanish)</button>` : ''}
        ${r.photoUrls && r.photoUrls.length ? `<div>${r.photoUrls.map((u) => `<img class="thumb" src="${u}" onclick="enlarge('${u}')">`).join('')}</div>` : ''}
        <div class="row"><button class="small secondary" data-editreport="${r.id}">Edit</button> <button class="small danger" data-delreport="${r.id}">Delete</button>${r.status === 'submitted' ? ` <button class="small" data-reviewreport="${r.id}">Mark reviewed</button>` : ''}</div>
        <div id="repedit-${r.id}"></div>
      </div>`).join('') : '<p class="muted">No field reports yet.</p>'}
    </div>`;
  body.querySelectorAll('[data-reviewreport]').forEach((b) => { b.onclick = async () => {
    try { await api(`/api/manager/reports/${b.dataset.reviewreport}/review`, { method: 'POST' }); toast('Report reviewed ✓'); drawReports(); }
    catch (e) { toast(e.message, 6000); }
  }; });
  body.querySelectorAll('[data-editreport]').forEach((b) => { b.onclick = () => {
    const r = reps.reports.find((x) => x.id === Number(b.dataset.editreport));
    const box = $('#repedit-' + r.id);
    box.innerHTML = `<div class="card"><label>Title</label><input id="reTitle" value="${esc(r.lang === 'es' && r.titleEn ? r.titleEn : r.title)}">
      <label>Details</label><textarea id="reBody" rows="3">${esc(r.lang === 'es' && r.bodyEn ? r.bodyEn : (r.body || ''))}</textarea>
      <label>Site</label><select id="reSite">${sts.sites.map((s) => `<option value="${s.id}" ${s.id === r.siteId ? 'selected' : ''}>${esc(custPrefix(s.customerName))}${esc(s.name)}</option>`).join('')}</select>
      <button id="reSave">Save correction</button> <span class="err" id="reErr"></span></div>`;
    $('#reSave').onclick = async () => {
      try { await api('/api/manager/reports/' + r.id, { method: 'PUT', body: { title: $('#reTitle').value, body: $('#reBody').value, siteId: Number($('#reSite').value) } }); toast('Report corrected ✓'); drawReports(); }
      catch (e) { $('#reErr').textContent = e.message; }
    };
  }; });
  body.querySelectorAll('[data-delreport]').forEach((b) => { b.onclick = async () => {
    if (!confirm('Delete this report? (It stays recoverable in History.)')) return;
    try { await api('/api/manager/reports/' + b.dataset.delreport, { method: 'DELETE' }); toast('Report deleted ✓'); drawReports(); }
    catch (e) { toast(e.message, 6000); }
  }; });
  body.querySelectorAll('[data-origreport]').forEach((b) => { b.onclick = () => {
    const r = reps.reports.find((x) => x.id === Number(b.dataset.origreport));
    const box = body.querySelector(`[data-report-body="${r.id}"]`);
    const showingOriginal = b.dataset.showing === 'orig';
    box.textContent = showingOriginal ? (r.bodyEn || r.body || '') : (r.body || '');
    b.textContent = showingOriginal ? 'View original (Spanish)' : 'View translation (English)';
    b.dataset.showing = showingOriginal ? '' : 'orig';
  }; });
}

// ---------------- manager: customers ----------------
// A customer owns sites (sites may also be unassigned). Customer and
// site detail views live inside this tab; opening a work order reuses
// the existing manager WO detail, and report rows jump to the Reports
// tab (the existing reports view).
let custView = null; // null = customer list | {customerId} | {siteId}
async function drawCustomers() {
  const body = $('#mgrBody');
  if (custView && custView.siteId) return drawCustSite(custView.siteId);
  if (custView && custView.customerId) return drawCustomerDetail(custView.customerId);
  const [custs, sts] = await Promise.all([api('/api/manager/customers'), api('/api/manager/sites')]);
  const unassigned = sts.sites.filter((s) => !s.customerId);
  body.innerHTML = `
    <div class="card"><h3>Customers</h3>
      ${custs.customers.length ? custs.customers.map((c) => `<div class="row" style="border-bottom:1px solid var(--line);padding:6px 0">
        <div><strong>${esc(c.name)}</strong>${c.active ? '' : ' · <span class="err">inactive</span>'}<br>
        <span class="muted">${c.siteType === 'single' ? 'Single-site customer' : 'Multi-site customer'} · ${c.siteCount} site${c.siteCount === 1 ? '' : 's'} · ${c.openWorkOrders} open work order${c.openWorkOrders === 1 ? '' : 's'} · ${c.unreviewedReports} unreviewed report${c.unreviewedReports === 1 ? '' : 's'}</span></div>
        <div class="fix"><button class="small" data-opencust="${c.id}">Open</button></div></div>`).join('') : '<p class="muted">No customers yet. Add your first customer below, then add its sites in Job sites & NFC tags, right below.</p>'}
      ${unassigned.length ? `<div class="row" style="padding:8px 0">
        <div><strong>Unassigned sites</strong><br><span class="muted">${unassigned.length} site${unassigned.length === 1 ? '' : 's'} with no customer: ${unassigned.map((s) => esc(s.name)).join(', ')}</span></div>
        <div class="fix"><button class="small secondary" id="openUnassigned">View</button></div></div>` : ''}
      <div id="unassignedBox"></div>
      <h4>Add a customer</h4>
      <label>Customer name</label><input id="cuName">
      <label>Contact name</label><input id="cuContact">
      <div class="row"><div><label>Phone</label><input id="cuPhone"></div><div><label>Email</label><input id="cuEmail"></div></div>
      <label>Office address</label><input id="cuOffice">
      <label>AP email (accounts payable, for invoicing)</label><input id="cuApEmail">
      <label>Customer type</label>
      <div class="row"><label style="font-weight:400;color:var(--ink)"><input type="radio" name="cuType" value="multi" checked style="width:auto"> Multi-site customer</label>
      <label style="font-weight:400;color:var(--ink)"><input type="radio" name="cuType" value="single" style="width:auto"> Single-site customer</label></div>
      <p class="muted">A single-site customer's one site is created automatically from the customer name and office address — set its map location on the site afterwards.</p>
      <label>Notes</label><textarea id="cuNotes" rows="2"></textarea>
      <button id="cuAdd">Add customer</button> <span class="err" id="cuErr"></span>
    </div>
    ${jobSitesCardHtml(sts, custs)}`;
  bindJobSitesCard(body, sts, custs, () => drawCustomers());
  body.querySelectorAll('[data-opencust]').forEach((b) => { b.onclick = () => { custView = { customerId: Number(b.dataset.opencust) }; drawCustomers(); }; });
  const unBtn = $('#openUnassigned');
  if (unBtn) unBtn.onclick = () => {
    $('#unassignedBox').innerHTML = unassigned.map((s) => `<div class="row" style="border-bottom:1px solid var(--line);padding:6px 0">
      <div><strong>${esc(s.name)}</strong><br><span class="muted">${esc(s.address)}</span></div>
      <div class="fix"><button class="small" data-opensite="${s.id}">Open</button></div></div>`).join('');
    $('#unassignedBox').querySelectorAll('[data-opensite]').forEach((b) => { b.onclick = () => { custView = { siteId: Number(b.dataset.opensite) }; drawCustomers(); }; });
  };
  $('#cuAdd').onclick = async () => {
    try {
      await api('/api/manager/customers', { method: 'POST', body: { name: $('#cuName').value, contactName: $('#cuContact').value, phone: $('#cuPhone').value, email: $('#cuEmail').value, officeAddress: $('#cuOffice').value, apEmail: $('#cuApEmail').value, siteType: body.querySelector('input[name="cuType"]:checked').value, notes: $('#cuNotes').value } });
      toast('Customer added ✓'); drawCustomers();
    } catch (e) { $('#cuErr').textContent = e.message; }
  };
}

async function drawCustomerDetail(id) {
  const body = $('#mgrBody');
  const d = await api('/api/manager/customers/' + id + '/detail');
  const c = d.customer;
  body.innerHTML = `
    <div class="row"><div class="fix"><button class="secondary small" id="custBack">← Customers</button></div>
    <div><h3 style="margin:4px 0">${esc(c.name)} <span class="pill">${c.siteType === 'single' ? 'Single-site customer' : 'Multi-site customer'}</span></h3>
    <span class="muted">${c.contactName ? esc(c.contactName) + ' · ' : ''}${c.phone ? esc(c.phone) + ' · ' : ''}${c.email ? esc(c.email) : ''}${c.active ? '' : ' · <span class="err">inactive</span>'}</span>
    ${c.officeAddress ? `<br><span class="muted">Office: ${esc(c.officeAddress)}</span>` : ''}
    ${c.apEmail ? `<br><span class="muted">AP email: ${esc(c.apEmail)}</span>` : ''}</div></div>
    ${c.notes ? `<div class="card"><p style="margin:0">${esc(c.notes)}</p></div>` : ''}
    <div class="card"><h3>Sites (${d.sites.length})</h3>
      ${d.siteDetails.length ? d.siteDetails.map((sd) => `<div class="row" style="border-bottom:1px solid var(--line);padding:6px 0">
        <div><strong>${esc(sd.site.name)}</strong>${locBadge(sd.site)}<br><span class="muted">${esc(sd.site.address)} · ${sd.workOrderCount} work orders · ${sd.reportCount} reports · ${sd.totalHours} h · $${sd.materialsSubtotal.toFixed(2)} materials</span></div>
        <div class="fix"><button class="small" data-opensite="${sd.site.id}">Open</button></div></div>`).join('') : '<p class="muted">No sites assigned to this customer yet.</p>'}
      ${c.siteType === 'single' && d.sites.some((s) => s.active) ? '<p class="muted">Single-site customer — this is their only site.</p>' : `
      <div class="row"><button class="secondary" id="custAddSite">Add a site for this customer</button></div>
      <div id="custSiteForm"></div>
      <p class="muted">The site is added right here, under this customer — or assign an existing site from its site page here.</p>`}
      <div id="custAdopt"></div>
    </div>
    <div class="card"><h3>History — all sites</h3>
      <p><strong>${d.totals.totalHours} job hours</strong> · <strong>$${d.totals.materialsSubtotal.toFixed(2)} materials</strong> · ${d.totals.workOrderCount} work orders · ${d.totals.reportCount} reports</p>
      <h4>Work orders</h4>
      ${d.workOrders.length ? d.workOrders.map((w) => `<div class="row" style="border-bottom:1px solid var(--line);padding:6px 0">
        <div><strong>${esc(w.title)}</strong> <span class="pill ${w.status}">${w.status.replace('_', ' ')}</span>${w.status === 'completed' && w.closedByManager ? ' <span class="pill">Closed by manager</span>' : ''}<br>
        <span class="muted">${esc(w.siteName)} · ${esc(w.assigneeName)}${w.dueDate ? ` · due ${w.dueDate}` : ''}${w.overdue ? ' · <span class="overdue">OVERDUE</span>' : ''} · ${w.totalHours} h</span></div>
        <div class="fix"><button class="small" data-openmwo="${w.id}">Open</button></div></div>`).join('') : '<p class="muted">No work orders for this customer yet.</p>'}
      <h4>Field reports</h4>
      ${d.reports.length ? d.reports.map((r) => `<div class="row" style="border-bottom:1px solid var(--line);padding:6px 0">
        <div><strong>${esc(r.lang === 'es' && r.titleEn ? r.titleEn : r.title)}</strong> <span class="pill ${r.status}">${r.status}</span>${r.editedAt ? ' <span class="pill">Edited by manager</span>' : ''}<br>
        <span class="muted">${esc(r.employeeName)} · ${esc(r.siteName)} · ${fmtDT(r.createdAt)}</span></div>
        <div class="fix"><button class="small secondary" data-openreport="${r.id}">View</button></div></div>`).join('') : '<p class="muted">No reports for this customer yet.</p>'}
    </div>
    <div class="card"><h3>Edit customer</h3>
      <label>Customer name</label><input id="ceName" value="${esc(c.name)}">
      <label>Contact name</label><input id="ceContact" value="${esc(c.contactName)}">
      <div class="row"><div><label>Phone</label><input id="cePhone" value="${esc(c.phone)}"></div><div><label>Email</label><input id="ceEmail" value="${esc(c.email)}"></div></div>
      <label>Office address</label><input id="ceOffice" value="${esc(c.officeAddress)}">
      <label>AP email (accounts payable, for invoicing)</label><input id="ceApEmail" value="${esc(c.apEmail)}">
      <label>Customer type</label>
      <div class="row"><label style="font-weight:400;color:var(--ink)"><input type="radio" name="ceType" value="multi" ${c.siteType !== 'single' ? 'checked' : ''} style="width:auto"> Multi-site customer</label>
      <label style="font-weight:400;color:var(--ink)"><input type="radio" name="ceType" value="single" ${c.siteType === 'single' ? 'checked' : ''} style="width:auto"> Single-site customer</label></div>
      <p class="muted">Switching a customer with no sites to Single-site gives it one site: an existing unassigned site with the same name is used if there is one, otherwise a site is created automatically from the name and office address above.</p>
      <label>Notes</label><textarea id="ceNotes" rows="2">${esc(c.notes)}</textarea>
      <label class="row"><input type="checkbox" id="ceActive" style="width:auto" ${c.active ? 'checked' : ''}> Active (inactive customers are hidden from pickers but keep their history)</label>
      <div class="row"><button id="ceSave">Save changes</button><button class="danger" id="ceDelete">Delete customer</button></div>
      <p class="err" id="ceErr"></p>
      <p class="muted">A customer can only be deleted once it has no sites — reassign its sites first. Deactivating is usually the better choice.</p>
    </div>`;
  $('#custBack').onclick = () => { custView = null; drawCustomers(); };
  body.querySelectorAll('[data-opensite]').forEach((b) => { b.onclick = () => { custView = { siteId: Number(b.dataset.opensite) }; drawCustomers(); }; });
  body.querySelectorAll('[data-openmwo]').forEach((b) => { b.onclick = () => renderMgrWo(Number(b.dataset.openmwo)); });
  body.querySelectorAll('[data-openreport]').forEach((b) => { b.onclick = () => { mgrTab = 'reports'; renderManager(); }; });
  const custAddSiteBtn = $('#custAddSite'); // absent for a single-site customer that already has its site
  if (custAddSiteBtn) custAddSiteBtn.onclick = () => {
    const box = $('#custSiteForm');
    if (box.innerHTML) { box.innerHTML = ''; return; }
    box.innerHTML = `
      <h4>Add a site for ${esc(c.name)}</h4>
      <label>Name</label><input id="csName"><label>Address</label><input id="csAddr">
      <div class="row"><div><label>Latitude</label><input id="csLat" inputmode="decimal"></div><div><label>Longitude (negative in California!)</label><input id="csLng" inputmode="decimal"></div></div>
      <div class="row"><button class="secondary" id="csHere" type="button">Use my current location</button></div>
      <label>Geofence radius (ft)</label><input id="csRad" type="number" value="500">
      <label>NFC Tag ID</label><input id="csTag">
      <label>Customer</label><p style="margin:2px 0"><strong>${esc(c.name)}</strong> <span class="muted">(locked — this site is added under this customer)</span></p>
      <button id="csAdd">Add site</button> <span class="err" id="csErr"></span>`;
    $('#csHere').onclick = () => navigator.geolocation.getCurrentPosition((pos) => { $('#csLat').value = pos.coords.latitude.toFixed(6); $('#csLng').value = pos.coords.longitude.toFixed(6); }, (e) => toast('GPS failed: ' + e.message));
    $('#csAdd').onclick = async () => {
      try {
        await api('/api/manager/sites', { method: 'POST', body: { name: $('#csName').value, address: $('#csAddr').value, lat: Number($('#csLat').value), lng: Number($('#csLng').value), radiusFt: Number($('#csRad').value), tagId: $('#csTag').value, customerId: id } });
        toast('Site added ✓'); drawCustomers();
      } catch (e) { $('#csErr').textContent = e.message; }
    };
    $('#csName').focus();
  };
  // "Use an existing site instead" — for a single-site customer whose
  // site situation is wrong (no site yet, or only a blank auto-created
  // one) while unassigned sites exist: pick one and it becomes this
  // customer's site, keeping its tag, location and history. The
  // server deletes the replaced blank site when nothing references
  // it, or deactivates it when it has history.
  const adoptBox = $('#custAdopt');
  const blankSituation = d.sites.length === 0 || (d.sites.length === 1 && (d.sites[0].lat === null || d.sites[0].lat === undefined));
  if (adoptBox && c.siteType === 'single' && blankSituation && (d.unassignedSites || []).length) {
    adoptBox.innerHTML = `
      <div style="border-top:1px solid var(--line);margin-top:10px;padding-top:10px"><h4>Use an existing site instead</h4>
      <p class="muted">This customer can take over a site that already exists — with its NFC tag, location and history — instead of a new blank one.</p>
      <label>Existing site (not assigned to any customer)</label><select id="adSite">${d.unassignedSites.map((s) => `<option value="${s.id}">${esc(s.name)}${s.address ? ' — ' + esc(s.address) : ''}</option>`).join('')}</select>
      <div class="row"><button class="secondary" id="adGo">Use this site</button></div> <span class="err" id="adErr"></span></div>`;
    $('#adGo').onclick = async () => {
      try {
        const r = await api('/api/manager/customers/' + id + '/adopt-site', { method: 'POST', body: { siteId: Number($('#adSite').value) } });
        toast(r.deactivatedBlankSite ? 'Site linked ✓ — the blank site had history, so it was deactivated instead of deleted' : r.removedBlankSite ? 'Site linked ✓ — the blank auto-created site was removed' : 'Site linked ✓', 6000);
        drawCustomers();
      } catch (e) { $('#adErr').textContent = e.message; }
    };
  }
  $('#ceSave').onclick = async () => {
    try {
      await api('/api/manager/customers/' + id, { method: 'PUT', body: { name: $('#ceName').value, contactName: $('#ceContact').value, phone: $('#cePhone').value, email: $('#ceEmail').value, officeAddress: $('#ceOffice').value, apEmail: $('#ceApEmail').value, siteType: body.querySelector('input[name="ceType"]:checked').value, notes: $('#ceNotes').value, active: $('#ceActive').checked } });
      toast('Customer updated ✓'); drawCustomers();
    } catch (e) { $('#ceErr').textContent = e.message; }
  };
  $('#ceDelete').onclick = async () => {
    if (!confirm('Delete this customer? This only works if it has no sites.')) return;
    try { await api('/api/manager/customers/' + id, { method: 'DELETE' }); toast('Customer deleted ✓'); custView = null; drawCustomers(); }
    catch (e) { $('#ceErr').textContent = e.message; }
  };
}

async function drawCustSite(siteId) {
  const body = $('#mgrBody');
  const [sts, custs, wos, reps] = await Promise.all([api('/api/manager/sites'), api('/api/manager/customers'), api('/api/manager/work-orders'), api('/api/manager/reports')]);
  const site = sts.sites.find((s) => s.id === siteId);
  if (!site) { custView = null; return drawCustomers(); }
  const siteWos = wos.workOrders.filter((w) => w.siteId === siteId);
  const siteReps = reps.reports.filter((r) => r.siteId === siteId);
  const totalHours = siteWos.reduce((a, w) => a + w.totalHours, 0);
  const totalMat = siteWos.reduce((a, w) => a + w.materialsSubtotal, 0);
  const custOpts = [`<option value="" ${!site.customerId ? 'selected' : ''}>No customer</option>`]
    .concat(custs.customers.map((c) => `<option value="${c.id}" ${c.id === site.customerId ? 'selected' : ''}>${esc(c.name)}${c.active ? '' : ' (inactive)'}</option>`)).join('');
  body.innerHTML = `
    <div class="row"><div class="fix"><button class="secondary small" id="siteBack">← ${site.customerId ? 'Customer' : 'Customers'}</button></div>
    <div><h3 style="margin:4px 0">${esc(site.name)}</h3>
    <span class="muted">${site.customerName ? 'Customer: ' + esc(site.customerName) : 'No customer assigned'}</span></div></div>
    <div class="card"><h3>Site</h3>
      <p style="margin-top:0">${esc(site.address)}<br>
      <span class="muted">Geofence: ${site.radiusFt} ft${site.lat == null ? '' : ` around ${site.lat}, ${site.lng}`}${locBadge(site)} · Tag ID: ${esc(site.tagId || '(none)')}${site.active ? '' : ' · <span class="err">inactive</span>'}</span></p>
      <label>Move to another customer</label><select id="siteCustSel">${custOpts}</select>
      <button id="siteCustSave">Save customer</button> <span class="err" id="siteCustErr"></span>
      <p class="muted">Geofence center, radius and tag are edited in Customers → Job sites & NFC tags (below the customer list).</p>
    </div>
    <div class="card"><h3>History at this site</h3>
      <p><strong>${Math.round(totalHours * 100) / 100} job hours</strong> · <strong>$${totalMat.toFixed(2)} materials</strong></p>
      <h4>Work orders</h4>
      ${siteWos.length ? siteWos.map((w) => `<div class="row" style="border-bottom:1px solid var(--line);padding:6px 0">
        <div><strong>${esc(w.title)}</strong> <span class="pill ${w.status}">${w.status.replace('_', ' ')}</span>${w.status === 'completed' && w.closedByManager ? ' <span class="pill">Closed by manager</span>' : ''}<br>
        <span class="muted">${esc(w.assigneeName)}${w.dueDate ? ` · due ${w.dueDate}` : ''} · ${w.totalHours} h · $${w.materialsSubtotal.toFixed(2)}</span></div>
        <div class="fix"><button class="small" data-openmwo="${w.id}">Open</button></div></div>`).join('') : '<p class="muted">No work orders at this site yet.</p>'}
      <h4>Field reports</h4>
      ${siteReps.length ? siteReps.map((r) => `<div class="row" style="border-bottom:1px solid var(--line);padding:6px 0">
        <div><strong>${esc(r.lang === 'es' && r.titleEn ? r.titleEn : r.title)}</strong> <span class="pill ${r.status}">${r.status}</span>${r.editedAt ? ' <span class="pill">Edited by manager</span>' : ''}<br>
        <span class="muted">${esc(r.employeeName)} · ${fmtDT(r.createdAt)}</span></div>
        <div class="fix"><button class="small secondary" data-openreport="${r.id}">View</button></div></div>`).join('') : '<p class="muted">No reports at this site yet.</p>'}
    </div>`;
  $('#siteBack').onclick = () => { custView = site.customerId ? { customerId: site.customerId } : null; drawCustomers(); };
  body.querySelectorAll('[data-openmwo]').forEach((b) => { b.onclick = () => renderMgrWo(Number(b.dataset.openmwo)); });
  body.querySelectorAll('[data-openreport]').forEach((b) => { b.onclick = () => { mgrTab = 'reports'; renderManager(); }; });
  $('#siteCustSave').onclick = async () => {
    try {
      const v = $('#siteCustSel').value;
      await api('/api/manager/sites/' + siteId, { method: 'PUT', body: { customerId: v ? Number(v) : null } });
      toast('Site customer updated ✓'); drawCustomers();
    } catch (e) { $('#siteCustErr').textContent = e.message; }
  };
}

// ----- job sites & NFC tags (all site management lives in the
// Customers tab, below the customer list — moved out of Setup) -----
function siteCustOpts(custs, sel) {
  return `<option value="" ${!sel ? 'selected' : ''}>No customer</option>` + custs.customers.map((c) => `<option value="${c.id}" ${c.id === sel ? 'selected' : ''}>${esc(c.name)}${c.active ? '' : ' (inactive)'}</option>`).join('');
}

function jobSitesCardHtml(sts, custs) {
  const base = CONFIG.publicBaseUrl || location.origin;
  return `
    <div class="card"><h3>Job sites & NFC tags</h3>
      <p class="muted">How the tags work: entering a Tag ID here does <strong>not</strong> program the tag.
      Tap <strong>Copy site link</strong>, then in the free NFC Tools app: Write → Add a record → URL/URI → paste → Write → hold the tag to your phone.
      After that one write, tapping the tag opens this app set to that site.</p>
      ${sts.sites.map((s) => `<div class="card"><strong>${esc(s.name)}</strong> — ${esc(s.address)}<br>
        <span class="muted">Tag ID: ${esc(s.tagId || '(none)')} · Fence: ${s.radiusFt} ft${s.lat == null ? '' : ` around ${s.lat}, ${s.lng}`}${locBadge(s)}${s.customerName ? ' · Customer: ' + esc(s.customerName) : ' · No customer'} ${s.active ? '' : '· <span class="err">inactive</span>'}</span><br>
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
      <label>Customer</label><select id="nsCust">${siteCustOpts(custs, null)}</select>
      <button id="nsAdd">Add site</button></div>`;
}

function bindJobSitesCard(body, sts, custs, redraw) {
  $('#nsHere').onclick = () => navigator.geolocation.getCurrentPosition((pos) => { $('#nsLat').value = pos.coords.latitude.toFixed(6); $('#nsLng').value = pos.coords.longitude.toFixed(6); }, (e) => toast('GPS failed: ' + e.message));
  $('#nsAdd').onclick = async () => { try { await api('/api/manager/sites', { method: 'POST', body: { name: $('#nsName').value, address: $('#nsAddr').value, lat: Number($('#nsLat').value), lng: Number($('#nsLng').value), radiusFt: Number($('#nsRad').value), tagId: $('#nsTag').value, customerId: $('#nsCust').value ? Number($('#nsCust').value) : null } }); redraw(); } catch (e) { toast(e.message, 6000); } };
  body.querySelectorAll('[data-copysite]').forEach((b) => { b.onclick = async () => { try { await navigator.clipboard.writeText(b.dataset.link); toast('Site link copied ✓'); } catch { toast('Copy blocked — the link is shown above; copy it by hand.', 6000); } }; });
  body.querySelectorAll('[data-editsite]').forEach((b) => { b.onclick = () => {
    const s = sts.sites.find((x) => x.id === Number(b.dataset.editsite));
    const box = $('#siteedit-' + s.id);
    box.innerHTML = `<label>Name</label><input id="esName" value="${esc(s.name)}">
      <label>Address</label><input id="esAddr" value="${esc(s.address)}">
      <div class="row"><div><label>Latitude</label><input id="esLat" value="${s.lat ?? ''}"></div><div><label>Longitude (negative in CA)</label><input id="esLng" value="${s.lng ?? ''}"></div></div>
      <label>Radius (ft)</label><input id="esRad" type="number" value="${s.radiusFt}">
      <label>Tag ID</label><input id="esTag" value="${esc(s.tagId)}">
      <label>Customer</label><select id="esCust">${siteCustOpts(custs, s.customerId)}</select>
      <label class="row"><input type="checkbox" id="esActive" style="width:auto" ${s.active ? 'checked' : ''}> Active</label>
      <button id="esSave">Save site</button>`;
    $('#esSave').onclick = async () => { await api('/api/manager/sites/' + s.id, { method: 'PUT', body: { name: $('#esName').value, address: $('#esAddr').value, lat: Number($('#esLat').value), lng: Number($('#esLng').value), radiusFt: Number($('#esRad').value), tagId: $('#esTag').value, active: $('#esActive').checked, customerId: $('#esCust').value ? Number($('#esCust').value) : null } }); toast('Site updated ✓'); redraw(); };
  }; });
}

// ---------------- manager: work order detail ----------------
let mgrWo = null; // {wo, tab}
async function renderMgrWo(id, tab) {
  const body = $('#mgrBody');
  const [detail, emps, sts] = await Promise.all([api('/api/manager/work-orders/' + id), api('/api/manager/employees'), api('/api/manager/sites')]);
  mgrWo = { wo: detail.workOrder, tab: tab || (mgrWo && mgrWo.wo.id === id ? mgrWo.tab : 'details') };
  const wo = mgrWo.wo;
  const tabBtn = (tb, label) => `<button data-mwotab="${tb}" class="${mgrWo.tab === tb ? 'on' : ''}" style="background:${mgrWo.tab === tb ? 'var(--brand)' : '#e8edf1'};color:${mgrWo.tab === tb ? '#fff' : 'var(--ink)'};padding:9px 12px;font-size:14px">${label}</button>`;
  let html = '';
  if (mgrWo.tab === 'details') {
    html = `
      <p><span class="muted">Status:</span> <span class="pill ${wo.status}">${wo.status.replace('_', ' ')}</span>${wo.status === 'completed' && wo.closedByManager ? ' <span class="pill">Closed by manager</span>' : ''}
      <span class="muted"> · Priority:</span> ${wo.priority}
      ${wo.dueDate ? `<br><span class="muted">Due:</span> ${wo.dueDate}${wo.overdue ? ' · <span class="overdue">OVERDUE</span>' : ''}` : ''}
      <br><span class="muted">Created:</span> ${fmtDT(wo.createdAt)} · <span class="muted">Job time:</span> <strong>${wo.totalHours} h</strong> · <span class="muted">Materials:</span> <strong>$${wo.materialsSubtotal.toFixed(2)}</strong></p>
      ${wo.description ? `<label>Description</label><p>${esc(wo.description)}</p>` : ''}
      ${wo.status === 'completed' ? `<label>Completion note${wo.closedByManager ? ` — Closed by manager, ${fmtDT(wo.completedAt)}` : wo.completedBy ? ` — ${esc(wo.completedBy)}, ${fmtDT(wo.completedAt)}` : ''}</label><p>${esc(wo.completionNoteEn || wo.completionNote || '')}</p>
        ${wo.completionPhotoUrl ? `<img class="thumb" src="${wo.completionPhotoUrl}" onclick="enlarge('${wo.completionPhotoUrl}')">` : ''}` : ''}
      <div class="row"><a href="/api/manager/work-orders/${wo.id}/report.pdf"><button>Export PDF</button></a>
      <a href="/api/manager/work-orders/${wo.id}/report.xlsx"><button>Export Excel</button></a></div>
      <h4>Edit</h4>
      <label>Title</label><input id="mwTitle" value="${esc(wo.titleEn)}">
      <label>Description</label><textarea id="mwDesc" rows="2">${esc(wo.descriptionEn)}</textarea>
      <label>Site</label><select id="mwSite">${sts.sites.map((s) => `<option value="${s.id}" ${s.id === wo.siteId ? 'selected' : ''}>${esc(s.name)}</option>`).join('')}</select>
      <h4>Assign to</h4>
      <p class="muted">Everyone checked sees this order on their phone and can work it. At least one person is required.</p>
      <div id="mwEmps">${emps.employees.filter((e) => e.team !== 'janitorial' || wo.assignedEmployeeIds.includes(e.id)).map((e) => `<label class="row" style="font-weight:400;color:var(--ink)"><input type="checkbox" class="mwEmpChk" value="${e.id}" style="width:auto" ${wo.assignedEmployeeIds.includes(e.id) ? 'checked' : ''}> ${esc(e.name)}${e.team === 'janitorial' ? ' (Janitorial — no access)' : ''}</label>`).join('')}</div>
      <p class="muted">GC team only, plus anyone already assigned. An assignee marked (Janitorial — no access) was switched teams: the assignment stays on the record, but they can't open the work order.</p>
      <p><strong id="mwAssignSummary">${wo.assignedEmployeeIds.length} ${wo.assignedEmployeeIds.length === 1 ? 'person' : 'people'} assigned</strong></p>
      <div class="row"><div><label>Due date</label><input id="mwDue" type="date" value="${wo.dueDate || ''}"></div>
      <div><label>Priority</label><select id="mwPrio">${['low', 'normal', 'high', 'urgent'].map((pr) => `<option ${pr === wo.priority ? 'selected' : ''}>${pr}</option>`).join('')}</select></div></div>
      <label>Status</label><select id="mwStatus">${['open', 'in_progress', 'cancelled'].map((s2) => `<option value="${s2}" ${s2 === wo.status ? 'selected' : ''}>${s2.replace('_', ' ')}</option>`).join('')}${wo.status === 'completed' ? '<option value="completed" selected>completed</option>' : ''}</select>
      <p class="muted">Completion normally happens when the assigned employee taps <strong>Mark completed</strong> on their phone. To finish the job yourself, use <strong>Close work order</strong> below — that's different from Cancel, which means the job won't happen.</p>
      <button id="mwSave">Save changes</button> <span class="err" id="mwErr"></span>
      ${wo.status === 'open' || wo.status === 'in_progress' ? `<h4>Close this work order</h4>
      <p class="muted">Mark the job finished and completed, closed by you. It counts as a completed job everywhere (lists, exports, customer totals).</p>
      <label>Closing note (optional)</label><input id="mwCloseNote" placeholder="Closed by manager">
      <button id="mwClose">Close work order</button> <span class="err" id="mwCloseErr"></span>` : ''}
      <h4>Delete this work order</h4>
      <p class="muted">Deleting removes the order with all its time sessions, receipts, and photos. A copy stays in History.</p>
      <button class="danger" id="mwDelete">Delete work order</button>`;
  } else if (mgrWo.tab === 'time') {
    html = `
      <h4>Job clock sessions</h4>
      ${wo.sessions.length ? wo.sessions.map((s) => `<div style="border-bottom:1px solid var(--line);padding:6px 0">
        <strong>${esc(s.employeeName)}</strong> · ${new Date(s.startAt).toLocaleDateString()} ${fmtTime(s.startAt)} → ${s.endAt ? fmtTime(s.endAt) : '<strong>running</strong>'}<br>
        <span class="muted">${s.endAt ? `${s.durationMinutes} min` : `<span class="elapsed-live" data-start="${s.startAt}">${fmtElapsed(Date.now() - s.startAt)}</span>`}${s.autoClosed ? ' · auto-closed' : ''}${s.managerClosed ? ' · manager-closed' : ''}${s.note ? ` · ${esc(s.note)}` : ''}</span>
        ${!s.endAt ? `<div class="row"><input type="datetime-local" id="close-${s.id}"><button class="small" data-closesess="${s.id}">Close at this time</button></div>` : ''}
        <div class="row"><button class="small danger" data-delsess="${s.id}">Delete session</button></div>
      </div>`).join('') : '<p class="muted">No job clock sessions yet.</p>'}
      <p><strong>Total job time: ${wo.totalHours} hours</strong> (${wo.totalMinutes} minutes)</p>`;
  } else if (mgrWo.tab === 'receipts') {
    html = `
      ${wo.receipts.length ? wo.receipts.map((r) => `<div class="row" style="border-bottom:1px solid var(--line);padding:6px 0">
        ${r.photoUrl ? `<img class="thumb" src="${r.photoUrl}" onclick="enlarge('${r.photoUrl}')">` : '<span class="thumb"></span>'}
        <div><strong>$${r.amount.toFixed(2)}</strong> ${esc(r.vendor || '')}<br><span class="muted">${fmtDT(r.date)}${(r.noteEn || r.note) ? ` · ${esc(r.noteEn || r.note)}` : ''} · ${esc(r.creatorName)}</span></div>
        <div class="fix"><button class="small danger" data-delrcpt="${r.id}">Delete</button></div></div>`).join('') : '<p class="muted">No receipts yet.</p>'}
      <p><strong>Materials subtotal: $${wo.materialsSubtotal.toFixed(2)}</strong></p>
      <h4>Add a receipt</h4>
      <label>Receipt photo</label>
      <div class="row"><button class="secondary" id="mwRcPhotoBtn">Add photo</button><span id="mwRcPhotoName" class="muted"></span></div>
      <label>Amount ($)</label><input id="mwRcAmount" inputmode="decimal" type="number" step="0.01" min="0">
      <label>Vendor</label><input id="mwRcVendor">
      <label>Note</label><input id="mwRcNote">
      <button id="mwRcAdd">Add receipt</button> <span class="err" id="mwRcErr"></span>`;
  } else if (mgrWo.tab === 'photos') {
    html = `
      <h4>Reference photos (from client)</h4>
      <p class="muted">These are the photos the client provided — the crew sees them on the work order so they know what to look for.</p>
      ${wo.refPhotos && wo.refPhotos.length ? wo.refPhotos.map((p) => `<div class="row" style="border-bottom:1px solid var(--line);padding:6px 0">
        <img class="thumb" src="${p.photoUrl}" onclick="enlarge('${p.photoUrl}')">
        <div>${p.caption ? esc(p.caption) + '<br>' : ''}<span class="muted">${esc(p.addedBy)} · ${fmtDT(p.at)}</span></div>
        <div class="fix"><button class="small danger" data-delrefphoto="${p.id}">Delete</button></div></div>`).join('') : '<p class="muted">No reference photos.</p>'}
      <div class="row"><button class="secondary" id="mwRefBtn2">Add reference photos</button><span id="mwRefName2" class="muted"></span></div>
      <button id="mwRefAdd">Add reference photos</button> <span class="err" id="mwRefErr"></span>
      <h4>Job photos</h4>
      ${wo.photos.length ? wo.photos.map((p) => `<div class="row" style="border-bottom:1px solid var(--line);padding:6px 0">
        <img class="thumb" src="${p.photoUrl}" onclick="enlarge('${p.photoUrl}')">
        <div>${p.caption ? esc(p.caption) + '<br>' : ''}<span class="muted">${esc(p.uploaderName)} · ${fmtDT(p.createdAt)}</span></div>
        <div class="fix"><button class="small danger" data-delphoto="${p.id}">Delete</button></div></div>`).join('') : '<p class="muted">No photos yet.</p>'}
      <h4>Add photos</h4>
      <div class="row"><button class="secondary" id="mwPhBtn">Add photos</button><span id="mwPhName" class="muted"></span></div>
      <label>Caption (optional)</label><input id="mwPhCaption">
      <button id="mwPhAdd">Add photos</button> <span class="err" id="mwPhErr"></span>`;
  } else {
    const hist = await api('/api/manager/history?workOrderId=' + wo.id);
    const fmtChange = (ch) => Object.entries(ch || {}).map(([k, v]) => `${k}: ${v.from ?? '—'} → ${v.to ?? '—'}`).join(' · ');
    html = `
      <h4>History — everything that happened to this work order</h4>
      ${hist.history.length ? hist.history.map((h) => `<div style="border-bottom:1px solid var(--line);padding:6px 0">
        <strong>${esc(h.action.replace(/_/g, ' '))}</strong> <span class="muted">· ${esc(h.entityType.replace(/_/g, ' '))} · by ${esc(h.actorName)} (${h.actorType}) · ${fmtDT(h.at)}</span>
        ${h.changes ? `<br><span class="muted">${esc(fmtChange(h.changes))}</span>` : ''}
        ${h.snapshot ? `<br><details><summary class="muted">Deleted record (recoverable snapshot)</summary><pre style="white-space:pre-wrap;font-size:12px">${esc(JSON.stringify(h.snapshot, null, 1))}</pre></details>` : ''}
      </div>`).join('') : '<p class="muted">No history yet.</p>'}`;
  }
  body.innerHTML = `
    <div class="row"><div class="fix"><button class="secondary small" id="mwBack">← Work Orders</button></div>
    <div><h3 style="margin:4px 0">${esc(wo.titleEn)}</h3><span class="muted">${custPrefix(wo.customerName)}${esc(wo.siteName)} · assigned to ${(wo.assignees || []).map((a) => esc(a.name) + (a.noAccess ? ' (Janitorial — no access)' : '')).join(' + ') || esc(wo.assigneeName)}</span></div></div>
    <div class="tabs" style="margin-top:10px">${tabBtn('details', 'Details')}${tabBtn('time', 'Time')}${tabBtn('receipts', 'Receipts')}${tabBtn('photos', 'Photos')}${tabBtn('history', 'History')}</div>
    <div class="card">${html}</div>`;
  $('#mwBack').onclick = () => { mgrWo = null; mgrTab = 'workorders'; renderManager(); };
  body.querySelectorAll('[data-mwotab]').forEach((b) => { b.onclick = () => renderMgrWo(wo.id, b.dataset.mwotab); });
  const updMwAssign = () => {
    const el = $('#mwAssignSummary');
    if (!el) return;
    const n = body.querySelectorAll('.mwEmpChk:checked').length;
    el.textContent = `${n} ${n === 1 ? 'person' : 'people'} assigned`;
  };
  body.querySelectorAll('.mwEmpChk').forEach((c) => { c.onchange = updMwAssign; });
  const save = $('#mwSave');
  if (save) save.onclick = async () => {
    try {
      const empIds = [...body.querySelectorAll('.mwEmpChk:checked')].map((c) => Number(c.value));
      if (!empIds.length) { $('#mwErr').textContent = 'Assign at least one employee.'; return; }
      await api('/api/manager/work-orders/' + wo.id, { method: 'PUT', body: { title: $('#mwTitle').value, description: $('#mwDesc').value, siteId: Number($('#mwSite').value), assignedEmployeeIds: empIds, dueDate: $('#mwDue').value || null, priority: $('#mwPrio').value, status: $('#mwStatus').value } });
      toast('Work order updated ✓'); renderMgrWo(wo.id, 'details');
    } catch (e) { $('#mwErr').textContent = e.message; }
  };
  const closeWo = $('#mwClose');
  if (closeWo) closeWo.onclick = async () => {
    const running = (wo.sessions || []).find((s) => !s.endAt);
    let msg = `Close work order "${wo.titleEn}"?\n\nIt will be marked completed — closed by manager.`;
    if (running) msg += `\n\n⚠ ${running.employeeName} is clocked into this job right now; closing will end their session.`;
    if (!confirm(msg)) return;
    try {
      await api('/api/manager/work-orders/' + wo.id + '/close', { method: 'POST', body: { note: $('#mwCloseNote').value } });
      toast('Work order closed ✓'); renderMgrWo(wo.id, 'details');
    } catch (e) { $('#mwCloseErr').textContent = e.message; }
  };
  const delWo = $('#mwDelete');
  if (delWo) delWo.onclick = async () => {
    const running = (wo.sessions || []).find((s) => !s.endAt);
    let msg = `Delete work order "${wo.titleEn}"?\n\nThis deletes the order with all its time sessions, receipts, and photos. A copy stays in History. This cannot be undone.`;
    if (running) msg += `\n\n⚠ ${running.employeeName} is clocked into this job right now; deleting will end their session.`;
    if (!confirm(msg)) return;
    try {
      await api('/api/manager/work-orders/' + wo.id, { method: 'DELETE' });
      mgrWo = null; mgrTab = 'workorders'; renderManager();
      toast('Work order deleted ✓');
    } catch (e) { toast(e.message, 6000); }
  };
  body.querySelectorAll('[data-closesess]').forEach((b) => { b.onclick = async () => {
    const v = $('#close-' + b.dataset.closesess).value;
    if (!v) { toast('Pick the closing time first.'); return; }
    try { await api(`/api/manager/work-orders/${wo.id}/sessions/${b.dataset.closesess}/close`, { method: 'POST', body: { endAt: new Date(v).getTime() } }); toast('Session closed ✓'); renderMgrWo(wo.id, 'time'); }
    catch (e) { toast(e.message, 6000); }
  }; });
  body.querySelectorAll('[data-delsess]').forEach((b) => { b.onclick = async () => {
    if (!confirm('Delete this job session? (It stays recoverable in History.)')) return;
    await api(`/api/manager/work-orders/${wo.id}/sessions/${b.dataset.delsess}`, { method: 'DELETE' });
    renderMgrWo(wo.id, 'time');
  }; });
  let mwRcPhoto = null;
  const pb = $('#mwRcPhotoBtn');
  if (pb) pb.onclick = () => {
    const input = document.createElement('input');
    input.type = 'file'; input.accept = 'image/*';
    input.onchange = async () => { if (input.files[0]) { mwRcPhoto = await fileToDataUrl(input.files[0]); $('#mwRcPhotoName').textContent = '✓'; } };
    input.click();
  };
  const ra = $('#mwRcAdd');
  if (ra) ra.onclick = async () => {
    const amount = Number($('#mwRcAmount').value);
    if (!amount || amount <= 0) { $('#mwRcErr').textContent = 'Enter the receipt amount.'; return; }
    if (!mwRcPhoto) { $('#mwRcErr').textContent = 'Take a photo of the receipt.'; return; }
    try {
      await api(`/api/manager/work-orders/${wo.id}/receipts`, { method: 'POST', body: { amount, vendor: $('#mwRcVendor').value, note: $('#mwRcNote').value, photo: mwRcPhoto } });
      toast('Receipt added ✓'); renderMgrWo(wo.id, 'receipts');
    } catch (e) { $('#mwRcErr').textContent = e.message; }
  };
  body.querySelectorAll('[data-delrcpt]').forEach((b) => { b.onclick = async () => {
    if (!confirm('Delete this receipt? (It stays recoverable in History.)')) return;
    await api(`/api/manager/work-orders/${wo.id}/receipts/${b.dataset.delrcpt}`, { method: 'DELETE' });
    renderMgrWo(wo.id, 'receipts');
  }; });
  let mwPhotos = [];
  const mpb = $('#mwPhBtn');
  if (mpb) mpb.onclick = () => {
    const input = document.createElement('input');
    input.type = 'file'; input.accept = 'image/*'; input.multiple = true;
    input.onchange = async () => { for (const f of input.files) { if (mwPhotos.length < 10) mwPhotos.push(await fileToDataUrl(f)); } $('#mwPhName').textContent = mwPhotos.length ? `✓ ${mwPhotos.length}` : ''; };
    input.click();
  };
  const mpa = $('#mwPhAdd');
  if (mpa) mpa.onclick = async () => {
    if (!mwPhotos.length) { $('#mwPhErr').textContent = 'Add at least one photo.'; return; }
    try {
      await api(`/api/manager/work-orders/${wo.id}/photos`, { method: 'POST', body: { photos: mwPhotos, caption: $('#mwPhCaption').value } });
      toast('Photos added ✓'); renderMgrWo(wo.id, 'photos');
    } catch (e) { $('#mwPhErr').textContent = e.message; }
  };
  body.querySelectorAll('[data-delphoto]').forEach((b) => { b.onclick = async () => {
    if (!confirm('Delete this photo? (It stays recoverable in History.)')) return;
    await api(`/api/manager/work-orders/${wo.id}/photos/${b.dataset.delphoto}`, { method: 'DELETE' });
    renderMgrWo(wo.id, 'photos');
  }; });
  let mwRefPhotos = [];
  const mrb = $('#mwRefBtn2');
  if (mrb) mrb.onclick = () => {
    const input = document.createElement('input');
    input.type = 'file'; input.accept = 'image/*'; input.multiple = true;
    input.onchange = async () => { for (const f of input.files) { if (mwRefPhotos.length < 10) mwRefPhotos.push(await fileToDataUrl(f)); } $('#mwRefName2').textContent = mwRefPhotos.length ? `✓ ${mwRefPhotos.length}` : ''; };
    input.click();
  };
  const mra = $('#mwRefAdd');
  if (mra) mra.onclick = async () => {
    if (!mwRefPhotos.length) { $('#mwRefErr').textContent = 'Add at least one photo.'; return; }
    try {
      await api(`/api/manager/work-orders/${wo.id}/ref-photos`, { method: 'POST', body: { photos: mwRefPhotos } });
      toast('Reference photos added ✓'); renderMgrWo(wo.id, 'photos');
    } catch (e) { $('#mwRefErr').textContent = e.message; }
  };
  body.querySelectorAll('[data-delrefphoto]').forEach((b) => { b.onclick = async () => {
    if (!confirm('Delete this reference photo? (It stays recoverable in History.)')) return;
    await api(`/api/manager/work-orders/${wo.id}/ref-photos/${b.dataset.delrefphoto}`, { method: 'DELETE' });
    renderMgrWo(wo.id, 'photos');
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
// Hours, one tab per team: the old single Pay Period tab is now GC
// Hours and Janitor Hours — two different companies in one app, so
// their tables, totals, exports and individual reports never mix.
// The server scopes the payload via ?team= (rows + totals + CSV).
async function drawPayPeriod(team = 'gc') {
  const body = $('#mgrBody');
  const per = periodFor(periodOffset);
  const teamName = team === 'gc' ? 'GC' : 'Janitor';
  const [r, emps, sts] = await Promise.all([
    api(`/api/manager/payperiod?start=${per.start}&end=${per.end}&team=${team}`),
    api('/api/manager/employees'), api('/api/manager/sites')]);
  const dowNames = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
  body.innerHTML = `<div class="card"><h3>${teamName} hours — pay period ${per.label}</h3>
    <p class="muted">${per.start} to ${per.end} · Paid = shift − lunch · Breaks are paid and shown separately · Tap <strong>Punches</strong> on a day to correct its clock-ins and clock-outs</p>
    <p class="muted">California overtime (Labor Code §510): over 8h in a day = OT (1.5×), over 12h = double time (2×); over 40 regular hours in a workweek = OT; working all 7 days of a workweek makes the 7th day OT/double time. Workweek starts on <strong>${dowNames[r.weekStartDay ?? 0]}</strong> (change it in Setup). Hours only — no pay rates are stored.</p>
    <div class="row"><button class="secondary" id="ppPrev">← Prev</button><button class="secondary" id="ppNext">Next →</button>
    <button id="ppCsv">Export CSV</button></div>
    ${r.employees.length ? `<table><tr><th>Employee</th><th>Gross</th><th>Lunch</th><th>Break</th><th>Paid</th><th>Reg</th><th>OT</th><th>DT</th></tr>
      ${r.employees.map((e) => `<tr><td><strong>${esc(e.name)}</strong>${e.days.map((d) => `<br><span class="muted">${d.date}: ${d.paidH}h paid — ${d.regularH} reg · ${d.overtimeH} OT · ${d.doubleTimeH} DT (gross ${d.grossH}, lunch ${d.lunchH}, break ${d.breakH})</span> <button class="small secondary" data-ppday="${e.employeeId}|${d.date}">Punches</button>`).join('')}${(e.weeks || []).map((w) => `<br><span class="muted">Week ${w.weekStart} – ${w.weekEnd}: ${w.regularH} reg · ${w.overtimeH} OT · ${w.doubleTimeH} DT · ${w.paidH} total</span>`).join('')}</td><td>${e.grossH}</td><td>${e.lunchH}</td><td>${e.breakH}</td><td><strong>${e.paidH}</strong></td><td>${e.regularH}</td><td>${e.overtimeH}</td><td>${e.doubleTimeH}</td></tr>`).join('')}
      <tr><td><strong>${teamName.toUpperCase()} TOTAL</strong></td><td>${r.totals.grossH}</td><td>${r.totals.lunchH}</td><td>${r.totals.breakH}</td><td><strong>${r.totals.paidH}</strong></td><td>${r.totals.regularH}</td><td>${r.totals.overtimeH}</td><td>${r.totals.doubleTimeH}</td></tr></table>`
      : `<p class="muted">No completed shifts for the ${teamName} team in this period yet.</p>`}
    <div id="ppDetail"></div>
    </div>
  <div class="card"><h3>Individual report</h3>
    <p class="muted">One crew member's hours over any date range you pick — the same numbers as the sheet above, with the California overtime split. Overtime is figured over whole workweeks, even when the range starts mid-week.</p>
    <div class="row"><label>Employee <select id="irEmp">${emps.employees.filter((e) => e.team === team).sort((a, b) => a.name.localeCompare(b.name)).map((e) => `<option value="${e.id}">${esc(e.name)}${e.active ? '' : ' (inactive)'}</option>`).join('')}</select></label>
    <label>From <input type="date" id="irFrom" value="${per.start}"></label>
    <label>To <input type="date" id="irTo" value="${per.end}"></label></div>
    <div class="row"><button id="irCsv">Download CSV</button><button class="secondary" id="irPdf">Download PDF</button></div>
    <p class="err" id="irErr"></p>
  </div>`;
  $('#ppPrev').onclick = () => { periodOffset--; drawPayPeriod(team); };
  $('#ppNext').onclick = () => { periodOffset++; drawPayPeriod(team); };
  $('#ppCsv').onclick = () => { location.href = `/api/manager/payperiod?start=${per.start}&end=${per.end}&format=csv&team=${team}`; };
  const irGo = (format) => {
    const empId = $('#irEmp').value, from = $('#irFrom').value, to = $('#irTo').value, errBox = $('#irErr');
    if (!empId) { errBox.textContent = 'Pick an employee.'; return; }
    if (!from || !to) { errBox.textContent = 'Pick both a From and a To date.'; return; }
    if (from > to) { errBox.textContent = 'The From date must be on or before the To date.'; return; }
    errBox.textContent = '';
    location.href = `/api/manager/reports/employee-hours?employeeId=${empId}&from=${from}&to=${to}&format=${format}`;
  };
  $('#irCsv').onclick = () => irGo('csv');
  $('#irPdf').onclick = () => irGo('pdf');
  body.querySelectorAll('[data-ppday]').forEach((b) => { b.onclick = () => {
    const [empId, date] = b.dataset.ppday.split('|');
    drawPayPeriodDay(Number(empId), date, emps.employees, sts.sites, team);
  }; });
}

// Hours drill-down: one employee, one day — every shift that day
// with its punches; each punch editable, each shift deletable whole.
async function drawPayPeriodDay(empId, date, emps, sts, team = 'gc') {
  const box = $('#ppDetail');
  if (!box) return;
  box.innerHTML = '<p class="muted">Loading punches…</p>';
  let dd;
  try { dd = await api(`/api/manager/day-detail?employeeId=${empId}&date=${date}`); }
  catch (e) { box.innerHTML = `<p class="err">${esc(e.message)}</p>`; return; }
  const all = dd.shifts.flatMap((g) => g.punches);
  box.innerHTML = `<div class="card"><h4>${esc(dd.employee.name)} — ${date}</h4>
    ${dd.shifts.length ? dd.shifts.map((g) => `<div class="shiftgroup">
      <div class="row"><div><strong>Shift ${fmtTime(g.startTs)} – ${fmtTime(g.endTs)}</strong></div>
      <div class="fix"><button class="small danger" data-delshift="${g.key}">Delete whole shift</button></div></div>
      ${g.punches.map((p) => `<div class="row">
        ${p.photoUrl ? `<img class="thumb" src="${p.photoUrl}" onclick="enlarge('${p.photoUrl}')">` : '<span class="thumb muted" title="No photo">🚫</span>'}
        <div><strong>${esc(PUNCH_TYPE_LABEL[p.type] || p.type)}</strong><br>
        <span class="muted">${fmtDT(p.ts)} · ${esc(p.siteName)}${punchLocText(p)}</span>${correctionPills(p)}${p.note ? `<br><span class="muted">${esc(p.note)}</span>` : ''}</div>
        <div class="fix"><button class="small secondary" data-edp="${p.id}">Edit</button></div></div>
        <div data-edbox="${p.id}"></div>`).join('')}
      </div>`).join('') : '<p class="muted">No punches found for this day.</p>'}
    </div>`;
  box.querySelectorAll('[data-edp]').forEach((b) => { b.onclick = () => {
    const p = all.find((x) => x.id === Number(b.dataset.edp));
    openPunchEditor(box.querySelector(`[data-edbox="${p.id}"]`), p, emps, sts, () => drawPayPeriod(team));
  }; });
  box.querySelectorAll('[data-delshift]').forEach((b) => { b.onclick = async () => {
    if (!confirm('Delete this WHOLE shift — all its punches and photos? This cannot be undone.')) return;
    try { await api('/api/manager/punches/shift/' + b.dataset.delshift, { method: 'DELETE' }); toast('Shift deleted ✓'); drawPayPeriod(team); }
    catch (e) { toast(e.message, 6000); }
  }; });
}

// ---------------- manager: schedules (one tab per team) ----------------
// The old single Schedule tab is now TWO tabs — GC Schedule and
// Janitor Schedule — each showing only that team's world as a roster
// grid: rows = the team's active employees, columns = the days of
// the displayed week. A shift is a big tappable chip (tap = edit /
// remove); tapping an empty part of a cell (or its ＋) opens Add
// Shift prefilled with that employee + date; tapping a day heading
// opens the day detail (per-site lists + the not-scheduled cover
// list, scoped to the tab's team). The "Assign shifts" panel
// bulk-creates one shift for several employees across several days
// in a single submit.
let schedFlash = ''; // one-line result ("Created N shifts…") kept across the bulk-assign redraw
async function drawSchedule(team) {
  team = team === 'janitorial' ? 'janitorial' : 'gc';
  const teamTitle = team === 'janitorial' ? 'Janitor Schedule' : 'GC Schedule';
  const teamNoun = team === 'janitorial' ? 'Janitorial' : 'GC';
  const body = $('#mgrBody');
  const mon = mondayOf(new Date()); mon.setDate(mon.getDate() + weekOffset * 7);
  const sun = new Date(mon); sun.setDate(sun.getDate() + 6);
  const [sch, emps, sts] = await Promise.all([
    api(`/api/manager/shifts?from=${dateKey(mon)}&to=${dateKey(sun)}`),
    api('/api/manager/employees'), api('/api/manager/sites')]);
  const days = [...Array(7)].map((_, i) => { const d = new Date(mon); d.setDate(d.getDate() + i); return d; });
  const teamEmps = emps.employees.filter((e) => e.active && e.team === team).sort((a, b) => a.name.localeCompare(b.name));
  const teamIds = new Set(teamEmps.map((e) => e.id));
  const teamShifts = sch.shifts.filter((s) => teamIds.has(s.employeeId));
  const activeSites = sts.sites.filter((s) => s.active !== false);
  const flash = schedFlash; schedFlash = '';
  const gridRows = teamEmps.map((e) => `<tr><td class="who"><strong>${esc(e.name)}</strong></td>${days.map((d) => {
    const dk = dateKey(d);
    const cellShifts = teamShifts.filter((s) => s.employeeId === e.id && s.date === dk);
    return `<td class="cell" data-addcell="${e.id}|${dk}">${cellShifts.map((s) => `<div class="shift chip" data-shift="${s.id}"><strong>${esc(s.siteName)}</strong><br>${shiftRangeText(s)}</div>`).join('')}<div class="plus">＋</div></td>`;
  }).join('')}</tr>`).join('');
  body.innerHTML = `<div class="card"><h3>${teamTitle} — week of ${dateKey(mon)}</h3>
    <div class="row"><button class="secondary" id="wkPrev">← Prev week</button><button class="secondary" id="wkThis">This week</button><button class="secondary" id="wkNext">Next week →</button></div>
    <p class="muted">Tap a shift to edit or remove it. Tap ＋ in a cell to add a shift for that person on that day. Tap a day heading for the day's detail — who's on at each location, and who isn't scheduled, for call-offs.</p>
    ${flash ? `<p class="ok">${esc(flash)}</p>` : ''}
    <div class="schedwrap"><table class="roster"><thead><tr><th class="who">${teamNoun} crew</th>${days.map((d) => `<th class="dayhead" data-day="${dateKey(d)}">${d.toLocaleDateString([], { weekday: 'short' })} ${d.getDate()}</th>`).join('')}</tr></thead>
    <tbody>${gridRows || `<tr><td colspan="8" class="muted">No active ${teamNoun} crew yet — add them in the Team tab.</td></tr>`}</tbody></table></div>
    <div class="row" style="margin-top:10px"><button id="bulkOpen">Assign shifts</button></div>
    <div id="bulkPanel" hidden>
      <h4>Assign shifts — ${teamNoun} team</h4>
      <label>Site</label><select id="bkSite">${activeSites.map((s) => `<option value="${s.id}">${esc(siteLabel(s))}</option>`).join('')}</select>
      <div class="row"><div><label>Start</label><input id="bkStart" type="time" value="08:00"></div><div><label>End</label><input id="bkEnd" type="time" value="17:00"></div></div>
      <div class="muted" id="bkHint"></div>
      <label>Employees</label>
      <label class="row" style="font-weight:400;color:var(--ink)"><input type="checkbox" id="bkAll" style="width:auto"> Select all</label>
      <div id="bkEmps">${teamEmps.map((e) => `<label class="row" style="font-weight:400;color:var(--ink)"><input type="checkbox" class="bkEmp" value="${e.id}" style="width:auto"> ${esc(e.name)}</label>`).join('') || '<p class="muted">No active crew on this team.</p>'}</div>
      <label>Days (week of ${dateKey(mon)})</label>
      <div class="row" style="flex-wrap:wrap">${days.map((d) => `<button type="button" class="secondary small bkDay" data-bkdate="${dateKey(d)}">${d.toLocaleDateString([], { weekday: 'short' })} ${d.getMonth() + 1}/${d.getDate()}</button>`).join('')}</div>
      <div class="row"><button type="button" class="secondary small" id="bkWeekdays">Weekdays</button><button type="button" class="secondary small" id="bkAllWeek">All week</button><button type="button" class="secondary small" id="bkClearDays">Clear</button></div>
      <div class="row" style="margin-top:8px"><button id="bkGo">Assign shifts</button></div>
      <span class="err" id="bkErr"></span>
    </div></div>
    <div id="dayDetail"></div>
    <div class="card"><h3>Add a shift</h3>
      <label>Employee</label><select id="shEmp">${teamEmps.map((e) => `<option value="${e.id}">${esc(e.name)}</option>`).join('')}</select>
      <label>Site</label><select id="shSite">${sts.sites.map((s) => `<option value="${s.id}">${esc(s.name)}</option>`).join('')}</select>
      <label>Date</label><input id="shDate" type="date" value="${dateKey(new Date())}">
      <div class="row"><div><label>Start</label><input id="shStart" type="time" value="08:00"></div><div><label>End</label><input id="shEnd" type="time" value="17:00"></div></div>
      <div class="muted" id="shHint"></div>
      <label>Note</label><input id="shNote">
      <button id="shAdd">Add shift</button> <span class="err" id="shErr"></span></div>
    <div id="shiftEdit"></div>`;
  const redraw = () => drawSchedule(team);
  $('#wkPrev').onclick = () => { weekOffset--; redraw(); };
  $('#wkThis').onclick = () => { weekOffset = 0; redraw(); };
  $('#wkNext').onclick = () => { weekOffset++; redraw(); };
  $('#shAdd').onclick = async () => {
    try { await api('/api/manager/shifts', { method: 'POST', body: { employeeId: Number($('#shEmp').value), siteId: Number($('#shSite').value), date: $('#shDate').value, start: $('#shStart').value, end: $('#shEnd').value, note: $('#shNote').value } }); redraw(); }
    catch (e) { $('#shErr').textContent = e.message; }
  };
  const updShHint = () => { const el = $('#shHint'); if (el) el.textContent = shiftHintText($('#shStart').value, $('#shEnd').value); };
  $('#shStart').oninput = updShHint; $('#shEnd').oninput = updShHint; $('#shStart').onchange = updShHint; $('#shEnd').onchange = updShHint; updShHint();
  // ----- bulk assign panel -----
  $('#bulkOpen').onclick = () => { const p = $('#bulkPanel'); p.hidden = !p.hidden; };
  const updBkHint = () => { const el = $('#bkHint'); if (el) el.textContent = shiftHintText($('#bkStart').value, $('#bkEnd').value); };
  $('#bkStart').oninput = updBkHint; $('#bkEnd').oninput = updBkHint; $('#bkStart').onchange = updBkHint; $('#bkEnd').onchange = updBkHint; updBkHint();
  $('#bkAll').onchange = (e) => { body.querySelectorAll('.bkEmp').forEach((c) => { c.checked = e.target.checked; }); };
  const bkDays = [...body.querySelectorAll('.bkDay')];
  bkDays.forEach((b) => { b.onclick = () => b.classList.toggle('on'); });
  const setBkDays = (pred) => bkDays.forEach((b, i) => b.classList.toggle('on', !!pred(i)));
  $('#bkWeekdays').onclick = () => setBkDays((i) => i < 5);
  $('#bkAllWeek').onclick = () => setBkDays(() => true);
  $('#bkClearDays').onclick = () => setBkDays(() => false);
  $('#bkGo').onclick = async () => {
    const employeeIds = [...body.querySelectorAll('.bkEmp')].filter((c) => c.checked).map((c) => Number(c.value));
    const dates = bkDays.filter((b) => b.classList.contains('on')).map((b) => b.dataset.bkdate);
    const errEl = $('#bkErr'); errEl.textContent = '';
    if (!employeeIds.length) { errEl.textContent = 'Pick at least one employee.'; return; }
    if (!dates.length) { errEl.textContent = 'Pick at least one day.'; return; }
    try {
      const r = await api('/api/manager/shifts/bulk', { method: 'POST', body: { employeeIds, dates, siteId: Number($('#bkSite').value), startTime: $('#bkStart').value, endTime: $('#bkEnd').value } });
      schedFlash = `Created ${r.created} shift${r.created === 1 ? '' : 's'}${r.skipped ? ` (${r.skipped} duplicate${r.skipped === 1 ? '' : 's'} skipped)` : ''}`;
      toast(schedFlash + ' ✓');
      redraw();
    } catch (e) { errEl.textContent = e.message; }
  };
  // Day detail: who's scheduled at each location that day, then —
  // clearly separated — who is NOT scheduled (the call-off cover
  // list). Scoped to THIS tab's team throughout: the scheduled lists
  // carry only this team's shifts, and the not-scheduled names are
  // this team's active crew (filtered from the manager-only
  // notScheduled map in the shifts payload; fall back to computing
  // from the loaded roster + shifts if a payload ever lacks it).
  const drawDayDetail = (dk) => {
    const box = $('#dayDetail');
    const dayShifts = teamShifts.filter((s) => s.date === dk);
    // Night shifts from the day before that run into this morning:
    // shown as light continuation lines under their site so the
    // early-morning coverage is visible on this day too.
    const prevD = new Date(dk + 'T12:00:00'); prevD.setDate(prevD.getDate() - 1);
    const prevKey = dateKey(prevD);
    const contShifts = teamShifts.filter((s) => s.date !== dk && shiftIsOn(s) && (s.endDate === dk || s.date === prevKey));
    const bySite = new Map();
    for (const s of dayShifts) {
      if (!bySite.has(s.siteId)) bySite.set(s.siteId, { name: s.siteName, rows: [] });
      bySite.get(s.siteId).rows.push(s);
    }
    const sitesHtml = [...bySite.values()].sort((a, b) => a.name.localeCompare(b.name)).map((g) => `<h4>${esc(g.name)}</h4>${g.rows.sort((a, b) => a.start.localeCompare(b.start)).map((s) => `<div class="row"><div><strong>${esc(s.employeeName)}</strong> · ${shiftRangeText(s)} · ${hrsText(shiftDurMin(s))}${s.note ? ' · ' + esc(s.note) : ''}</div></div>`).join('')}`).join('');
    const contBySite = new Map();
    for (const s of contShifts) {
      if (!contBySite.has(s.siteId)) contBySite.set(s.siteId, { name: s.siteName, rows: [] });
      contBySite.get(s.siteId).rows.push(s);
    }
    const contHtml = [...contBySite.values()].sort((a, b) => a.name.localeCompare(b.name)).map((g) => `<h4>${esc(g.name)}</h4>${g.rows.sort((a, b) => a.start.localeCompare(b.start)).map((s) => `<div class="row"><div class="muted"><strong>${esc(s.employeeName)}</strong> — night shift until ${s.end} (started ${s.date})</div></div>`).join('')}`).join('');
    let off = (sch.notScheduled || {})[dk];
    if (off) off = off.filter((e) => e.team === team);
    if (!off) {
      const busy = new Set([...dayShifts, ...contShifts].map((s) => s.employeeId));
      off = teamEmps.filter((e) => !busy.has(e.id)).map((e) => ({ id: e.id, name: e.name, team: e.team })).sort((a, b) => a.name.localeCompare(b.name));
    }
    const offHtml = !teamEmps.length ? '<p class="muted">No active crew.</p>'
      : !off.length ? '<p class="muted">Everyone is scheduled this day.</p>'
      : off.map((e) => `<div class="row"><div><strong>${esc(e.name)}</strong> <span class="pill">${e.team === 'janitorial' ? 'Janitorial team' : 'GC team'}</span></div></div>`).join('');
    box.innerHTML = `<div class="card"><h3>${new Date(dk + 'T12:00:00').toLocaleDateString([], { weekday: 'long', month: 'long', day: 'numeric' })}</h3>
      ${dayShifts.length ? sitesHtml : '<p class="muted">No shifts scheduled this day.</p>'}
      ${contHtml}
      <div style="border-top:1px solid var(--line);margin-top:12px;padding-top:10px"><h3>Not scheduled this day</h3>
      <p class="muted">Available to call for cover</p>
      ${offHtml}</div></div>`;
    box.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  };
  body.querySelectorAll('[data-day]').forEach((el) => { el.onclick = () => drawDayDetail(el.dataset.day); });
  // Shift edit, opened by tapping a chip. The editor keeps the full
  // employee list (a shift can be reassigned across teams; it then
  // shows up in that team's tab).
  const openShiftEdit = (s) => {
    $('#shiftEdit').innerHTML = `<div class="card"><h3>Edit shift — ${esc(s.employeeName)}, ${s.date}</h3>
      <label>Employee</label><select id="seEmp">${emps.employees.map((e) => `<option value="${e.id}" ${e.id === s.employeeId ? 'selected' : ''}>${esc(e.name)}</option>`).join('')}</select>
      <label>Site</label><select id="seSite">${sts.sites.map((x) => `<option value="${x.id}" ${x.id === s.siteId ? 'selected' : ''}>${esc(x.name)}</option>`).join('')}</select>
      <label>Date</label><input id="seDate" type="date" value="${s.date}">
      <div class="row"><div><label>Start</label><input id="seStart" type="time" value="${s.start}"></div><div><label>End</label><input id="seEnd" type="time" value="${s.end}"></div></div>
      <div class="muted" id="seHint"></div>
      <label>Note</label><input id="seNote" value="${esc(s.note)}">
      <div class="row"><button id="seSave">Save</button><button class="danger" id="seDel">Remove shift</button></div></div>`;
    const updSeHint = () => { const el = $('#seHint'); if (el) el.textContent = shiftHintText($('#seStart').value, $('#seEnd').value); };
    $('#seStart').oninput = updSeHint; $('#seEnd').oninput = updSeHint; $('#seStart').onchange = updSeHint; $('#seEnd').onchange = updSeHint; updSeHint();
    $('#seSave').onclick = async () => { try { await api('/api/manager/shifts/' + s.id, { method: 'PUT', body: { employeeId: Number($('#seEmp').value), siteId: Number($('#seSite').value), date: $('#seDate').value, start: $('#seStart').value, end: $('#seEnd').value, note: $('#seNote').value } }); redraw(); } catch (e) { toast(e.message, 6000); } };
    $('#seDel').onclick = async () => { await api('/api/manager/shifts/' + s.id, { method: 'DELETE' }); redraw(); };
    $('#shiftEdit').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  };
  body.querySelectorAll('[data-shift]').forEach((el) => { el.onclick = (ev) => {
    ev.stopPropagation();
    const s = sch.shifts.find((x) => x.id === Number(el.dataset.shift));
    if (s) openShiftEdit(s);
  }; });
  // Tapping an empty part of a cell (or its ＋) opens Add Shift
  // prefilled with that employee + date.
  body.querySelectorAll('[data-addcell]').forEach((el) => { el.onclick = () => {
    const [eid, dk] = el.dataset.addcell.split('|');
    const empSel = $('#shEmp'); if (empSel) empSel.value = eid;
    const dateSel = $('#shDate'); if (dateSel) dateSel.value = dk;
    $('#shAdd').scrollIntoView({ behavior: 'smooth', block: 'center' });
    toast('Add shift — employee and date are set; pick the site and times');
  }; });
}

// ---------------- manager: team (crew) ----------------
// All crew management lives in this tab (moved out of Setup): the
// employee list, Add employee, Edit (name, PIN set/clear, GC /
// Janitorial team), activate/deactivate, the Show PIN reveal (per
// person, plus the one-tap Show all PINs reveal), and the
// personal-link actions. Same endpoints and behavior as ever —
// this is a UI relocation only.
async function drawTeam() {
  const body = $('#mgrBody');
  const emps = await api('/api/manager/employees');
  body.innerHTML = `
    <div class="card"><h3>Crew</h3>
      <p><button class="small secondary" id="showAllPins">Show all PINs</button> <span class="muted">See everyone's PIN at once — for when they forget and call you.</span></p>
      ${emps.employees.map((e) => `<div class="row"><div><strong>${esc(e.name)}</strong> ${e.role ? '· ' + esc(e.role) : ''} <span class="pill">${e.team === 'janitorial' ? 'Janitorial team' : 'GC team'}</span> ${e.hasPin ? '· PIN set' : ''} ${e.active ? '' : '· <span class="err">inactive</span>'}<br>
      <span class="muted" id="link-${e.id}"></span><span class="muted" id="pin-${e.id}"></span>${e.hasPin && !e.pinViewable ? '<br><span class="muted">PIN not viewable (set before this update) — set a new PIN to make it viewable.</span>' : ''}</div>
      <div class="fix"><button class="small secondary" data-link="${e.id}">Show personal link</button>${e.hasPin && e.pinViewable ? ` <button class="small secondary" data-showpin="${e.id}">Show PIN</button>` : ''} <button class="small secondary" data-editemp="${e.id}">Edit</button></div></div>
      <div id="empedit-${e.id}"></div>`).join('')}
      <h4>Add employee</h4>
      <label>Name</label><input id="neName"><label>Role</label><input id="neRole"><label>PIN (optional)</label><input id="nePin" inputmode="numeric">
      <label>Team</label><select id="neTeam"><option value="gc">GC team</option><option value="janitorial">Janitorial team</option></select>
      <p class="muted">GC team gets everything, including work orders. Janitorial team gets clock-in, schedule, hours and field reports — no work orders at all.</p>
      <p class="muted">Set a PIN so the employee can also log in from any phone with the Employee tab.</p>
      <button id="neAdd">Add employee</button></div>`;
  $('#neAdd').onclick = async () => { try { await api('/api/manager/employees', { method: 'POST', body: { name: $('#neName').value, role: $('#neRole').value, pin: $('#nePin').value || undefined, team: $('#neTeam').value } }); drawTeam(); } catch (e) { toast(e.message, 6000); } };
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
  body.querySelectorAll('[data-showpin]').forEach((b) => { b.onclick = async () => {
    const el = $('#pin-' + b.dataset.showpin);
    if (el.dataset.shown) { el.textContent = ''; delete el.dataset.shown; b.textContent = 'Show PIN'; return; }
    try {
      const r = await api('/api/manager/employees/' + b.dataset.showpin + '/pin');
      if (r.viewable) { el.innerHTML = `<br>PIN: <strong>${esc(r.pin)}</strong>`; el.dataset.shown = '1'; b.textContent = 'Hide PIN'; }
      else el.innerHTML = '<br>PIN not viewable (set before this update) — set a new PIN to make it viewable.';
    } catch (e) { toast(e.message, 6000); }
  }; });
  // Show all PINs: one tap reveals the PIN on every row that has a
  // viewable one (same spot as the per-person reveal); rows without
  // a viewable PIN are untouched. Tapping again hides them all, and
  // leaving the tab hides them too (the tab redraws from scratch).
  // Per-person Show/Hide PIN keeps working independently either way.
  const showAllBtn = $('#showAllPins');
  if (showAllBtn) showAllBtn.onclick = async () => {
    if (showAllBtn.dataset.shown) {
      emps.employees.forEach((e) => { const el = $('#pin-' + e.id); if (el) { el.textContent = ''; delete el.dataset.shown; } });
      body.querySelectorAll('[data-showpin]').forEach((b) => { b.textContent = 'Show PIN'; });
      delete showAllBtn.dataset.shown; showAllBtn.textContent = 'Show all PINs';
      return;
    }
    try {
      const r = await api('/api/manager/employees/pins');
      r.pins.forEach(({ id, pin }) => {
        const el = $('#pin-' + id);
        if (!el) return;
        el.innerHTML = `<br>PIN: <strong>${esc(pin)}</strong>`; el.dataset.shown = '1';
        const b = body.querySelector(`[data-showpin="${id}"]`);
        if (b) b.textContent = 'Hide PIN';
      });
      showAllBtn.dataset.shown = '1'; showAllBtn.textContent = 'Hide all PINs';
    } catch (e) { toast(e.message, 6000); }
  };
  body.querySelectorAll('[data-editemp]').forEach((b) => { b.onclick = () => {
    const e = emps.employees.find((x) => x.id === Number(b.dataset.editemp));
    const box = $('#empedit-' + e.id);
    box.innerHTML = `<div class="card"><label>Name</label><input id="eeName" value="${esc(e.name)}">
      <label>Role</label><input id="eeRole" value="${esc(e.role)}">
      <label>Team</label><select id="eeTeam"><option value="gc" ${e.team !== 'janitorial' ? 'selected' : ''}>GC team</option><option value="janitorial" ${e.team === 'janitorial' ? 'selected' : ''}>Janitorial team</option></select>
      <p class="muted">Switching to Janitorial removes work-order access right away; their past job time and receipts stay on the work orders.</p>
      <label>New PIN (blank = keep${e.hasPin ? ', current PIN is set' : ''})</label><input id="eePin" inputmode="numeric">
      <label class="row"><input type="checkbox" id="eeClear" style="width:auto"> Remove PIN</label>
      <label class="row"><input type="checkbox" id="eeActive" style="width:auto" ${e.active ? 'checked' : ''}> Active</label>
      <button id="eeSave">Save</button></div>`;
    $('#eeSave').onclick = async () => { await api('/api/manager/employees/' + e.id, { method: 'PUT', body: { name: $('#eeName').value, role: $('#eeRole').value, team: $('#eeTeam').value, pin: $('#eePin').value || undefined, clearPin: $('#eeClear').checked, active: $('#eeActive').checked } }); toast('Employee updated ✓ — applies everywhere'); drawTeam(); };
  }; });
}

async function drawSetup() {
  const body = $('#mgrBody');
  const [mset, fprof] = await Promise.all([api('/api/manager/settings'), api('/api/manager/field-profile')]);
  body.innerHTML = `
    <div class="card"><h3>Field work profile</h3>
      ${fieldProfileCardHtml(fprof)}
    </div>
    <div class="card"><h3>Manager password</h3>
      <label>Current password</label><input id="cpCur" type="password" autocomplete="current-password">
      <label>New password (at least 8 characters)</label><input id="cpNew" type="password" autocomplete="new-password">
      <label>Confirm new password</label><input id="cpConfirm" type="password" autocomplete="new-password">
      <button id="cpSave">Change password</button> <span class="err" id="cpErr"></span>
      <p class="muted">Changing your password signs out every other manager session; this one stays signed in. Forgot your password? The MANAGER_PASSWORD value in Render always works for Manager login — change it there to recover.</p>
    </div>
    <div class="card"><h3>Payroll — workweek</h3>
      <label>Workweek starts on</label>
      <select id="wwStart">${['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'].map((n, i) => `<option value="${i}" ${i === (mset.workweekStart ?? 0) ? 'selected' : ''}>${n}</option>`).join('')}</select>
      <button id="wwSave">Save workweek start</button>
      <p class="muted">California overtime is figured by workweek: over 40 regular hours in a workweek is overtime, and working all 7 days of a workweek makes the 7th day overtime/double time. Reports are calculated from the punches, so changing this recalculates every pay period right away.</p>
    </div>`;
  bindFieldProfileForm(fprof, () => drawSetup());
  $('#cpSave').onclick = async () => {
    const errEl = $('#cpErr');
    if ($('#cpNew').value !== $('#cpConfirm').value) { errEl.textContent = 'The new passwords do not match.'; return; }
    try {
      await api('/api/manager/change-password', { method: 'POST', body: { currentPassword: $('#cpCur').value, newPassword: $('#cpNew').value } });
      $('#cpCur').value = ''; $('#cpNew').value = ''; $('#cpConfirm').value = '';
      errEl.textContent = '';
      toast('Manager password changed ✓');
    } catch (e) { errEl.textContent = e.message; }
  };
  $('#wwSave').onclick = async () => { try { await api('/api/manager/settings', { method: 'PUT', body: { workweekStart: Number($('#wwStart').value) } }); toast('Workweek start saved ✓ — pay periods recalculated'); } catch (e) { toast(e.message, 6000); } };
}

boot().catch((e) => { app.innerHTML = '<div class="card"><p class="err">' + esc(e.message) + '</p></div>'; });
