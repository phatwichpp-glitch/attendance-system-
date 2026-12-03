import Holidays from "date-holidays";

// Thai public holidays: `date-holidays` plus the ones it doesn't know about.
//
// date-holidays covers the fixed-date national holidays, but not Thailand's
// substitution days (วันหยุดชดเชย — a holiday falling on a weekend moves to the next
// working day), cabinet-declared special holidays (วันหยุดกรณีพิเศษ), or — for some
// years — the lunar Buddhist holidays. Missing one means the scheduler auto-opens a
// class on a day off and then marks every student absent when it closes, so these
// are listed by hand from official announcements. Only add a date once it's
// confirmed as a government (ราชการ) holiday; note the source next to it.
const EXTRA_HOLIDAYS: { date: string; name: string }[] = [
  // Substitution for Sat 5 Dec 2569 (King Bhumibol's birthday / National Day / Father's Day).
  { date: "2026-12-07", name: "Substitution Day (Father's Day / National Day)" },
  // Special holiday for the royal cremation of Queen Sirikit — cabinet resolution 10 Nov 2569.
  { date: "2026-12-16", name: "Special Holiday (Royal Cremation Ceremony)" },
  // ── 2570 (2027) — days date-holidays lacks, per the government column of Thai PBS's
  // 2570 holiday calendar (thaipbs.or.th/news/content/573165, 23 Nov 2569), which
  // matches the Bank of Thailand's list (37/2569) except where noted. Re-check against
  // the cabinet's official 2570 list when it's published.
  // Deliberately absent: Sat 1 May / Mon 3 May (Labour Day + substitution) — private
  // sector and banks only; government offices and public universities work (they
  // only get Tue 4 May, Coronation Day, which date-holidays already has).
  { date: "2027-02-22", name: "Substitution Day (Makha Bucha)" },          // Sun 21 Feb
  { date: "2027-05-20", name: "Visakha Bucha Day" },
  { date: "2027-07-19", name: "Buddhist Lent Day (Khao Phansa)" },         // government holiday; Asanha Bucha is Sun 18 Jul
  { date: "2027-10-25", name: "Substitution Day (Chulalongkorn Day)" },    // Sat 23 Oct
  { date: "2027-12-06", name: "Substitution Day (Father's Day / National Day)" }, // Sun 5 Dec
];

const hd = new Holidays("TH");
const cache = new Map<number, Map<string, string>>();

/** date (YYYY-MM-DD) → name, for every Thai public holiday in `year`. */
function holidaysOf(year: number): Map<string, string> {
  let m = cache.get(year);
  if (!m) {
    m = new Map();
    for (const h of hd.getHolidays(year)) {
      if (h.type === "public") m.set(h.date.slice(0, 10), h.name);
    }
    for (const h of EXTRA_HOLIDAYS) {
      if (h.date.startsWith(`${year}-`) && !m.has(h.date)) m.set(h.date, h.name);
    }
    cache.set(year, m);
  }
  return m;
}

export function isThaiPublicHoliday(dateStr: string): boolean {
  return holidaysOf(parseInt(dateStr.slice(0, 4), 10)).has(dateStr);
}

export function getThaiPublicHolidays(year: number): { date: string; name: string; type: "public" }[] {
  return [...holidaysOf(year)]
    .map(([date, name]) => ({ date, name, type: "public" as const }))
    .sort((a, b) => a.date.localeCompare(b.date));
}
