// Whitelisted D1 operations ONLY — never accepts raw SQL strings from clients.
// Every query uses parameterized prepared statements and atomic db.batch().

import type {
  AllowedOpName,
  D1DatabaseLike,
  D1PreparedStatementLike,
  SheetTabName,
} from "./types";
import { SHEET_TABS } from "./types";
import { canonicalTupleForRow, computeTabChecksum } from "./canonical";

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
  "listKeys",
  "reconcileDelete",
  "batchOps",
]);

const TAB_SET: ReadonlySet<string> = new Set<SheetTabName>(SHEET_TABS);
const MAX_BATCH_OPS = 50;
// Upper bound for any row/id array in one request. Everything below it runs in a
// single db.batch() (one transaction); anything above is rejected, never split.
export const MAX_ROWS_PER_REQUEST = 500;

// Separators for tombstones.record_key. SQL side uses char(31).
const KEY_SEP = "\u001f";
const SCOPE_MARK = "\u001e";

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

// ─── Table specs for the 7 Sheet Tables ─────────────────────────────────────

type Row = Record<string, unknown>;

interface TableSpec {
  /** Primary key columns after spreadsheet_id. */
  pk: string[];
  /** Column -> value. Column names are constants here, never client input. */
  values(r: Row): Row;
  /** Scope tombstones (bulk deletes) that also forbid (re)inserting this row. */
  scopes?(v: Row): string[];
}

const recordKey = (parts: unknown[]) => parts.map(String).join(KEY_SEP);
const scopeKey = (...parts: unknown[]) => SCOPE_MARK + recordKey(parts);

