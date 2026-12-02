# Employee Clock In and Out — Standalone

A standalone, publicly deployable version of the Anvil employee clock-in app.
Employees open it at a public web address on their **own phones** (mixed
iPhone/Android) — no Muse login, no app install, no kiosk. It is the same
workflow as the Muse version: NFC tag tap per job site, GPS geofence,
required photo on every punch, scheduler, and a pay-period hours sheet.

**Stack:** Node.js (≥18) with the built-in `http` module only — **zero npm
dependencies** — plus a small JSON-file data layer (`lib/store.js`) and
photo files on disk. That was chosen deliberately: `npm install` can never
fail, and it runs the same on any host that can run Node. (The data layer
is isolated in one module, so it can be swapped for SQLite later if volume
ever demands it.)

## Quick start (local)

```bash
cd employee-clock-in-standalone
cp .env.example .env     # edit MANAGER_PASSWORD and PUBLIC_BASE_URL
npm start                # → http://localhost:8080
```

No build step. No `npm install` needed (there are no dependencies).

Open it, go to **Manager**, log in with `MANAGER_PASSWORD`, then:

1. **Team tab:** add employees. For each one, tap **Show personal link**
   and text them the link. They open it **once** on their own phone — the
   phone is then bound to them permanently (single-use link; the manager
   can issue a **New link** if they change phones, which kills the old one).
   No employee ever types their name. **Set a PIN** for each employee too:
   with a PIN they can also log in from any phone via the **Employee** tab
   (see "Employee PIN login" below).
2. **Customers → Job sites & NFC tags** (below the customer list): Oakwood Club is already seeded (4000 Mount Diablo
   Blvd, Lafayette — lat 37.8901, **lng −122.1491**, 500 ft fence, Tag ID
   `53:02:59:4D:74:00:01`). Add more sites as needed; use **Use my current
   location** while standing on site to set the geofence center. ⚠️
   California longitudes are **negative** — a positive longitude puts the
   fence on the wrong side of the world and every punch gets refused.
3. **Program each NFC tag (one-time, physical):** entering a Tag ID in
   the app does **not** write the tag. In Customers → Job sites & NFC
   tags, tap **Copy site link** for
   the site, then in the free **NFC Tools** app: **Write → Add a record →
   URL/URI → paste the link → Write →** hold the blank NTAG213/216 tag to
   the phone (top edge on iPhone, middle of the back on most Androids).
   After that one write, any employee tapping the tag opens the app already
   set to that site. Test a tap before sticking the tag down; lock the tag
   only after testing (locking is permanent).

## How punching works

- Employee opens the app (or taps the site tag), picks/confirms the site
  (tag tap, Android in-app NFC scan, or the site picker), taps **Clock In /
  Lunch / Break / Clock Out**, takes a **front-camera photo** (required —
  the punch will not complete without it, and the server rejects photo-less
  punches), and the server checks their **GPS against the site's
  geofence — outside the radius is refused** for every punch type,
  clock-in included. Distance and the inside/outside verdict are stored
  on the record. **The employee's PIN is a login credential only** —
  it is never asked for at a punch or anywhere else inside the app;
  a linked phone (device token) or a PIN-login session is the
  credential, plus the photo and the in-fence GPS fix.
