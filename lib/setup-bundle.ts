// "Setup bundle" — one JSON file that sets up a teacher's whole semester in one
// import: several courses with their rosters, teaching schedules, check-in rules
// and no-auto-open date ranges. Prepared by whoever administers the system (from
// the registrar's roster files) and uploaded by the teacher on the Import page,
// so a teacher who can't do five separate imports gets everything with one click.
// Pure parsing/validation only — the upload UI is app/admin/import/SetupBundleImport.tsx.

import type { GpsMode, SemesterConfig, TeachingDay } from "@/types";
import { countWeeksBetween } from "@/lib/week-utils";
import { parseGpsMode } from "@/lib/checkin-rules";

export const SETUP_BUNDLE_KIND = "attendance-setup-bundle";

export interface SetupBundleCourse {
  course_id: string;
  title: string;
  section: string;
  lecturer: string;
  teaching_schedule: TeachingDay[];
  /** [student_id, firstname, lastname, order_num] — compact rows keep the file small */
  students: [string, string, string, number][];
}

export interface SetupBundle {
  kind: typeof SETUP_BUNDLE_KIND;
  version: 1;
  label: string;
  semester: { start: string; end: string };
  rules: {
    otp_enabled: boolean;
    gps_mode: GpsMode;            // "record" needs a classroom location; falls back to "off" without one
    checkin_window_min: number;
    late_enabled: boolean;
    late_after_min: number;
    auto_open_lead_min: number;
    gps_radius_m: number;
    attendance_threshold: number;
  };
  blackouts: { start: string; end: string; label: string }[];
  courses: SetupBundleCourse[];
}

export type BundleParseResult = { ok: true; bundle: SetupBundle } | { ok: false; error: string };

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;

function isIsoDate(v: unknown): v is string {
  if (typeof v !== "string" || !ISO_DATE.test(v)) return false;
  const d = new Date(v + "T00:00:00Z");
  return !isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
}

function intIn(v: unknown, min: number, max: number): v is number {
  return typeof v === "number" && Number.isInteger(v) && v >= min && v <= max;
}

/** Validates an uploaded setup file. Error messages are Thai, shown to the teacher as-is. */
export function parseSetupBundle(text: string): BundleParseResult {
  let raw: unknown;
  try { raw = JSON.parse(text); } catch { return { ok: false, error: "ไฟล์นี้ไม่ใช่ไฟล์ตั้งค่าที่อ่านได้ (JSON ไม่ถูกต้อง)" }; }
  const b = raw as Record<string, unknown>;
  if (!b || typeof b !== "object" || b.kind !== SETUP_BUNDLE_KIND) {
    return { ok: false, error: "ไฟล์นี้ไม่ใช่ไฟล์ตั้งค่าของระบบเช็คชื่อ" };
  }
  if (b.version !== 1) return { ok: false, error: "ไฟล์ตั้งค่าเป็นเวอร์ชันที่ระบบนี้ไม่รองรับ" };

  const sem = b.semester as Record<string, unknown> | undefined;
  if (!sem || !isIsoDate(sem.start) || !isIsoDate(sem.end) || sem.end < sem.start) {
    return { ok: false, error: "วันเปิด–ปิดภาคในไฟล์ไม่ถูกต้อง" };
  }

  const r = b.rules as Record<string, unknown> | undefined;
  const gpsMode = parseGpsMode(r?.gps_mode);
  if (
    !r || typeof r.otp_enabled !== "boolean" || !gpsMode || typeof r.late_enabled !== "boolean" ||
    !intIn(r.checkin_window_min, 1, 180) || !intIn(r.late_after_min, 0, 180) ||
    !intIn(r.auto_open_lead_min, 0, 15) || !intIn(r.gps_radius_m, 50, 1000) ||
    !intIn(r.attendance_threshold, 0, 100)
  ) {
    return { ok: false, error: "ค่ากติกาการเช็คชื่อในไฟล์ไม่ถูกต้อง" };
  }

  const blackoutsRaw = Array.isArray(b.blackouts) ? b.blackouts : [];
  const blackouts: SetupBundle["blackouts"] = [];
  for (const x of blackoutsRaw as Record<string, unknown>[]) {
    if (!x || !isIsoDate(x.start) || !isIsoDate(x.end) || x.end < x.start || typeof x.label !== "string" || !x.label.trim()) {
      return { ok: false, error: "ช่วงวันที่ไม่เปิดคาบอัตโนมัติในไฟล์ไม่ถูกต้อง" };
    }
    blackouts.push({ start: x.start, end: x.end, label: x.label.trim() });
  }

  if (!Array.isArray(b.courses) || b.courses.length === 0 || b.courses.length > 20) {
    return { ok: false, error: "ไม่พบรายวิชาในไฟล์ตั้งค่า" };
  }
  const courses: SetupBundleCourse[] = [];
  const seenCourse = new Set<string>();
  for (const c of b.courses as Record<string, unknown>[]) {
    const id = typeof c?.course_id === "string" ? c.course_id.trim() : "";
    const section = typeof c?.section === "string" ? c.section.trim() : "";
    if (!id || !section) return { ok: false, error: "มีรายวิชาที่ไม่มีรหัสวิชาหรือ section" };
    const key = `${id}__${section}`;
    if (seenCourse.has(key)) return { ok: false, error: `วิชา ${id} section ${section} ซ้ำในไฟล์` };
    seenCourse.add(key);

    const schedule = Array.isArray(c.teaching_schedule) ? (c.teaching_schedule as TeachingDay[]) : [];
    if (schedule.length === 0 || schedule.some((t) =>
      !intIn(t?.day, 0, 6) || typeof t.period !== "string" ||
      !HHMM.test(t.start_time ?? "") || !HHMM.test(t.end_time ?? "") || (t.end_time ?? "") <= (t.start_time ?? "")
    )) {
      return { ok: false, error: `ตารางสอนของวิชา ${id} section ${section} ไม่ถูกต้อง` };
    }

    const rows = Array.isArray(c.students) ? (c.students as unknown[]) : [];
    if (rows.length === 0) return { ok: false, error: `วิชา ${id} section ${section} ไม่มีรายชื่อนักศึกษา` };
    const seenId = new Set<string>();
    for (const row of rows) {
      const [sid, first, last, order] = Array.isArray(row) ? row : [];
      if (typeof sid !== "string" || !/^\d{9}$/.test(sid) || typeof first !== "string" ||
          typeof last !== "string" || typeof order !== "number" || seenId.has(sid)) {
        return { ok: false, error: `รายชื่อนักศึกษาของวิชา ${id} section ${section} ไม่ถูกต้อง` };
      }
      seenId.add(sid);
    }

    courses.push({
      course_id: id,
      title: typeof c.title === "string" ? c.title : "",
      section,
      lecturer: typeof c.lecturer === "string" ? c.lecturer : "",
      teaching_schedule: schedule,
      students: rows as SetupBundleCourse["students"],
    });
  }

  return {
    ok: true,
    bundle: {
      kind: SETUP_BUNDLE_KIND,
      version: 1,
      label: typeof b.label === "string" ? b.label : "",
      semester: { start: sem.start as string, end: sem.end as string },
      rules: {
        otp_enabled: r.otp_enabled as boolean,
        gps_mode: gpsMode,
        checkin_window_min: r.checkin_window_min as number,
        late_enabled: r.late_enabled as boolean,
        late_after_min: r.late_after_min as number,
        auto_open_lead_min: r.auto_open_lead_min as number,
        gps_radius_m: r.gps_radius_m as number,
        attendance_threshold: r.attendance_threshold as number,
      },
      blackouts,
      courses,
    },
  };
}

