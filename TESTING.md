# Testing — actual results

Verified locally on 2026-12-02 (Node v24.22.1) with `npm test`
(`test/run-tests.js`). The suite spawns the real server on a test port
(18741) with a throwaway data directory, a test manager password,
`PUBLIC_BASE_URL` pointed at itself, `NTFY_BASE_URL` pointed at a
local stub server that records the app's alert POSTs, and
`TRANSLATE_BASE_URL` pointed at a local stub that returns deterministic
pseudo-translations (`EN(…)` / `ES(…)`) and can be taken "down" on
demand — **tests never touch the real network**. It then drives the
server over HTTP the way phones and the manager browser would.
**880 checks passed, 0 failed.**

- **Individual hours reports + GC/Janitor Hours tabs (2026-12-02):**
  the single Pay Period tab split into **GC Hours** and **Janitor
  Hours** (two companies in one app — tables, totals, CSV exports and
  report dropdowns never mix), and each Hours tab gained an
  **Individual report** card (one crew member, custom From/To dates,
  **Download CSV** / **Download PDF** via the new manager-only
  `GET /api/manager/reports/employee-hours`). Fixtures (Jan 2027,
  Sunday workweeks): a GC employee works Mon–Wed 8h before the range,
  Thu Jan 14 with a 30-min lunch (8 paid), Fri 8h, Sat Jan 16 8h — so
  a report for Jan 14–16 (range starts mid-workweek) must total paid
  24 / reg 16 / OT 8, with Saturday split 0 reg / 8 OT because the
  pre-range days filled the weekly 40. Checks: the CSV header block
  (employee, M/D/YYYY range, workweek start), the exact Jan 14 and
  Jan 16 day rows, the TOTAL row, the Shift Detail section, and the
  totals agreeing with the Pay Period sheet for the same days; the
  PDF is a real download (%PDF, >800 bytes, lastname filename) whose
  text carries the name, range, 24.00 total and both section titles;
  a janitor's individual CSV totals 8 / 8; a no-punch range returns a
  valid zero report in both formats; from > to → 400, unknown
  employee → 404, impossible date → 400, missing/unknown format →
  400, 367-day range → 400, exactly 366 days → 200, no login and an
  employee device → 401. Team scoping: pay-period rows now carry
  `team`; `?team=gc` returns only GC rows with totals equal to the
  sum of the returned rows (janitor absent), `?team=janitorial` the
  mirror (GC absent), no parameter still returns both teams, and the
  team CSVs contain only their team with GC TOTAL / JANITORIAL TOTAL
  labels. Served-frontend checks: the tab bar carries GC Hours +
  Janitor Hours in the old Pay Period position (Team → Hours → GC
  Schedule) with no Pay Period tab, dispatch calls
  `drawPayPeriod('gc'|'janitorial')`, the fetch and CSV URLs carry
  `&team=`, and the Individual report card's dropdown is filtered by
  `e.team === team`. Two pre-existing tab-bar checks were updated to
  the new tab ids.
- **Site management moved: Setup → Customers tab (2026-12-02):** the
  entire **Job sites & NFC tags** card (site list, Add Site with the
  Customer dropdown, Edit site, Copy site link — same endpoints and
  behavior) was relocated out of Setup into the **Customers** tab,
  rendered below the customer list via a shared
  `jobSitesCardHtml`/`bindJobSitesCard` pair; Setup now keeps only
  Field work profile, Manager password and Payroll — workweek.
  Served-frontend checks: the Customers-tab source contains the whole
  card (all `ns*` add-form ids, `data-editsite`, `data-copysite`,
  edit-form `esCust`/`esSave`) and the list view renders + binds it;
  the Setup source contains NO site-management controls (no card
  heading, add form, edit or copy-link wiring) while keeping its
  three remaining cards; no stale references to managing sites in
  Setup remain ("Setup → Job sites", "or from Setup" gone; the site
  detail now points to "Customers → Job sites & NFC tags"). The
  earlier "Setup tab keeps its other cards" check was updated to the
  three remaining cards. API tests untouched — pure relocation, same
  pattern as the Crew → Team tab move.
- **On Site live "time on shift":** the manager board payload
  (`GET /api/manager/board`) now carries `shiftStart` per on-site
  employee — the current shift's clock-in instant, taken from the
  'in' punch `statusOf` tracks in recorded (seq) order — alongside
  the existing `since` (the current status start: the lunch_start /
  break_start instant when on lunch/break). Checks: a working
  employee's `shiftStart` and `since` both equal the clock-in
  instant; on lunch, `since` moves to the lunch start while
  `shiftStart` stays at the clock-in; same on break; an employee
  clocked in 26 hrs 10 min ago (yesterday) reports that exact
  `shiftStart` — no same-day reset. The friendly formatter
  (`fmtDuration` in `public/app.js`) is unit-tested by extracting
  the real function from the served file and evaluating it:
  0 → "0 min", 42/59 min, "1 hr 0 min" / "1 hr 5 min" (singular
  hr), "3 hrs 25 min", >24h keeps accumulating ("26 hrs 10 min"),
  partial minutes floor, negatives clamp to "0 min". Served-`app.js`
  checks: the On Site rows render `.onsite-dur` spans via
  `onSiteDurations` ("on shift" always, "on lunch" / "on break"
  when applicable), and a 30-second ticker
  (`setInterval(updateOnSiteDurations, 30000)`, started by
  `startBoardTicker`) rewrites only those spans' text.