- **Tag flow (guided quick punch):** when a tag event resolves a site —
  the page loads with a `?tag=` link (an NFC tag tap) or an Android
  in-page NFC scan succeeds — and the phone is linked or a PIN session
  exists, the **Clock In** tab automatically enters a guided flow, no
  hunting through the page:
  1. **Photo** — one big **Take photo** button with the site name at
     the top. (A web page cannot open the camera without a tap, so
     this single button is the trigger — there is no way around that
     one tap.) Capturing the photo advances on its own; cancelling the
     camera stays on this step, and a punch is never submitted without
     a photo.
  2. **Pick the action** — big buttons for **only** the actions valid
     for the employee's current status (Clock in / Start lunch /
     End lunch / Start break / End break / Clock out). Picking one
     submits right away: GPS is read at that moment and the held photo
     rides along to the same `/api/punch` endpoint with the same
     server checks — outside the fence is refused and the attempt is
     logged with the photo, as always. (There is no PIN step — the
     PIN is used only to log in.) Back/cancel returns to the plain
     Clock In tab and discards the held photo.
  3. **Done** — a confirmation screen ("Clocked in — Oakwood Club,
     7:02 AM ✓"), then the app settles back to the normal Clock In tab
     showing the updated status (the **Done** button, or a few seconds
     on its own).
  The flow arms **once per tag event/page load** — redraws (language
  switch, a trip to the Manager view) never re-trigger it. Opening the
  app from the home-screen icon (no tag) shows the normal Clock In tab
  as always. If the phone isn't linked, the tag stays in the URL on
  the login screen; after a successful Employee PIN login the flow
  starts automatically with that site. The flow is the same for the
  GC and Janitorial teams.
- **Fresh tag tap required for clock-in / clock-out (tagged sites,
  Janitorial sessions only):** at a site that has a Tag ID, a
  **Clock In** or **Clock Out** punch from a **Janitorial** session —
  a Janitorial-team employee, or a field-work session in janitor
  mode — is accepted only if that employee has a registered tap of
  that site's tag within the last **5 minutes** — the tap proves the
  employee is physically at the tag. **GC sessions never need a
  tap** (GC team, or the manager in GC field mode): they punch with
  photo + in-fence GPS alone. For field-work sessions the MODE alone
  governs the gate — GC mode never requires a tap even when the
  field record's own team is Janitorial, and janitor mode always
  does. Credential precedence matches: an explicit session (PIN
  login or field-work mint) wins over a device binding saved on the
  same phone, so a phone bound to a tap-gated employee can never
  shadow a GC login. The app shell is served with
  `Cache-Control: no-cache` and the service-worker cache is
  versioned (`clockin-v2`, old caches deleted on activate), so a
  deployed fix actually reaches phones instead of a stale app.js
  lingering. The geofence applies to everyone, tap
  or not. Each tap authorizes exactly **one** punch: a successful
  punch consumes it, so clocking out needs its own fresh tap. The
  tap is registered automatically (`POST /api/tag-tap`, which
  resolves the tag server-side) whenever a tag event happens: the
  tag tap that opens the app (the `?tag=` link), an Android in-page
  NFC scan, or the pending tag after an Employee PIN login — the
  same events that arm the tag flow, so the flow just works for both
  teams. A tap-gated employee who opened the app from the home
  screen instead sees a hint on the punch card ("Clock in and clock
  out need a fresh tap of the site's NFC tag") and must tap the tag
  first; on Android the in-page **Scan NFC tag** button registers a
  tap too, and a refusal offers that scan right on the error. (The
  hint, and the flag behind it — `tagTapRequired` on the employee
  payload — follow the session: GC sessions never see tap messaging.
  It is a boolean, never a team name.) The refusal is a distinct
  `403` with code `tag_tap_required` ("Tap the site's NFC tag to
  clock in — the tap proves you're on site."). A **rejected** punch
  (wrong state, missing photo, no GPS, outside the fence) never
  consumes the tap — fix the problem and punch again on the same
  tap. **Lunch and break punches do not need a tap**, sites without
  a Tag ID are unaffected (photo + fence as always), and
  manager-entered punches (missed punch, close shift, corrections,
  overrides) are exempt — they never pass through the employee punch
  endpoint. Taps are stored in the database (`tagTaps`), so they
  survive restarts. Every punch also stores the phone's GPS
  coordinates, and the manager punch views (the Board's Recent
  punches and the Hours day drill-down) show them next to the
  distance from the site centre — "37.8901, -122.1491 · 120 ft from
  site" — so the manager can see where each punch came from.
- **Manager view** (reached only via the **`/manager`** entrance —
  see "Entry points" below): a tab bar with **On Site / Punches** (the board:
  who's on site now, with clock-in photos and a live **time on
  shift** on every row — "on shift 3 hrs 25 min", plus "on lunch
  18 min" / "on break 10 min" while the person is on one — ticking
  every 30 seconds without a page reload (the board payload carries
  the shift's clock-in instant as `shiftStart`; overnight workers
  still on the clock show their true elapsed, no same-day reset);
  recent punches with photo
  thumbnails, tap to enlarge; outside-fence attempts; phone alerts; the
  Muse monitoring key), **Work Orders**, **Reports**, **Customers**,
  **Team**, **GC Hours**, **Janitor Hours**, **GC Schedule**, **Janitor Schedule**, **Work as GC** and **Work as Janitor**
  (field-work modes — see "Field work" below), and **Setup**. The board also has the
  full punch-correction toolkit (next bullet). Employee editing
  (add/edit, PINs, team assignment, activate/deactivate, personal
  links) lives in the **Team** tab; all site management (the **Job
  sites & NFC tags** card: site list, add/edit site, Copy site link)
  lives in the **Customers** tab, below the customer list; the two **schedule tabs** — **GC Schedule** and
  **Janitor Schedule**, one per team — each show a Mon–Sun **roster
  grid** for that team only: rows are the team's active employees,
  columns the days of the week. Every shift is a big tappable chip —
  tap it to edit or remove it; tap ＋ in an empty part of a cell to
  add a shift for that person on that day; tap a day heading to open
  the day's detail: who's on at each location, plus a clearly
  separated **Not scheduled this day** list (that team's active
  employees with no shift anywhere that day, sorted by name with
  GC / Janitorial badges) so the manager can see at a glance who can
  be called in to cover a call-off (employees see "Your schedule
  this week" and never see the not-scheduled list). An **Assign
  shifts** panel bulk-creates shifts: pick a site, start/end times,
  any number of the team's employees, and any days of the displayed
  week (with **Weekdays** / **All week** shortcuts) — one submit
  creates every combination as an ordinary shift record, skipping
  exact duplicates and reporting how many were created and skipped
  (max 200 per assignment). The single Add Shift form remains in
  each tab as well.
  **Night shifts** are first-class: in Add/Edit Shift an end time
  *earlier* than the start time means the shift runs past midnight
  and ends the **next day** (10:00 PM → 6:00 AM = 8 hrs) — the form
  shows a live "Ends next day — 8 hrs total" hint as you type, and
  every schedule display reads "22:00–06:00 (next day)". The shift is
  listed under its start day; the following day's detail shows a
  light "<Name> — night shift until 6:00 AM (started <prior day>)"
  continuation line under its site, and the night worker counts as
  scheduled on **both** days in the not-scheduled cover list. An end
  time *equal* to the start time is still rejected (zero-length), and
  the **Hours tabs** are the pay sheets described below. Work orders and field
  reports have their **own tabs** (next section) — the **Reports** tab
  label shows the unreviewed count, e.g. "Reports (2)", when there is
  something waiting.
- **Punch corrections (manager-only, fully audited):** the manager can
  fix any clock-in/clock-out after the fact. **Edit any punch** — time,
  type, site, employee, note — from **On Site / Punches → Recent
  punches → Edit**, or from an **Hours tab → Punches** on a day, which
  opens that day's shifts with every punch listed. Edits are validated
  (real employee/site, valid type, parseable time), keep the punch's
  original recorded position (live status always follows recorded
  order, never the corrected timestamps), and stamp the punch
  `editedByManager` — shown in the UI with a **Manager correction**
  label. **Close shift** on the On Site list closes a forgotten
  clock-out at a manager-picked date/time (works even while the
  employee is on lunch/break — the pay math ends an open lunch/break
  at the out punch); the out punch is appended in recorded order and
  flagged as a manager correction, no photo. **Add a missed punch**
  (board card) does the same for any punch type. **Delete** removes a
  single punch (with confirm) or a **whole shift** — every punch of
  one shift, from the Hours day view, with confirm. Every
  correction (add / edit / delete / close shift / delete shift) is
  written to the manager-only **history log** with field-level
  from→to values for edits and full snapshots for deletes, and the
  pay-period sheet reflects corrections immediately because it is
  derived from the punches.
- **Pay periods** are the **1st–15th** and **16th–end of month**. Paid
  hours = shift time − lunch; breaks stay paid and are shown separately.
  Day-by-day breakdown, totals, and **CSV export** for payroll.
- **Hours tabs — one per team (GC Hours / Janitor Hours):** the old
  single Pay Period tab is split in two because GC and Janitorial are
  two different companies working in one app. Each tab shows the same
  pay-period sheet scoped to its team only: the table lists just that
  team's employees (with the per-day **Punches** drill-down), the
  totals row sums just that team, and **Export CSV** exports just that
  team. The endpoint is the same one as before —
  `GET /api/manager/payperiod?start=…&end=…` — with every employee row
  now carrying its `team`, plus an optional `&team=gc|janitorial`
  parameter that filters the rows **and** recomputes the totals (the
  CSV, generated from the filtered report, is scoped too, and its
  total row reads GC TOTAL / JANITORIAL TOTAL). With no `team`
  parameter the whole crew is returned, exactly as before.
- **Individual report (on both Hours tabs):** an **Individual report**
  card pulls ONE crew member's hours over a **custom date range**
  (the manager's example: 11/20/26 – 11/30/26) as a **CSV** or **PDF**
  download. The card's employee dropdown is scoped to the tab's team
  (inactive employees included, labelled); From/To are date pickers
  defaulting to the displayed pay period, and an invalid range is
  rejected inline. Endpoint (manager-only):
  `GET /api/manager/reports/employee-hours?employeeId=…&from=YYYY-MM-DD&to=YYYY-MM-DD&format=csv|pdf`
  — unknown employee 404; malformed dates, from > to, or a range over
  366 days 400. Both formats carry the same numbers, computed by the
  same overtime engine as the sheet, so they always agree with it:
  overtime is classified over **whole workweeks** even when the range
  starts or ends mid-week, and only in-range days are summed. Contents:
  a header (employee, range in M/D/YYYY, workweek start), a **Daily
  Summary** — one row per day with activity: date, site(s), first
  clock-in, last clock-out, lunch minutes, paid hours, and that day's
  Reg / OT / DT split — a **TOTAL** row (total paid, Reg, OT, DT), and
  a **Shift Detail** section with one row per shift (date, site, in,
  out, lunch minutes, paid hours; a clock-out past midnight is marked
  "(next day)"). A range with no punches downloads a valid zero report
  ("No hours recorded in this range."), not an error. Filenames are
  `<Lastname>-hours-<from>-to-<to>.<csv|pdf>`.
- **California overtime split (Labor Code §510)** — every paid hour in
  the Hours reports are classified **regular / overtime (1.5×) /
  double time (2×)**, per day, per workweek, and in the period totals
  (the CSV export carries the same columns plus a summary row per
  workweek, and employees see the split for their own days under
  **My pay period** on their home screen):
  - **Daily:** first 8 paid hours in a workday are regular, hours over
    8 up to 12 are overtime, hours over 12 are double time.
  - **Weekly:** regular hours over 40 in a workweek reclassify to
    overtime. Hours already classified as daily overtime/double time
    do not count toward the 40 — no pyramiding; each hour is paid
    once, at its highest rate. Reclassification is chronological:
    regular hours accumulate through the week and only the hours past
    40 move.
  - **Seventh consecutive day:** an employee who works **all 7 days of
    one workweek** gets, on the 7th day of work in that week, the
    first 8 hours at 1.5× and hours over 8 at 2× (this replaces the
    normal daily split for that day). Seven consecutive days spanning
    two workweeks does **not** trigger this.
  - Overtime is computed on **whole workweeks**, even when a workweek
    straddles a pay-period boundary; only the in-period days are
    summed into the period totals.
  - The **workweek start day** is a manager setting (**Setup →
    Payroll — workweek**, default **Sunday**). Because reports are
    derived from the punches, changing it recalculates every report
    immediately. Hours only — the app stores no pay rates, so no
    dollar amounts are computed.

## Entry points: employee app vs. the manager entrance

The app has **two separate entrances**, and they never mix:

- **Employee entry — `/`** (also personal links and NFC tag links):
  the employee experience only. An unlinked phone sees the Employee
  login below; a linked phone opens straight into the employee home.
  There is **no Manager tab, button, link, or text anywhere** in this
  UI — an employee (or anyone holding an employee link) has no way to
  even see the Manager login from here.
- **Manager entrance — `/manager`**: a private address that serves
  the same app but boots straight into the Manager gate (password
  login, or first-run setup when no password exists yet). After login
  it's the full Manager view, exactly as before; the manager session
  cookie is unchanged. Opening plain `/` with a manager session
  active still shows the employee UI — there is no shortcut from the
  employee side. The Manager **Board** shows a **Manager entrance**
  card with the bookmark address
  (`https://employee-clock-in.onrender.com/manager`) so it isn't lost.

## Employee PIN login

The employee login on the home screen is the fallback for a phone
that isn't linked (a new phone, a borrowed phone): the employee
**types their name** and enters
their **PIN** (`POST /api/employee/login` with `{name, pin}`). There is
deliberately **no name picker and no public employee list** — the old
`GET /api/employees` roster endpoint was removed (it now returns 404,
as do all unmatched `/api/` paths), so the crew roster is never exposed
to an unauthenticated visitor. The typed name is matched leniently
(trimmed, internal whitespace collapsed, case-insensitive) against
active employees; if two employees share a name, the one whose PIN
verifies is the one logged in. Every failure — unknown name or wrong
PIN — returns the same generic "Wrong name or PIN." The PINs are set
by the manager in the **Team** tab (on Add employee, or later via
Edit). Verification uses a salted hash, as before; when a PIN is set
it is **also stored encrypted** (`pinEnc`, AES-256-GCM with a key
generated once into `settings.pinKey`) so the manager can read it
back to an employee who forgot it: **Team tab → Show PIN** on the
employee's row (`GET /api/manager/employees/:id/pin`, manager session
only), or every viewable PIN at once with the **Show all PINs**
button at the top of the Team tab (`GET /api/manager/employees/pins`,
also manager session only, returning `{id, pin}` pairs only for
employees whose PIN is viewable — everyone else is simply absent).
Those two reveal endpoints are the only places a plaintext PIN ever
leaves the server; it is
never in lists, payloads, logs, history, or exports, and never in
plaintext in `db.json`). PINs set before this existed are hash-only
and unrecoverable — the row says "PIN not viewable (set before this
update)" until the manager sets a fresh PIN. Clearing a PIN clears
both the hash and the encrypted copy. **The PIN is used only
for this login**: nothing inside the app (punching, job clock, reports,
receipts, completion) ever asks for it.

- A successful login sets an **employee session cookie** (`emp=`,
  separate from the manager's `mgr=` cookie, 12 h) and the employee gets
  their full employee home — punches, My Work Orders, reports, drafts.
  All employee APIs accept the session as an alternative credential to
  the device binding. Photo + geofence rules on punches are enforced
  exactly as for device-bound phones.
- Employees with **no PIN set cannot PIN-login** — the app tells them
  their manager must set a PIN first.
- Wrong PIN → a generic "Wrong name or PIN." error. After **5
  consecutive wrong tries**, PIN login for that employee locks for
  **5 minutes** (even the correct PIN is refused while locked).
- PIN login does **not** link the phone: it creates no device binding
  and does not consume or rotate the personal link — the link keeps
  working exactly as before.
- An employee session grants **no manager access** (manager endpoints
  still return 401). The employee home shows a **Log out** button in
  session mode; logging out kills the session server-side.

## Outside-fence alerts

When a punch is **refused for being outside a site's geofence**, the
attempt no longer disappears — it is recorded and the manager is alerted:

- **What gets logged:** employee, site, punch type, time, GPS position,
  distance from the site vs. the fence radius, and the punch photo (when
  a valid one was supplied). Only geofence rejections are logged —
  refusals for other reasons (missing photo, double clock-in) and
  successful inside-fence punches create no record.
  Attempts live in the same database (`attempts` in `db.json`) and show
  in the Manager view under **Outside-fence attempts**, newest first,
  with photo thumbnails.
- **Phone push:** each logged attempt also posts an instant push via
  [ntfy](https://ntfy.sh) — a free notification service — to a private
  per-install **topic**. The topic is generated once on first start and
  kept stable across restarts. The Manager view's **Phone alerts** panel
  shows the exact topic and has a **Send test alert** button.
- **Subscribe (one time, on the manager's phone):** install the free
  **ntfy** app (App Store / Google Play) → tap **+** (“Subscribe to
  topic”) → type the topic shown in the Phone alerts panel exactly →
  subscribe. Keep the topic private — anyone who knows it can read the
  alerts.
- **Optional overrides (env vars):** `NTFY_TOPIC` pins a topic name of
  your choosing instead of the generated one; `NTFY_BASE_URL` points at
  your own ntfy server instead of `https://ntfy.sh`. Alert delivery is
  fire-and-forget: if the network is down, the punch refusal is
  unaffected and the attempt is still logged.

## Maintenance: work orders, field reports, job clock, receipts

The app also runs the maintenance side of the business:

- **Field reports (technicians):** an employee files a report from their
  phone — site, title, details, and photos. It lands as **submitted**;
  the manager reads it in Manager → **Reports** tab and marks it
  **reviewed**. Submitting a report fires the same ntfy phone push
  ("New field report"). The manager can also **correct** a report in
  the Reports tab: **Edit** changes the title, details, and site
  (validated); the edited text becomes canonical — for a Spanish
  report the stored English translation is replaced with the same
  edited text, so no stale translation survives — and the report is
  stamped `editedAt` and shown with an **"Edited by manager"** marker.
  **Delete** (with a confirm) removes the report and its photo files,
  after snapshotting the full record into history. Both are
  history-logged (`report_edited` with field-level from→to,
  `report_deleted` with the snapshot) and manager-only — employees
  can never edit or delete their own reports.
- **Work orders (manager):** in the Manager → **Work Orders** tab, the
  manager creates a work order in three
  labelled steps — **Details** (site, title, description, optional due
  date, priority low/normal/high/urgent) | **Assign to** (every employee
  listed with checkboxes and a live "N people assigned" count; at least
  one assignee is required, multiple are fully supported; the same
  Assign-to editor appears on the edit screen, and assignees can be
  added/removed at any time, history-logged) | **Reference photos**
  (photos from the client, attached at creation — see below). Past-due
  open orders are flagged **OVERDUE** everywhere they appear. Every
  assigned technician sees the order and can work it; the manager can
  edit, cancel, or reopen it.
- **Deleting a work order:** the manager can also delete a work order
  outright from its Details tab (**Delete work order** button). The
  confirm states exactly what goes — the order with all its time
  sessions, receipts, and photos — and warns by name if a technician
  is clocked into the job at that moment (deleting ends their
  session). The delete removes the order, its job sessions, receipts,
  gallery photos, reference photos, completion photo (files included),
  and any employee drafts for it, and writes ONE `work_order_deleted`
  history entry whose snapshot keeps the whole bundle on paper, so
  the deletion stays auditable. If a session was running, it is
  closed at the deletion moment (marked manager-closed) inside that
  snapshot. Deleted orders disappear from the monitor summary and
  customer rollups, and their PDF/Excel exports return 404.
- **Reference photos (from the client):** when a client sends photos of
  the problem, the manager attaches them to the work order — at creation
  (Reference photos step) or later from the work order's Photos tab.
  Multiple photos are supported. They are stored on the work order
  (`refPhotos`) and shown to the crew in a clearly labelled
  **"Reference photos (from client)"** group, visually distinct from the
  workers' **"Job photos"** group in the same tab — so the techs can see
  exactly what to look for before they arrive. The manager can add or
  remove them at any time; additions/removals are history-logged
  (`ref_photo_added` / `ref_photo_deleted`, with a snapshot on delete).
- **Explicit completion only:** a work order is *never* completed
  implicitly — not by job clock-out, not by adding receipts, not by
  switching to another job, not by filing a report, and not from the
  manager's edit screen. The path to **completed** is the assigned
  technician tapping the dedicated **Mark completed** button on that
  work order and confirming with a completion note (photo optional) —
  that action stamps `completedAt`/`completedBy` and fires the
  "Work order completed" push — or the manager's own **Close work
  order** action below.
- **Closing a work order (manager):** from the work order's Details
  tab, **Close work order** finishes the job on the manager's say-so —
  "the job is done, wrap it up." It is distinct from **Cancel** (the
  job won't happen) and from employee completion: the order lands in
  **completed** with `completedBy` empty and `closedByManager: true`,
  so the detail view, the work-order list, customer pages, and the
  PDF/Excel exports all show it as **Closed by manager** (exports print
  "Closed by manager" as the completer, never an employee name). An
  optional closing note is stored as the completion note (blank →
  "Closed by manager"). Only open / in-progress orders can be closed;
  if a technician is clocked into the job at that moment the confirm
  warns by name and closing ends their session at that moment
  (marked manager-closed; the session record stays and its time still
  counts). The close is history-logged (`work_order_closed`), counts
  as a completion in the monitor summary, and reopening the order
  clears the stamp like any other completion. The manager edit screen
  still cannot set status to completed directly — Close is the only
  manager path.
- **Job clock (per work order, for invoicing):** separate from the
  regular shift clock-in. The technician clocks in *on the work order*
  when heading out and clocks out when done, as many sessions as the
  job takes. It is deliberately **not geofence-blocked** (travel time
  counts) but GPS is recorded when available. **One** active job
  session per employee: starting another auto-closes the previous one
  (marked `autoClosed`). The manager can close a forgotten session at a
  chosen time (marked `managerClosed`) or delete a session. Each work
  order totals its job time — that total is what goes on the invoice.
- **Photos tab (per work order):** the assigned technicians (and the
  manager) can attach **multiple photos at any time** — before, during,
  or after the job — each with an optional caption; the Mark Completed
  flow can attach several at once. Reports likewise accept multiple
  photos, shown as a gallery in the manager view. Photo additions are
  history-logged (`photo_added`, with the count), and work-order photos
  are embedded in the PDF export and counted in the Excel summary.
- **Receipts tab (per work order):** photo of the receipt (required),
  amount, vendor, note. The work order shows a running **materials
  subtotal**. The person who added a receipt, or the manager, can
  delete it.
- **Client-ready exports (manager, per work order):**
  **Export PDF** and **Export Excel** buttons produce a report with the
  job details, every job-clock session with the **total job hours**,
  the receipts with the **materials subtotal**, the completion note,
  and the receipt photos embedded in the PDF. The client's **reference
  photos** are included too: a labelled "Reference photos (from client)"
  section in the PDF (photos embedded ahead of the job photos) and a
  reference-photo count + file list in the Excel Summary. The Excel
  file is a real `.xlsx` with Summary / Time Log / Receipts sheets.
- **Drafts autosave:** anything a technician types but doesn't submit —
  a completion note, a half-filled receipt, a report being composed —
  autosaves to the server (about a second after typing, and whenever
  they switch away) and is restored when they come back. Drafts are
  cleared only when the item is actually submitted, and a draft never
  changes a work order's status.

## Customers

Sites can belong to a **customer** (a client company), so all the work
done for one client rolls up in one place:

- **Model:** a `customers` array in the store — name, contact name,
  phone, email, **office address**, **AP email** (accounts payable,
  for invoicing), a **site type** (`multi` / `single`, see below),
  notes, active flag — and a nullable `customerId` on each site.
  Customer contact details (office address and AP email included) are
  **manager-only**: employee payloads include just the customer
  **name** next to the site name (e.g. "Eclipse — 900 Market St") for
  display. Existing customers migrate with empty office address / AP
  email and type `multi`.
- **Single-site customers:** the Add/Edit customer forms offer a
  **Multi-site customer / Single-site customer** selector, and the
  detail shows the type as a badge. Creating a customer as
  **single-site** — or switching an existing customer with **zero
  sites** to single-site — first looks for an **existing unassigned
  site whose name matches the customer name** (trimmed,
  case-insensitive) and **adopts** it: the site is linked to the
  customer and keeps its NFC tag, geofence, coordinates and history
  (this is how the seeded **Oakwood Club** site becomes the Oakwood
  Club customer's site — no duplicate is created). Only when no
  same-name site exists does it auto-create a blank site from the
  customer info: name = customer name, address = office address,
  geofence 500 ft, no tag, and **location not set** (latitude /
  longitude stay null). The customer detail also offers a manual
  **Use an existing site instead** action (shown when a single-site
  customer has no site, or only a blank auto-created one, while
  unassigned sites exist): picking a site links it, and the replaced
  blank site is **deleted** when nothing references it or
  **deactivated** when it has history (punches, shifts, reports, work
  orders, attempts, tag taps). A site with real coordinates is never
  auto-removed. Switching back to multi, or switching to single when
  sites already exist, never creates or deletes a site.
  While a single-site customer has its site, the detail hides the
  add-site form ("Single-site customer — this is their only site").
  A site with no location shows a **Location not set** badge in the
  Customers site lists, refuses punches with a plain
  "This site's location isn't set up yet — ask your manager." error,
  and starts working as soon as the manager sets its coordinates
  (Customers → Job sites & NFC tags → Edit site, or the site page here).
- **Unassigned sites:** existing databases migrate automatically and
  non-destructively — every site loads with `customerId: null` and
  appears under **Unassigned sites** in the Customers tab until the
  manager assigns it. No customer is ever invented for existing data.
- **Customers tab (Manager, between Reports and Team):** lists
  customers with rollup counts (sites, open work orders, unreviewed
  reports), an add/edit customer form, and a **customer detail** view:
  the customer's sites and a history rollup across all of them — work
  orders, field reports, **total job hours** and **materials
  subtotal**. Tapping a site opens a **site detail** view (site info,
  its reports/work orders/totals, and a "move to another customer"
  control; geofence editing stays in the Job sites & NFC tags card
  below the customer list). Below the customer list, the Customers
  tab also carries the complete **Job sites & NFC tags** card — the
  full site list, Add Site (with a Customer dropdown), Edit site and
  Copy site link — moved out of Setup, which now keeps only the Field
  work profile, Manager password and Payroll — workweek cards. The customer detail also
  has an **Add a site for this customer** action that opens a complete
  add-site form **in place** — the same fields and validation as
  the Add Site form in Job sites & NFC tags (name, address, latitude, longitude with the
  "Use my current location" helper, geofence radius, NFC Tag ID),
  with the customer shown as a locked label instead of a dropdown.
  Saving creates the site under this customer and refreshes the
  detail in place, without leaving the customer profile.
- **Assigning:** the Add/Edit site forms in Job sites & NFC tags have
  a **Customer** dropdown (active customers + "No customer"). Deleting a customer is
  blocked while it still has sites (reassign them first);
  **deactivating** hides it from pickers but keeps its history.
- Customer create/edit/delete and site customer changes are written to
  the history log (site changes record the from → to customer names),
  and the monitor summary carries `customerName` alongside `siteName`.

## Teams: GC vs Janitorial

Every employee belongs to a **team** (`team: "gc" | "janitorial"` on the
employee record), set by the manager in the **Team** tab — a Team
dropdown on the Add-employee form and on each employee's Edit form, and
a team badge on every crew row. Switching a team takes effect on the
employee's next request; no re-login or re-linking is needed.

- **GC team** — full access, including work orders.
- **Janitorial team** — **no work orders at all.** This is enforced on
  the server, not just hidden in the UI, for both credentials (device
  token and PIN session): the work-order list returns empty, a direct
  work-order detail request reads as not-found (404), and job-clock
  start/stop, work-order start, completion, receipt create/delete,
  work-order photo upload/delete, and work-order draft save/load/delete
  are all refused **403**. Work-order photos (receipts, gallery,
  completion, reference) are also not served to them. Punches, the
  schedule, the pay-period view (with the Reg/OT/DT split), and
  **field reports** (including report drafts) work exactly as before —
  reports are not work orders.
- The manager's **Assign to** lists (create + edit) show GC employees
  only. If an employee who is assigned to open work orders is switched
  to Janitorial, the assignment stays on the record — the manager sees
  their name marked **(Janitorial — no access)** — but the employee
  loses all access; their past job-clock sessions, receipts, and
  completions remain on the work order, in its history, and in the
  PDF/Excel exports. Switching them back to GC restores access to
  their still-open assigned work orders.
- **Migration:** databases that predate teams load with every employee
  on the GC team, so nobody silently loses access.
- **Employees never see team names or team options.** There is no
  team label in the employee header (name, EN | ES, Log out only) and
  no team picker anywhere on the employee side. Employee-facing
  payloads (bind, PIN login/session, `/api/me`) do not carry the team
  name or value at all — they carry only **`canWorkOrders`**, a
  boolean the client uses to decide whether to render the Work
  Orders tab. GC staff therefore get no "janitorial" anything, and
  janitorial staff see no team name either. The team itself stays
  manager-side data (Team tab, assignee lists) and the server-side
  enforcement above never depends on the client.

### Employee home tabs

The employee home is a tab bar (sticky under the app header), not one
long page. A slim header above it carries the employee's name, the
EN | ES toggle, and Log out (PIN sessions) — no team label. Tabs, in order:
**Clock In** (status, site picker/NFC, punch buttons, today's punches,
and the active job-session banner with a jump to its work order) ·
**Work Orders** (GC team only — for Janitorial employees the tab and
its section are not rendered at all) · **Reports** (file a report + my
reports) · **Schedule** (this week's shifts) · **My Hours** (the
pay-period view with the Reg/OT/DT split). Tab switches only
show/hide sections, so in-progress forms are never destroyed; report
and work-order drafts keep autosaving server-side as before. Opening
a work order lands on the Work Orders tab, and Back returns there.
All tab names have EN + ES labels.

## Manager password

- **Session timeout:** a manager session lasts until **30 minutes of
  inactivity** — sliding: every authenticated manager request
  refreshes the timer, so normal use (tapping around, the app
  polling) keeps the manager signed in indefinitely, and only 30
  truly idle minutes log him out. The `mgr=` cookie carries a 7-day
  Max-Age so the browser never ends a session before the server-side
  inactivity rule does (the cookie alone grants nothing past that
  check). Employee (`emp=`) sessions are unchanged (12 hours).
- **Change it in the app:** Setup → **Manager password** — enter the
  current password and a new one (minimum 8 characters). Changing it
  updates the stored password hash and signs out **every other**
  manager session; the session making the change stays signed in. The
  change is history-logged as `password_changed` (no password material
  is ever logged).
- **Forgot-password recovery:** the `MANAGER_PASSWORD` environment
  variable is a **standing recovery credential** — Manager login
  accepts either the in-app password **or** the current
  `MANAGER_PASSWORD` value (it also still seeds the password on first
  start). If the in-app password is forgotten: change
  `MANAGER_PASSWORD` on the host (Render → service → Environment),
  redeploy, log in with that value, then set a new in-app password in
  Setup → Manager password.

## Field work: Work as GC / Work as Janitor (manager tabs)

The manager can also do field work **as an employee** — through the
normal employee flows and rules, not backend overrides (the overrides
on the Board and Hours tabs stay available too).

- **Always his own profile:** field work runs through a single
  employee record that is the manager's **own**, under his own name —
  tied to his manager identity, never another employee's record.
  There is **no picker**: nothing in the app offers someone else's
  profile. The record is **auto-created** (on the **GC team**, so
  work orders can work) the first time either field tab is opened —
  the first tap goes straight in — and stored as
  `settings.fieldEmployeeId`; the name on it is
  `settings.fieldName` (default **"Rafael"**), editable by him only
  in **Setup → Field work profile** ("Your field name" + Save, which
  renames his record). Repeated entries in either mode always reuse
  the same one record. If the pointer somehow sits on someone else's
  record (possible from a brief earlier window when a picker
  existed), the Setup card says so plainly and offers one button —
  **Switch to my own profile** — which creates his own fresh record
  and leaves the other record untouched; entering a field tab in
  that state likewise auto-creates his own record rather than ever
  running as the other person. His punches, reports, job time and
  hours always land on this one record, in both modes — there is no
  split payroll identity.
- **Two tabs, two modes:** **Work as GC** and **Work as Janitor** sit
  in the manager tab bar before Setup. Entering one mints a normal
  employee session (`POST /api/manager/field-session`, manager login
  required) bound to the field profile and stamped with the mode, then
  renders the real employee UI inside the manager view under a
  **Field work** banner with an **Exit field work** button (which ends
  the session and returns to the Board).
- **GC mode** is the full employee experience, including the Work
  Orders tab — assign work orders to the field profile like any GC
  employee and work them end to end (job clock, receipts, Mark
  completed). **Janitor mode** renders the janitorial experience for
  the same record: no Work Orders tab, and the server treats the
  session's work-order requests exactly like a Janitorial employee's
  (list empty, detail 404, actions 403) — the mode is stored on the
  session server-side, so it cannot be bypassed from the client. Mode
  is per-session: a GC session and a janitor session for the same
  record do not leak into each other.
- **Janitorial-record warning:** if his own field record's team is
  changed to Janitorial in the Team tab, the team rule still wins —
  work orders stay blocked for that record even in GC mode until its
  team is changed back. The field tab says so plainly.
- **Not overrides:** field-mode punches are ordinary employee punches
  (`managerEntry` stays false, no MANAGER OVERRIDE label) with the
  photo, GPS-fence and fresh-tag-tap rules enforced exactly as for
  the crew. Entering a mode is history-logged as
  `field_session_started` (manager entity, with the mode).

## History / audit log (manager only)

Every mutation to work orders, reports, job sessions, receipts,
customers, and the manager password is
written to an append-only **history**: who (employee or manager), when,
what action (created, updated with field-by-field *from → to*, status
changed, session started/ended/deleted, receipt added/deleted, report
submitted/reviewed, completed), and — for deletions — a **full snapshot
of the deleted record**, so previous information can always be
recovered after an accidental change or delete. Draft saves are
deliberately not logged. History is readable only with a manager login
(`GET /api/manager/history?workOrderId=&entityType=&q=&since=`, with
text search across actor names, titles, and changed values), shows as a
**History tab** on each work order, and cannot be created, edited, or
deleted through the API.

## Muse monitoring

The app exposes a read-only summary feed so Muse can keep an eye on
the operation: `GET /api/monitor/summary` returns unreviewed reports,
open / in-progress work orders (with overdue flags), completions in the
last 24 hours, and active job sessions. It is protected by a dedicated
**monitor key** (generated once, stored in settings) sent as the
`X-Monitor-Key` header or `?key=`; without it the endpoint returns 401.
The key appears **only** in Manager → **Muse monitoring** — never in
any employee or public payload. **To turn on monitoring, give that key
to Muse**; Muse then checks hourly during the workday (new reports)
and sends a 7am roundup (unfinished work orders, overdue items,
unreviewed reports).

## Spanish / Español

- **Employee UI in Spanish:** an **EN | ES** toggle on the employee
  home switches the whole employee side — punch buttons, Work section,
  work orders, reports, receipts, schedule — between English and
  Spanish. The choice persists per employee (saved on their record and
  on the device). The Manager view stays English.
- **Per-view toggle on a work order:** the employee work-order screen
  has its own **Show in English / Mostrar en español** toggle that
  instantly flips that work order's title, description, notes, and
  status labels — handy for handing the phone to a tenant or client.
  It renders entirely from stored data (no network call, works
  offline); if a field's Spanish isn't generated yet, the English shows
  with a "translation pending" note. The toggle is temporary — it never
  changes the worker's saved language preference.
- **Content translation:** when a work order is created or its title /
  description edited, Spanish versions are generated once and **cached
  on the record** (`titleEs` / `descriptionEs`) — views never call the
  translation service. Reports, completion notes, and receipt notes
  written in Spanish keep the **original** and store an English
  translation alongside (`bodyEn`, `completionNoteEn`, `noteEn`); the
  manager reads the English, with a **View original (Spanish)** toggle
  on reports.
- **Translation engine — honest notes:** translation uses a **free,
  no-API-key** public endpoint (Google Translate's `gtx` endpoint, with
  MyMemory as fallback) from `lib/translate.js`, with a ~4-second
  timeout. It is a convenience, not a guaranteed service: **if
  translation fails or times out, the item is saved anyway** with the
  original text and `translationPending: true`, and the translation is
  retried lazily the next time a manager views it. A worker is never
  blocked from submitting by a translation outage. Results are cached
  aggressively (per record, plus a bounded shared cache in the
  database) to stay within free rate limits. Override the endpoint with
  `TRANSLATE_BASE_URL` if needed.

## Deploying (generic host: Render / Fly.io / Railway style)

You need three things from the host: run a Node process, set environment
variables, and give it a **persistent disk** for the data folder.

1. Push this folder to a Git repo (or upload it) and create a web service:
   - **Build command:** *(none — no dependencies)*. If the host insists on
     one, use `echo ok`.
   - **Start command:** `npm start`
   - **Runtime:** Node 18 or newer (20 LTS recommended; a `Dockerfile` is
     included if the host prefers Docker).
2. Set environment variables (see `.env.example`):
   - `PORT` — usually set by the host automatically.
   - `MANAGER_PASSWORD` — a strong password for the Manager view.
   - `PUBLIC_BASE_URL` — the app's public address, e.g.
     `https://clock.anvilgc.com` or the host's `*.onrender.com` /
     `*.fly.dev` URL. No trailing slash. This is what gets written onto
     the NFC tags and into employee personal links, so set it **before**
     programming tags or sending links, and use your permanent address
     (custom domain if you plan to have one) — changing it later means
     re-writing every tag and re-sending every personal link.
   - `DATA_DIR` — path on the persistent disk, e.g. `/app/data` (Docker)
     or `/var/data`. Default is `./data` next to the code, which is fine
     **only** if that location is on persistent storage.
   - `APP_TIMEZONE` — default `America/Los_Angeles`.
3. Attach a **persistent disk/volume** mounted at `DATA_DIR`. The database
   (`db.json`) and **all punch photos** (`photos/`) live there. Without a
   persistent disk, a redeploy/restart wipes employees, punches, and
   photos.
4. Deploy, open the public URL, log in as manager, and re-check
   Customers → Job sites & NFC tags
   (the seeded Oakwood Club site carries over only on a fresh database —
   on first deploy the seed is created automatically; your Muse-app data
   does **not** transfer automatically).

**Fly.io sketch:** `fly launch` (Dockerfile detected) → `fly volumes create
clock_data --size 1` → mount it at `/app/data` in `fly.toml` → `fly secrets
set MANAGER_PASSWORD=… PUBLIC_BASE_URL=https://<app>.fly.dev`.

**Render sketch:** New Web Service → build command empty, start `npm
start` → add a Disk mounted at `/app/data` → set the env vars above.

## What Rafael must provide to go live

1. **A hosting account** (Render, Fly.io, Railway, a VPS — any Node host)
   and a decision on the public address (host subdomain vs. a custom
   domain you own).
2. **`PUBLIC_BASE_URL`** — that final public address.
3. **`MANAGER_PASSWORD`** — chosen by Rafael, set as an env var on the host
   (never written into the code or this repo).
4. Employee names to add in the Team tab, and the physical NFC tags (NTAG213/216)
   to write once per site using NFC Tools, as above.

This app is deployed live at
https://employee-clock-in.onrender.com (Render free tier, from the
public repo `rafaelruelas22-netizen/employee-clock-in-app`). Note the
free tier's storage is temporary (`DATA_DIR=/tmp/data`): every redeploy
or restart wipes the crew, the manager password, and all records until
a persistent disk (paid plan) or an external database is in place.

## Layout

```
server.js            API + static hosting (built-in http, no deps)
lib/store.js         JSON-file data layer (atomic writes)
lib/hours.js         Pay-period / timesheet math
lib/pdf.js           Minimal PDF writer for work-order reports (JPEG photos embedded)
lib/xlsx.js          Real .xlsx writer (OOXML) for work-order reports
lib/zip.js           ZIP writer (CRC32 + deflate) used by the .xlsx writer
lib/translate.js     Free no-key EN<->ES translation with graceful failure
public/              Mobile-first web app (PWA manifest + service worker)
test/run-tests.js    HTTP-level test suite (npm test)
data/                Created at runtime: db.json + photos/ (gitignored)
Dockerfile           node:20-alpine, VOLUME /app/data
.env.example         PORT, MANAGER_PASSWORD, PUBLIC_BASE_URL, DATA_DIR, APP_TIMEZONE
```

## Testing

See [TESTING.md](TESTING.md) — 261 automated HTTP-level checks, all
passing, including geofence rejection, photo enforcement, the full
lunch/break sequence, manager clock-out, scheduler validation,
pay-period math for a known shift (gross 9.00 / lunch 0.50 / break
0.25 / paid 8.50), outside-fence attempt logging with ntfy alert
delivery (against a local stub), work orders / job clock / receipts,
PDF + real-xlsx exports, the monitor feed, explicit-completion rules,
draft autosave, the audit history, and Spanish translation (against a
local stub — tests never touch the real network). Re-run any time with
`npm test`.
