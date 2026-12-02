'use strict';
// Hours math shared by the pay-period sheet and the simple timesheet.
// Punches are paired in TIMESTAMP order for math (a shift is a span of
// time), while live status uses RECORDED order (see server.js) so that
// manager-corrected timestamps can't corrupt the state machine.

function localDateKey(tsMs, timeZone) {
  // YYYY-MM-DD in the app's timezone
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(new Date(tsMs));
  const p = {};
  for (const part of parts) p[part.type] = part.value;
  return `${p.year}-${p.month}-${p.day}`;
}

const round2 = (n) => Math.round(n * 100) / 100;

// Compute worked intervals for one employee from their punches.
// Returns [{date, grossH, lunchH, breakH, paidH}] grouped by the local
// date of the clock-in. paid = gross - lunch; breaks stay paid.
function computeHours(punches, timeZone) {
  const sorted = [...punches].sort((a, b) => (a.ts - b.ts) || (a.seq - b.seq));
  const days = new Map();
  let shiftStart = null, lunchStart = null, breakStart = null;
  let lunchMs = 0, breakMs = 0;

  const flush = (endTs) => {
    if (shiftStart == null) return;
    const key = localDateKey(shiftStart, timeZone);
    const grossH = (endTs - shiftStart) / 3600000;
    const lunchH = lunchMs / 3600000;
    const breakH = breakMs / 3600000;
    const row = days.get(key) || { date: key, grossH: 0, lunchH: 0, breakH: 0, paidH: 0 };
    row.grossH += grossH; row.lunchH += lunchH; row.breakH += breakH;
    row.paidH += grossH - lunchH;
    days.set(key, row);
    shiftStart = null; lunchStart = null; breakStart = null; lunchMs = 0; breakMs = 0;
  };

  for (const p of sorted) {
    switch (p.type) {
      case 'in':
        if (shiftStart != null) flush(p.ts); // previous shift never closed; close it here
        shiftStart = p.ts; lunchMs = 0; breakMs = 0; lunchStart = null; breakStart = null;
        break;
      case 'lunch_start': if (shiftStart != null && lunchStart == null) lunchStart = p.ts; break;
      case 'lunch_end': if (lunchStart != null) { lunchMs += p.ts - lunchStart; lunchStart = null; } break;
      case 'break_start': if (shiftStart != null && breakStart == null) breakStart = p.ts; break;
      case 'break_end': if (breakStart != null) { breakMs += p.ts - breakStart; breakStart = null; } break;
      case 'out':
        if (shiftStart != null) {
          if (lunchStart != null) { lunchMs += p.ts - lunchStart; lunchStart = null; }
          if (breakStart != null) { breakMs += p.ts - breakStart; breakStart = null; }
          flush(p.ts);
        }
        break;
    }
  }
  // An open (not yet clocked-out) shift contributes nothing until closed.

  return [...days.values()]
    .sort((a, b) => a.date.localeCompare(b.date))
    .map((r) => ({ date: r.date, grossH: round2(r.grossH), lunchH: round2(r.lunchH), breakH: round2(r.breakH), paidH: round2(r.paidH) }));
}

// ---------- California overtime split (Labor Code §510) ----------
// Rules implemented (nonexempt employees, no alternative workweek):
//  - Daily: first 8 paid hours in a workday are regular, hours over 8
//    up to 12 are overtime (1.5x), hours over 12 are double time (2x).
//  - Weekly: paid hours over 40 in a workweek are overtime — but hours
//    already paid as daily overtime/double time do not count toward the
//    40 (no pyramiding; each hour is paid once at its highest rate).
//    Implemented chronologically: regular hours accumulate through the
//    week, and once the running regular total passes 40, further
//    regular hours reclassify to overtime.
//  - Seventh consecutive day: an employee who works ALL 7 days of one
//    workweek gets, on the 7th day of work in that week, the first 8
//    hours at 1.5x and hours over 8 at 2x (replaces the normal daily
//    split for that day). Seven days spanning two workweeks does not
//    trigger this.
// A workweek is a fixed 7-day period starting on weekStartDow
// (0 = Sunday … 6 = Saturday; manager setting, default Sunday).

const DAY_MS = 86400000;

function dateKeyToMs(key) { // YYYY-MM-DD -> UTC ms (calendar math only)
  const [y, m, d] = key.split('-').map(Number);
  return Date.UTC(y, m - 1, d);
}
function msToDateKey(ms) {
  const dt = new Date(ms);
  const mm = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(dt.getUTCDate()).padStart(2, '0');
  return `${dt.getUTCFullYear()}-${mm}-${dd}`;
}
function addDaysKey(key, n) { return msToDateKey(dateKeyToMs(key) + n * DAY_MS); }
function dowOfKey(key) { return new Date(dateKeyToMs(key)).getUTCDay(); }
function weekStartOf(key, weekStartDow) {
  const back = (dowOfKey(key) - weekStartDow + 7) % 7;
  return addDaysKey(key, -back);
}

