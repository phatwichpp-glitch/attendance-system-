// Structural D1 interfaces compatible with Cloudflare Workers D1Database
// and local Node SQLite adapters used in automated verification tests.

export interface D1Meta {
  changes?: number;
  last_row_id?: number;
  rows_read?: number;
  rows_written?: number;
}

export interface D1Result<T = Record<string, unknown>> {
  results: T[];
  success: boolean;
  meta?: D1Meta;
}

export interface D1PreparedStatementLike {
  bind(...values: unknown[]): D1PreparedStatementLike;
  first<T = Record<string, unknown>>(colName?: string): Promise<T | null>;
  run<T = Record<string, unknown>>(): Promise<D1Result<T>>;
  all<T = Record<string, unknown>>(): Promise<D1Result<T>>;
}

export interface D1DatabaseLike {
  prepare(query: string): D1PreparedStatementLike;
  batch<T = Record<string, unknown>>(
    statements: D1PreparedStatementLike[]
  ): Promise<D1Result<T>[]>;
}

export interface ProxyEnv {
  DB: D1DatabaseLike;
  D1_PROXY_SECRET: string;
  D1_ADMIN_SECRET?: string;
}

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

export type AllowedOpName =
  | "upsertTeacher"
  | "getTeacherStatus"
  | "upsertCourse"
  | "updateCourseById"
  | "deleteCourseById"
  | "upsertStudents"
  | "addStudent"
  | "updateStudentById"
  | "deleteStudentById"
  | "deleteAttendanceForStudent"
  | "createSession"
  | "closeSessionInSheet"
  | "updateSessionById"
  | "deleteSessionById"
  | "bulkDisableGpsForSessions"
  | "addAttendance"
  | "overrideAttendanceRecord"
  | "editAttendanceRecord"
  | "updateAttendanceFields"
  | "markAbsentStudents"
  | "deleteAttendanceById"
  | "deleteAutoAbsentForSession"
  | "upsertSemesterConfig"
  | "addAcademicBlackout"
  | "deleteAcademicBlackout"
  | "appendAuditLog"
  | "backfillChunk"
  | "upsertSyncState"
  | "recordOutboxEvent"
  | "verifyTab"
  | "listKeys"
  | "reconcileDelete"
  | "batchOps";
