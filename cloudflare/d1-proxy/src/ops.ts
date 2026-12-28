// Whitelisted D1 operations ONLY — never accepts raw SQL strings from clients.
// Every query uses parameterized prepared statements and atomic db.batch().

import type {
  AllowedOpName,
  D1DatabaseLike,
  D1PreparedStatementLike,
  SheetTabName,
} from "./types";
import { SHEET_TABS } from "./types";
import { computeTabChecksum } from "./canonical";

export class OpValidationError extends Error {
  constructor(message: string, readonly status: number = 400) {
    super(message);
    this.name = "OpValidationError";
  }
}

export const ALLOWED_OPS: ReadonlySet<string> = new Set<AllowedOpName>([
  "upsertTeacher",
  "getTeacherStatus",
  "upsertCourse",
  "updateCourseById",
  "deleteCourseById",
  "upsertStudents",
  "addStudent",
  "updateStudentById",
  "deleteStudentById",
  "deleteAttendanceForStudent",
  "createSession",
  "closeSessionInSheet",
  "updateSessionById",
  "deleteSessionById",
  "bulkDisableGpsForSessions",
  "addAttendance",
  "overrideAttendanceRecord",
  "editAttendanceRecord",
  "updateAttendanceFields",
  "markAbsentStudents",
  "deleteAttendanceById",
  "deleteAutoAbsentForSession",
  "upsertSemesterConfig",
  "addAcademicBlackout",
  "deleteAcademicBlackout",
  "appendAuditLog",
  "backfillChunk",
  "upsertSyncState",
  "recordOutboxEvent",
  "verifyTab",
  "batchOps",
]);

const TAB_SET: ReadonlySet<string> = new Set<SheetTabName>(SHEET_TABS);
const MAX_BATCH_OPS = 50;
const MAX_BACKFILL_CHUNK = 250;
const DB_BATCH_CHUNK_SIZE = 200;

function nowIso(): string {
  return new Date().toISOString();
}

function asObj(v: unknown, label = "payload"): Record<string, unknown> {
  if (!v || typeof v !== "object" || Array.isArray(v)) {
    throw new OpValidationError(`${label} must be a JSON object`);
  }
  return v as Record<string, unknown>;
}

function reqStr(obj: Record<string, unknown>, key: string, maxLen = 500): string {
  const v = obj[key];
  if (typeof v !== "string" || v.trim().length === 0 || v.length > maxLen) {
    throw new OpValidationError(`Invalid or missing string field: ${key}`);
  }
  return v;
}

function optStr(obj: Record<string, unknown>, key: string, fallback = ""): string {
  const v = obj[key];
  if (v === null || v === undefined) return fallback;
  return String(v);
}

function optInt(obj: Record<string, unknown>, key: string, fallback: number): number {
  const v = obj[key];
  if (v === null || v === undefined || v === "") return fallback;
  const n = typeof v === "number" ? v : parseInt(String(v), 10);
  return Number.isFinite(n) ? Math.trunc(n) : fallback;
}

function optNullableInt(obj: Record<string, unknown>, key: string): number | null {
  const v = obj[key];
  if (v === null || v === undefined || v === "") return null;
  const n = typeof v === "number" ? v : parseInt(String(v), 10);
  return Number.isFinite(n) ? Math.trunc(n) : null;
}

function optNum(obj: Record<string, unknown>, key: string, fallback: number): number {
  const v = obj[key];
  if (v === null || v === undefined || v === "") return fallback;
  const n = typeof v === "number" ? v : parseFloat(String(v));
  return Number.isFinite(n) ? n : fallback;
}

function optNullableNum(obj: Record<string, unknown>, key: string): number | null {
  const v = obj[key];
  if (v === null || v === undefined || v === "") return null;
  const n = typeof v === "number" ? v : parseFloat(String(v));
  return Number.isFinite(n) ? n : null;
}

function optBoolInt(obj: Record<string, unknown>, key: string, defaultTrue = false): number {
  const v = obj[key];
  if (v === null || v === undefined || v === "") return defaultTrue ? 1 : 0;
  if (typeof v === "boolean") return v ? 1 : 0;
  if (typeof v === "number") return v !== 0 ? 1 : 0;
  const upper = String(v).toUpperCase();
  if (defaultTrue) return upper === "FALSE" || upper === "0" ? 0 : 1;
  return upper === "TRUE" || upper === "1" ? 1 : 0;
}

function normalizeGpsCell(row: Record<string, unknown>): string {
  if (row.gps_enabled_cell !== undefined && row.gps_enabled_cell !== null && row.gps_enabled_cell !== "") {
    const u = String(row.gps_enabled_cell).toUpperCase();
    if (u === "FALSE" || u === "OFF") return "FALSE";
    if (u === "RECORD") return "RECORD";
    return "TRUE";
  }
  if (row.gps_mode !== undefined && row.gps_mode !== null && row.gps_mode !== "") {
    const m = String(row.gps_mode).toLowerCase();
    if (m === "off" || m === "false") return "FALSE";
    if (m === "record") return "RECORD";
    return "TRUE";
  }
  const ge = row.gps_enabled;
  if (ge === false) return "FALSE";
  if (typeof ge === "string") {
    const u = ge.toUpperCase();
    if (u === "FALSE" || u === "OFF") return "FALSE";
    if (u === "RECORD") return "RECORD";
  }
  return "TRUE";
}

async function runBatched(
  db: D1DatabaseLike,
  stmts: D1PreparedStatementLike[]
): Promise<void> {
  if (stmts.length === 0) return;
  for (let i = 0; i < stmts.length; i += DB_BATCH_CHUNK_SIZE) {
    const slice = stmts.slice(i, i + DB_BATCH_CHUNK_SIZE);
    await db.batch(slice);
  }
}

// ─── Prepared Statement Builders for the 7 Sheet Tables ──────────────────────