// Split paid days into regular / overtime / doubleTime per CA rules.
// Input: [{date, paidH}] (any range — pass the FULL history so weekly
// thresholds and 7th-day status are computed on whole workweeks).
// Returns a Map: date -> {regularH, overtimeH, doubleTimeH}.
function splitOvertime(days, weekStartDow = 0) {
  const byWeek = new Map();
  for (const d of days) {
    const wk = weekStartOf(d.date, weekStartDow);
    if (!byWeek.has(wk)) byWeek.set(wk, []);
    byWeek.get(wk).push(d);
  }
  const out = new Map();
  for (const weekDays of byWeek.values()) {
    const sorted = [...weekDays].sort((a, b) => a.date.localeCompare(b.date));
    const worked = sorted.filter((d) => d.paidH > 0);
    // Worked every one of the 7 dates in this workweek?
    const allSeven = worked.length === 7;
    const seventhDate = allSeven ? worked[worked.length - 1].date : null;
    // Daily split first.
    const split = new Map();
    for (const d of sorted) {
      const h = d.paidH;
      let reg, ot, dt;
      if (d.date === seventhDate) {
        reg = 0; ot = Math.min(h, 8); dt = Math.max(h - 8, 0);
      } else {
        reg = Math.min(h, 8); ot = Math.min(Math.max(h - 8, 0), 4); dt = Math.max(h - 12, 0);
      }
      split.set(d.date, { regularH: reg, overtimeH: ot, doubleTimeH: dt });
    }
    // Weekly 40: chronological reclassification of regular hours.
    let runningReg = 0;
    for (const d of sorted) {
      const s = split.get(d.date);
      const allowed = Math.max(0, 40 - runningReg);
      const kept = Math.min(s.regularH, allowed);
      s.overtimeH += s.regularH - kept;
      s.regularH = kept;
      runningReg += kept;
    }
    for (const [date, s] of split) {
      const paid = sorted.find((d) => d.date === date).paidH;
      let reg = round2(s.regularH), ot = round2(s.overtimeH), dt = round2(s.doubleTimeH);
      reg = round2(reg + (round2(paid) - reg - ot - dt)); // absorb rounding drift
      out.set(date, { regularH: reg, overtimeH: ot, doubleTimeH: dt });
    }
  }
  return out;
}

// Pay-period report: rows per employee + crew totals, dates inclusive.
// Overtime is computed on WHOLE workweeks (all of the employee's days,
// including days outside the period that share a workweek with an
// in-period day); only in-period days are summed into the totals.
function payPeriodReport(db, startDate, endDate, timeZone, weekStartDow = 0) {
  const employees = [];
  const totals = { grossH: 0, lunchH: 0, breakH: 0, paidH: 0, regularH: 0, overtimeH: 0, doubleTimeH: 0 };
  for (const emp of db.employees) {
    const allDays = computeHours(db.punches.filter((p) => p.employeeId === emp.id), timeZone);
    const split = splitOvertime(allDays, weekStartDow);
    const withSplit = (d) => ({ ...d, ...(split.get(d.date) || { regularH: 0, overtimeH: 0, doubleTimeH: 0 }) });
    const days = allDays.filter((d) => d.date >= startDate && d.date <= endDate).map(withSplit);
    if (!days.length) continue;
    // Per-workweek breakdown: every workweek the period touches, with
    // totals over the in-period days of that week only.
    const weekMap = new Map();
    for (const d of days) {
      const wk = weekStartOf(d.date, weekStartDow);
      if (!weekMap.has(wk)) weekMap.set(wk, { weekStart: wk, weekEnd: addDaysKey(wk, 6), days: [], paidH: 0, regularH: 0, overtimeH: 0, doubleTimeH: 0 });
      const w = weekMap.get(wk);
      w.days.push(d);
      w.paidH = round2(w.paidH + d.paidH); w.regularH = round2(w.regularH + d.regularH);
      w.overtimeH = round2(w.overtimeH + d.overtimeH); w.doubleTimeH = round2(w.doubleTimeH + d.doubleTimeH);
    }
    const weeks = [...weekMap.values()].sort((a, b) => a.weekStart.localeCompare(b.weekStart));
    const sum = days.reduce((a, d) => ({
      grossH: a.grossH + d.grossH, lunchH: a.lunchH + d.lunchH,
      breakH: a.breakH + d.breakH, paidH: a.paidH + d.paidH,
      regularH: a.regularH + d.regularH, overtimeH: a.overtimeH + d.overtimeH, doubleTimeH: a.doubleTimeH + d.doubleTimeH,
    }), { grossH: 0, lunchH: 0, breakH: 0, paidH: 0, regularH: 0, overtimeH: 0, doubleTimeH: 0 });
    for (const k of Object.keys(totals)) totals[k] = round2(totals[k] + sum[k]);
    employees.push({
      employeeId: emp.id, name: emp.name,
      grossH: round2(sum.grossH), lunchH: round2(sum.lunchH),
      breakH: round2(sum.breakH), paidH: round2(sum.paidH),
      regularH: round2(sum.regularH), overtimeH: round2(sum.overtimeH), doubleTimeH: round2(sum.doubleTimeH),
      days, weeks,
    });
  }
  employees.sort((a, b) => a.name.localeCompare(b.name));
  for (const k of Object.keys(totals)) totals[k] = round2(totals[k]);
  return { startDate, endDate, weekStartDay: weekStartDow, employees, totals };
}

module.exports = { computeHours, payPeriodReport, localDateKey, round2, splitOvertime, weekStartOf, addDaysKey };
