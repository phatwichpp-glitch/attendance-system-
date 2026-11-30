// Per-course check-in rules (OTP on/off, GPS enforce/record/off, late on/off) —
// shared helpers used by both the server (check-in route, sheets layer, scheduler)
// and the client (session view, projector, settings pages). Pure functions only.

import type { GpsMode, Session } from "@/types";

// ─── GPS mode ─────────────────────────────────────────────────────────────────

/** Effective GPS mode of a session. Sessions created before gps_mode existed
 *  only carry gps_enabled (false = online class, everything else = enforced). */
export function resolveGpsMode(s: Pick<Session, "gps_mode" | "gps_enabled">): GpsMode {
  if (s.gps_mode) return s.gps_mode;
  return s.gps_enabled === false ? "off" : "enforce";
}

export function parseGpsMode(v: unknown): GpsMode | undefined {
  return v === "enforce" || v === "record" || v === "off" ? v : undefined;
}

// Sheet encoding for GPS mode. The sessions tab reuses its existing gps_enabled
// column (Y) for this: "TRUE"/"FALSE" keep their old meaning and "RECORD" is the
// new collect-only mode. Code that only checks `!== "FALSE"` (written before this
// mode existed) therefore still sees a RECORD session as "GPS on", never as an
// online class.
export function gpsModeToCell(mode: GpsMode): string {
  return mode === "off" ? "FALSE" : mode === "record" ? "RECORD" : "TRUE";
}

export function gpsModeFromCell(cell: string | undefined): GpsMode {
  return cell === "FALSE" ? "off" : cell === "RECORD" ? "record" : "enforce";
}

// ─── Course check-in link ─────────────────────────────────────────────────────

/** Stable per-course check-in link — the same URL works for every session of the
 *  course, so a teacher can post it to the class group once and pin it. Resolved
 *  server-side to whichever session is currently open (see lookupByCourse in
 *  lib/session-store.ts). */
export function courseCheckinPath(spreadsheetId: string, courseId: string, section: string): string {
  const q = new URLSearchParams({ c: courseId, sec: section, sid: spreadsheetId });
  return `/check?${q.toString()}`;
}

// ─── Name matching (no-OTP mode) ──────────────────────────────────────────────

// Longest first where one is a prefix of another (นางสาว before นาง).
const THAI_TITLE_PREFIXES = ["นางสาว", "นาง", "นาย", "น.ส.", "เด็กชาย", "เด็กหญิง", "ด.ช.", "ด.ญ."];
const LATIN_TITLE_PREFIX = /^(mrs|mr|ms|miss)(\.\s*|\s+)/;

/** Canonical form of a full name for roster matching. Forgiving about things a
 *  student can't see or reasonably get "wrong" — title prefix (นาย/นางสาว/Mr.),
 *  spacing, letter case, invisible characters, and the two ways ำ can be typed —
 *  while still requiring the actual name to be spelled exactly as in the roster.
 *  First+last are compared as one string so a roster that splits a name
 *  differently from the student (e.g. a two-word first name) still matches. */
export function normalizePersonName(first: string, last: string): string {
  let s = `${first ?? ""} ${last ?? ""}`
    .normalize("NFC")
    .replace(/ํา/g, "ำ")      // nikhahit + sara aa typed separately → sara am
    .replace(/[​-‍﻿]/g, "")   // zero-width characters
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
  const thai = THAI_TITLE_PREFIXES.find((p) => s.startsWith(p));
  if (thai) s = s.slice(thai.length);
  else s = s.replace(LATIN_TITLE_PREFIX, "");
  return s.replace(/[\s.]/g, "");
}

export function namesMatch(
  roster: { firstname: string; lastname: string },
  typedFirst: string,
  typedLast: string
): boolean {
  const expected = normalizePersonName(roster.firstname, roster.lastname);
  const typed = normalizePersonName(typedFirst, typedLast);
  if (!typed || !expected) return false;
  if (typed === expected) return true;
  // Registrar records with only one name part (empty first or last name — e.g.
  // Myanmar names with no surname, or a Thai record holding a single name) can't
  // be matched exactly against the first + last a student types from memory, so
  // accept a typed full name that contains the recorded one.
  const singlePart = !(roster.firstname ?? "").trim() || !(roster.lastname ?? "").trim();
  return singlePart && expected.length >= 2 && typed.includes(expected);
}