function stmtUpsertCourse(
  db: D1DatabaseLike,
  spreadsheetId: string,
  r: Record<string, unknown>,
  syncedAt: string
): D1PreparedStatementLike {
  return db
    .prepare(
      `INSERT INTO courses (spreadsheet_id, course_id, title, section, semester, year, lecturer, synced_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (spreadsheet_id, course_id, section) DO UPDATE SET
         title = excluded.title,
         semester = excluded.semester,
         year = excluded.year,
         lecturer = excluded.lecturer,
         synced_at = excluded.synced_at`
    )
    .bind(
      spreadsheetId,
      reqStr(r, "course_id"),
      optStr(r, "title"),
      reqStr(r, "section"),
      optStr(r, "semester"),
      optStr(r, "year"),
      optStr(r, "lecturer"),
      syncedAt
    );
}

function stmtUpsertStudent(
  db: D1DatabaseLike,
  spreadsheetId: string,
  r: Record<string, unknown>,
  syncedAt: string
): D1PreparedStatementLike {
  return db
    .prepare(
      `INSERT INTO students (spreadsheet_id, student_id, firstname, lastname, course_id, section, order_num, synced_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (spreadsheet_id, student_id, course_id, section) DO UPDATE SET
         firstname = excluded.firstname,
         lastname = excluded.lastname,
         order_num = excluded.order_num,
         synced_at = excluded.synced_at`
    )
    .bind(
      spreadsheetId,
      reqStr(r, "student_id"),
      optStr(r, "firstname"),
      optStr(r, "lastname"),
      reqStr(r, "course_id"),
      reqStr(r, "section"),
      optInt(r, "order_num", 0),
      syncedAt
    );
}

function stmtUpsertSession(
  db: D1DatabaseLike,
  spreadsheetId: string,
  r: Record<string, unknown>,
  syncedAt: string
): D1PreparedStatementLike {
  return db
    .prepare(
      `INSERT INTO sessions (
         spreadsheet_id, session_id, course_id, section, period, date, otp,
         lat, lng, radius_m, late_after_min, otp_expire_min,
         opened_at, closed_at, week_number, week_label, is_past_session,
         period_count, period_end, check_in_mode, linked_session_id, part_number,
         late_enabled, start_time, end_time, gps_enabled, otp_enabled, synced_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (spreadsheet_id, session_id) DO UPDATE SET
         course_id = excluded.course_id,
         section = excluded.section,
         period = excluded.period,
         date = excluded.date,
         otp = excluded.otp,
         lat = excluded.lat,
         lng = excluded.lng,
         radius_m = excluded.radius_m,
         late_after_min = excluded.late_after_min,
         otp_expire_min = excluded.otp_expire_min,
         opened_at = excluded.opened_at,
         closed_at = excluded.closed_at,
         week_number = excluded.week_number,
         week_label = excluded.week_label,
         is_past_session = excluded.is_past_session,
         period_count = excluded.period_count,
         period_end = excluded.period_end,
         check_in_mode = excluded.check_in_mode,
         linked_session_id = excluded.linked_session_id,
         part_number = excluded.part_number,
         late_enabled = excluded.late_enabled,
         start_time = excluded.start_time,
         end_time = excluded.end_time,
         gps_enabled = excluded.gps_enabled,
         otp_enabled = excluded.otp_enabled,
         synced_at = excluded.synced_at`
    )
    .bind(
      spreadsheetId,
      reqStr(r, "session_id"),
      reqStr(r, "course_id"),
      reqStr(r, "section"),
      optStr(r, "period"),
      optStr(r, "date"),
      optStr(r, "otp"),
      optNum(r, "lat", 0),
      optNum(r, "lng", 0),
      optInt(r, "radius_m", 0),
      optInt(r, "late_after_min", 0),
      optInt(r, "otp_expire_min", 0),
      optStr(r, "opened_at"),
      optStr(r, "closed_at"),
      optNullableInt(r, "week_number"),
      optStr(r, "week_label"),
      optBoolInt(r, "is_past_session", false),
      optInt(r, "period_count", 1),
      optNullableInt(r, "period_end"),
      optStr(r, "check_in_mode"),
      optStr(r, "linked_session_id"),
      optNullableInt(r, "part_number"),
      optBoolInt(r, "late_enabled", true),
      optStr(r, "start_time"),
      optStr(r, "end_time"),
      normalizeGpsCell(r),
      optBoolInt(r, "otp_enabled", true),
      syncedAt
    );
}

function stmtUpsertAttendance(
  db: D1DatabaseLike,
  spreadsheetId: string,
  r: Record<string, unknown>,
  syncedAt: string
): D1PreparedStatementLike {
  return db
    .prepare(
      `INSERT INTO attendance (
         spreadsheet_id, attendance_id, session_id, course_id, student_id, firstname, lastname,
         status, gps_pass, distance_m, checked_at, overridden, overridden_at,
         device_fingerprint, edited_at, edited_from, edited_to, edit_note, is_manual_entry,
         flagged, flagged_at, action_taken, action_taken_at,
         device_fingerprint_gpu, ip_address, lat, lng, synced_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (spreadsheet_id, attendance_id) DO UPDATE SET
         session_id = excluded.session_id,
         course_id = excluded.course_id,
         student_id = excluded.student_id,
         firstname = excluded.firstname,
         lastname = excluded.lastname,
         status = excluded.status,
         gps_pass = excluded.gps_pass,
         distance_m = excluded.distance_m,
         checked_at = excluded.checked_at,
         overridden = excluded.overridden,
         overridden_at = excluded.overridden_at,
         device_fingerprint = excluded.device_fingerprint,
         edited_at = excluded.edited_at,
         edited_from = excluded.edited_from,
         edited_to = excluded.edited_to,
         edit_note = excluded.edit_note,
         is_manual_entry = excluded.is_manual_entry,
         flagged = excluded.flagged,
         flagged_at = excluded.flagged_at,
         action_taken = excluded.action_taken,
         action_taken_at = excluded.action_taken_at,
         device_fingerprint_gpu = excluded.device_fingerprint_gpu,
         ip_address = excluded.ip_address,
         lat = excluded.lat,
         lng = excluded.lng,
         synced_at = excluded.synced_at`
    )
    .bind(
      spreadsheetId,
      reqStr(r, "attendance_id"),
      reqStr(r, "session_id"),
      reqStr(r, "course_id"),
      reqStr(r, "student_id"),
      optStr(r, "firstname"),
      optStr(r, "lastname"),
      optStr(r, "status", "absent"),
      optBoolInt(r, "gps_pass", false),
      optNum(r, "distance_m", 0),
      optStr(r, "checked_at"),
      optBoolInt(r, "overridden", false),
      optStr(r, "overridden_at"),
      optStr(r, "device_fingerprint"),
      optStr(r, "edited_at"),
      optStr(r, "edited_from"),
      optStr(r, "edited_to"),
      optStr(r, "edit_note"),
      optBoolInt(r, "is_manual_entry", false),
      optBoolInt(r, "flagged", false),
      optStr(r, "flagged_at"),
      optStr(r, "action_taken"),
      optStr(r, "action_taken_at"),
      optStr(r, "device_fingerprint_gpu"),
      optStr(r, "ip_address"),
      optNullableNum(r, "lat"),
      optNullableNum(r, "lng"),
      syncedAt
    );
}

