// Shared canonicalization & SHA-256 checksum logic for Google Sheet <-> D1 parity.
// Must remain 100% identical to cloudflare/d1-proxy/src/canonical.ts.

import { createHash } from "crypto";

export type SheetTabName =
  | "courses"
  | "students"
  | "sessions"
  | "attendance"
  | "semester_config"
  | "academic_calendar"
  | "audit_log";

export const SHEET_TABS: readonly SheetTabName[] = [
  "courses",
  "students",
  "sessions",
  "attendance",
  "semester_config",
  "academic_calendar",
  "audit_log",
] as const;

function s(v: unknown): string {
  if (v === null || v === undefined) return "";
  return String(v);
}

function intOr(v: unknown, fallback: number): number {
  if (v === null || v === undefined || v === "") return fallback;
  const n = typeof v === "number" ? v : parseInt(String(v), 10);
  return Number.isFinite(n) ? Math.trunc(n) : fallback;
}

function nullableInt(v: unknown): number | null {
  if (v === null || v === undefined || v === "") return null;
  const n = typeof v === "number" ? v : parseInt(String(v), 10);
  return Number.isFinite(n) ? Math.trunc(n) : null;
}

function numOr(v: unknown, fallback: number): number {
  if (v === null || v === undefined || v === "") return fallback;
  const n = typeof v === "number" ? v : parseFloat(String(v));
  return Number.isFinite(n) ? n : fallback;
}

function nullableNum(v: unknown): number | null {
  if (v === null || v === undefined || v === "") return null;
  const n = typeof v === "number" ? v : parseFloat(String(v));
  return Number.isFinite(n) ? n : null;
}

function boolInt(v: unknown, defaultTrue = false): number {
  if (v === null || v === undefined || v === "") return defaultTrue ? 1 : 0;
  if (typeof v === "boolean") return v ? 1 : 0;
  if (typeof v === "number") return v !== 0 ? 1 : 0;
  const upper = String(v).toUpperCase();
  if (defaultTrue) return upper === "FALSE" || upper === "0" ? 0 : 1;
  return upper === "TRUE" || upper === "1" ? 1 : 0;
}

function normalizeGpsCell(v: unknown): string {
  const upper = s(v).toUpperCase();
  if (upper === "FALSE" || upper === "OFF") return "FALSE";
  if (upper === "RECORD") return "RECORD";
  return "TRUE";
}

function normalizeGpsMode(v: unknown): string {
  const lower = s(v).toLowerCase();
  if (lower === "off" || lower === "record" || lower === "enforce") return lower;
  return "enforce";
}

function normalizeScheduleJson(v: unknown): string {
  if (typeof v === "string") {
    try {
      return JSON.stringify(JSON.parse(v));
    } catch {
      return v || "[]";
    }
  }
  if (Array.isArray(v)) return JSON.stringify(v);
  return "[]";
}

