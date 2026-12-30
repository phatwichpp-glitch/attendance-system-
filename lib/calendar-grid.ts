// Shared month-grid math for the Google-Calendar-style mini widgets used on
// the Courses page (CoursesCalendar) and the admin Calendar page — kept here
// so both stay pixel-identical without duplicating the leading/trailing-day
// and UTC-boundary arithmetic.

export const THAI_MONTHS = [
  "มกราคม", "กุมภาพันธ์", "มีนาคม", "เมษายน", "พฤษภาคม", "มิถุนายน",
  "กรกฎาคม", "สิงหาคม", "กันยายน", "ตุลาคม", "พฤศจิกายน", "ธันวาคม",
];
export const THAI_DOW = ["อา", "จ", "อ", "พ", "พฤ", "ศ", "ส"];

export interface MonthCell {
  iso: string;
  day: number;
  inMonth: boolean;
}

export interface BlackoutRange {
  start_date: string;
  end_date: string;
  label: string;
}

export interface CoursesCalendarCellState {
  bg: string;
  color: string;
  isToday: boolean;
  blackout?: BlackoutRange;
  holidayName?: string;
  teaching: boolean;
  dots: string[];
  title?: string;
}

export function findBlackoutForDate<T extends BlackoutRange>(
  iso: string,
  blackouts: readonly T[]
): T | undefined {
  return blackouts.find((b) => iso >= b.start_date && iso <= b.end_date);
}

/** Resolves visual state for a single cell in CoursesCalendar (priority: blackout > holiday > teaching). */
export function getCoursesCalendarCellState(params: {
  iso: string;
  inMonth: boolean;
  todayIso: string;
  teaching: boolean;
  holidayName?: string;
  blackout?: BlackoutRange;
}): CoursesCalendarCellState {
  const { iso, inMonth, todayIso } = params;
  const teaching = inMonth && params.teaching;
  const holidayName = inMonth ? params.holidayName : undefined;
  const blackout = inMonth ? params.blackout : undefined;
  const isToday = inMonth && iso === todayIso;

  let bg = "transparent";
  let color = inMonth ? "#374151" : "#d1d5db";
  if (blackout) {
    bg = "#FCEBEB";
    color = "#A32D2D";
  } else if (holidayName) {
    bg = "#FEF9EC";
    color = "#854F0B";
  } else if (teaching) {
    bg = "#E6F1FB";
    color = "#185FA5";
  }

  // Secondary dots indicate overlaid signals beneath the primary fill:
  // blue = scheduled teaching day under a blackout/holiday; amber = public holiday under a blackout.
  const dots: string[] = [];
  if (teaching && (blackout || holidayName)) dots.push("#185FA5");
  if (blackout && holidayName) dots.push("#854F0B");

  const title =
    [
      blackout ? `🚫 ${blackout.label}` : null,
      holidayName ? `🎌 ${holidayName}` : null,
      teaching ? "มีคาบเรียนตามตาราง" : null,
    ]
      .filter(Boolean)
      .join(" · ") || undefined;

  return { bg, color, isToday, blackout, holidayName, teaching, dots, title };
}

function pad(n: number): string {
  return n < 10 ? `0${n}` : `${n}`;
}

export function toIso(y: number, mZeroIdx: number, d: number): string {
  return `${y}-${pad(mZeroIdx + 1)}-${pad(d)}`;
}

/** month is 0-11. Always returns full weeks (multiple of 7, at least 35 cells). */
export function getMonthCells(year: number, month: number): MonthCell[] {
  const firstOfMonth = new Date(Date.UTC(year, month, 1));
  const startDow = firstOfMonth.getUTCDay(); // 0=Sun
  const daysInMonth = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  const daysInPrevMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();

  const list: MonthCell[] = [];
  for (let i = 0; i < startDow; i++) {
    const d = daysInPrevMonth - startDow + 1 + i;
    const m = month === 0 ? 11 : month - 1;
    const y = month === 0 ? year - 1 : year;
    list.push({ iso: toIso(y, m, d), day: d, inMonth: false });
  }
  for (let d = 1; d <= daysInMonth; d++) {
    list.push({ iso: toIso(year, month, d), day: d, inMonth: true });
  }
  while (list.length % 7 !== 0 || list.length < 35) {
    const last = list[list.length - 1];
    const [y, m, d] = last.iso.split("-").map(Number);
    const next = new Date(Date.UTC(y, m - 1, d + 1));
    list.push({ iso: next.toISOString().slice(0, 10), day: next.getUTCDate(), inMonth: false });
  }
  return list;
}