- **Scheduler redesign — two team tabs, roster grid, bulk assign:**
  the single manager **Schedule** tab is replaced by **GC Schedule**
  and **Janitor Schedule** tabs in the same tab-bar position (after
  Pay Period, before Work as GC), dispatching to
  `drawSchedule('gc' | 'janitorial')`. Served-`app.js` checks: no
  single `schedule: 'Schedule'` tab remains; the roster grid filters
  its rows to the tab team's active employees and its shifts to
  those employees; shift chips (`class="shift chip" data-shift=`)
  are big tap targets wired to the existing editor (with
  `stopPropagation`, so chip taps and day taps never collide); empty
  cells carry `data-addcell` and prefill Add Shift with that
  employee + date; the day detail's not-scheduled list is filtered
  to the tab's team. **Bulk assign** (`POST /api/manager/shifts/bulk`,
  manager-only): creates the full Cartesian product (2 employees ×
  3 days = 6 ordinary shift records, visible in the manager payload
  and in the employee's own schedule with an unchanged payload
  shape — still no `notScheduled` key); re-submitting skips exact
  duplicates and counts them (0 created / 6 skipped); a partial
  overlap creates only the missing combinations (2 created /
  2 skipped); an overnight bulk shift (22:00 → 06:00) is stored
  `overnight` with `endDate` +1 and 480 duration minutes; empty
  employee/day selections, end == start, an unknown employee, an
  inactive employee, and an unknown site are all 400; a
  202-combination request is rejected with the 200-limit message;
  an employee device gets 401. Scheduled shifts are not
  history-logged (unchanged), so bulk creates write no history.
- **Single-site adoption of an existing site:** creating a
  single-site customer whose name matches an unassigned site (or
  switching multi→single with a same-name unassigned site) **links**
  that site — no duplicate; tag, coordinates and radius intact.
  Manual flow (`POST /api/manager/customers/:id/adopt-site`, from the
  detail's "Use an existing site instead" action): links the chosen
  unassigned site; the replaced blank auto-site is **deleted** when
  unreferenced and **deactivated** when a shift references it; a
  multi-site customer → 400, another customer's site → 400. The
  Oakwood scenario is proven end-to-end on a fresh seeded server:
  seeded Oakwood Club site (tag `53:02:…`, 37.8901/−122.1491, 500 ft)
  + new single-site customer "Oakwood Club" → exactly one Oakwood
  site afterwards, assigned, tag/coords intact. The no-match case
  still auto-creates the blank site (covered by the single-site
  section below).
- **Manager session sliding inactivity timeout:** sessions now track
  `lastSeen`; 30 idle minutes (test window shrunk via `MGR_IDLE_MS`
  on a spawned server) expire the session while activity inside the
  window keeps it alive past a full window's total span (sliding
  proof); after expiry `/api/manager/session` reports
  `authed: false` and manager APIs return 401. The login cookie
  carries `Max-Age=604800` (7 days) so the browser never cuts a
  session before the server rule.