function stmtUpsertSemesterConfig(
  db: D1DatabaseLike,
  spreadsheetId: string,
  r: Record<string, unknown>,
  syncedAt: string
): D1PreparedStatementLike {
  const schedRaw = r.teaching_schedule;
  const teachingSchedule =
    typeof schedRaw === "string"
      ? schedRaw
      : JSON.stringify(Array.isArray(schedRaw) ? schedRaw : []);
  const gpsModeRaw = optStr(r, "gps_mode", "enforce").toLowerCase();
  const gpsMode =
    gpsModeRaw === "off" || gpsModeRaw === "record" || gpsModeRaw === "enforce"
      ? gpsModeRaw
      : "enforce";

  return db
    .prepare(
      `INSERT INTO semester_config (
         spreadsheet_id, course_id, section, semester_start, total_weeks, teaching_schedule,
         default_gps_radius, default_otp_min, default_late_min, attendance_threshold,
         created_at, updated_at, auto_open_enabled, default_lat, default_lng,
         auto_open_lead_min, otp_enabled, gps_mode, late_enabled, synced_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (spreadsheet_id, course_id, section) DO UPDATE SET
         semester_start = excluded.semester_start,
         total_weeks = excluded.total_weeks,
         teaching_schedule = excluded.teaching_schedule,
         default_gps_radius = excluded.default_gps_radius,
         default_otp_min = excluded.default_otp_min,
         default_late_min = excluded.default_late_min,
         attendance_threshold = excluded.attendance_threshold,
         created_at = excluded.created_at,
         updated_at = excluded.updated_at,
         auto_open_enabled = excluded.auto_open_enabled,
         default_lat = excluded.default_lat,
         default_lng = excluded.default_lng,
         auto_open_lead_min = excluded.auto_open_lead_min,
         otp_enabled = excluded.otp_enabled,
         gps_mode = excluded.gps_mode,
         late_enabled = excluded.late_enabled,
         synced_at = excluded.synced_at`
    )
    .bind(
      spreadsheetId,
      reqStr(r, "course_id"),
      reqStr(r, "section"),
      optStr(r, "semester_start"),
      optInt(r, "total_weeks", 15),
      teachingSchedule,
      optInt(r, "default_gps_radius", 200),
      optInt(r, "default_otp_min", 15),
      optInt(r, "default_late_min", 15),
      optInt(r, "attendance_threshold", 80),
      optStr(r, "created_at"),
      optStr(r, "updated_at"),
      optBoolInt(r, "auto_open_enabled", false),
      optNullableNum(r, "default_lat"),
      optNullableNum(r, "default_lng"),
      optInt(r, "auto_open_lead_min", 0),
      optBoolInt(r, "otp_enabled", true),
      gpsMode,
      optBoolInt(r, "late_enabled", true),
      syncedAt
    );
}

function stmtUpsertBlackout(
  db: D1DatabaseLike,
  spreadsheetId: string,
  r: Record<string, unknown>,
  syncedAt: string
): D1PreparedStatementLike {
  return db
    .prepare(
      `INSERT INTO academic_calendar (spreadsheet_id, id, start_date, end_date, label, created_at, synced_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (spreadsheet_id, id) DO UPDATE SET
         start_date = excluded.start_date,
         end_date = excluded.end_date,
         label = excluded.label,
         created_at = excluded.created_at,
         synced_at = excluded.synced_at`
    )
    .bind(
      spreadsheetId,
      reqStr(r, "id"),
      reqStr(r, "start_date"),
      reqStr(r, "end_date"),
      optStr(r, "label"),
      optStr(r, "created_at"),
      syncedAt
    );
}

function stmtUpsertAuditLog(
  db: D1DatabaseLike,
  spreadsheetId: string,
  r: Record<string, unknown>,
  syncedAt: string
): D1PreparedStatementLike {
  const cf =
    typeof r.changed_from === "string"
      ? r.changed_from
      : JSON.stringify(r.changed_from ?? {});
  const ct =
    typeof r.changed_to === "string"
      ? r.changed_to
      : JSON.stringify(r.changed_to ?? {});
  return db
    .prepare(
      `INSERT INTO audit_log (
         spreadsheet_id, log_id, timestamp, action, entity_type, entity_id,
         changed_from, changed_to, note, actor, synced_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (spreadsheet_id, log_id) DO UPDATE SET
         timestamp = excluded.timestamp,
         action = excluded.action,
         entity_type = excluded.entity_type,
         entity_id = excluded.entity_id,
         changed_from = excluded.changed_from,
         changed_to = excluded.changed_to,
         note = excluded.note,
         actor = excluded.actor,
         synced_at = excluded.synced_at`
    )
    .bind(
      spreadsheetId,
      reqStr(r, "log_id"),
      reqStr(r, "timestamp"),
      reqStr(r, "action"),
      reqStr(r, "entity_type"),
      optStr(r, "entity_id"),
      cf,
      ct,
      optStr(r, "note"),
      optStr(r, "actor"),
      syncedAt
    );
}

// ─── Main Whitelisted Operation Dispatcher ───────────────────────────────────

