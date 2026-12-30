// Unit tests for lib/calendar-grid.ts (CoursesCalendar cell priority, dots,
// out-of-month today guard, and blackout range boundaries).
//
//   node scripts/calendar-grid/run.mjs      exit 0 = every assertion held

import { createJiti } from "jiti";
import path from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "../..");

const jiti = createJiti(import.meta.url, {
  alias: { "@/": root + "/" },
  moduleCache: true,
});

const {
  getMonthCells,
  findBlackoutForDate,
  getCoursesCalendarCellState,
} = await jiti.import("@/lib/calendar-grid");

const blackouts = [
  { start_date: "2027-01-04", end_date: "2027-01-08", label: "วันหยุดพิเศษ/ติดธุระ" },
];

// 1. Inclusive blackout range boundaries
assert.equal(findBlackoutForDate("2027-01-03", blackouts), undefined);
assert.equal(findBlackoutForDate("2027-01-04", blackouts)?.label, "วันหยุดพิเศษ/ติดธุระ");
assert.equal(findBlackoutForDate("2027-01-06", blackouts)?.label, "วันหยุดพิเศษ/ติดธุระ");
assert.equal(findBlackoutForDate("2027-01-08", blackouts)?.label, "วันหยุดพิเศษ/ติดธุระ");
assert.equal(findBlackoutForDate("2027-01-09", blackouts), undefined);

// 2. Normal teaching day (Jan 11 Mon) -> blue fill, no dots
const teachingCell = getCoursesCalendarCellState({
  iso: "2027-01-11",
  inMonth: true,
  todayIso: "2026-12-30",
  teaching: true,
});
assert.equal(teachingCell.bg, "#E6F1FB");
assert.equal(teachingCell.color, "#185FA5");
assert.deepEqual(teachingCell.dots, []);
assert.equal(teachingCell.isToday, false);
assert.equal(teachingCell.title, "มีคาบเรียนตามตาราง");

// 3. Public holiday on a teaching day (Jan 1 Fri) -> yellow fill + blue dot
const holidayTeachingCell = getCoursesCalendarCellState({
  iso: "2027-01-01",
  inMonth: true,
  todayIso: "2026-12-30",
  teaching: true,
  holidayName: "New Year's Day",
});
assert.equal(holidayTeachingCell.bg, "#FEF9EC");
assert.equal(holidayTeachingCell.color, "#854F0B");
assert.deepEqual(holidayTeachingCell.dots, ["#185FA5"]);
assert.equal(holidayTeachingCell.title, "🎌 New Year's Day · มีคาบเรียนตามตาราง");

// 4. Blackout on a teaching day (Jan 4 Mon) -> red fill overrides blue + blue dot
const blackoutTeachingCell = getCoursesCalendarCellState({
  iso: "2027-01-04",
  inMonth: true,
  todayIso: "2026-12-30",
  teaching: true,
  blackout: findBlackoutForDate("2027-01-04", blackouts),
});
assert.equal(blackoutTeachingCell.bg, "#FCEBEB");
assert.equal(blackoutTeachingCell.color, "#A32D2D");
assert.deepEqual(blackoutTeachingCell.dots, ["#185FA5"]);
assert.equal(blackoutTeachingCell.title, "🚫 วันหยุดพิเศษ/ติดธุระ · มีคาบเรียนตามตาราง");

// 5. Blackout on a non-teaching day (Jan 6 Wed) -> red fill, no dots
const blackoutNonTeachingCell = getCoursesCalendarCellState({
  iso: "2027-01-06",
  inMonth: true,
  todayIso: "2026-12-30",
  teaching: false,
  blackout: findBlackoutForDate("2027-01-06", blackouts),
});
assert.equal(blackoutNonTeachingCell.bg, "#FCEBEB");
assert.equal(blackoutNonTeachingCell.color, "#A32D2D");
assert.deepEqual(blackoutNonTeachingCell.dots, []);
assert.equal(blackoutNonTeachingCell.title, "🚫 วันหยุดพิเศษ/ติดธุระ");

// 6. Blackout overlapping a public holiday (non-teaching) -> red fill + amber dot
const blackoutHolidayCell = getCoursesCalendarCellState({
  iso: "2027-01-01",
  inMonth: true,
  todayIso: "2026-12-30",
  teaching: false,
  holidayName: "New Year's Day",
  blackout: { start_date: "2027-01-01", end_date: "2027-01-08", label: "หยุดปีใหม่" },
});
assert.equal(blackoutHolidayCell.bg, "#FCEBEB");
assert.equal(blackoutHolidayCell.color, "#A32D2D");
assert.deepEqual(blackoutHolidayCell.dots, ["#854F0B"]);
assert.equal(blackoutHolidayCell.title, "🚫 หยุดปีใหม่ · 🎌 New Year's Day");

// 7. Blackout overlapping BOTH public holiday and teaching day -> red fill + [blue, amber] dots
const tripleOverlapCell = getCoursesCalendarCellState({
  iso: "2027-01-01",
  inMonth: true,
  todayIso: "2026-12-30",
  teaching: true,
  holidayName: "New Year's Day",
  blackout: { start_date: "2027-01-01", end_date: "2027-01-08", label: "หยุดปีใหม่" },
});
assert.equal(tripleOverlapCell.bg, "#FCEBEB");
assert.equal(tripleOverlapCell.color, "#A32D2D");
assert.deepEqual(tripleOverlapCell.dots, ["#185FA5", "#854F0B"]);
assert.equal(tripleOverlapCell.title, "🚫 หยุดปีใหม่ · 🎌 New Year's Day · มีคาบเรียนตามตาราง");

// 8. Out-of-month today (Dec 30 inside Jan 2027 grid) must NOT get today border or overlays
const jan2027Cells = getMonthCells(2027, 0);
const dec30InJan = jan2027Cells.find((c) => c.iso === "2026-12-30");
assert.ok(dec30InJan, "Jan 2027 grid should include leading 2026-12-30");
assert.equal(dec30InJan.inMonth, false);
const dec30OutState = getCoursesCalendarCellState({
  iso: dec30InJan.iso,
  inMonth: dec30InJan.inMonth,
  todayIso: "2026-12-30",
  teaching: true,
  holidayName: "Fake Holiday",
  blackout: { start_date: "2026-12-30", end_date: "2026-12-30", label: "Fake" },
});
assert.equal(dec30OutState.isToday, false);
assert.equal(dec30OutState.bg, "transparent");
assert.equal(dec30OutState.color, "#d1d5db");
assert.deepEqual(dec30OutState.dots, []);
assert.equal(dec30OutState.title, undefined);

// 9. In-month today (Dec 30 inside Dec 2026 grid) DOES get isToday = true
const dec2026Cells = getMonthCells(2026, 11);
const dec30InDec = dec2026Cells.find((c) => c.iso === "2026-12-30");
assert.ok(dec30InDec && dec30InDec.inMonth);
const dec30InState = getCoursesCalendarCellState({
  iso: dec30InDec.iso,
  inMonth: dec30InDec.inMonth,
  todayIso: "2026-12-30",
  teaching: false,
});
assert.equal(dec30InState.isToday, true);

console.log("PASS: calendar-grid unit tests (9/9 scenarios)");