- **Night shifts (PM → AM, ends next day):** a shift whose end is
  earlier than its start is stored `overnight: true` with
  `endDate = date + 1` and correct duration (22:00 → 06:00 = 480 min /
  8 hrs, exposed as `durationMinutes`/`durationHours` on every shift
  payload); end **equal** to start is still 400. Checks: overnight
  create + fields; listed once under its start day; spills into a
  next-day-only range query (the day detail's continuation source);
  `notScheduled` excludes the night worker on **both** the start day
  and the following day while an uninvolved employee is still listed;
  the employee's own schedule carries the overnight fields; editing a
  same-day shift into an overnight one (20:00 → 01:00 = 5 hrs,
  endDate +1) and back clears the flag correctly; edit to
  end == start → 400. Served-`app.js` checks: the "(next day)" label
  (`shiftRangeText`), the "night shift until … (started …)"
  continuation line, and the live Add/Edit form hint ("Ends next
  day — … total", `shHint`/`seHint`).
- **Schedule day detail — not-scheduled (call-off cover) list:** the
  manager shifts payload (`GET /api/manager/shifts`) now carries a
  `notScheduled` map: for every day in the requested range, the
  active employees with **no shift at any site that day**, as
  `{id, name, team}` sorted by name. Checks: a GC and a Janitorial
  cover candidate appear with their team data; an employee with a
  shift that day is excluded; an inactive employee never appears;
  entries carry no PIN/record internals; a day where every active
  employee is scheduled returns an empty list. The employee payload
  (`/api/me/schedule`) has **no** `notScheduled` key — employees
  never see who else is off. Served-`app.js` checks: tappable days
  (`data-day` + `drawDayDetail`), the "Not scheduled this day"
  section with the "Available to call for cover" caption, and the
  "Everyone is scheduled this day." / "No active crew." edge lines.
- **Manager Team tab (crew management moved out of Setup):** the
  served `app.js` tab bar carries a **Team** tab between Customers
  and Pay Period, dispatched to `drawTeam`; the `drawTeam` source
  contains the entire Crew section (employee list, Add employee form
  with team dropdown, Edit with PIN/team/**Active** toggle, Show PIN
  wiring, personal-link actions), and the `drawSetup` source contains
  **none** of those controls while keeping its other cards (Job
  sites, Field work profile, Manager password, Payroll — workweek).
  No `Setup → Crew` string remains anywhere in the served app; the
  field-work Janitorial warnings now point at the Team tab. Pure UI
  relocation — every crew API/functional check below is unchanged
  and still passes.
- **NFC tap regression (GC must never be tap-gated):** a request
  carrying BOTH a janitorial device token and a GC PIN-login session
  resolves to the GC session — `/api/me` identity + `tagTapRequired:
  false`, and clock-in/out at tagged Oakwood succeed with no tap as
  the GC employee (device-only requests still resolve to the device
  owner). On a seeded server whose field record is on the
  **Janitorial team**, a GC-mode field session reports
  `tagTapRequired: false` and punches in/out at a tagged site with
  no tap, while janitor mode on the same record stays tap-gated
  (403 `tag_tap_required`) — the mode governs. Static shell checks:
  `GET /` and `GET /app.js` carry `Cache-Control: no-cache`; the
  served app.js renders the Scan NFC button only for tap-gated
  sessions and checks the explicit session before the device
  binding at boot; `sw.js` uses the versioned `clockin-v2` cache
  with activate-time deletion of old caches.

## What was verified

- **Field work modes (Work as GC / Work as Janitor), always his own
  name:** the field profile starts unset (payload reads null with the
  default field name "Rafael" and carries **no employee list**);
  minting requires a manager login (no cookie → 401, an employee
  credential → 401); posting an `employeeId` to the field-profile
  endpoint (picking someone else) → 400 and changes nothing. The
  **first field entry auto-creates** his own record — named Rafael,
  GC team, exactly one new employee — and mints the session at once.
  A GC-mode field session mints a normal `emp=` cookie whose payload
  carries `fieldMode: 'gc'` and `canWorkOrders: true`; entering the
  mode is history-logged as `field_session_started`. Its punches obey
  the real rules (GC mode: photo + fence, NO tag tap — the tap binds
  Janitorial sessions only; no photo → 400) and are ordinary employee
  punches (`managerEntry: false`); the janitor-mode session for the
  same record stays tap-gated (no tap → 403 `tag_tap_required`).
  reports file fine; a work order assigned to the profile can be
  job-clocked and completed end to end. A janitor-mode session for
  the SAME record reports `canWorkOrders: false`, sees an empty WO
  list, 404 on WO detail and 403 on WO actions, while punches and
  reports still land on the same record; the earlier GC session is
  unaffected (mode is per-session); logout kills the session. Saving
  his field name renames his own record (same id; empty name → 400),
  and repeated entries in both modes never duplicate the record
  (exactly one "Rafael"). On seeded servers whose field pointer sits
  on **someone else's** record: the profile payload shows that person
  with `ownProfile: false`; saving a name does not rename them or
  steal the pointer; **Switch to my own profile** creates his own GC
  record named Rafael and leaves the other record untouched, after
  which janitor mode acts as Rafael; and entering a field tab
  directly in that state auto-creates his record rather than ever
  minting as the other person. Served `app.js` carries both tabs
  before Setup, the field-session/profile calls, the mode banner with
  Exit field work, a picker-free field UI (no `fpPick`/`fpUse`/
  `fpCreate`, no setup panel), the own-name Setup card ("Your field
  name" + "Switch to my own profile"), and no `/api/manager/preview`
  remnant (the cancelled read-only preview was never shipped; its
  only local trace, a payload builder refactor, was kept and its two
  dead builders removed).
- **Viewable PINs (manager reveal):** an employee created with a PIN
  reports `pinViewable: true` while no payload carries `pinEnc` or
  the PIN itself; `GET /api/manager/employees/:id/pin` with a manager
  session returns the PIN, and with an employee session, a device
  token, or no credential → 401. The `pinEnc` stored in `db.json` is
  AES-256-GCM ciphertext (`iv.tag.data` hex, never the plaintext) and
  the 64-hex-char key persists in `settings.pinKey`. Changing the PIN
  updates the revealed value, the old PIN stops logging in and the
  new one works (hash verification unchanged); no history entry for
  the employee contains a PIN value; clearing the PIN clears hash +
  `pinEnc` and the reveal then reports no PIN. On a seeded server, a
  **legacy** employee (salted hash only, no `pinEnc`) reports
  `pinViewable: false`, the reveal returns the not-viewable/legacy
  state, the legacy PIN still logs in via the hash, and setting a
  fresh PIN makes it viewable. Served `app.js` carries the **Show
  PIN** wiring and the "PIN not viewable (set before this update)"
  note.
- **Show all PINs (bulk reveal, 2026-12-02):** the Team tab carries
  a **Show all PINs** / **Hide all PINs** button wired to the new
  manager-only `GET /api/manager/employees/pins`. The bulk endpoint
  returns every viewable PIN at once as `{id, pin}` pairs (entries
  carry only those two keys) spanning both teams; employees with no
  PIN or a cleared PIN are absent, and on the seeded legacy server
  the hash-only employee is omitted until a fresh PIN is set, after
  which the bulk response includes it. Employee session, device
  token, or no credential → 401. The per-person reveal keeps working
  alongside it.
- **Manager report corrections:** a report filed by an employee (with
  a photo on disk) cannot be edited or deleted with an employee
  session or device token (401 — employees cannot correct their own
  reports); edit with an unknown site or an empty title → 400
  (validated before any mutation). A manager edit persists title,
  body, and site (with the site's name), stamps `editedAt`, and is
  history-logged as `report_edited` with field-level from→to. A
  **Spanish** report edit replaces the canonical text **and** the
  stored `titleEn`/`bodyEn` with the edited text (no stale
  translation; `translationPending` cleared). Delete removes the
  report from the manager list, writes a `report_deleted` history
  entry whose snapshot holds the full record including the photo
  file names, and deletes the photo file from disk; deleting again →
  404. Served `app.js` carries the Reports-tab Edit/Delete controls
  and the "Edited by manager" marker.
- **Tag flow (guided quick punch), 17 checks:** string-level checks on
  the served `app.js` prove the wiring — the flow state + `armTagFlow`
  exist; a resolved `?tag=` arms the flow **once per tag per page
  load** and an in-page NFC scan arms it too; the flow starts on the
  **photo step** (one big Take photo button, EN "Take photo" / ES
  "Tomar foto") and the photo step renders **before** the action
  buttons (photo-first ordering); the action buttons come only from
  the valid-actions table for the employee's current status; the
  resolved site name shows at the top of the flow; the flow's submit
  sends the **held photo with the chosen type** (and the tag's site)
  to `/api/punch`; the flow has **no PIN step** (the PIN is login-only)
  — picking an action submits, followed by a done step; the normal
  Clock In punch card has no PIN field either; cancel discards the
  held photo; and with no tag the normal Clock In punch card is
  untouched. The flow's exact server contract is then exercised over
  a **PIN session** (the path an unlinked phone takes after logging
  in with a tag pending): PIN login succeeds, the pending tag resolves
  to Oakwood, and clock-in/clock-out with the held photo and **no PIN
  in the punch** succeed, ending back at status off. **Not** exercised headlessly: the real camera capture,
  the physical NFC tap/scan, and the step-to-step DOM flow in a live
  browser — those remain manual-test items, as with all real-device
  behavior in this app.
- **Tag tap required for clock-in / clock-out (Janitorial sessions),
  34 checks:** at a tagged site, a **Janitorial** employee's clock-in
  **without a registered tap** is refused with `403` + code
  `tag_tap_required`; after `POST /api/tag-tap` the clock-in succeeds
  and **consumes** the tap (a clock-out on the same tap is refused; a
  fresh tap lets it through). An **out-of-fence rejection does not
  consume the tap** — the same tap authorizes the retry inside the
  fence. **Lunch/break punches need no tap** at all. A tap for one
  tagged site does not authorize a punch at another, and one
  employee's tap never authorizes another employee's punch. Sites
  **without a Tag ID** punch in/out with no tap, exactly as before,
  and **manager-entered punches are exempt** (missed-punch clock-in
  and manager clock-out at a tagged site succeed with no tap).
  `POST /api/tag-tap` requires an employee credential (401 without)
  and rejects an unknown tag (404). Expiry is proven on a **second,
  pre-seeded server** (Janitorial employee) whose database holds a
  tap backdated by 6 minutes: the punch is refused
  `tag_tap_required`, a fresh tap registers, and the punch then
  succeeds. Client wiring is asserted on the served `app.js` (both
  tag events call `/api/tag-tap`, the punch card shows the tap hint
  at tagged sites for tap-gated sessions, the done screen repeats
  it, and a `tag_tap_required` refusal surfaces the in-page scan
  action).
- **Tag tap team rule + punch GPS visibility, 10 checks:** a **GC**
  employee clocks in AND out at the tagged Oakwood site with **no
  tap at all** (photo + fence only), and an out-of-fence GC clock-out
  is still refused — the geofence applies to everyone. `/api/me`
  carries `tagTapRequired: true` for the Janitorial employee and
  `false` for the GC employee (a boolean; no team name on the
  payload), and the field-session mint payloads carry the same flag
  per mode (GC `false`, janitor `true`). The GC punch payload records
  the phone's **GPS coordinates** (`lat`/`lng` exactly as sent) plus
  `distanceFt`, and the manager **day-detail** payload carries the
  same fields; served `app.js` renders them in both manager punch
  views via `punchLocText` ("· 37.8901, -122.1491 · N ft from site")
  and gates the punch-card tap note on `tagTapRequired`.
- **Manager auth & seed:** wrong password rejected; login with the env
  `MANAGER_PASSWORD` works; Oakwood Club is seeded with lng **−122.1491**
  (negative), Tag ID `53:02:59:4D:74:00:01`, radius 500.
- **Personal-link binding:** manager link is `PUBLIC_BASE_URL/?me=<token>`;
  binding succeeds once; **the same link fails the second time**
  (single-use, token rotated); unknown NFC tag rejected; Oakwood resolves
  by its Tag ID.
- **Punch rules:** punch **without a photo rejected**; punch **without GPS
  rejected**; clock-in from San Francisco coords against the Oakwood fence
  **rejected as outside the geofence** (with distance in the message);
  clock-in inside the fence with a small test JPEG succeeds with
  `withinFence=true` and a stored photo; double clock-in rejected by the
  state machine; full sequence **in → lunch_start → lunch_end →
  break_start → break_end → out** all succeed; status returns to off;
  all 6 punches recorded for the day. (Oakwood is a tagged site; the
  main-flow employee is GC and therefore tap-exempt — the flow still
  registers a tap first, mirroring a tag-opened client, and the
  rejection checks run tap-free and get their own errors because for
  gated sessions the tap gate is checked after
  transition/photo/GPS/fence.)
- **Manager board & clock-out:** on-site list shows the employee with a
  clock-in photo; the manager can fetch the photo over HTTP (image
  content type); **manager clock-out succeeds** as a `MANAGER OVERRIDE`
  with no photo; a second clock-out for the same employee is refused
  ("isn't clocked in").
- **PINs (login-only):** employee record exposes `hasPin` only (no
  hash/PIN fields). The PIN gates **login only** — a punch by a
  PIN-having employee succeeds with **no pin field** (device token and
  PIN session alike), and a punch carrying a **wrong pin value** in the
  body still succeeds (the field is ignored, never checked). Login
  itself still requires the correct PIN (generic 401, lockout intact).
- **Scheduler:** shift with end **equal** to start rejected (an end
  *earlier* than the start is a night shift — see the night-shift
  section at the top); create/update/delete work; names resolve; the
  employee's own schedule endpoint returns their shift.
- **Pay-period math (known shift):** manager-entered punches for
  2026-11-10, 08:00–17:00 PST with lunch 12:00–12:30 and break
  15:00–15:15 → **gross 9.00, lunch 0.50, break 0.25, paid 8.50**,
  attributed to 2026-11-10 in the Nov 1–15 period, absent from Nov 16–30;
  CSV export contains crew totals. After a manager correction moving
  lunch_end to 13:00, the same period recalculates to **lunch 1.00,
  paid 8.00** — corrections flow through.
- **California overtime split (LC §510), 40 checks, Jan/Feb 2027
  scenarios:** daily splits (10h → 8/2/0; 13h → 8/4/1); five 9h days →
  40 reg / 5 OT (no pyramiding); five 8h + Sat 4h → 40 reg / 4 OT with
  the Saturday itself reclassified; four 10h days → 32 reg / 8 OT;
  seventh-day rule at 6h (0/6/0), 10h (0/8/2), and 14h (0/8/6) when all
  7 days of one workweek are worked; seven consecutive days spanning
  two workweeks (Thu–Wed) keeps normal daily splits; pay-period
  straddle — a workweek starting before the period with 34 (and 38)
  pre-period regular hours reclassifies the first in-period day to
  6 reg / 2 OT (resp. 2 reg / 6 OT), and the week row spans the whole
  workweek while summing in-period days only; a punch correction
  re-splits the day; the workweek-start setting (default Sunday)
  regroups the same punches under Monday start (48 reg / 8 OT →
  56 reg / 0 OT) and restoring Sunday restores the split; settings are
  manager-only and validated; CSV carries Regular/Overtime/Double-Time
  columns and per-week rows; employees see their own split via
  `/api/me/payperiod` (401 unlinked); reg+OT+DT = paid is asserted for
  every day, week, and period row checked.
- **Recorded-order state machine (regression test for a real earlier
  bug):** clock in → break_start → manager edits the clock-in timestamp
  to *after* the break_start → **break_end still succeeds**, because live
  status is derived from punches in recorded order, not timestamp order.
- **Punch corrections toolkit:** full edit of a punch (time **and** site
  in one save) persists, stamps `editedByManager`/`editedAt`, and moves
  the pay-period paid hours 8.50 → 9.50; editing the lunch pair's types
  to a break pair recalculates to lunch 0 / break 0.50 / paid 10.00.
  Invalid edits are rejected: bad type, unparseable time, unknown site,
  unknown employee (all 400), missing punch 404. Missed-punch adds
  validate employee/site/time the same way. **Close shift while the
  employee is on lunch** succeeds (manager-flagged out punch, no photo)
  and the open lunch ends at the out punch: gross 9, lunch 5, paid 4.
  The Pay Period **day-detail** endpoint groups the day's punches into
  one shift of 4 and carries the correction flags; **delete whole
  shift** removes all 4 (day-detail empties, the employee leaves the
  pay period), and deleting one punch updates pay immediately
  (lunch 5 → 0, paid 4 → 9). Every correction lands in the history log:
  `punch_edited` with field-level from→to (ts and siteId verified),
  `punch_added` / `shift_closed` / `punch_deleted` / `shift_deleted`
  with full snapshots (the shift delete snapshot holds all 4 punches).
  An employee device token gets **401 on every correction endpoint**
  (edit, delete punch, delete shift, add missed punch, close shift,
  day-detail), as does a logged-out request.
- **Outside-fence attempts & phone alerts (new):** the San Francisco
  clock-in that the geofence refuses creates **exactly one** attempt —
  the earlier missing-photo and missing-GPS refusals and all
  inside-fence punches in the same run create **none**. The attempt
  carries the right employee, site, punch type, a distance greater than
  the 500 ft fence, the recorded radius, and the supplied photo (which
  the manager can fetch over HTTP, image content type). The manager
  attempts endpoint requires login (401 without), returns the generated
  `clockin-alerts-…` topic and the ntfy base URL, and the topic does
  **not** appear on the public `/api/config` endpoint. The ntfy stub
  received exactly one POST to `/<topic>` for the attempt, with the
  `Title: Clock-in alert: outside geofence` header and a body naming
  the employee, site, distance, and fence. The **test-alert** endpoint
  also requires manager login, reports success, and POSTs
  `Test alert from your Clock In app` to the same topic.
- **Field reports:** an employee creates a report with a photo
  (status `submitted`); unknown site and missing title are rejected;
  the ntfy stub receives a **"New field report"** push naming the
  employee and title; the employee sees their own report; the manager
  list shows it with an unreviewed count; the manager can fetch the
  report photo; marking it **reviewed** stamps `reviewedAt`.
- **Monitor feed:** `GET /api/monitor/summary` returns **401** without
  a key and with a wrong key; the manager-only
  `GET /api/manager/monitor` returns a generated `monitor-<24 hex>`
  key; with the key (header or `?key=`) the summary lists the
  unreviewed report, and after review it no longer does; the key is
  asserted **absent** from the employee `/api/me` payload, the
  employee sites payload, and the public `/api/config`.
- **Work orders:** manager create resolves the assignee and defaults
  priority to normal; a past-due open order is flagged **overdue**;
  title-less create is rejected; only the assigned employee can open
  the order (another employee gets 404); Start moves it to
  `in_progress`. Manager edit (priority + due date), reassign, cancel,
  and reopen all verified.
- **Job clock:** clock-in works from **San Francisco coordinates**
  (outside the geofence — travel time counts) and records the GPS;
  `/api/me` shows the active session; clocking in on a second work
  order **auto-closes** the first session (marked, with an end time);
  clock-out ends a session and a second clock-out is refused; a
  manager close at/before the start is rejected, a close at +90
  minutes succeeds marked `managerClosed`, and the totals read
  **90 closed minutes / 1.50 total hours**; the manager can delete a
  session; clock-in on a completed order is refused.
- **Receipts:** employee adds a receipt (photo + $25.50) and the
  subtotal follows; amounts of 0, negative, and non-numeric are
  rejected, as is a missing photo; a manager-added receipt is
  attributed to "Manager" and brings the subtotal to $35.50; an
  employee cannot delete someone else's receipt (403); the manager
  can, and the subtotal drops back.
- **Completion + exports:** completion without a note is rejected;
  completion with note + photo succeeds, clears the overdue flag, and
  fires the **"Work order completed"** ntfy push. The **PDF** export
  requires manager login (401 without), starts with `%PDF`, and its
  text contains `TOTAL JOB TIME: 1.50 hours` and
  `MATERIALS SUBTOTAL: $35.50`, with receipt photos embedded as
  DCTDecode images; it was also rendered and text-extracted with
  pdfinfo/pdftotext outside the suite. The **Excel** export is a real
  `.xlsx`: the suite unzips it, parses the sheet XML, and asserts the
  Summary carries total hours 1.5 and subtotal 35.5, the Time Log has
  the TOTAL row, and Receipts lists the vendor + SUBTOTAL row; outside
  the suite it was additionally opened with **openpyxl** and all three
  sheets read back with correct values.
- **Explicit completion only:** after job clock-out, after adding a
  receipt, and after switching to another work order, the first order
  is verified still `in_progress`; a manager edit attempting
  `status: completed` is rejected with 400 and the status is unchanged.
  Only the employee's completion action completes it.
- **Manager deletes a work order, 30 checks:** a completed order and
  an in-progress order (reference photo at creation, an employee
  receipt, a manager gallery photo, an autosaved completion draft,
  and a job session **still running**) are deleted via
  `DELETE /api/manager/work-orders/:id`. Employee device token and
  no-auth deletes return **401**; an unknown id returns **404**, as
  does a second delete of the same order and the deleted order's
  detail and PDF export. After the delete: the employee's
  `/api/me` shows **no active job session**, the order is gone from
  the employee's list while a control order (with its receipt) is
  untouched, the order's drafts return empty, and the receipt,
  gallery, reference, and completion **photo files are gone from
  disk**. History holds exactly **one** `work_order_deleted` entry
  whose snapshot captures the order (with its reference photos), the
  session, the receipt, and the gallery photo — with the running
  session **closed at the deletion moment and marked
  managerClosed** inside the snapshot. The monitor summary lists
  neither deleted order nor the running session afterwards.
- **Manager closes a work order, 21 checks:** `POST
  /api/manager/work-orders/:id/close` with an employee device token
  or no auth returns **401**; an unknown id returns **404**. Closing
  an **open** order with a note lands it in `completed` with
  `closedByManager: true`, `completedBy: null`, the note stored as
  the completion note, and `completedAt` set; the monitor summary
  counts it among the last-24h completions, history holds one
  `work_order_closed` entry (status open → completed), and the PDF
  and Excel exports print **"Closed by manager"** as the completer.
  Closing it again returns **400**. Closing an **in-progress** order
  with a job session **still running** and a blank note defaults the
  note to "Closed by manager", ends the running session at the close
  moment marked `managerClosed` (record kept, employee's
  `/api/me` shows no active session), and the employee's list shows
  the order simply as completed. Reopening clears `closedByManager`
  and the completion stamp; closing a **cancelled** order returns
  **400**, and a manager edit still cannot set `status: completed`
  directly. Served `app.js` carries the Close button, note field,
  and the Closed-by-manager labels.
- **Drafts:** completion, receipt, and report drafts save via
  `PUT /api/me/drafts` and fetch back **intact**; a bad kind is
  rejected and a draft for someone else's work order is 404; saving a
  draft does **not** change the work order's status and writes **no**
  history entries (count compared before/after); submitting the
  receipt, the report, and the completion each **clears** the matching
  draft.
- **History / audit log:** 401 with no auth and **401 for an employee
  device token**; the per-work-order timeline contains created,
  session started/ended, receipt added, and completed entries; the
  deleted session's entry carries a **full snapshot** (matching id),
  as does the deleted receipt's (amount + vendor); an edit entry
  records **priority from `normal` to `urgent`**; text search finds
  entries by changed value ("Ace Hardware") and by actor name, returns
  empty for no match, and the `since` filter excludes older entries;
  `POST`/`DELETE` on the history endpoint return 404 (append-only).
- **Spanish:** the language preference persists on the employee record
  (`PUT /api/me/lang`, unsupported language rejected). A work order's
  Spanish title/description are **generated once on create and stored**
  (`ES(…)` from the stub); an ES employee sees the Spanish, an EN
  employee the original, and the payload carries **both** languages
  (the per-view toggle data). Repeat views make **zero** new
  translation calls (cache verified by counting stub hits), and
  viewing mutates nothing and never changes the saved preference. A
  Spanish report keeps its original and stores the English
  (`EN(…)` body/title) for the manager; same for a Spanish completion
  note and receipt note. With the translation stub **down**, a Spanish
  report and a work order are **still saved** with the original intact
  and `translationPending: true`; once the stub is back, a manager
  view **lazily retries** and both translations appear.
- **Multiple photos + multiple assignees:** a report with **3 photos**
  stores all three and serves every one back to the manager. A work
  order created with **two assignees** is visible to both; both run
  job sessions simultaneously (per-person rule); after manager closes
  (60 and 30 minutes), **per-tech totals read 1.00 h and 0.50 h with a
  1.50 h grand total**; zero assignees is rejected. One tech attaches
  2 photos with a caption, the other attaches 1 later (3 total), and
  history shows `photo_added` with count 2. The Excel Time Log groups
  sessions by tech with subtotal rows and a GRAND TOTAL row, the
  Summary lists the photo count, and the PDF shows the subtotals and
  embeds the work-order photos. Completion **by the second assignee**
  with 2 photos attached completes the order for both (5 photos in
  the gallery, `completedBy` naming the finisher), and an unassigned
  employee cannot add photos (404).
- **Reference photos (new):** a work order created with **2 reference
  photos** (`refPhotos` in the create call) carries them in the manager
  payload (`refPhotos` + `refPhotoCount`); the **assignee's payload
  includes them with photo URLs**, and the assignee can fetch the image
  over HTTP while an anonymous fetch gets **401**. The PDF export
  contains the labelled **REFERENCE PHOTOS / FROM CLIENT** section text
  and embeds both photos (≥2 DCTDecode images); the Excel Summary lists
  the reference-photo count. The manager adds a third reference photo
  later and deletes it again (count returns to 2), and history shows
  **`ref_photo_added`** (with `count.to === 2`) and
  **`ref_photo_deleted`** with a full snapshot.
- **Assign-to UI (new):** the served `app.js` is asserted to contain the
  create form's **Assign to** section markup (tab + live
  "people assigned" summary), the same Assign-to editor in the WO edit
  screen, the **Employee login tab** markup, and the Team tab Crew PIN
  hint text.
- **Employee PIN login (new):** the login takes a **typed name** +
  PIN — `GET /api/employees` **no longer exists (404**, as do all
  unmatched `/api/` paths; the roster is not exposed), and the served
  `app.js` is asserted to have a name text input and no picker/fetch
  of the old endpoint. An unknown name and a right-name/wrong-PIN both
  get the same **generic 401**; a name typed with different case and
  extra whitespace still matches. An employee with **no PIN** gets a
  400 saying the manager must set a PIN first; the correct PIN returns
  200 with an **`emp=` cookie** (not `mgr=`) and **no device token**.
  Two employees sharing one name are **disambiguated by PIN** (each
  PIN logs in its own Sam; a third PIN gets the generic 401). The
  session passes `/api/employee/session`, reads `/api/me` and My Work
  Orders, and gets **401 on manager endpoints**. Punches under the
  session still enforce the rules: no photo → 400, outside geofence →
  403, inside with photo + PIN → 200, clock-out → 200. After another
  employee PIN-logs in, their **personal link still binds** (login did
  not consume or rotate it). **Logout** kills the session (subsequent
  `/api/me` → 401). **Lockout:** 5 wrong PIN tries all return 401, and
  the 6th attempt — even with the **correct** PIN — returns **429**.
- **Manager Work Orders + Reports tabs (new):** the served `app.js` is
  asserted to contain the two new top-level manager tabs (**Work
  Orders** and **Reports**, the Reports label carrying the unreviewed
  count) and the dispatch entries for them; the `drawBoard` source is
  asserted to **no longer contain** the work-order create form or the
  field-reports card (while keeping the on-site, outside-fence, phone
  alerts, and monitoring cards), the `drawWorkOrders` source to contain
  the WO list + create form (moved, not copied), the `drawReports`
  source to contain the reports list + **Mark reviewed**, and the WO
  detail Back button to return to the Work Orders tab. (The overdue
  checks compute "yesterday" in `America/Los_Angeles` to match the
  server's `APP_TIMEZONE` — in UTC it flipped to LA-today between
  00:00–08:00 UTC and failed spuriously.)
- **Customers (new):** the customers endpoint requires manager login;
  the list starts empty with the seeded Oakwood site counted as
  **unassigned**, and the site payload shows `customerId: null` /
  `customerName: null` (no customer invented for existing data). A
  nameless customer is rejected; a full customer is created with zero
  rollups; a customer with **no sites deletes cleanly**, while deleting
  one **with sites returns 400** (reassign first). Sites can be created
  already assigned, assigned and unassigned via site edit (an unknown
  customer id is rejected), and history logs the customer creation plus
  the site change with **from → to customer names**. A two-site
  customer with a report on each site and work orders carrying closed
  sessions (60 + 30 minutes) and receipts ($20 + $5.50) rolls up to
  **2 sites / 2 open WOs / 2 unreviewed reports** in the list and
  **1.50 total hours / $25.50 materials** in the detail, with per-site
  totals of 1 h / $20 and 0.5 h / $5.50. Deactivation keeps history but
  assigning a site to an **inactive** customer is rejected. The
  employee sites payload shows the customer **name** while the payload
  text is asserted to contain **no** contact name, phone, email, or
  notes. The monitor summary's work orders and unreviewed reports carry
  `customerName`. The served `app.js` is asserted to contain the
  **Customers** tab and the Setup `nsCust`/`esCust` dropdowns.
  **Add-site from the customer profile (new):** the served `app.js`
  is asserted to render the **in-place** add-site form inside the
  customer detail (all of Setup's Add Site fields — name, address,
  latitude, longitude, the "Use my current location" helper,
  geofence radius, NFC Tag ID — plus the inline error span), to show
  the customer as a **locked label** with the create call posting a
  fixed `customerId` (no customer dropdown in the form), and to
  contain **no navigation to Setup** for add-site; the API call the
  form makes is then driven directly and the new site is verified in
  the customer's detail list and in the rollup (`siteCount` 3).
- **Customer office address, AP email, single-site type (new):** a
  multi-site customer is created with `officeAddress` + `apEmail` +
  `siteType: 'multi'` persisted and editable; a malformed AP email is
  rejected on create **and** edit (400), as is an unknown type. A
  **single-site** customer is born with its one site auto-created:
  name and address carried over from the customer (address falls back
  to `''` with no office address), 500 ft fence, no tag, active, and
  **latitude/longitude null**. Switching multi→single with **zero
  sites** auto-creates the same way (using the just-edited office
  address); single→multi keeps the site; multi→single **with** sites
  creates and deletes nothing. A punch at the null-location site
  fails cleanly with **"This site's location isn't set up yet"**
  (400 — no distance is ever computed against 0,0), and after the
  manager sets the site's coordinates the same employee clocks in
  and out normally. A site-less probe customer's office address and
  AP email (plus every customer's AP email) are asserted **absent**
  from the employee sites payload, as are the `officeAddress` /
  `apEmail` field names themselves. The served `app.js` is asserted
  to carry both forms' new fields and radio selectors, the
  **Location not set** badge, and the "Single-site customer — this is
  their only site" note. A legacy customer record without the new
  fields migrates to `''` / `''` / `'multi'` through the real
  `Store`.
- **Migration (new):** a hand-written legacy `db.json` with **no
  `customers` array and no `customerId` on its site** loads through the
  real `Store` and normalizes to `customers: []` and
  `customerId: null`.
- **Manager password (new):** change-password requires a manager
  session; a wrong current password gets 401 and a sub-8-character new
  password gets 400. After a successful change, **other manager
  sessions are invalidated** (401) while the changing session stays
  valid, and login with the new password works. A second change makes
  the previous in-app password stop working (401) while the newest
  works. The **`MANAGER_PASSWORD` env value still logs in** after the
  in-app password was changed twice (standing recovery credential), and
  both changes are history-logged as `password_changed` with the entry
  JSON asserted to contain **no password material**. The served
  `app.js` is asserted to contain the Setup password card and the
  recovery hint.
- **Teams — GC vs Janitorial (new):** a legacy `db.json` whose
  employees have no `team` loads everyone as **GC** (persisted). Create
  and edit validate the team (bad value → 400); omitting it defaults
  to GC. A work order assigned to a GC + a janitorial employee: the
  janitorial employee's list is **empty** and the detail is **404**,
  via **both** a device token and a PIN session; job-in, job-out,
  start, completion, receipt create, WO photo upload, and WO draft
  save/load/delete are all **403** on both credentials, and receipt
  delete is 403. The same janitorial employee still **clocks in/out,
  files a field report, saves a report draft, and loads schedule +
  pay period**. The GC assignee's flow (job-in → job-out → receipt)
  is untouched, and the manager payload marks the janitorial assignee
  `noAccess: true`. Switching the GC employee to Janitorial mid-flight
  cuts access immediately (list empty, detail 404, job-in 403, own
  receipt photo → 401) while the manager still sees their **past
  session + receipt** on the work order, the **Excel export** still
  contains their time, and **history** keeps their entries; switching
  back to GC restores the still-open work order and completion works.
- **Employee home tabs (new):** the served `app.js` is asserted to
  contain the sticky `#empTabs` bar (with a matching `#empTabs`
  sticky rule in `styles.css`) with the five tabs in order — Clock
  In, Work Orders, Reports, Schedule, My Hours — as separate
  show/hide sections defaulting to Clock In; the Work Orders tab
  button and section are behind the janitorial conditional (not
  rendered for that team), opening a work order sets the Work Orders
  tab, and EN + ES labels exist for every tab. The Team tab Crew team
  dropdowns (`neTeam`/`eeTeam`) and the create/edit assignee
  filtering + "(Janitorial — no access)" marker are likewise asserted
  in the served `app.js`.
- **Entry separation — no Manager option for employees, no team
  names for employees (new):** employee-facing payloads are asserted
  to carry **no team name/value at all**: bind, `/api/me`, PIN login,
  and the employee-session payload for BOTH teams contain
  `canWorkOrders` (true for GC, false for Janitorial) and no `team`
  key (and no "janitorial" string anywhere in the employee object),
  while the manager payloads keep the team as before. On the served
  `app.js`: the old login screen's Manager/Employee tabs are gone
  (`loginTabMgr`, `loginMgrPanel`, "Open Manager view", `mgrBtn` all
  absent); the `renderUnlinked` source contains no Manager option or
  "Manager" text at all; the `drawEmployee` source contains no
  Manager button/gate call and no team label or team value; the
  employee i18n team-name strings (`gcTeam`/`janitorialTeam`) are
  removed; the Work Orders tab keys off `canWorkOrders === false`;
  boot routes `/manager` (`MANAGER_ENTRY`) straight to the Manager
  gate; and the Board source carries the **Manager entrance**
  bookmark note pointing at `/manager`.
- **Frontend:** `GET /` and `GET /?tag=<Oakwood Tag ID>` (the tag-tap
  URL) both return the app page (SPA fallback), and **`GET /manager`,
  `GET /manager/`, and `GET /manager?tag=…` all return the app page
  with 200** (the manager entrance serves HTML, never the JSON 404).

## What could NOT be verified here

- **Real camera capture** on a phone (`capture="user"` file input is the
  standard mechanism and the server side — photo required, format/size
  validated, stored, served back — is fully tested with a real JPEG, but
  no physical phone camera was used).
- **A real NFC tap** (no physical tag/phone in the sandbox). The URL the
  tag will carry (`PUBLIC_BASE_URL/?tag=<Tag ID>`) and the server-side
  tag resolution are tested; the physical write must be done once per
  tag in NFC Tools and tap-tested on site.
- **Real GPS** on a device — geofence math is tested with real
  coordinates (site center vs. San Francisco), not a live phone fix.
- **The real translation service** — translation is verified only
  against a local stub speaking the Google gtx response format. The
  live free endpoint (and the MyMemory fallback) was not called from
  the test environment; if it is unreachable in production, the app
  degrades exactly as tested for the "down" case: originals saved,
  `translationPending` set, lazy retry on manager views.
- **The generated .xlsx in Microsoft Excel itself** — the file was
  fully parsed by the suite's own unzip/XML checks and by **openpyxl**
  (all three sheets, correct values), but not opened in the Excel
  desktop app.
- **Real ntfy.sh delivery to a phone** — alert POSTs are verified against
  a local stub with the exact topic path, headers, and body the real
  service receives, but no message was sent to ntfy.sh itself and no
  phone received a push in this environment. Use Manager → Phone alerts
  → **Send test alert** after subscribing to confirm end-to-end delivery.
- The built-in JSON store and in-memory sessions (manager + employee
  PIN-login) are sized for one crew/one server process; sessions and
  PIN-login lockout counters reset on server restart (log in again —
  no data is lost).