export async function executeOp(
  db: D1DatabaseLike,
  op: string,
  rawPayload: unknown,
  allowBatch = true
): Promise<Record<string, unknown>> {
  if (!ALLOWED_OPS.has(op)) {
    throw new OpValidationError(`operation_not_allowed: ${op}`, 400);
  }
  const p = asObj(rawPayload);
  if ("sql" in p || "query" in p || "rawSql" in p) {
    throw new OpValidationError("raw_sql_not_allowed", 400);
  }

  const syncedAt = nowIso();

  switch (op as AllowedOpName) {
    case "upsertTeacher": {
      const spreadsheetId = reqStr(p, "spreadsheetId", 200);
      const email = reqStr(p, "teacherEmail", 320).trim().toLowerCase();
      const displayName = optStr(p, "displayName");
      const backfillStatus = optStr(p, "backfillStatus", "");
      const lastBackfillAt = optStr(p, "lastBackfillAt", "");
      await db
        .prepare(
          `INSERT INTO teachers (spreadsheet_id, teacher_email, display_name, backfill_status, last_backfill_at, last_synced_at)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT (spreadsheet_id) DO UPDATE SET
             teacher_email = excluded.teacher_email,
             display_name = CASE WHEN excluded.display_name != '' THEN excluded.display_name ELSE teachers.display_name END,
             backfill_status = CASE WHEN excluded.backfill_status != '' THEN excluded.backfill_status ELSE teachers.backfill_status END,
             last_backfill_at = CASE WHEN excluded.last_backfill_at != '' THEN excluded.last_backfill_at ELSE teachers.last_backfill_at END,
             last_synced_at = excluded.last_synced_at`
        )
        .bind(
          spreadsheetId,
          email,
          displayName,
          backfillStatus || "pending",
          lastBackfillAt,
          syncedAt
        )
        .run();
      return { ok: true, op };
    }

    case "getTeacherStatus": {
      const spreadsheetId = reqStr(p, "spreadsheetId", 200);
      const row = await db
        .prepare(
          `SELECT spreadsheet_id, teacher_email, display_name, backfill_status, last_backfill_at, last_synced_at
           FROM teachers WHERE spreadsheet_id = ?`
        )
        .bind(spreadsheetId)
        .first();
      return { ok: true, op, teacher: row ?? null };
    }

    case "upsertCourse": {
      const spreadsheetId = reqStr(p, "spreadsheetId", 200);
      const course = asObj(p.course, "course");
      await stmtUpsertCourse(db, spreadsheetId, course, syncedAt).run();
      return { ok: true, op };
    }

    case "updateCourseById": {
      const spreadsheetId = reqStr(p, "spreadsheetId", 200);
      const oldCourseId = reqStr(p, "oldCourseId");
      const oldSection = reqStr(p, "oldSection");
      const updated = asObj(p.course, "course");
      await db
        .prepare(
          `UPDATE courses
           SET course_id = ?, title = ?, section = ?, semester = ?, year = ?, lecturer = ?, synced_at = ?
           WHERE spreadsheet_id = ? AND course_id = ? AND section = ?`
        )
        .bind(
          reqStr(updated, "course_id"),
          optStr(updated, "title"),
          reqStr(updated, "section"),
          optStr(updated, "semester"),
          optStr(updated, "year"),
          optStr(updated, "lecturer"),
          syncedAt,
          spreadsheetId,
          oldCourseId,
          oldSection
        )
        .run();
      return { ok: true, op };
    }

    case "deleteCourseById": {
      const spreadsheetId = reqStr(p, "spreadsheetId", 200);
      const courseId = reqStr(p, "courseId");
      const section = reqStr(p, "section");
      await db.batch([
        db
          .prepare(`DELETE FROM attendance WHERE spreadsheet_id = ? AND course_id = ?`)
          .bind(spreadsheetId, courseId),
        db
          .prepare(`DELETE FROM sessions WHERE spreadsheet_id = ? AND course_id = ? AND section = ?`)
          .bind(spreadsheetId, courseId, section),
        db
          .prepare(`DELETE FROM students WHERE spreadsheet_id = ? AND course_id = ? AND section = ?`)
          .bind(spreadsheetId, courseId, section),
        db
          .prepare(`DELETE FROM courses WHERE spreadsheet_id = ? AND course_id = ? AND section = ?`)
          .bind(spreadsheetId, courseId, section),
        db
          .prepare(`DELETE FROM semester_config WHERE spreadsheet_id = ? AND course_id = ? AND section = ?`)
          .bind(spreadsheetId, courseId, section),
      ]);
      return { ok: true, op };
    }

    case "upsertStudents": {
      const spreadsheetId = reqStr(p, "spreadsheetId", 200);
      const courseId = reqStr(p, "courseId");
      const section = reqStr(p, "section");
      if (!Array.isArray(p.students)) {
        throw new OpValidationError("students must be an array");
      }
      const stmts: D1PreparedStatementLike[] = [
        db
          .prepare(
            `DELETE FROM students WHERE spreadsheet_id = ? AND course_id = ? AND section = ?`
          )
          .bind(spreadsheetId, courseId, section),
      ];
      for (const item of p.students) {
        const stu = asObj(item, "student");
        stmts.push(
          stmtUpsertStudent(
            db,
            spreadsheetId,
            { ...stu, course_id: courseId, section },
            syncedAt
          )
        );
      }
      await runBatched(db, stmts);
      return { ok: true, op, count: p.students.length };
    }

    case "addStudent": {
      const spreadsheetId = reqStr(p, "spreadsheetId", 200);
      const student = asObj(p.student, "student");
      await stmtUpsertStudent(db, spreadsheetId, student, syncedAt).run();
      return { ok: true, op };
    }

    case "updateStudentById": {
      const spreadsheetId = reqStr(p, "spreadsheetId", 200);
      const courseId = reqStr(p, "courseId");
      const section = reqStr(p, "section");
      const oldStudentId = reqStr(p, "oldStudentId");
      const student = asObj(p.student, "student");
      await db
        .prepare(
          `UPDATE students
           SET student_id = ?, firstname = ?, lastname = ?, synced_at = ?
           WHERE spreadsheet_id = ? AND student_id = ? AND course_id = ? AND section = ?`
        )
        .bind(
          reqStr(student, "student_id"),
          optStr(student, "firstname"),
          optStr(student, "lastname"),
          syncedAt,
          spreadsheetId,
          oldStudentId,
          courseId,
          section
        )
        .run();
      return { ok: true, op };
    }

    case "deleteStudentById": {
      const spreadsheetId = reqStr(p, "spreadsheetId", 200);
      const courseId = reqStr(p, "courseId");
      const section = reqStr(p, "section");
      const studentId = reqStr(p, "studentId");
      const stmts: D1PreparedStatementLike[] = [
        db
          .prepare(
            `DELETE FROM students WHERE spreadsheet_id = ? AND student_id = ? AND course_id = ? AND section = ?`
          )
          .bind(spreadsheetId, studentId, courseId, section),
      ];
      if (Array.isArray(p.resequenced)) {
        for (const item of p.resequenced) {
          const entry = asObj(item, "resequenced_item");
          stmts.push(
            db
              .prepare(
                `UPDATE students SET order_num = ?, synced_at = ?
                 WHERE spreadsheet_id = ? AND student_id = ? AND course_id = ? AND section = ?`
              )
              .bind(
                optInt(entry, "order_num", 0),
                syncedAt,
                spreadsheetId,
                reqStr(entry, "student_id"),
                courseId,
                section
              )
          );
        }
      }
      await runBatched(db, stmts);
      return { ok: true, op };
    }

    case "deleteAttendanceForStudent": {
      const spreadsheetId = reqStr(p, "spreadsheetId", 200);
      const studentId = reqStr(p, "studentId");
      const courseId = reqStr(p, "courseId");
      await db
        .prepare(
          `DELETE FROM attendance WHERE spreadsheet_id = ? AND student_id = ? AND course_id = ?`
        )
        .bind(spreadsheetId, studentId, courseId)
        .run();
      return { ok: true, op };
    }

    case "createSession": {
      const spreadsheetId = reqStr(p, "spreadsheetId", 200);
      const session = asObj(p.session, "session");
      await stmtUpsertSession(db, spreadsheetId, session, syncedAt).run();
      return { ok: true, op };
    }

    case "closeSessionInSheet": {
      const spreadsheetId = reqStr(p, "spreadsheetId", 200);
      const sessionId = reqStr(p, "sessionId");
      const closedAt = optStr(p, "closedAt");
      await db
        .prepare(
          `UPDATE sessions SET closed_at = ?, synced_at = ? WHERE spreadsheet_id = ? AND session_id = ?`
        )
        .bind(closedAt, syncedAt, spreadsheetId, sessionId)
        .run();
      return { ok: true, op };
    }

    case "updateSessionById": {
      const spreadsheetId = reqStr(p, "spreadsheetId", 200);
      const sessionId = reqStr(p, "sessionId");
      const updates = asObj(p.updates, "updates");

      const sets: string[] = [];
      const binds: unknown[] = [];

      const addSet = (col: string, val: unknown) => {
        sets.push(`${col} = ?`);
        binds.push(val);
      };

      if (updates.period !== undefined) addSet("period", optStr(updates, "period"));
      if (updates.date !== undefined) addSet("date", optStr(updates, "date"));
      if (updates.otp !== undefined) addSet("otp", optStr(updates, "otp"));
      if (updates.radius_m !== undefined) addSet("radius_m", optInt(updates, "radius_m", 0));
      if (updates.late_after_min !== undefined) addSet("late_after_min", optInt(updates, "late_after_min", 0));
      if (updates.otp_expire_min !== undefined) addSet("otp_expire_min", optInt(updates, "otp_expire_min", 0));
      if (updates.opened_at !== undefined) addSet("opened_at", optStr(updates, "opened_at"));
      if (updates.closed_at !== undefined) addSet("closed_at", optStr(updates, "closed_at"));
      if (updates.week_number !== undefined) addSet("week_number", optNullableInt(updates, "week_number"));
      if (updates.week_label !== undefined) addSet("week_label", optStr(updates, "week_label"));
      if (updates.period_count !== undefined) addSet("period_count", optInt(updates, "period_count", 1));
      if (updates.period_end !== undefined) addSet("period_end", optNullableInt(updates, "period_end"));
      if (updates.check_in_mode !== undefined) addSet("check_in_mode", optStr(updates, "check_in_mode"));
      if (updates.linked_session_id !== undefined) addSet("linked_session_id", optStr(updates, "linked_session_id"));
      if (updates.part_number !== undefined) addSet("part_number", optNullableInt(updates, "part_number"));
      if (updates.late_enabled !== undefined) addSet("late_enabled", optBoolInt(updates, "late_enabled", true));
      if (updates.start_time !== undefined) addSet("start_time", optStr(updates, "start_time"));
      if (updates.end_time !== undefined) addSet("end_time", optStr(updates, "end_time"));
      if (
        updates.gps_enabled_cell !== undefined ||
        updates.gps_mode !== undefined ||
        updates.gps_enabled !== undefined
      ) {
        addSet("gps_enabled", normalizeGpsCell(updates));
      }
      if (updates.otp_enabled !== undefined) addSet("otp_enabled", optBoolInt(updates, "otp_enabled", true));

      if (sets.length === 0) return { ok: true, op, noop: true };
      addSet("synced_at", syncedAt);
      binds.push(spreadsheetId, sessionId);

      await db
        .prepare(
          `UPDATE sessions SET ${sets.join(", ")} WHERE spreadsheet_id = ? AND session_id = ?`
        )
        .bind(...binds)
        .run();
      return { ok: true, op };
    }

    case "deleteSessionById": {
      const spreadsheetId = reqStr(p, "spreadsheetId", 200);
      const sessionId = reqStr(p, "sessionId");
      await db.batch([
        db
          .prepare(`DELETE FROM attendance WHERE spreadsheet_id = ? AND session_id = ?`)
          .bind(spreadsheetId, sessionId),
        db
          .prepare(`DELETE FROM sessions WHERE spreadsheet_id = ? AND session_id = ?`)
          .bind(spreadsheetId, sessionId),
      ]);
      return { ok: true, op };
    }

    case "bulkDisableGpsForSessions": {
      const spreadsheetId = reqStr(p, "spreadsheetId", 200);
      const now = reqStr(p, "now");
      const editNote = optStr(p, "editNote", "ปิด GPS check — สอนออนไลน์");
      if (!Array.isArray(p.sessionIds) || p.sessionIds.length === 0) {
        return { ok: true, op, count: 0 };
      }
      const stmts: D1PreparedStatementLike[] = [];
      for (const rawId of p.sessionIds) {
        if (typeof rawId !== "string" || !rawId.trim()) continue;
        stmts.push(
          db
            .prepare(
              `UPDATE sessions SET gps_enabled = 'FALSE', synced_at = ?
               WHERE spreadsheet_id = ? AND session_id = ?`
            )
            .bind(syncedAt, spreadsheetId, rawId)
        );
        stmts.push(
          db
            .prepare(
              `UPDATE attendance
               SET status = 'present', overridden = 1, overridden_at = ?, edit_note = ?,
                   action_taken = 'approve', action_taken_at = ?, synced_at = ?
               WHERE spreadsheet_id = ? AND session_id = ? AND status = 'gps_fail'`
            )
            .bind(now, editNote, now, syncedAt, spreadsheetId, rawId)
        );
      }
      await runBatched(db, stmts);
      return { ok: true, op, count: p.sessionIds.length };
    }

    case "addAttendance": {
      const spreadsheetId = reqStr(p, "spreadsheetId", 200);
      const record = asObj(p.record, "record");
      await stmtUpsertAttendance(db, spreadsheetId, record, syncedAt).run();
      return { ok: true, op };
    }

    case "overrideAttendanceRecord": {
      const spreadsheetId = reqStr(p, "spreadsheetId", 200);
      const attendanceId = reqStr(p, "attendanceId");
      const overriddenAt = reqStr(p, "overriddenAt");
      const currentStatus = optStr(p, "currentStatus", "gps_fail");
      await db
        .prepare(
          `UPDATE attendance
           SET status = 'present', overridden = 1, overridden_at = ?,
               edited_at = ?, edited_from = ?, edited_to = 'present', synced_at = ?
           WHERE spreadsheet_id = ? AND attendance_id = ?`
        )
        .bind(overriddenAt, overriddenAt, currentStatus, syncedAt, spreadsheetId, attendanceId)
        .run();
      return { ok: true, op };
    }

    case "editAttendanceRecord": {
      const spreadsheetId = reqStr(p, "spreadsheetId", 200);
      const attendanceId = reqStr(p, "attendanceId");
      const newStatus = reqStr(p, "newStatus");
      const oldStatus = optStr(p, "oldStatus", "absent");
      const editedAt = reqStr(p, "editedAt");
      const editNote = optStr(p, "editNote");
      await db
        .prepare(
          `UPDATE attendance
           SET status = ?, overridden = 0, edited_at = ?, edited_from = ?,
               edited_to = ?, edit_note = ?, synced_at = ?
           WHERE spreadsheet_id = ? AND attendance_id = ?`
        )
        .bind(
          newStatus,
          editedAt,
          oldStatus,
          newStatus,
          editNote,
          syncedAt,
          spreadsheetId,
          attendanceId
        )
        .run();
      return { ok: true, op };
    }

    case "updateAttendanceFields": {
      const spreadsheetId = reqStr(p, "spreadsheetId", 200);
      const attendanceId = reqStr(p, "attendanceId");
      const fields = asObj(p.fields, "fields");

      const sets: string[] = [];
      const binds: unknown[] = [];
      const addSet = (col: string, val: unknown) => {
        sets.push(`${col} = ?`);
        binds.push(val);
      };

      if (fields.status !== undefined) addSet("status", optStr(fields, "status"));
      if (fields.overridden !== undefined) addSet("overridden", optBoolInt(fields, "overridden", false));
      if (fields.overridden_at !== undefined) addSet("overridden_at", optStr(fields, "overridden_at"));
      if (fields.flagged !== undefined) addSet("flagged", optBoolInt(fields, "flagged", false));
      if (fields.flagged_at !== undefined) addSet("flagged_at", optStr(fields, "flagged_at"));
      if (fields.action_taken !== undefined) addSet("action_taken", optStr(fields, "action_taken"));
      if (fields.action_taken_at !== undefined) addSet("action_taken_at", optStr(fields, "action_taken_at"));
      if (fields.edit_note !== undefined) addSet("edit_note", optStr(fields, "edit_note"));

      if (sets.length === 0) return { ok: true, op, noop: true };
      addSet("synced_at", syncedAt);
      binds.push(spreadsheetId, attendanceId);

      await db
        .prepare(
          `UPDATE attendance SET ${sets.join(", ")} WHERE spreadsheet_id = ? AND attendance_id = ?`
        )
        .bind(...binds)
        .run();
      return { ok: true, op };
    }

    case "markAbsentStudents": {
      const spreadsheetId = reqStr(p, "spreadsheetId", 200);
      if (!Array.isArray(p.records)) {
        throw new OpValidationError("records must be an array");
      }
      const stmts = p.records.map((rec) =>
        stmtUpsertAttendance(db, spreadsheetId, asObj(rec, "record"), syncedAt)
      );
      await runBatched(db, stmts);
      return { ok: true, op, count: stmts.length };
    }

    case "deleteAttendanceById": {
      const spreadsheetId = reqStr(p, "spreadsheetId", 200);
      const attendanceId = reqStr(p, "attendanceId");
      await db
        .prepare(`DELETE FROM attendance WHERE spreadsheet_id = ? AND attendance_id = ?`)
        .bind(spreadsheetId, attendanceId)
        .run();
      return { ok: true, op };
    }

    case "deleteAutoAbsentForSession": {
      const spreadsheetId = reqStr(p, "spreadsheetId", 200);
      const sessionId = reqStr(p, "sessionId");
      await db
        .prepare(
          `DELETE FROM attendance
           WHERE spreadsheet_id = ? AND session_id = ?
             AND status = 'absent' AND is_manual_entry = 0 AND overridden = 0`
        )
        .bind(spreadsheetId, sessionId)
        .run();
      return { ok: true, op };
    }

    case "upsertSemesterConfig": {
      const spreadsheetId = reqStr(p, "spreadsheetId", 200);
      const config = asObj(p.config, "config");
      await stmtUpsertSemesterConfig(db, spreadsheetId, config, syncedAt).run();
      return { ok: true, op };
    }

    case "addAcademicBlackout": {
      const spreadsheetId = reqStr(p, "spreadsheetId", 200);
      const blackout = asObj(p.blackout, "blackout");
      await stmtUpsertBlackout(db, spreadsheetId, blackout, syncedAt).run();
      return { ok: true, op };
    }

    case "deleteAcademicBlackout": {
      const spreadsheetId = reqStr(p, "spreadsheetId", 200);
      const id = reqStr(p, "id");
      await db
        .prepare(`DELETE FROM academic_calendar WHERE spreadsheet_id = ? AND id = ?`)
        .bind(spreadsheetId, id)
        .run();
      return { ok: true, op };
    }

    case "appendAuditLog": {
      const spreadsheetId = reqStr(p, "spreadsheetId", 200);
      const entry = asObj(p.entry, "entry");
      await stmtUpsertAuditLog(db, spreadsheetId, entry, syncedAt).run();
      return { ok: true, op };
    }

    case "backfillChunk": {
      const spreadsheetId = reqStr(p, "spreadsheetId", 200);
      const tab = reqStr(p, "tab", 64);
      if (!TAB_SET.has(tab)) {
        throw new OpValidationError(`invalid_tab: ${tab}`);
      }
      if (!Array.isArray(p.rows)) {
        throw new OpValidationError("rows must be an array");
      }
      if (p.rows.length > MAX_BACKFILL_CHUNK) {
        throw new OpValidationError(`rows exceeds chunk limit (${MAX_BACKFILL_CHUNK})`);
      }

      const stmts: D1PreparedStatementLike[] = [];
      for (const item of p.rows) {
        const row = asObj(item, "row");
        switch (tab as SheetTabName) {
          case "courses":
            stmts.push(stmtUpsertCourse(db, spreadsheetId, row, syncedAt));
            break;
          case "students":
            stmts.push(stmtUpsertStudent(db, spreadsheetId, row, syncedAt));
            break;
          case "sessions":
            stmts.push(stmtUpsertSession(db, spreadsheetId, row, syncedAt));
            break;
          case "attendance":
            stmts.push(stmtUpsertAttendance(db, spreadsheetId, row, syncedAt));
            break;
          case "semester_config":
            stmts.push(stmtUpsertSemesterConfig(db, spreadsheetId, row, syncedAt));
            break;
          case "academic_calendar":
            stmts.push(stmtUpsertBlackout(db, spreadsheetId, row, syncedAt));
            break;
          case "audit_log":
            stmts.push(stmtUpsertAuditLog(db, spreadsheetId, row, syncedAt));
            break;
        }
      }
      await runBatched(db, stmts);
      return { ok: true, op, tab, upserted: stmts.length };
    }

    case "upsertSyncState": {
      const spreadsheetId = reqStr(p, "spreadsheetId", 200);
      const tabName = reqStr(p, "tabName", 64);
      if (!TAB_SET.has(tabName)) {
        throw new OpValidationError(`invalid_tab: ${tabName}`);
      }
      await db
        .prepare(
          `INSERT INTO sync_state (
             spreadsheet_id, tab_name, sheet_row_count, d1_row_count,
             checksum_sha256, status, last_synced_at, last_checked_at, last_error
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (spreadsheet_id, tab_name) DO UPDATE SET
             sheet_row_count = excluded.sheet_row_count,
             d1_row_count = excluded.d1_row_count,
             checksum_sha256 = excluded.checksum_sha256,
             status = excluded.status,
             last_synced_at = excluded.last_synced_at,
             last_checked_at = excluded.last_checked_at,
             last_error = excluded.last_error`
        )
        .bind(
          spreadsheetId,
          tabName,
          optInt(p, "sheetRowCount", 0),
          optInt(p, "d1RowCount", 0),
          optStr(p, "checksumSha256"),
          optStr(p, "status", "pending"),
          optStr(p, "lastSyncedAt", syncedAt),
          optStr(p, "lastCheckedAt", syncedAt),
          optStr(p, "lastError")
        )
        .run();
      return { ok: true, op };
    }

    case "recordOutboxEvent": {
      const eventId = reqStr(p, "eventId", 120);
      const spreadsheetId = reqStr(p, "spreadsheetId", 200);
      const tabName = optStr(p, "tabName", "unknown");
      const opName = reqStr(p, "opName", 80);
      const entityKey = optStr(p, "entityKey");
      const payloadJson =
        typeof p.payloadJson === "string"
          ? p.payloadJson
          : JSON.stringify(p.payloadJson ?? {});
      const retryCount = optInt(p, "retryCount", 0);
      const status = optStr(p, "status", "pending");
      const lastError = optStr(p, "lastError");
      const createdAt = optStr(p, "createdAt", syncedAt);
      const updatedAt = optStr(p, "updatedAt", syncedAt);

      await db
        .prepare(
          `INSERT INTO sync_outbox (
             event_id, spreadsheet_id, tab_name, op_name, entity_key,
             payload_json, retry_count, status, last_error, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (event_id) DO UPDATE SET
             retry_count = excluded.retry_count,
             status = excluded.status,
             last_error = excluded.last_error,
             updated_at = excluded.updated_at`
        )
        .bind(
          eventId,
          spreadsheetId,
          tabName,
          opName,
          entityKey,
          payloadJson,
          retryCount,
          status,
          lastError,
          createdAt,
          updatedAt
        )
        .run();
      return { ok: true, op };
    }

    case "verifyTab": {
      const spreadsheetId = reqStr(p, "spreadsheetId", 200);
      const tab = reqStr(p, "tab", 64);
      if (!TAB_SET.has(tab)) {
        throw new OpValidationError(`invalid_tab: ${tab}`);
      }
      const rows = await selectAllRowsForTab(db, spreadsheetId, tab as SheetTabName);
      const { rowCount, checksum } = await computeTabChecksum(tab as SheetTabName, rows);
      return { ok: true, op, tab, rowCount, checksum };
    }

    case "batchOps": {
      if (!allowBatch) {
        throw new OpValidationError("nested_batch_not_allowed", 400);
      }
      if (!Array.isArray(p.ops) || p.ops.length > MAX_BATCH_OPS) {
        throw new OpValidationError(`ops must be an array of at most ${MAX_BATCH_OPS} items`);
      }
      const results: Record<string, unknown>[] = [];
      for (const item of p.ops) {
        const sub = asObj(item, "batch_op");
        const subOp = reqStr(sub, "op", 80);
        results.push(await executeOp(db, subOp, sub.payload, false));
      }
      return { ok: true, op, count: results.length, results };
    }
  }
}