/** Converts a raw Google Sheets row array (string[]) into a keyed object matching D1 columns. */
export function sheetRowToObject(
  tab: SheetTabName,
  r: string[]
): Record<string, unknown> | null {
  if (!r || r.every((cell) => !cell || cell === "")) return null;

  switch (tab) {
    case "courses":
      if (!r[0]) return null;
      return {
        course_id: r[0] ?? "",
        title: r[1] ?? "",
        section: r[2] ?? "",
        semester: r[3] ?? "",
        year: r[4] ?? "",
        lecturer: r[5] ?? "",
      };

    case "students":
      if (!r[0]) return null;
      return {
        student_id: r[0] ?? "",
        firstname: r[1] ?? "",
        lastname: r[2] ?? "",
        course_id: r[3] ?? "",
        section: r[4] ?? "",
        order_num: intOr(r[5], 0),
      };

    case "sessions":
      if (!r[0]) return null;
      return {
        session_id: r[0] ?? "",
        course_id: r[1] ?? "",
        section: r[2] ?? "",
        period: r[3] ?? "",
        date: r[4] ?? "",
        otp: r[5] ?? "",
        lat: numOr(r[6], 0),
        lng: numOr(r[7], 0),
        radius_m: intOr(r[8], 0),
        late_after_min: intOr(r[9], 0),
        otp_expire_min: intOr(r[10], 0),
        opened_at: r[11] ?? "",
        closed_at: r[12] ?? "",
        week_number: nullableInt(r[13]),
        week_label: r[14] ?? "",
        is_past_session: boolInt(r[15], false),
        period_count: intOr(r[16], 1),
        period_end: nullableInt(r[17]),
        check_in_mode: r[18] ?? "",
        linked_session_id: r[19] ?? "",
        part_number: nullableInt(r[20]),
        late_enabled: boolInt(r[21], true),
        start_time: r[22] ?? "",
        end_time: r[23] ?? "",
        gps_enabled: normalizeGpsCell(r[24]),
        otp_enabled: boolInt(r[25], true),
      };

    case "attendance":
      if (!r[0]) return null;
      return {
        attendance_id: r[0] ?? "",
        session_id: r[1] ?? "",
        course_id: r[2] ?? "",
        student_id: r[3] ?? "",
        firstname: r[4] ?? "",
        lastname: r[5] ?? "",
        status: r[6] || "absent",
        gps_pass: boolInt(r[7], false),
        distance_m: numOr(r[8], 0),
        checked_at: r[9] ?? "",
        overridden: boolInt(r[10], false),
        overridden_at: r[11] ?? "",
        device_fingerprint: r[12] ?? "",
        edited_at: r[13] ?? "",
        edited_from: r[14] ?? "",
        edited_to: r[15] ?? "",
        edit_note: r[16] ?? "",
        is_manual_entry: boolInt(r[17], false),
        flagged: boolInt(r[18], false),
        flagged_at: r[19] ?? "",
        action_taken: r[20] ?? "",
        action_taken_at: r[21] ?? "",
        device_fingerprint_gpu: r[22] ?? "",
        ip_address: r[23] ?? "",
        lat: nullableNum(r[24]),
        lng: nullableNum(r[25]),
      };

    case "semester_config":
      if (!r[0]) return null;
      return {
        course_id: r[0] ?? "",
        section: r[1] ?? "",
        semester_start: r[2] ?? "",
        total_weeks: intOr(r[3], 15),
        teaching_schedule: normalizeScheduleJson(r[4]),
        default_gps_radius: intOr(r[5], 200),
        default_otp_min: intOr(r[6], 15),
        default_late_min: intOr(r[7], 15),
        attendance_threshold: intOr(r[8], 80),
        created_at: r[9] ?? "",
        updated_at: r[10] ?? "",
        auto_open_enabled: boolInt(r[11], false),
        default_lat: nullableNum(r[12]),
        default_lng: nullableNum(r[13]),
        auto_open_lead_min: intOr(r[14], 0),
        otp_enabled: boolInt(r[15], true),
        gps_mode: normalizeGpsMode(r[16]),
        late_enabled: boolInt(r[17], true),
      };

    case "academic_calendar":
      if (!r[0]) return null;
      return {
        id: r[0] ?? "",
        start_date: r[1] ?? "",
        end_date: r[2] ?? "",
        label: r[3] ?? "",
        created_at: r[4] ?? "",
      };

    case "audit_log":
      if (!r[0]) return null;
      return {
        log_id: r[0] ?? "",
        timestamp: r[1] ?? "",
        action: r[2] ?? "",
        entity_type: r[3] ?? "",
        entity_id: r[4] ?? "",
        changed_from: r[5] ?? "",
        changed_to: r[6] ?? "",
        note: r[7] ?? "",
        actor: r[8] ?? "",
      };
  }
}

