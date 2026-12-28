// Deterministic canonicalization & SHA-256 checksum for all 7 AttendanceDB tabs.
// Identical logic is mirrored in lib/d1-canonical.ts so Google Sheet rows and D1
// rows produce the exact same SHA-256 digest when data matches 100%.

import type { SheetTabName } from "./types";
import { bytesToHex } from "./auth";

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

export async function computeTabChecksum(
  tab: SheetTabName,
  rows: Record<string, unknown>[]
): Promise<{ rowCount: number; checksum: string }> {
  const normalized = rows.map((r) => canonicalTupleForRow(tab, r));
  normalized.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  const serialized = normalized.map((n) => JSON.stringify(n.tuple)).join("\n");
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(serialized)
  );
  return {
    rowCount: rows.length,
    checksum: bytesToHex(new Uint8Array(digest)),
  };
}
