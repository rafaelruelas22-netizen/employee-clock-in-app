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

1. **Setup → Crew:** add employees. For each one, tap **Show personal link**
   and text them the link. They open it **once** on their own phone — the
   phone is then bound to them permanently (single-use link; the manager
   can issue a **New link** if they change phones, which kills the old one).
   No employee ever types their name.
2. **Setup → Job sites:** Oakwood Club is already seeded (4000 Mount Diablo
   Blvd, Lafayette — lat 37.8901, **lng −122.1491**, 500 ft fence, Tag ID
   `53:02:59:4D:74:00:01`). Add more sites as needed; use **Use my current
   location** while standing on site to set the geofence center. ⚠️
   California longitudes are **negative** — a positive longitude puts the
   fence on the wrong side of the world and every punch gets refused.
3. **Program each NFC tag (one-time, physical):** entering a Tag ID in
   Setup does **not** write the tag. In Setup, tap **Copy site link** for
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
  punches), enters their **PIN** if the manager set one, and the server
  checks their **GPS against the site's geofence — outside the radius is
  refused** for every punch type, clock-in included. Distance and the
  inside/outside verdict are stored on the record.
- **Manager view:** who's on site now (with clock-in photos), recent
  punches with photo thumbnails (tap to enlarge), a **Clock out** button
  for anyone who forgot (manager picks the time; recorded as
  **MANAGER OVERRIDE**, no photo), punch corrections (edit/delete any
  punch, add missed punches as overrides), employee and site editing,
  a **Schedule** tab (Mon–Sun week, add/edit/remove shifts; employees see
  "Your schedule this week"), and a **Pay Period** sheet.
- **Pay periods** are the **1st–15th** and **16th–end of month**. Paid
  hours = shift time − lunch; breaks stay paid and are shown separately.
  Day-by-day breakdown, crew totals, and **CSV export** for payroll.

## Outside-fence alerts

When a punch is **refused for being outside a site's geofence**, the
attempt no longer disappears — it is recorded and the manager is alerted:

- **What gets logged:** employee, site, punch type, time, GPS position,
  distance from the site vs. the fence radius, and the punch photo (when
  a valid one was supplied). Only geofence rejections are logged —
  refusals for other reasons (missing photo, wrong PIN, double
  clock-in) and successful inside-fence punches create no record.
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
4. Deploy, open the public URL, log in as manager, and re-check Setup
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
4. Employee names to add in Setup, and the physical NFC tags (NTAG213/216)
   to write once per site using NFC Tools, as above.

Nothing in this folder has been deployed or published — it is code plus
local verification only, ready to deploy when Rafael says go.

## Layout

```
server.js            API + static hosting (built-in http, no deps)
lib/store.js         JSON-file data layer (atomic writes)
lib/hours.js         Pay-period / timesheet math
public/              Mobile-first web app (PWA manifest + service worker)
test/run-tests.js    HTTP-level test suite (npm test)
data/                Created at runtime: db.json + photos/ (gitignored)
Dockerfile           node:20-alpine, VOLUME /app/data
.env.example         PORT, MANAGER_PASSWORD, PUBLIC_BASE_URL, DATA_DIR, APP_TIMEZONE
```

## Testing

See [TESTING.md](TESTING.md) — 74 automated HTTP-level checks, all passing,
including geofence rejection, photo enforcement, the full lunch/break
sequence, manager clock-out, scheduler validation, pay-period math
for a known shift (gross 9.00 / lunch 0.50 / break 0.25 / paid 8.50),
and outside-fence attempt logging with ntfy alert delivery (against a
local stub). Re-run any time with `npm test`.
