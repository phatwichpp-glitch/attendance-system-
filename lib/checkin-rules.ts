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

export interface CourseRef {
  course_id: string;
  section: string;
}

/** Max course+section pairs one combined link may carry (bounds the per-request
 *  index lookups on the public check-in endpoint). */
export const MAX_LINK_COURSES = 12;

/** Stable check-in link for one or more course+sections of one admin — the same
 *  URL works for every session of those courses, so a teacher can post it to the
 *  class group once and pin it. Several pairs = one link for classes taught
 *  together (or for all of a teacher's courses): the server picks whichever open
 *  session the student's ID is enrolled in. Resolved via lookupByCourse in
 *  lib/session-store.ts. */
export function combinedCheckinPath(spreadsheetId: string, courses: CourseRef[]): string {
  const q = new URLSearchParams();
  for (const c of courses.slice(0, MAX_LINK_COURSES)) {
    q.append("c", c.course_id);
    q.append("sec", c.section);
  }
  q.append("sid", spreadsheetId);
  return `/check?${q.toString()}`;
}

export function courseCheckinPath(spreadsheetId: string, courseId: string, section: string): string {
  return combinedCheckinPath(spreadsheetId, [{ course_id: courseId, section }]);
}

// What the course index (session-store) remembers about a course's latest opened
// session — enough for the public link to answer "is check-in open, and how?"
// without a Sheets read on every page load.
export interface CourseIndexEntry extends CourseRef {
  sessionId: string;
  period: string;
  closes_at: string;    // ISO — opened_at + otp_expire_min
  otp_enabled: boolean;
  gps_mode: GpsMode;
}

export function courseIndexEntry(
  s: Pick<Session, "session_id" | "course_id" | "section" | "period" | "opened_at" | "otp_expire_min"
    | "otp_enabled" | "gps_mode" | "gps_enabled">
): CourseIndexEntry {
  return {
    sessionId: s.session_id,
    course_id: s.course_id,
    section: s.section,
    period: s.period,
    closes_at: new Date(new Date(s.opened_at).getTime() + s.otp_expire_min * 60_000).toISOString(),
    otp_enabled: s.otp_enabled !== false,
    gps_mode: resolveGpsMode(s),
  };
}

const GPS_STRICTNESS: Record<GpsMode, number> = { off: 0, record: 1, enforce: 2 };

/** The strictest GPS mode among several sessions — a combined link asks for
 *  location if any of its open sessions uses it. */
export function strictestGpsMode(modes: GpsMode[]): GpsMode {
  return modes.reduce<GpsMode>((a, b) => (GPS_STRICTNESS[b] > GPS_STRICTNESS[a] ? b : a), "off");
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

// ─── Import form / check page helpers (pure, so scripts/import-safety can test them) ──

export type ImportRulesState = "pending" | "unknown" | "new" | "known";

/** The check-in rules the Import page may send. Only when the course's existing
 *  rules were loaded into the form ("known") or the course has none yet ("new") —
 *  otherwise they are left out, and the server keeps the course's existing rules
 *  instead of overwriting them with the form's defaults. */
export function importRulesPayload(
  state: ImportRulesState,
  form: { otp_enabled: boolean; gps_mode: GpsMode; late_enabled: boolean }
): { otp_enabled?: boolean; gps_mode?: GpsMode; late_enabled?: boolean } {
  return state === "known" || state === "new"
    ? { otp_enabled: form.otp_enabled, gps_mode: form.gps_mode, late_enabled: form.late_enabled }
    : {};
}

/** A course link (c=…) that has lost its sid — cut off when copied or forwarded.
 *  Anything without c= (a deliberate Manual Check-In, a QR link) is never "incomplete". */
export function isIncompleteCourseLink(p: { sessionId: string; otp: string; courseCount: number; sid: string }): boolean {
  return !p.sessionId && !p.otp && p.courseCount > 0 && !p.sid;
}
