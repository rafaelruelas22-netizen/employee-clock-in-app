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

// Pay-period report: rows per employee + crew totals, dates inclusive.
function payPeriodReport(db, startDate, endDate, timeZone) {
  const employees = [];
  const totals = { grossH: 0, lunchH: 0, breakH: 0, paidH: 0 };
  for (const emp of db.employees) {
    const days = computeHours(db.punches.filter((p) => p.employeeId === emp.id), timeZone)
      .filter((d) => d.date >= startDate && d.date <= endDate);
    if (!days.length) continue;
    const sum = days.reduce((a, d) => ({
      grossH: a.grossH + d.grossH, lunchH: a.lunchH + d.lunchH,
      breakH: a.breakH + d.breakH, paidH: a.paidH + d.paidH,
    }), { grossH: 0, lunchH: 0, breakH: 0, paidH: 0 });
    for (const k of Object.keys(totals)) totals[k] = round2(totals[k] + sum[k]);
    employees.push({
      employeeId: emp.id, name: emp.name,
      grossH: round2(sum.grossH), lunchH: round2(sum.lunchH),
      breakH: round2(sum.breakH), paidH: round2(sum.paidH),
      days,
    });
  }
  employees.sort((a, b) => a.name.localeCompare(b.name));
  return { startDate, endDate, employees, totals };
}

module.exports = { computeHours, payPeriodReport, localDateKey, round2 };