const TABLES: Record<SheetTabName, TableSpec> = {
  courses: {
    pk: ["course_id", "section"],
    values: (r) => ({
      course_id: reqStr(r, "course_id"),
      title: optStr(r, "title"),
      section: reqStr(r, "section"),
      semester: optStr(r, "semester"),
      year: optStr(r, "year"),
      lecturer: optStr(r, "lecturer"),
    }),
  },
  students: {
    pk: ["student_id", "course_id", "section"],
    values: (r) => ({
      student_id: reqStr(r, "student_id"),
      firstname: optStr(r, "firstname"),
      lastname: optStr(r, "lastname"),
      course_id: reqStr(r, "course_id"),
      section: reqStr(r, "section"),
      order_num: optInt(r, "order_num", 0),
    }),
    scopes: (v) => [scopeKey("cs", v.course_id, v.section)],
  },
  sessions: {
    pk: ["session_id"],
    values: (r) => ({
      session_id: reqStr(r, "session_id"),
      course_id: reqStr(r, "course_id"),
      section: reqStr(r, "section"),
      period: optStr(r, "period"),
      date: optStr(r, "date"),
      otp: optStr(r, "otp"),
      lat: optNum(r, "lat", 0),
      lng: optNum(r, "lng", 0),
      radius_m: optInt(r, "radius_m", 0),
      late_after_min: optInt(r, "late_after_min", 0),
      otp_expire_min: optInt(r, "otp_expire_min", 0),
      opened_at: optStr(r, "opened_at"),
      closed_at: optStr(r, "closed_at"),
      week_number: optNullableInt(r, "week_number"),
      week_label: optStr(r, "week_label"),
      is_past_session: optBoolInt(r, "is_past_session", false),
      period_count: optInt(r, "period_count", 1),
      period_end: optNullableInt(r, "period_end"),
      check_in_mode: optStr(r, "check_in_mode"),
      linked_session_id: optStr(r, "linked_session_id"),
      part_number: optNullableInt(r, "part_number"),
      late_enabled: optBoolInt(r, "late_enabled", true),
      start_time: optStr(r, "start_time"),
      end_time: optStr(r, "end_time"),
      gps_enabled: normalizeGpsCell(r),
      otp_enabled: optBoolInt(r, "otp_enabled", true),
    }),
    scopes: (v) => [scopeKey("cs", v.course_id, v.section)],
  },
  attendance: {
    pk: ["attendance_id"],
    values: (r) => ({
      attendance_id: reqStr(r, "attendance_id"),
      session_id: reqStr(r, "session_id"),
      course_id: reqStr(r, "course_id"),
      student_id: reqStr(r, "student_id"),
      firstname: optStr(r, "firstname"),
      lastname: optStr(r, "lastname"),
      status: optStr(r, "status", "absent"),
      gps_pass: optBoolInt(r, "gps_pass", false),
      distance_m: optNum(r, "distance_m", 0),
      checked_at: optStr(r, "checked_at"),
      overridden: optBoolInt(r, "overridden", false),
      overridden_at: optStr(r, "overridden_at"),
      device_fingerprint: optStr(r, "device_fingerprint"),
      edited_at: optStr(r, "edited_at"),
      edited_from: optStr(r, "edited_from"),
      edited_to: optStr(r, "edited_to"),
      edit_note: optStr(r, "edit_note"),
      is_manual_entry: optBoolInt(r, "is_manual_entry", false),
      flagged: optBoolInt(r, "flagged", false),
      flagged_at: optStr(r, "flagged_at"),
      action_taken: optStr(r, "action_taken"),
      action_taken_at: optStr(r, "action_taken_at"),
      device_fingerprint_gpu: optStr(r, "device_fingerprint_gpu"),
      ip_address: optStr(r, "ip_address"),
      lat: optNullableNum(r, "lat"),
      lng: optNullableNum(r, "lng"),
    }),
    scopes: (v) => [
      scopeKey("session", v.session_id),
      scopeKey("course", v.course_id),
      scopeKey("student", v.student_id, v.course_id),
      ...(v.status === "absent" && !v.is_manual_entry && !v.overridden
        ? [scopeKey("autoabsent", v.session_id)]
        : []),
    ],
  },
  semester_config: {
    pk: ["course_id", "section"],
    values: (r) => {
      const sched = r.teaching_schedule;
      const gpsMode = optStr(r, "gps_mode", "enforce").toLowerCase();
      return {
        course_id: reqStr(r, "course_id"),
        section: reqStr(r, "section"),
        semester_start: optStr(r, "semester_start"),
        total_weeks: optInt(r, "total_weeks", 15),
        teaching_schedule:
          typeof sched === "string" ? sched : JSON.stringify(Array.isArray(sched) ? sched : []),
        default_gps_radius: optInt(r, "default_gps_radius", 200),
        default_otp_min: optInt(r, "default_otp_min", 15),
        default_late_min: optInt(r, "default_late_min", 15),
        attendance_threshold: optInt(r, "attendance_threshold", 80),
        created_at: optStr(r, "created_at"),
        updated_at: optStr(r, "updated_at"),
        auto_open_enabled: optBoolInt(r, "auto_open_enabled", false),
        default_lat: optNullableNum(r, "default_lat"),
        default_lng: optNullableNum(r, "default_lng"),
        auto_open_lead_min: optInt(r, "auto_open_lead_min", 0),
        otp_enabled: optBoolInt(r, "otp_enabled", true),
        gps_mode: ["off", "record", "enforce"].includes(gpsMode) ? gpsMode : "enforce",
        late_enabled: optBoolInt(r, "late_enabled", true),
      };
    },
  },
  academic_calendar: {
    pk: ["id"],
    values: (r) => ({
      id: reqStr(r, "id"),
      start_date: reqStr(r, "start_date"),
      end_date: reqStr(r, "end_date"),
      label: optStr(r, "label"),
      created_at: optStr(r, "created_at"),
    }),
  },
  audit_log: {
    pk: ["log_id"],
    values: (r) => ({
      log_id: reqStr(r, "log_id"),
      timestamp: reqStr(r, "timestamp"),
      action: reqStr(r, "action"),
      entity_type: reqStr(r, "entity_type"),
      entity_id: optStr(r, "entity_id"),
      changed_from:
        typeof r.changed_from === "string" ? r.changed_from : JSON.stringify(r.changed_from ?? {}),
      changed_to:
        typeof r.changed_to === "string" ? r.changed_to : JSON.stringify(r.changed_to ?? {}),
      note: optStr(r, "note"),
      actor: optStr(r, "actor"),
    }),
  },
};

interface Ctx {
  db: D1DatabaseLike;
  spreadsheetId: string;
  /** Monotonic source revision of this mutation. */
  rev: number;
  now: string;
}