/** "18.7958, 98.9523" (Google Maps' copy format) → coordinates, or null. */
export function parseLatLng(text: string): { lat: number; lng: number } | null {
  const m = text.match(/(-?\d+(?:\.\d+)?)\s*[,\s]\s*(-?\d+(?:\.\d+)?)/);
  if (!m) return null;
  const lat = Number(m[1]), lng = Number(m[2]);
  if (!(lat >= -90 && lat <= 90 && lng >= -180 && lng <= 180) || (lat === 0 && lng === 0)) return null;
  return { lat, lng };
}

/** The effective GPS mode: "record"/"enforce" need a classroom pin, or auto-open
 *  would skip the course entirely — without one, fall back to "off". */
export function effectiveGpsMode(bundle: SetupBundle, classroom: { lat: number; lng: number } | null): GpsMode {
  return bundle.rules.gps_mode !== "off" && !classroom ? "off" : bundle.rules.gps_mode;
}

/** Body for POST /api/sheets/import for one course of the bundle. */
export function bundleImportBody(
  bundle: SetupBundle,
  course: SetupBundleCourse,
  classroom: { lat: number; lng: number } | null
) {
  const semester_config: Omit<SemesterConfig, "course_id" | "section" | "created_at" | "updated_at"> = {
    semester_start: bundle.semester.start,
    total_weeks: countWeeksBetween(bundle.semester.start, bundle.semester.end) || 15,
    teaching_schedule: course.teaching_schedule,
    default_gps_radius: bundle.rules.gps_radius_m,
    default_otp_min: bundle.rules.checkin_window_min,
    default_late_min: bundle.rules.late_after_min,
    attendance_threshold: bundle.rules.attendance_threshold,
    auto_open_enabled: true,
    default_lat: classroom?.lat,
    default_lng: classroom?.lng,
    auto_open_lead_min: bundle.rules.auto_open_lead_min,
    otp_enabled: bundle.rules.otp_enabled,
    gps_mode: effectiveGpsMode(bundle, classroom),
    late_enabled: bundle.rules.late_enabled,
  };
  return {
    course_id: course.course_id,
    title: course.title,
    section: course.section,
    lecturer: course.lecturer,
    students: course.students.map(([student_id, firstname, lastname, order_num]) => ({
      student_id, firstname, lastname, order_num,
    })),
    semester_config,
  };
}