export function canonicalTupleForRow(
  tab: SheetTabName,
  row: Record<string, unknown>
): { key: string; tuple: unknown[] } {
  switch (tab) {
    case "courses": {
      const course_id = s(row.course_id);
      const section = s(row.section);
      return {
        key: `${course_id}\u0000${section}`,
        tuple: [
          course_id,
          s(row.title),
          section,
          s(row.semester),
          s(row.year),
          s(row.lecturer),
        ],
      };
    }
    case "students": {
      const student_id = s(row.student_id);
      const course_id = s(row.course_id);
      const section = s(row.section);
      return {
        key: `${student_id}\u0000${course_id}\u0000${section}`,
        tuple: [
          student_id,
          s(row.firstname),
          s(row.lastname),
          course_id,
          section,
          intOr(row.order_num, 0),
        ],
      };
    }
    case "sessions": {
      const session_id = s(row.session_id);
      return {
        key: session_id,
        tuple: [
          session_id,
          s(row.course_id),
          s(row.section),
          s(row.period),
          s(row.date),
          s(row.otp),
          numOr(row.lat, 0),
          numOr(row.lng, 0),
          intOr(row.radius_m, 0),
          intOr(row.late_after_min, 0),
          intOr(row.otp_expire_min, 0),
          s(row.opened_at),
          s(row.closed_at),
          nullableInt(row.week_number),
          s(row.week_label),
          boolInt(row.is_past_session, false),
          intOr(row.period_count, 1),
          nullableInt(row.period_end),
          s(row.check_in_mode),
          s(row.linked_session_id),
          nullableInt(row.part_number),
          boolInt(row.late_enabled, true),
          s(row.start_time),
          s(row.end_time),
          normalizeGpsCell(row.gps_enabled),
          boolInt(row.otp_enabled, true),
        ],
      };
    }
    case "attendance": {
      const attendance_id = s(row.attendance_id);
      return {
        key: attendance_id,
        tuple: [
          attendance_id,
          s(row.session_id),
          s(row.course_id),
          s(row.student_id),
          s(row.firstname),
          s(row.lastname),
          s(row.status) || "absent",
          boolInt(row.gps_pass, false),
          numOr(row.distance_m, 0),
          s(row.checked_at),
          boolInt(row.overridden, false),
          s(row.overridden_at),
          s(row.device_fingerprint),
          s(row.edited_at),
          s(row.edited_from),
          s(row.edited_to),
          s(row.edit_note),
          boolInt(row.is_manual_entry, false),
          boolInt(row.flagged, false),
          s(row.flagged_at),
          s(row.action_taken),
          s(row.action_taken_at),
          s(row.device_fingerprint_gpu),
          s(row.ip_address),
          nullableNum(row.lat),
          nullableNum(row.lng),
        ],
      };
    }
    case "semester_config": {
      const course_id = s(row.course_id);
      const section = s(row.section);
      return {
        key: `${course_id}\u0000${section}`,
        tuple: [
          course_id,
          section,
          s(row.semester_start),
          intOr(row.total_weeks, 15),
          normalizeScheduleJson(row.teaching_schedule),
          intOr(row.default_gps_radius, 200),
          intOr(row.default_otp_min, 15),
          intOr(row.default_late_min, 15),
          intOr(row.attendance_threshold, 80),
          s(row.created_at),
          s(row.updated_at),
          boolInt(row.auto_open_enabled, false),
          nullableNum(row.default_lat),
          nullableNum(row.default_lng),
          intOr(row.auto_open_lead_min, 0),
          boolInt(row.otp_enabled, true),
          normalizeGpsMode(row.gps_mode),
          boolInt(row.late_enabled, true),
        ],
      };
    }
    case "academic_calendar": {
      const id = s(row.id);
      return {
        key: id,
        tuple: [
          id,
          s(row.start_date),
          s(row.end_date),
          s(row.label),
          s(row.created_at),
        ],
      };
    }
    case "audit_log": {
      const log_id = s(row.log_id);
      return {
        key: log_id,
        tuple: [
          log_id,
          s(row.timestamp),
          s(row.action),
          s(row.entity_type),
          s(row.entity_id),
          s(row.changed_from),
          s(row.changed_to),
          s(row.note),
          s(row.actor),
        ],
      };
    }
  }
}

export function computeTabChecksumSync(
  tab: SheetTabName,
  rows: Record<string, unknown>[]
): { rowCount: number; checksum: string } {
  // Deduplicate by primary key (last row wins, matching SQLite ON CONFLICT DO UPDATE)
  const deduped = new Map<string, unknown[]>();
  for (const r of rows) {
    const { key, tuple } = canonicalTupleForRow(tab, r);
    deduped.set(key, tuple);
  }
  const entries = [...deduped.entries()].sort((a, b) =>
    a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0
  );
  const serialized = entries.map(([, tuple]) => JSON.stringify(tuple)).join("\n");
  const checksum = createHash("sha256").update(serialized).digest("hex");
  return { rowCount: entries.length, checksum };
}