function reqRev(p: Row): number {
  const v = p.sourceRev;
  if (typeof v !== "number" || !Number.isSafeInteger(v) || v <= 0) {
    throw new OpValidationError("Invalid or missing sourceRev");
  }
  return v;
}

function reqRows(v: unknown, label: string): unknown[] {
  if (!Array.isArray(v)) throw new OpValidationError(`${label} must be an array`);
  if (v.length > MAX_ROWS_PER_REQUEST) {
    throw new OpValidationError(`payload_too_large: ${label} exceeds ${MAX_ROWS_PER_REQUEST}`);
  }
  return v;
}

/** Insert-or-update that never overwrites a newer row or revives a deleted one. */
function stmtUpsert(c: Ctx, table: SheetTabName, row: Row): D1PreparedStatementLike {
  const spec = TABLES[table];
  const v = spec.values(row);
  const cols = ["spreadsheet_id", ...Object.keys(v), "synced_at", "source_rev"];
  const keys = [recordKey(spec.pk.map((k) => v[k])), ...(spec.scopes?.(v) ?? [])];
  const conflict = ["spreadsheet_id", ...spec.pk];
  const sets = cols.filter((k) => !conflict.includes(k)).map((k) => `${k} = excluded.${k}`);
  return c.db
    .prepare(
      `INSERT INTO ${table} (${cols.join(", ")})
       SELECT ${cols.map(() => "?").join(", ")}
       WHERE NOT EXISTS (
         SELECT 1 FROM tombstones WHERE spreadsheet_id = ? AND table_name = ?
           AND record_key IN (${keys.map(() => "?").join(", ")}) AND deleted_rev > ?
       )
       ON CONFLICT (${conflict.join(", ")}) DO UPDATE SET ${sets.join(", ")}
       WHERE excluded.source_rev >= ${table}.source_rev`
    )
    .bind(c.spreadsheetId, ...Object.values(v), c.now, c.rev, c.spreadsheetId, table, ...keys, c.rev);
}

const TOMBSTONE_CONFLICT = `ON CONFLICT (spreadsheet_id, table_name, record_key) DO UPDATE SET
  deleted_rev = MAX(tombstones.deleted_rev, excluded.deleted_rev), deleted_at = excluded.deleted_at`;

function stmtTombstone(c: Ctx, table: SheetTabName, key: string): D1PreparedStatementLike {
  return c.db
    .prepare(
      `INSERT INTO tombstones (spreadsheet_id, table_name, record_key, deleted_rev, deleted_at)
       VALUES (?, ?, ?, ?, ?) ${TOMBSTONE_CONFLICT}`
    )
    .bind(c.spreadsheetId, table, key, c.rev, c.now);
}

/**
 * Tombstones every matching row not newer than this mutation, then deletes them.
 * `where` is a constant SQL fragment from this file; values are bound.
 */
function stmtsDeleteWhere(
  c: Ctx,
  table: SheetTabName,
  where: string,
  binds: unknown[]
): D1PreparedStatementLike[] {
  const keyExpr = TABLES[table].pk.join(" || char(31) || ");
  const cond = `spreadsheet_id = ? AND ${where} AND source_rev <= ?`;
  const condBinds = [c.spreadsheetId, ...binds, c.rev];
  return [
    c.db
      .prepare(
        `INSERT INTO tombstones (spreadsheet_id, table_name, record_key, deleted_rev, deleted_at)
         SELECT spreadsheet_id, '${table}', ${keyExpr}, ?, ? FROM ${table} WHERE ${cond}
         ${TOMBSTONE_CONFLICT}`
      )
      .bind(c.rev, c.now, ...condBinds),
    c.db.prepare(`DELETE FROM ${table} WHERE ${cond}`).bind(...condBinds),
  ];
}

/** Delete one row by primary key; the tombstone is written even if D1 never had it. */
function stmtsDeleteByKey(
  c: Ctx,
  table: SheetTabName,
  keyValues: unknown[]
): D1PreparedStatementLike[] {
  const where = TABLES[table].pk.map((k) => `${k} = ?`).join(" AND ");
  return [
    stmtTombstone(c, table, recordKey(keyValues)),
    c.db
      .prepare(`DELETE FROM ${table} WHERE spreadsheet_id = ? AND ${where} AND source_rev <= ?`)
      .bind(c.spreadsheetId, ...keyValues, c.rev),
  ];
}

