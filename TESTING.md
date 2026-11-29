# Testing — actual results

Verified locally on 2026-11-28 (Node v24.22.1) with `npm test`
(`test/run-tests.js`). The suite spawns the real server on a test port
(18741) with a throwaway data directory, a test manager password, and
`PUBLIC_BASE_URL` pointed at itself, then drives it over HTTP the way
phones and the manager browser would. **55 checks passed, 0 failed.**

## What was verified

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
  all 6 punches recorded for the day.
- **Manager board & clock-out:** on-site list shows the employee with a
  clock-in photo; the manager can fetch the photo over HTTP (image
  content type); **manager clock-out succeeds** as a `MANAGER OVERRIDE`
  with no photo; a second clock-out for the same employee is refused
  ("isn't clocked in").
- **PINs:** employee record exposes `hasPin` only (no hash/PIN fields);
  punch without PIN rejected (401); punch with the correct PIN succeeds.
- **Scheduler:** shift with end ≤ start **rejected**; create/update/delete
  work; names resolve; the employee's own schedule endpoint returns their
  shift.
- **Pay-period math (known shift):** manager-entered punches for
  2026-11-10, 08:00–17:00 PST with lunch 12:00–12:30 and break
  15:00–15:15 → **gross 9.00, lunch 0.50, break 0.25, paid 8.50**,
  attributed to 2026-11-10 in the Nov 1–15 period, absent from Nov 16–30;
  CSV export contains crew totals. After a manager correction moving
  lunch_end to 13:00, the same period recalculates to **lunch 1.00,
  paid 8.00** — corrections flow through.
- **Recorded-order state machine (regression test for a real earlier
  bug):** clock in → break_start → manager edits the clock-in timestamp
  to *after* the break_start → **break_end still succeeds**, because live
  status is derived from punches in recorded order, not timestamp order.
- **Frontend:** `GET /` and `GET /?tag=<Oakwood Tag ID>` (the tag-tap
  URL) both return the app page (SPA fallback).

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
- **Any external host** — nothing was deployed, per instructions. Deploy
  behavior (persistent disk, env vars) is documented in the README but
  untested on Render/Fly/Railway.
- The built-in JSON store and in-memory manager sessions are sized for
  one crew/one server process; manager sessions reset on server restart
  (log in again — no data is lost).