async function selectAllRowsForTab(
  db: D1DatabaseLike,
  spreadsheetId: string,
  tab: SheetTabName
): Promise<Record<string, unknown>[]> {
  // Hardcoded table queries — NEVER interpolate dynamic table names from user input.
  switch (tab) {
    case "courses":
      return (
        await db.prepare(`SELECT * FROM courses WHERE spreadsheet_id = ?`).bind(spreadsheetId).all()
      ).results;
    case "students":
      return (
        await db.prepare(`SELECT * FROM students WHERE spreadsheet_id = ?`).bind(spreadsheetId).all()
      ).results;
    case "sessions":
      return (
        await db.prepare(`SELECT * FROM sessions WHERE spreadsheet_id = ?`).bind(spreadsheetId).all()
      ).results;
    case "attendance":
      return (
        await db.prepare(`SELECT * FROM attendance WHERE spreadsheet_id = ?`).bind(spreadsheetId).all()
      ).results;
    case "semester_config":
      return (
        await db
          .prepare(`SELECT * FROM semester_config WHERE spreadsheet_id = ?`)
          .bind(spreadsheetId)
          .all()
      ).results;
    case "academic_calendar":
      return (
        await db
          .prepare(`SELECT * FROM academic_calendar WHERE spreadsheet_id = ?`)
          .bind(spreadsheetId)
          .all()
      ).results;
    case "audit_log":
      return (
        await db.prepare(`SELECT * FROM audit_log WHERE spreadsheet_id = ?`).bind(spreadsheetId).all()
      ).results;
  }
}