/**
 * Partial update of one row. Zero rows changed is fine when the row is newer or
 * was deleted later; when the row simply isn't there yet (its insert is still in
 * the retry queue) answer 409 so this update is retried after it.
 */
async function updateRow(
  c: Ctx,
  table: SheetTabName,
  set: Row,
  keyValues: unknown[]
): Promise<void> {
  const spec = TABLES[table];
  const cols = { ...set, synced_at: c.now, source_rev: c.rev };
  const where = spec.pk.map((k) => `${k} = ?`).join(" AND ");
  const update = c.db
    .prepare(
      `UPDATE ${table} SET ${Object.keys(cols).map((k) => `${k} = ?`).join(", ")}
       WHERE spreadsheet_id = ? AND ${where} AND source_rev <= ?`
    )
    .bind(...Object.values(cols), c.spreadsheetId, ...keyValues, c.rev);

  // A rename leaves the old key behind: tombstone it in the same transaction.
  const renamed = spec.pk.some((k, i) => k in set && set[k] !== keyValues[i]);
  const stmts = renamed
    ? [
        c.db
          .prepare(
            `INSERT INTO tombstones (spreadsheet_id, table_name, record_key, deleted_rev, deleted_at)
             SELECT spreadsheet_id, '${table}', ?, ?, ? FROM ${table}
             WHERE spreadsheet_id = ? AND ${where} AND source_rev <= ?
             ${TOMBSTONE_CONFLICT}`
          )
          .bind(recordKey(keyValues), c.rev, c.now, c.spreadsheetId, ...keyValues, c.rev),
        update,
      ]
    : [update];
  const results = await c.db.batch(stmts);
  if ((results[results.length - 1]?.meta?.changes ?? 0) > 0) return;

  const existing = await c.db
    .prepare(`SELECT source_rev FROM ${table} WHERE spreadsheet_id = ? AND ${where}`)
    .bind(c.spreadsheetId, ...keyValues)
    .first();
  if (existing) return;
  const gone = await c.db
    .prepare(
      `SELECT deleted_rev FROM tombstones
       WHERE spreadsheet_id = ? AND table_name = ? AND record_key = ? AND deleted_rev > ?`
    )
    .bind(c.spreadsheetId, table, recordKey(keyValues), c.rev)
    .first();
  if (!gone) throw new OpValidationError("row_missing", 409);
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
             backfill_status = CASE WHEN ? != '' THEN ? ELSE teachers.backfill_status END,
             last_backfill_at = CASE WHEN excluded.last_backfill_at != '' THEN excluded.last_backfill_at ELSE teachers.last_backfill_at END,
             last_synced_at = excluded.last_synced_at`
        )
        .bind(
          spreadsheetId,
          email,
          displayName,
          backfillStatus || "pending",
          lastBackfillAt,
          syncedAt,
          backfillStatus,
          backfillStatus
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
      const c: Ctx = { db, spreadsheetId: reqStr(p, "spreadsheetId", 200), rev: reqRev(p), now: syncedAt };
      await stmtUpsert(c, "courses", asObj(p.course, "course")).run();
      return { ok: true, op };
    }

    case "updateCourseById": {
      const c: Ctx = { db, spreadsheetId: reqStr(p, "spreadsheetId", 200), rev: reqRev(p), now: syncedAt };
      const oldCourseId = reqStr(p, "oldCourseId");
      const oldSection = reqStr(p, "oldSection");
      const updated = TABLES.courses.values(asObj(p.course, "course"));
      await updateRow(c, "courses", updated, [oldCourseId, oldSection]);
      return { ok: true, op };
    }

    case "deleteCourseById": {
      const c: Ctx = { db, spreadsheetId: reqStr(p, "spreadsheetId", 200), rev: reqRev(p), now: syncedAt };
      const courseId = reqStr(p, "courseId");
      const section = reqStr(p, "section");
      // Only the parts the Sheet confirmed deleting are mirrored.
      const parts = p.parts === undefined ? null : asObj(p.parts, "parts");
      const has = (k: string) => !parts || parts[k] === true;
      const cs = scopeKey("cs", courseId, section);
      const stmts: D1PreparedStatementLike[] = [];
      if (has("attendance")) {
        stmts.push(
          stmtTombstone(c, "attendance", scopeKey("course", courseId)),
          ...stmtsDeleteWhere(c, "attendance", "course_id = ?", [courseId])
        );
      }
      for (const table of ["sessions", "students"] as const) {
        if (!has(table)) continue;
        stmts.push(
          stmtTombstone(c, table, cs),
          ...stmtsDeleteWhere(c, table, "course_id = ? AND section = ?", [courseId, section])
        );
      }
      if (has("courses")) stmts.push(...stmtsDeleteByKey(c, "courses", [courseId, section]));
      if (has("semesterConfig")) {
        stmts.push(...stmtsDeleteByKey(c, "semester_config", [courseId, section]));
      }
      if (stmts.length > 0) await db.batch(stmts);
      return { ok: true, op };
    }

    case "upsertStudents": {
      const c: Ctx = { db, spreadsheetId: reqStr(p, "spreadsheetId", 200), rev: reqRev(p), now: syncedAt };
      const courseId = reqStr(p, "courseId");
      const section = reqStr(p, "section");
      const students = reqRows(p.students, "students");
      // One batch = one transaction: the roster is replaced entirely or not at all.
      await db.batch([
        stmtTombstone(c, "students", scopeKey("cs", courseId, section)),
        ...stmtsDeleteWhere(c, "students", "course_id = ? AND section = ?", [courseId, section]),
        ...students.map((item) =>
          stmtUpsert(c, "students", { ...asObj(item, "student"), course_id: courseId, section })
        ),
      ]);
      return { ok: true, op, count: students.length };
    }

    case "addStudent": {
      const c: Ctx = { db, spreadsheetId: reqStr(p, "spreadsheetId", 200), rev: reqRev(p), now: syncedAt };
      await stmtUpsert(c, "students", asObj(p.student, "student")).run();
      return { ok: true, op };
    }

    case "updateStudentById": {
      const c: Ctx = { db, spreadsheetId: reqStr(p, "spreadsheetId", 200), rev: reqRev(p), now: syncedAt };
      const courseId = reqStr(p, "courseId");
      const section = reqStr(p, "section");
      const oldStudentId = reqStr(p, "oldStudentId");
      const student = asObj(p.student, "student");
      await updateRow(
        c,
        "students",
        {
          student_id: reqStr(student, "student_id"),
          firstname: optStr(student, "firstname"),
          lastname: optStr(student, "lastname"),
        },
        [oldStudentId, courseId, section]
      );
      return { ok: true, op };
    }

    case "deleteStudentById": {
      const c: Ctx = { db, spreadsheetId: reqStr(p, "spreadsheetId", 200), rev: reqRev(p), now: syncedAt };
      const courseId = reqStr(p, "courseId");
      const section = reqStr(p, "section");
      const studentId = reqStr(p, "studentId");
      const stmts = stmtsDeleteByKey(c, "students", [studentId, courseId, section]);
      for (const item of p.resequenced === undefined ? [] : reqRows(p.resequenced, "resequenced")) {
        const entry = asObj(item, "resequenced_item");
        stmts.push(
          db
            .prepare(
              `UPDATE students SET order_num = ?, synced_at = ?, source_rev = ?
               WHERE spreadsheet_id = ? AND student_id = ? AND course_id = ? AND section = ?
                 AND source_rev <= ?`
            )
            .bind(
              optInt(entry, "order_num", 0),
              c.now,
              c.rev,
              c.spreadsheetId,
              reqStr(entry, "student_id"),
              courseId,
              section,
              c.rev
            )
        );
      }
      await db.batch(stmts);
      return { ok: true, op };
    }

    case "deleteAttendanceForStudent": {
      const c: Ctx = { db, spreadsheetId: reqStr(p, "spreadsheetId", 200), rev: reqRev(p), now: syncedAt };
      const studentId = reqStr(p, "studentId");
      const courseId = reqStr(p, "courseId");
      await db.batch([
        stmtTombstone(c, "attendance", scopeKey("student", studentId, courseId)),
        ...stmtsDeleteWhere(c, "attendance", "student_id = ? AND course_id = ?", [studentId, courseId]),
      ]);
      return { ok: true, op };
    }

    case "createSession": {
      const c: Ctx = { db, spreadsheetId: reqStr(p, "spreadsheetId", 200), rev: reqRev(p), now: syncedAt };
      await stmtUpsert(c, "sessions", asObj(p.session, "session")).run();
      return { ok: true, op };
    }

    case "closeSessionInSheet": {
      const c: Ctx = { db, spreadsheetId: reqStr(p, "spreadsheetId", 200), rev: reqRev(p), now: syncedAt };
      const sessionId = reqStr(p, "sessionId");
      await updateRow(c, "sessions", { closed_at: optStr(p, "closedAt") }, [sessionId]);
      return { ok: true, op };
    }

    case "updateSessionById": {
      const c: Ctx = { db, spreadsheetId: reqStr(p, "spreadsheetId", 200), rev: reqRev(p), now: syncedAt };
      const sessionId = reqStr(p, "sessionId");
      const updates = asObj(p.updates, "updates");

      const set: Row = {};
      const addSet = (col: string, val: unknown) => {
        set[col] = val;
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

      if (Object.keys(set).length === 0) return { ok: true, op, noop: true };
      await updateRow(c, "sessions", set, [sessionId]);
      return { ok: true, op };
    }

    case "deleteSessionById": {
      const c: Ctx = { db, spreadsheetId: reqStr(p, "spreadsheetId", 200), rev: reqRev(p), now: syncedAt };
      const sessionId = reqStr(p, "sessionId");
      await db.batch([
        stmtTombstone(c, "attendance", scopeKey("session", sessionId)),
        ...stmtsDeleteWhere(c, "attendance", "session_id = ?", [sessionId]),
        ...stmtsDeleteByKey(c, "sessions", [sessionId]),
      ]);
      return { ok: true, op };
    }

    case "bulkDisableGpsForSessions": {
      const c: Ctx = { db, spreadsheetId: reqStr(p, "spreadsheetId", 200), rev: reqRev(p), now: syncedAt };
      const now = reqStr(p, "now");
      const editNote = optStr(p, "editNote", "ปิด GPS check — สอนออนไลน์");
      const ids = p.sessionIds === undefined ? [] : reqRows(p.sessionIds, "sessionIds");
      const stmts: D1PreparedStatementLike[] = [];
      for (const rawId of ids) {
        if (typeof rawId !== "string" || !rawId.trim()) continue;
        stmts.push(
          db
            .prepare(
              `UPDATE sessions SET gps_enabled = 'FALSE', synced_at = ?, source_rev = ?
               WHERE spreadsheet_id = ? AND session_id = ? AND source_rev <= ?`
            )
            .bind(c.now, c.rev, c.spreadsheetId, rawId, c.rev),
          db
            .prepare(
              `UPDATE attendance
               SET status = 'present', overridden = 1, overridden_at = ?, edit_note = ?,
                   action_taken = 'approve', action_taken_at = ?, synced_at = ?, source_rev = ?
               WHERE spreadsheet_id = ? AND session_id = ? AND status = 'gps_fail'
                 AND source_rev <= ?`
            )
            .bind(now, editNote, now, c.now, c.rev, c.spreadsheetId, rawId, c.rev)
        );
      }
      if (stmts.length > 0) await db.batch(stmts);
      return { ok: true, op, count: ids.length };
    }

    case "addAttendance": {
      const c: Ctx = { db, spreadsheetId: reqStr(p, "spreadsheetId", 200), rev: reqRev(p), now: syncedAt };
      await stmtUpsert(c, "attendance", asObj(p.record, "record")).run();
      return { ok: true, op };
    }

    case "overrideAttendanceRecord": {
      const c: Ctx = { db, spreadsheetId: reqStr(p, "spreadsheetId", 200), rev: reqRev(p), now: syncedAt };
      const attendanceId = reqStr(p, "attendanceId");
      const overriddenAt = reqStr(p, "overriddenAt");
      await updateRow(
        c,
        "attendance",
        {
          status: "present",
          overridden: 1,
          overridden_at: overriddenAt,
          edited_at: overriddenAt,
          edited_from: optStr(p, "currentStatus", "gps_fail"),
          edited_to: "present",
        },
        [attendanceId]
      );
      return { ok: true, op };
    }

    case "editAttendanceRecord": {
      const c: Ctx = { db, spreadsheetId: reqStr(p, "spreadsheetId", 200), rev: reqRev(p), now: syncedAt };
      const attendanceId = reqStr(p, "attendanceId");
      const newStatus = reqStr(p, "newStatus");
      await updateRow(
        c,
        "attendance",
        {
          status: newStatus,
          overridden: 0,
          edited_at: reqStr(p, "editedAt"),
          edited_from: optStr(p, "oldStatus", "absent"),
          edited_to: newStatus,
          edit_note: optStr(p, "editNote"),
        },
        [attendanceId]
      );
      return { ok: true, op };
    }

    case "updateAttendanceFields": {
      const c: Ctx = { db, spreadsheetId: reqStr(p, "spreadsheetId", 200), rev: reqRev(p), now: syncedAt };
      const attendanceId = reqStr(p, "attendanceId");
      const fields = asObj(p.fields, "fields");

      const set: Row = {};
      const addSet = (col: string, val: unknown) => {
        set[col] = val;
      };

      if (fields.status !== undefined) addSet("status", optStr(fields, "status"));
      if (fields.overridden !== undefined) addSet("overridden", optBoolInt(fields, "overridden", false));
      if (fields.overridden_at !== undefined) addSet("overridden_at", optStr(fields, "overridden_at"));
      if (fields.flagged !== undefined) addSet("flagged", optBoolInt(fields, "flagged", false));
      if (fields.flagged_at !== undefined) addSet("flagged_at", optStr(fields, "flagged_at"));
      if (fields.action_taken !== undefined) addSet("action_taken", optStr(fields, "action_taken"));
      if (fields.action_taken_at !== undefined) addSet("action_taken_at", optStr(fields, "action_taken_at"));
      if (fields.edit_note !== undefined) addSet("edit_note", optStr(fields, "edit_note"));

      if (Object.keys(set).length === 0) return { ok: true, op, noop: true };
      await updateRow(c, "attendance", set, [attendanceId]);
      return { ok: true, op };
    }

    case "markAbsentStudents": {
      const c: Ctx = { db, spreadsheetId: reqStr(p, "spreadsheetId", 200), rev: reqRev(p), now: syncedAt };
      const stmts = reqRows(p.records, "records").map((rec) =>
        stmtUpsert(c, "attendance", asObj(rec, "record"))
      );
      if (stmts.length > 0) await db.batch(stmts);
      return { ok: true, op, count: stmts.length };
    }

    case "deleteAttendanceById": {
      const c: Ctx = { db, spreadsheetId: reqStr(p, "spreadsheetId", 200), rev: reqRev(p), now: syncedAt };
      await db.batch(stmtsDeleteByKey(c, "attendance", [reqStr(p, "attendanceId")]));
      return { ok: true, op };
    }

    case "deleteAutoAbsentForSession": {
      const c: Ctx = { db, spreadsheetId: reqStr(p, "spreadsheetId", 200), rev: reqRev(p), now: syncedAt };
      const sessionId = reqStr(p, "sessionId");
      await db.batch([
        stmtTombstone(c, "attendance", scopeKey("autoabsent", sessionId)),
        ...stmtsDeleteWhere(
          c,
          "attendance",
          "session_id = ? AND status = 'absent' AND is_manual_entry = 0 AND overridden = 0",
          [sessionId]
        ),
      ]);
      return { ok: true, op };
    }

    case "upsertSemesterConfig": {
      const c: Ctx = { db, spreadsheetId: reqStr(p, "spreadsheetId", 200), rev: reqRev(p), now: syncedAt };
      await stmtUpsert(c, "semester_config", asObj(p.config, "config")).run();
      return { ok: true, op };
    }

    case "addAcademicBlackout": {
      const c: Ctx = { db, spreadsheetId: reqStr(p, "spreadsheetId", 200), rev: reqRev(p), now: syncedAt };
      await stmtUpsert(c, "academic_calendar", asObj(p.blackout, "blackout")).run();
      return { ok: true, op };
    }

    case "deleteAcademicBlackout": {
      const c: Ctx = { db, spreadsheetId: reqStr(p, "spreadsheetId", 200), rev: reqRev(p), now: syncedAt };
      await db.batch(stmtsDeleteByKey(c, "academic_calendar", [reqStr(p, "id")]));
      return { ok: true, op };
    }

    case "appendAuditLog": {
      const c: Ctx = { db, spreadsheetId: reqStr(p, "spreadsheetId", 200), rev: reqRev(p), now: syncedAt };
      await stmtUpsert(c, "audit_log", asObj(p.entry, "entry")).run();
      return { ok: true, op };
    }

    case "backfillChunk": {
      const c: Ctx = { db, spreadsheetId: reqStr(p, "spreadsheetId", 200), rev: reqRev(p), now: syncedAt };
      const tab = reqStr(p, "tab", 64);
      if (!TAB_SET.has(tab)) {
        throw new OpValidationError(`invalid_tab: ${tab}`);
      }
      const stmts = reqRows(p.rows, "rows").map((item) =>
        stmtUpsert(c, tab as SheetTabName, asObj(item, "row"))
      );
      if (stmts.length > 0) await db.batch(stmts);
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
      // Metadata only — the row payload (names, GPS, IP) is never stored here.
      await db
        .prepare(
          `INSERT INTO sync_outbox (
             event_id, spreadsheet_id, table_name, op, record_key,
             source_rev, error_code, retry_count, status, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (event_id) DO UPDATE SET
             retry_count = excluded.retry_count,
             status = excluded.status,
             error_code = excluded.error_code,
             updated_at = excluded.updated_at`
        )
        .bind(
          reqStr(p, "eventId", 120),
          reqStr(p, "spreadsheetId", 200),
          optStr(p, "tableName", "unknown").slice(0, 64),
          reqStr(p, "opName", 80),
          optStr(p, "recordKey").slice(0, 500),
          optInt(p, "sourceRev", 0),
          optStr(p, "errorCode").replace(/[^A-Za-z0-9_]/g, "_").slice(0, 64),
          optInt(p, "retryCount", 0),
          optStr(p, "status", "pending").slice(0, 32),
          optStr(p, "createdAt", syncedAt),
          optStr(p, "updatedAt", syncedAt)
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

    case "listKeys": {
      const spreadsheetId = reqStr(p, "spreadsheetId", 200);
      const tab = reqStr(p, "tab", 64);
      if (!TAB_SET.has(tab)) {
        throw new OpValidationError(`invalid_tab: ${tab}`);
      }
      const rows = await selectAllRowsForTab(db, spreadsheetId, tab as SheetTabName);
      const keys = rows.map((r) => ({
        key: canonicalTupleForRow(tab as SheetTabName, r).key,
        rev: Number(r.source_rev ?? 0),
      }));
      return { ok: true, op, tab, keys };
    }

    case "reconcileDelete": {
      const c: Ctx = { db, spreadsheetId: reqStr(p, "spreadsheetId", 200), rev: reqRev(p), now: syncedAt };
      const tab = reqStr(p, "tab", 64);
      if (!TAB_SET.has(tab)) {
        throw new OpValidationError(`invalid_tab: ${tab}`);
      }
      const width = TABLES[tab as SheetTabName].pk.length;
      const stmts = reqRows(p.keys, "keys").flatMap((key) => {
        const parts = typeof key === "string" ? key.split("\u0000") : [];
        if (parts.length !== width) throw new OpValidationError("invalid_key");
        return stmtsDeleteByKey(c, tab as SheetTabName, parts);
      });
      if (stmts.length > 0) await db.batch(stmts);
      return { ok: true, op, tab };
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
  // Absent = the admin's global summary. Present but blank/non-string is a
  // caller bug and must never widen to every tenant.
  const requested = p.spreadsheetId;
  if (requested !== undefined && (typeof requested !== "string" || !requested.trim())) {
    throw new OpValidationError("invalid_spreadsheet_id");
  }
  const spreadsheetId = typeof requested === "string" ? requested.trim() : null;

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

  const outboxStatsRes = spreadsheetId
    ? await db
        .prepare(
          `SELECT status, COUNT(*) as count FROM sync_outbox WHERE spreadsheet_id = ? GROUP BY status`
        )
        .bind(spreadsheetId)
        .all()
    : await db.prepare(`SELECT status, COUNT(*) as count FROM sync_outbox GROUP BY status`).all();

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