// ─── Admin Summary Endpoint Handler ──────────────────────────────────────────

export async function handleAdminSummary(
  db: D1DatabaseLike,
  rawBody: unknown
): Promise<Record<string, unknown>> {
  const p = rawBody && typeof rawBody === "object" && !Array.isArray(rawBody)
    ? (rawBody as Record<string, unknown>)
    : {};
  const spreadsheetId =
    typeof p.spreadsheetId === "string" && p.spreadsheetId.trim().length > 0
      ? p.spreadsheetId.trim()
      : null;

  const teachersRes = spreadsheetId
    ? await db
        .prepare(
          `SELECT spreadsheet_id, teacher_email, display_name, backfill_status, last_backfill_at, last_synced_at
           FROM teachers WHERE spreadsheet_id = ?`
        )
        .bind(spreadsheetId)
        .all()
    : await db
        .prepare(
          `SELECT spreadsheet_id, teacher_email, display_name, backfill_status, last_backfill_at, last_synced_at
           FROM teachers ORDER BY created_at DESC`
        )
        .all();

  const syncStateRes = spreadsheetId
    ? await db
        .prepare(
          `SELECT spreadsheet_id, tab_name, sheet_row_count, d1_row_count, checksum_sha256, status, last_synced_at, last_checked_at, last_error
           FROM sync_state WHERE spreadsheet_id = ? ORDER BY tab_name`
        )
        .bind(spreadsheetId)
        .all()
    : await db
        .prepare(
          `SELECT spreadsheet_id, tab_name, sheet_row_count, d1_row_count, checksum_sha256, status, last_synced_at, last_checked_at, last_error
           FROM sync_state ORDER BY spreadsheet_id, tab_name`
        )
        .all();

  const outboxStatsRes = await db
    .prepare(`SELECT status, COUNT(*) as count FROM sync_outbox GROUP BY status`)
    .all();

  const countFor = async (queryAll: string, queryBySheet: string): Promise<number> => {
    const row = spreadsheetId
      ? await db.prepare(queryBySheet).bind(spreadsheetId).first<{ c: number }>()
      : await db.prepare(queryAll).first<{ c: number }>();
    return Number(row?.c ?? 0);
  };

  const counts = {
    courses: await countFor(
      `SELECT COUNT(*) as c FROM courses`,
      `SELECT COUNT(*) as c FROM courses WHERE spreadsheet_id = ?`
    ),
    students: await countFor(
      `SELECT COUNT(*) as c FROM students`,
      `SELECT COUNT(*) as c FROM students WHERE spreadsheet_id = ?`
    ),
    sessions: await countFor(
      `SELECT COUNT(*) as c FROM sessions`,
      `SELECT COUNT(*) as c FROM sessions WHERE spreadsheet_id = ?`
    ),
    attendance: await countFor(
      `SELECT COUNT(*) as c FROM attendance`,
      `SELECT COUNT(*) as c FROM attendance WHERE spreadsheet_id = ?`
    ),
    semester_config: await countFor(
      `SELECT COUNT(*) as c FROM semester_config`,
      `SELECT COUNT(*) as c FROM semester_config WHERE spreadsheet_id = ?`
    ),
    academic_calendar: await countFor(
      `SELECT COUNT(*) as c FROM academic_calendar`,
      `SELECT COUNT(*) as c FROM academic_calendar WHERE spreadsheet_id = ?`
    ),
    audit_log: await countFor(
      `SELECT COUNT(*) as c FROM audit_log`,
      `SELECT COUNT(*) as c FROM audit_log WHERE spreadsheet_id = ?`
    ),
  };

  let checksums: Record<string, { rowCount: number; checksum: string }> | undefined;
  if (spreadsheetId && p.includeChecksums === true) {
    checksums = {};
    for (const tab of SHEET_TABS) {
      const rows = await selectAllRowsForTab(db, spreadsheetId, tab);
      checksums[tab] = await computeTabChecksum(tab, rows);
    }
  }

  return {
    ok: true,
    generatedAt: nowIso(),
    spreadsheetId,
    counts,
    teachers: teachersRes.results,
    syncState: syncStateRes.results,
    outbox: outboxStatsRes.results,
    ...(checksums ? { checksums } : {}),
  };
}
