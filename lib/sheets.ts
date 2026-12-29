import { google } from "googleapis";
import {
  Course,
  Student,
  Session,
  AttendanceRecord,
  AttendanceStatus,
  SemesterConfig,
  TeachingDay,
} from "@/types";
import { generateOTP } from "@/lib/otp";
import { getRedis } from "@/lib/redis";
import { gpsModeFromCell, gpsModeToCell, parseGpsMode, resolveGpsMode } from "@/lib/checkin-rules";
import { nextSourceRev, safeD1Mirror } from "@/lib/d1-mirror";
import { sheetRowToObject } from "@/lib/d1-canonical";
import { isD1Enabled } from "@/lib/d1-client";

// Column headers for semester_config — shared by initializeSpreadsheet and the
// lazy ensureSemesterConfigSheet so the two can't drift apart.
const SEMESTER_CONFIG_HEADERS = [
  "course_id", "section", "semester_start", "total_weeks", "teaching_schedule",
  "default_gps_radius", "default_otp_min", "default_late_min",
  "attendance_threshold", "created_at", "updated_at",
  "auto_open_enabled", "default_lat", "default_lng", "auto_open_lead_min",
  "otp_enabled", "gps_mode", "late_enabled",
];

function makeAuth(accessToken: string) {
  const oauth = new google.auth.OAuth2();
  oauth.setCredentials({ access_token: accessToken });
  return oauth;
}

export function getSheetsClient(accessToken: string) {
  return google.sheets({ version: "v4", auth: makeAuth(accessToken) });
}

export function getDriveClient(accessToken: string) {
  return google.drive({ version: "v3", auth: makeAuth(accessToken) });
}

// ─── Spreadsheet bootstrap ────────────────────────────────────────────────────

export async function initializeSpreadsheet(
  accessToken: string
): Promise<string> {
  const drive = getDriveClient(accessToken);
  // orderBy is required for a stable pick: without it Drive's list order isn't
  // guaranteed, so if an account ever ends up with two "AttendanceDB" files
  // (e.g. two requests racing to create one on a brand-new account, right in
  // the eventual-consistency window after spreadsheets.create()), different
  // requests could resolve to different files — the exact split-brain that
  // makes a session created in one request 404 as "not found" from the next.
  // Oldest-first keeps every caller converging on the same file from then on.
  const res = await drive.files.list({
    q: "name='AttendanceDB' and mimeType='application/vnd.google-apps.spreadsheet' and trashed=false",
    fields: "files(id,name,createdTime)",
    orderBy: "createdTime",
    spaces: "drive",
  });

  if (res.data.files && res.data.files.length > 0) {
    const canonicalId = res.data.files[0].id!;
    if (res.data.files.length > 1) {
      console.warn(
        `[initializeSpreadsheet] ${res.data.files.length} "AttendanceDB" files found: ` +
        `${res.data.files.map((f) => f.id).join(", ")} — canonical=${canonicalId}`
      );
      // Self-heal: fold any data written to the extra copy back into the
      // canonical one and archive it. Never let this block the actual request —
      // returning the (already-correct) canonical ID must succeed even if the
      // cleanup itself fails for some reason (e.g. a transient Drive/Sheets/
      // Redis error), otherwise a bug in best-effort cleanup would look exactly
      // like the original "session not found" it was written to fix.
      try {
        await mergeDuplicateSpreadsheetsLocked(
          accessToken, canonicalId, res.data.files.slice(1).map((f) => f.id!)
        );
      } catch (err) {
        console.error("[initializeSpreadsheet] self-heal merge threw unexpectedly — continuing with canonical file only", err);
      }
    }
    return canonicalId;
  }

  const sheets = getSheetsClient(accessToken);
  const created = await sheets.spreadsheets.create({
    requestBody: {
      properties: { title: "AttendanceDB" },
      sheets: [
        { properties: { title: "courses" } },
        { properties: { title: "students" } },
        { properties: { title: "sessions" } },
        { properties: { title: "attendance" } },
        { properties: { title: "semester_config" } },
        { properties: { title: "academic_calendar" } },
      ],
    },
  });

  const id = created.data.spreadsheetId!;

  await sheets.spreadsheets.values.batchUpdate({
    spreadsheetId: id,
    requestBody: {
      valueInputOption: "RAW",
      data: [
        {
          range: "courses!A1:F1",
          values: [["course_id", "title", "section", "semester", "year", "lecturer"]],
        },
        {
          range: "students!A1:F1",
          values: [["student_id", "firstname", "lastname", "course_id", "section", "order_num"]],
        },
        {
          range: "sessions!A1:Z1",
          values: [[
            "session_id", "course_id", "section", "period", "date", "otp",
            "lat", "lng", "radius_m", "late_after_min", "otp_expire_min",
            "opened_at", "closed_at", "week_number", "week_label", "is_past_session",
            "period_count", "period_end", "check_in_mode", "linked_session_id", "part_number",
            "late_enabled", "start_time", "end_time", "gps_enabled", "otp_enabled",
          ]],
        },
        {
          range: "attendance!A1:Z1",
          values: [[
            "attendance_id", "session_id", "course_id", "student_id", "firstname", "lastname",
            "status", "gps_pass", "distance_m", "checked_at", "overridden", "overridden_at",
            "device_fingerprint", "edited_at", "edited_from", "edited_to", "edit_note", "is_manual_entry",
            "flagged", "flagged_at", "action_taken", "action_taken_at",
            "device_fingerprint_gpu", "ip_address", "lat", "lng",
          ]],
        },
        {
          range: "semester_config!A1:R1",
          values: [SEMESTER_CONFIG_HEADERS],
        },
        {
          range: "academic_calendar!A1:E1",
          values: [["id", "start_date", "end_date", "label", "created_at"]],
        },
      ],
    },
  });

  return id;
}

// ─── Duplicate "AttendanceDB" self-heal ────────────────────────────────────────
// initializeSpreadsheet runs on nearly every request, so if an account ever ends
// up with two "AttendanceDB" files (Drive's search index has a short eventual-
// consistency window right after spreadsheets.create(), so two near-simultaneous
// first-time requests can each see zero results and each create one), this fires
// concurrently across many requests. Locked so only one merge actually runs at a
// time — without it, concurrent runs would each read the pre-merge row set and
// all append the same "new" rows, multiplying data instead of consolidating it.

const MERGE_LOCK_TTL_S = 60;
let mergingInProcess = false; // fallback lock when Redis isn't configured (single-process hosts)

async function mergeDuplicateSpreadsheetsLocked(
  accessToken: string,
  canonicalId: string,
  duplicateIds: string[]
): Promise<void> {
  const redis = getRedis();
  const lockKey = `attendance:merge-lock:${canonicalId}`;

  if (redis) {
    const acquired = await redis.set(lockKey, Date.now(), { nx: true, ex: MERGE_LOCK_TTL_S });
    if (!acquired) return; // another request is already merging, or just finished
  } else {
    if (mergingInProcess) return;
    mergingInProcess = true;
  }

  try {
    for (const dupId of duplicateIds) {
      try {
        await mergeSpreadsheetInto(accessToken, canonicalId, dupId);
        const drive = getDriveClient(accessToken);
        await drive.files.update({ fileId: dupId, requestBody: { trashed: true } });
        console.warn(
          `[initializeSpreadsheet] Merged and archived duplicate "AttendanceDB" (${dupId}) into canonical (${canonicalId}).`
        );
        // Never backfill inside the request: only flag it for the scheduler.
        if (process.env.D1_AUTO_BACKFILL_ENABLED === "true" && isD1Enabled()) {
          try {
            const { requestBackfill } = await import("@/lib/d1-backfill");
            await requestBackfill(canonicalId);
          } catch (d1Err) {
            console.error("[initializeSpreadsheet] could not flag D1 backfill — continuing", d1Err);
          }
        }
      } catch (err) {
        // Leave this duplicate in place — canonical resolution (oldest-first,
        // above) is already correct without the merge, and we retry on the
        // next request that hits this path rather than losing data to a
        // half-finished cleanup.
        console.error(`[initializeSpreadsheet] Failed to merge duplicate ${dupId} — will retry later`, err);
      }
    }
  } finally {
    if (!redis) mergingInProcess = false;
  }
}

async function mergeSpreadsheetInto(
  accessToken: string,
  targetId: string,
  sourceId: string
): Promise<void> {
  // Tabs added after initial launch are created lazily — guarantee they exist
  // on the target before merging into them (source's absence is handled by
  // mergeSheetRows itself, since it treats a missing tab as "no rows").
  await Promise.all([
    ensureSemesterConfigSheet(accessToken, targetId),
    ensureAuditLogSheet(accessToken, targetId),
    ensureAcademicCalendarSheet(accessToken, targetId),
  ]);

  await Promise.all([
    mergeSheetRows(accessToken, targetId, sourceId, "courses", "A2:F", "A:F", (r) => `${r[0]}__${r[2]}`),
    mergeSheetRows(accessToken, targetId, sourceId, "students", "A2:F", "A:F", (r) => `${r[0]}__${r[3]}__${r[4]}`),
    mergeSheetRows(accessToken, targetId, sourceId, "sessions", "A2:Z", "A:Z", (r) => r[0]),
    mergeSheetRows(accessToken, targetId, sourceId, "attendance", "A2:Z", "A:Z", (r) => r[0]),
    mergeSheetRows(accessToken, targetId, sourceId, "semester_config", "A2:R", "A:R", (r) => `${r[0]}__${r[1]}`),
    mergeSheetRows(accessToken, targetId, sourceId, "audit_log", "A2:I", "A:I", (r) => r[0]),
    mergeSheetRows(accessToken, targetId, sourceId, "academic_calendar", "A2:E", "A:E", (r) => r[0]),
  ]);
}

/**
 * Copies rows from `source`'s `sheetName` tab into `target`'s, skipping any row
 * whose key (per keyFn) already exists in target — additive only, never
 * overwrites. Tolerates either spreadsheet lacking that tab entirely.
 */
async function mergeSheetRows(
  accessToken: string,
  targetId: string,
  sourceId: string,
  sheetName: string,
  readRange: string,
  appendRange: string,
  keyFn: (row: string[]) => string
): Promise<void> {
  const sheets = getSheetsClient(accessToken);
  const readTab = async (spreadsheetId: string): Promise<string[][]> => {
    try {
      const res = await sheets.spreadsheets.values.get({ spreadsheetId, range: `${sheetName}!${readRange}` });
      return (res.data.values ?? []) as string[][];
    } catch {
      return []; // tab doesn't exist in this spreadsheet
    }
  };

  const [targetRows, sourceRows] = await Promise.all([readTab(targetId), readTab(sourceId)]);
  if (sourceRows.length === 0) return;

  const existingKeys = new Set(targetRows.map(keyFn));
  const newRows = sourceRows.filter((r) => !existingKeys.has(keyFn(r)));
  if (newRows.length === 0) return;

  await sheets.spreadsheets.values.append({
    spreadsheetId: targetId,
    range: `${sheetName}!${appendRange}`,
    valueInputOption: "RAW",
    requestBody: { values: newRows },
  });
}

// ─── Semester Config ──────────────────────────────────────────────────────────

async function ensureSemesterConfigSheet(
  accessToken: string,
  spreadsheetId: string
): Promise<void> {
  const sheets = getSheetsClient(accessToken);
  const meta = await sheets.spreadsheets.get({
    spreadsheetId,
    fields: "sheets.properties.title",
  });
  const exists = (meta.data.sheets ?? []).some(
    (s) => s.properties?.title === "semester_config"
  );
  if (!exists) {
    await sheets.spreadsheets.batchUpdate({
      spreadsheetId,
      requestBody: {
        requests: [{ addSheet: { properties: { title: "semester_config" } } }],
      },
    });
    await sheets.spreadsheets.values.update({
      spreadsheetId,
      range: "semester_config!A1:R1",
      valueInputOption: "RAW",
      requestBody: { values: [SEMESTER_CONFIG_HEADERS] },
    });
  }
}

export async function getSemesterConfig(
  accessToken: string,
  spreadsheetId: string,
  courseId: string,
  section?: string
): Promise<SemesterConfig | null> {
  await ensureSemesterConfigSheet(accessToken, spreadsheetId);
  const sheets = getSheetsClient(accessToken);
  const res = await sheets.spreadsheets.values.get({
    spreadsheetId,
    range: "semester_config!A2:R",
  });
  const rows = res.data.values ?? [];
  const row = section
    ? rows.find((r) => r[0] === courseId && r[1] === section)
    : rows.find((r) => r[0] === courseId);
  if (!row) return null;
  return rowToSemesterConfig(row);
}

/**
 * All semester configs in one sheet read — used by the courses page to render
 * today's teaching schedule and quick-open without a request per course.
 */
export async function getAllSemesterConfigs(
  accessToken: string,
  spreadsheetId: string
): Promise<SemesterConfig[]> {
  await ensureSemesterConfigSheet(accessToken, spreadsheetId);
  const sheets = getSheetsClient(accessToken);
  const res = await sheets.spreadsheets.values.get({
    spreadsheetId,
    range: "semester_config!A2:R",
  });
  return (res.data.values ?? []).map(rowToSemesterConfig);
}

export async function upsertSemesterConfig(
  accessToken: string,
  spreadsheetId: string,
  config: SemesterConfig
): Promise<void> {
  await ensureSemesterConfigSheet(accessToken, spreadsheetId);
  const sheets = getSheetsClient(accessToken);
  const res = await sheets.spreadsheets.values.get({
    spreadsheetId,
    range: "semester_config!A2:R",
  });
  const rows = res.data.values ?? [];
  const idx = rows.findIndex(
    (r) => r[0] === config.course_id && r[1] === config.section
  );
  const now = new Date().toISOString();
  const createdAt = idx === -1 ? now : (config.created_at || now);
  const resolvedGpsMode = parseGpsMode(config.gps_mode) ?? "enforce";
  const row = [
    config.course_id,
    config.section,
    config.semester_start,
    config.total_weeks,
    JSON.stringify(config.teaching_schedule),
    config.default_gps_radius,
    config.default_otp_min,
    config.default_late_min,
    config.attendance_threshold,
    createdAt,
    now,
    config.auto_open_enabled ? "TRUE" : "FALSE",
    config.default_lat ?? "",
    config.default_lng ?? "",
    config.auto_open_lead_min ?? 0,
    config.otp_enabled === false ? "FALSE" : "TRUE",
    resolvedGpsMode,
    config.late_enabled === false ? "FALSE" : "TRUE",
  ];

  if (idx === -1) {
    await sheets.spreadsheets.values.append({
      spreadsheetId,
      range: "semester_config!A:R",
      valueInputOption: "RAW",
      requestBody: { values: [row] },
    });
  } else {
    await sheets.spreadsheets.values.update({
      spreadsheetId,
      range: `semester_config!A${idx + 2}:R${idx + 2}`,
      valueInputOption: "RAW",
      requestBody: { values: [row] },
    });
  }

  // Spreadsheets created before the check-in-rule columns existed have no header
  // text above P–R — label them so the raw sheet stays readable. Saves are rare,
  // so one extra write here is cheaper than tracking whether it's needed.
  await sheets.spreadsheets.values.update({
    spreadsheetId,
    range: "semester_config!A1:R1",
    valueInputOption: "RAW",
    requestBody: { values: [SEMESTER_CONFIG_HEADERS] },
  });

  await safeD1Mirror(
    "upsertSemesterConfig",
    {
      spreadsheetId,
      config: {
        ...config,
        created_at: createdAt,
        updated_at: now,
        auto_open_enabled: Boolean(config.auto_open_enabled),
        auto_open_lead_min: config.auto_open_lead_min ?? 0,
        otp_enabled: config.otp_enabled !== false,
        gps_mode: resolvedGpsMode,
        late_enabled: config.late_enabled !== false,
      },
    },
    {
      spreadsheetId,
      tabName: "semester_config",
      entityKey: `${config.course_id}__${config.section}`,
    }
  );
}

function rowToSemesterConfig(r: string[]): SemesterConfig {
  let schedule: TeachingDay[] = [];
  try { schedule = JSON.parse(r[4] ?? "[]"); } catch { /* empty */ }
  return {
    course_id: r[0] ?? "",
    section: r[1] ?? "",
    semester_start: r[2] ?? "",
    total_weeks: parseInt(r[3] ?? "15", 10),
    teaching_schedule: schedule,
    default_gps_radius: parseInt(r[5] ?? "200", 10),
    default_otp_min: parseInt(r[6] ?? "15", 10),
    default_late_min: parseInt(r[7] ?? "15", 10),
    attendance_threshold: parseInt(r[8] ?? "80", 10),
    created_at: r[9] ?? "",
    updated_at: r[10] ?? "",
    auto_open_enabled: r[11] === "TRUE",
    default_lat: r[12] ? parseFloat(r[12]) : undefined,
    default_lng: r[13] ? parseFloat(r[13]) : undefined,
    // 0, not the form's default of 3 — a legacy row predating this column means
    // "never configured", which should behave exactly like auto-open did before
    // this feature existed (open precisely on time), not silently opt in early.
    auto_open_lead_min: r[14] ? parseInt(r[14], 10) : 0,
    // Legacy rows (no P–R) read as the original behavior: OTP on, GPS enforced, late on.
    otp_enabled: r[15] !== "FALSE",
    gps_mode: parseGpsMode(r[16]) ?? "enforce",
    late_enabled: r[17] !== "FALSE",
  };
}

// ─── Academic Calendar (scheduler blackout dates) ─────────────────────────────
// Shared across every course in this admin's spreadsheet — unlike semester_config
// (one row per course+section), a blackout range applies to all of them, since
// exam weeks/breaks aren't a per-course concept. Read by lib/scheduler.ts to
// suppress auto-open only (manual "Open Session" is unaffected).

import { AcademicBlackout } from "@/types";

async function ensureAcademicCalendarSheet(
  accessToken: string,
  spreadsheetId: string
): Promise<void> {
  const sheets = getSheetsClient(accessToken);
  const meta = await sheets.spreadsheets.get({
    spreadsheetId,
    fields: "sheets.properties.title",
  });
  const exists = (meta.data.sheets ?? []).some(
    (s) => s.properties?.title === "academic_calendar"
  );
  if (!exists) {
    await sheets.spreadsheets.batchUpdate({
      spreadsheetId,
      requestBody: { requests: [{ addSheet: { properties: { title: "academic_calendar" } } }] },
    });
    await sheets.spreadsheets.values.update({
      spreadsheetId,
      range: "academic_calendar!A1:E1",
      valueInputOption: "RAW",
      requestBody: {
        values: [["id", "start_date", "end_date", "label", "created_at"]],
      },
    });
  }
}

export async function getAcademicBlackouts(
  accessToken: string,
  spreadsheetId: string
): Promise<AcademicBlackout[]> {
  await ensureAcademicCalendarSheet(accessToken, spreadsheetId);
  const sheets = getSheetsClient(accessToken);
  const res = await sheets.spreadsheets.values.get({
    spreadsheetId,
    range: "academic_calendar!A2:E",
  });
  return ((res.data.values ?? []) as string[][])
    .map((r) => ({
      id: r[0] ?? "",
      start_date: r[1] ?? "",
      end_date: r[2] ?? "",
      label: r[3] ?? "",
      created_at: r[4] ?? "",
    }))
    .sort((a, b) => a.start_date.localeCompare(b.start_date));
}

export async function addAcademicBlackout(
  accessToken: string,
  spreadsheetId: string,
  input: { start_date: string; end_date: string; label: string }
): Promise<AcademicBlackout> {
  await ensureAcademicCalendarSheet(accessToken, spreadsheetId);
  const sheets = getSheetsClient(accessToken);
  const blackout: AcademicBlackout = {
    id: crypto.randomUUID(),
    start_date: input.start_date,
    end_date: input.end_date,
    label: input.label,
    created_at: new Date().toISOString(),
  };
  await sheets.spreadsheets.values.append({
    spreadsheetId,
    range: "academic_calendar!A:E",
    valueInputOption: "RAW",
    requestBody: {
      values: [[blackout.id, blackout.start_date, blackout.end_date, blackout.label, blackout.created_at]],
    },
  });
  await safeD1Mirror(
    "addAcademicBlackout",
    { spreadsheetId, blackout },
    { spreadsheetId, tabName: "academic_calendar", entityKey: blackout.id }
  );
  return blackout;
}

export async function deleteAcademicBlackout(
  accessToken: string,
  spreadsheetId: string,
  id: string
): Promise<boolean> {
  await ensureAcademicCalendarSheet(accessToken, spreadsheetId);
  const deleted = await deleteMatchingRows(
    accessToken, spreadsheetId, "academic_calendar!A2:E",
    (r) => r[0] === id
  );
  if (deleted > 0) {
    await safeD1Mirror(
      "deleteAcademicBlackout",
      { spreadsheetId, id },
      { spreadsheetId, tabName: "academic_calendar", entityKey: id }
    );
  }
  return deleted > 0;
}

// ─── Courses ──────────────────────────────────────────────────────────────────

export async function getCourses(
  accessToken: string,
  spreadsheetId: string
): Promise<Course[]> {
  const sheets = getSheetsClient(accessToken);
  const res = await sheets.spreadsheets.values.get({
    spreadsheetId,
    range: "courses!A2:F",
  });
  return (res.data.values ?? []).map((r) => ({
    course_id: r[0] ?? "",
    title: r[1] ?? "",
    section: r[2] ?? "",
    semester: r[3] ?? "",
    year: r[4] ?? "",
    lecturer: r[5] ?? "",
  }));
}

export async function upsertCourse(
  accessToken: string,
  spreadsheetId: string,
  course: Course
): Promise<void> {
  const sheets = getSheetsClient(accessToken);
  const existing = await getCourses(accessToken, spreadsheetId);
  const idx = existing.findIndex(
    (c) => c.course_id === course.course_id && c.section === course.section
  );
  const row = [
    course.course_id, course.title, course.section,
    course.semester, course.year, course.lecturer,
  ];

  if (idx === -1) {
    await sheets.spreadsheets.values.append({
      spreadsheetId, range: "courses!A:F",
      valueInputOption: "RAW", requestBody: { values: [row] },
    });
  } else {
    await sheets.spreadsheets.values.update({
      spreadsheetId, range: `courses!A${idx + 2}:F${idx + 2}`,
      valueInputOption: "RAW", requestBody: { values: [row] },
    });
  }

  await safeD1Mirror(
    "upsertCourse",
    { spreadsheetId, course },
    { spreadsheetId, tabName: "courses", entityKey: `${course.course_id}__${course.section}` }
  );
}

// ─── Students ─────────────────────────────────────────────────────────────────

export async function getStudents(
  accessToken: string,
  spreadsheetId: string,
  courseId: string,
  section?: string
): Promise<Student[]> {
  const sheets = getSheetsClient(accessToken);
  const res = await sheets.spreadsheets.values.get({
    spreadsheetId,
    range: "students!A2:F",
  });
  return (res.data.values ?? [])
    .map((r) => ({
      student_id: r[0] ?? "",
      firstname: r[1] ?? "",
      lastname: r[2] ?? "",
      course_id: r[3] ?? "",
      section: r[4] ?? "",
      order_num: parseInt(r[5] ?? "0", 10),
    }))
    .filter(
      (s) => s.course_id === courseId && (!section || s.section === section)
    );
}

/** Every course+section a student ID is enrolled in, from one read of the
 *  students tab — lets a combined check-in link pick the right open session
 *  without a roster read per candidate course. */
export async function getStudentEnrollments(
  accessToken: string,
  spreadsheetId: string,
  studentId: string
): Promise<{ course_id: string; section: string }[]> {
  const sheets = getSheetsClient(accessToken);
  const res = await sheets.spreadsheets.values.get({
    spreadsheetId,
    range: "students!A2:F",
  });
  return ((res.data.values ?? []) as string[][])
    .filter((r) => r[0] === studentId)
    .map((r) => ({ course_id: r[3] ?? "", section: r[4] ?? "" }));
}

export async function upsertStudents(
  accessToken: string,
  spreadsheetId: string,
  courseId: string,
  section: string,
  students: Student[]
): Promise<void> {
  const sheets = getSheetsClient(accessToken);
  const res = await sheets.spreadsheets.values.get({
    spreadsheetId, range: "students!A2:F",
  });
  const existing = res.data.values ?? [];
  const kept = existing.filter((r) => !(r[3] === courseId && r[4] === section));
  const newRows = students.map((s) => [
    s.student_id, s.firstname, s.lastname, s.course_id, s.section, s.order_num,
  ]);
  const allRows = [...kept, ...newRows];

  await rewriteDataRows(sheets, spreadsheetId, "students", "F", existing.length, allRows);

  await safeD1Mirror(
    "upsertStudents",
    { spreadsheetId, courseId, section, students },
    { spreadsheetId, tabName: "students", entityKey: `${courseId}__${section}` }
  );
}

// ─── Sessions ─────────────────────────────────────────────────────────────────

export async function createSession(
  accessToken: string,
  spreadsheetId: string,
  session: Session
): Promise<void> {
  const sheets = getSheetsClient(accessToken);
  const gpsCell = gpsModeToCell(resolveGpsMode(session));
  // Reserved before the append, so a later edit of the new row always outranks it.
  const sourceRev = isD1Enabled() ? await nextSourceRev(spreadsheetId) : undefined;
  await sheets.spreadsheets.values.append({
    spreadsheetId,
    range: "sessions!A:Z",
    valueInputOption: "RAW",
    requestBody: {
      values: [[
        session.session_id, session.course_id, session.section, session.period,
        session.date, session.otp, session.lat, session.lng,
        session.radius_m, session.late_after_min, session.otp_expire_min,
        session.opened_at, session.closed_at,
        session.week_number ?? "",
        session.week_label ?? "",
        session.is_past_session ? "TRUE" : "FALSE",
        session.period_count ?? 1,
        session.period_end ?? "",
        session.check_in_mode ?? "",
        session.linked_session_id ?? "",
        session.part_number ?? "",
        session.late_enabled === false ? "FALSE" : "TRUE",
        session.start_time ?? "",
        session.end_time ?? "",
        gpsCell,
        session.otp_enabled === false ? "FALSE" : "TRUE",
      ]],
    },
  });

  await safeD1Mirror(
    "createSession",
    {
      spreadsheetId,
      session: {
        ...session,
        is_past_session: Boolean(session.is_past_session),
        // Exactly what went into the Sheet cells ("" rather than 0/undefined).
        period_end: session.period_end ?? "",
        part_number: session.part_number ?? "",
        period_count: session.period_count ?? 1,
        late_enabled: session.late_enabled !== false,
        gps_enabled_cell: gpsCell,
        otp_enabled: session.otp_enabled !== false,
      },
    },
    { spreadsheetId, tabName: "sessions", entityKey: session.session_id, sourceRev }
  );
}

export async function getAllSessions(
  accessToken: string,
  spreadsheetId: string
): Promise<Session[]> {
  const sheets = getSheetsClient(accessToken);
  const res = await sheets.spreadsheets.values.get({
    spreadsheetId, range: "sessions!A2:Z",
  });
  return (res.data.values ?? []).map(rowToSession);
}

export async function getSessionById(
  accessToken: string,
  spreadsheetId: string,
  sessionId: string
): Promise<Session | null> {
  const all = await getAllSessions(accessToken, spreadsheetId);
  const found = all.find((s) => s.session_id === sessionId) ?? null;
  if (!found) {
    console.warn(
      `[getSessionById] "${sessionId}" not found in ${spreadsheetId} — ` +
      `${all.length} session(s) present, most recent: ${all.slice(-5).map((s) => s.session_id).join(", ") || "(none)"}`
    );
  }
  return found;
}

// Updates to sessions/attendance are mirrored as the whole row as it is NOW, not
// as a patch, so two edits of different columns can't lose each other when they
// arrive out of order. The revision is reserved BEFORE the re-read: whichever
// update holds the highest one has read every earlier write.
async function mirrorRows(
  accessToken: string,
  spreadsheetId: string,
  tab: "sessions" | "attendance",
  ids: string[]
): Promise<void> {
  if (!isD1Enabled() || ids.length === 0) return;
  const sourceRev = await nextSourceRev(spreadsheetId);
  const wanted = new Set(ids);
  let rows: string[][];
  try {
    const sheets = getSheetsClient(accessToken);
    const res = await sheets.spreadsheets.values.get({ spreadsheetId, range: `${tab}!A2:Z` });
    // A row deleted meanwhile is simply absent here; its delete is mirrored.
    rows = ((res.data.values ?? []) as string[][]).filter((r) => wanted.has(r[0]));
  } catch (e) {
    // Never send a local copy under this revision: it could overwrite another
    // instance's newer edit. D1 stays behind until verify/backfill.
    console.error(
      `[d1] re-read of ${tab} failed — not mirrored ` +
        JSON.stringify({ spreadsheetId, rows: ids.length, sourceRev, error: e instanceof Error ? e.name : "unknown" })
    );
    return;
  }
  const objects = rows.map((r) => sheetRowToObject(tab, r.map(String))).filter((o) => o !== null);
  for (let i = 0; i < objects.length; i += 200) {
    await safeD1Mirror(
      "backfillChunk",
      { spreadsheetId, tab, rows: objects.slice(i, i + 200) },
      { spreadsheetId, tabName: tab, entityKey: ids.length === 1 ? ids[0] : "", sourceRev }
    );
  }
}

export async function closeSessionInSheet(
  accessToken: string,
  spreadsheetId: string,
  sessionId: string,
  closedAt: string
): Promise<void> {
  const sheets = getSheetsClient(accessToken);
  const res = await sheets.spreadsheets.values.get({
    spreadsheetId, range: "sessions!A2:Z",
  });
  const rows = res.data.values ?? [];
  const idx = rows.findIndex((r) => r[0] === sessionId);
  if (idx === -1) throw new Error("Session not found");

  await sheets.spreadsheets.values.update({
    spreadsheetId,
    range: `sessions!M${idx + 2}`,
    valueInputOption: "RAW",
    requestBody: { values: [[closedAt]] },
  });

  await mirrorRows(accessToken, spreadsheetId, "sessions", [sessionId]);
}

function rowToSession(r: string[]): Session {
  return {
    session_id: r[0] ?? "",
    course_id: r[1] ?? "",
    section: r[2] ?? "",
    period: r[3] ?? "",
    date: r[4] ?? "",
    otp: r[5] ?? "",
    lat: parseFloat(r[6] ?? "0"),
    lng: parseFloat(r[7] ?? "0"),
    radius_m: parseInt(r[8] ?? "0", 10),
    late_after_min: parseInt(r[9] ?? "0", 10),
    otp_expire_min: parseInt(r[10] ?? "0", 10),
    opened_at: r[11] ?? "",
    closed_at: r[12] ?? "",
    week_number: r[13] ? parseInt(r[13], 10) : undefined,
    week_label: r[14] || undefined,
    is_past_session: r[15] === "TRUE",
    period_count: r[16] ? parseInt(r[16], 10) : undefined,
    period_end: r[17] ? parseInt(r[17], 10) : undefined,
    check_in_mode: (r[18] as Session["check_in_mode"]) || undefined,
    linked_session_id: r[19] || undefined,
    part_number: r[20] ? parseInt(r[20], 10) : undefined,
    late_enabled: r[21] !== "FALSE",
    start_time: r[22] || undefined,
    end_time: r[23] || undefined,
    gps_enabled: r[24] !== "FALSE",
    gps_mode: gpsModeFromCell(r[24]),
    otp_enabled: r[25] !== "FALSE",
  };
}

// ─── Attendance ───────────────────────────────────────────────────────────────

export async function getAttendanceForSession(
  accessToken: string,
  spreadsheetId: string,
  sessionId: string
): Promise<AttendanceRecord[]> {
  const sheets = getSheetsClient(accessToken);
  const res = await sheets.spreadsheets.values.get({
    spreadsheetId, range: "attendance!A2:Z",
  });
  return (res.data.values ?? [])
    .filter((r) => r[1] === sessionId)
    .map(rowToAttendance);
}

/** Everything the teacher's session page / projector shows, from ONE Sheets read
 *  request (values.batchGet over sessions + students + attendance) instead of the
 *  3–5 separate reads it used to take. Those pages poll every few seconds on the
 *  teacher's own token — the same per-user read quota (60/min) the students'
 *  check-ins spend — so each poll must cost as little as possible. */
export async function getSessionView(
  accessToken: string,
  spreadsheetId: string,
  sessionId: string
): Promise<{
  session: Session | null;
  linkedSession: Session | null;
  students: Student[];
  attendance: AttendanceRecord[];
  part1Attendance: AttendanceRecord[] | null;
}> {
  const sheets = getSheetsClient(accessToken);
  const res = await sheets.spreadsheets.values.batchGet({
    spreadsheetId,
    ranges: ["sessions!A2:Z", "students!A2:F", "attendance!A2:Z"],
  });
  const [sessRows, studentRows, attRows] = [0, 1, 2].map(
    (i) => (res.data.valueRanges?.[i]?.values ?? []) as string[][]
  );
  const sessions = sessRows.map(rowToSession);
  const session = sessions.find((s) => s.session_id === sessionId) ?? null;
  if (!session) {
    return { session: null, linkedSession: null, students: [], attendance: [], part1Attendance: null };
  }
  const linkedSession = session.linked_session_id
    ? sessions.find((s) => s.session_id === session.linked_session_id) ?? null
    : null;
  const students = studentRows
    .map((r) => ({
      student_id: r[0] ?? "",
      firstname: r[1] ?? "",
      lastname: r[2] ?? "",
      course_id: r[3] ?? "",
      section: r[4] ?? "",
      order_num: parseInt(r[5] ?? "0", 10),
    }))
    .filter((s) => s.course_id === session.course_id && (!session.section || s.section === session.section));
  const attendance = attRows.filter((r) => r[1] === sessionId).map(rowToAttendance);
  const part1Attendance = session.part_number === 2 && session.linked_session_id
    ? attRows.filter((r) => r[1] === session.linked_session_id).map(rowToAttendance)
    : null;
  return { session, linkedSession, students, attendance, part1Attendance };
}

// Unfiltered read, for callers that need to join against attendance_id (e.g. the
// audit log, which only stores entity_id — see app/api/sheets/audit/route.ts).
export async function getAllAttendance(
  accessToken: string,
  spreadsheetId: string
): Promise<AttendanceRecord[]> {
  const sheets = getSheetsClient(accessToken);
  const res = await sheets.spreadsheets.values.get({
    spreadsheetId, range: "attendance!A2:Z",
  });
  return (res.data.values ?? []).map(rowToAttendance);
}

export async function getAttendanceForCourse(
  accessToken: string,
  spreadsheetId: string,
  courseId: string
): Promise<AttendanceRecord[]> {
  const sheets = getSheetsClient(accessToken);
  const res = await sheets.spreadsheets.values.get({
    spreadsheetId, range: "attendance!A2:Z",
  });
  return (res.data.values ?? [])
    .filter((r) => r[2] === courseId)
    .map(rowToAttendance);
}

export async function addAttendance(
  accessToken: string,
  spreadsheetId: string,
  record: AttendanceRecord
): Promise<void> {
  const sheets = getSheetsClient(accessToken);
  // Reserved before the append, so a later edit of the new row always outranks it.
  const sourceRev = isD1Enabled() ? await nextSourceRev(spreadsheetId) : undefined;
  await sheets.spreadsheets.values.append({
    spreadsheetId,
    range: "attendance!A:Z",
    valueInputOption: "RAW",
    requestBody: {
      values: [[
        record.attendance_id, record.session_id, record.course_id,
        record.student_id, record.firstname, record.lastname,
        record.status,
        record.gps_pass ? "TRUE" : "FALSE",
        record.distance_m, record.checked_at,
        record.overridden ? "TRUE" : "FALSE",
        record.overridden_at,
        record.device_fingerprint ?? "",
        record.edited_at ?? "",
        record.edited_from ?? "",
        record.edited_to ?? "",
        record.edit_note ?? "",
        record.is_manual_entry ? "TRUE" : "FALSE",
        record.flagged ? "TRUE" : "FALSE",
        record.flagged_at ?? "",
        record.action_taken ?? "",
        record.action_taken_at ?? "",
        record.device_fingerprint_gpu ?? "",
        record.ip_address ?? "",
        record.lat ?? "",
        record.lng ?? "",
      ]],
    },
  });

  await safeD1Mirror(
    "addAttendance",
    { spreadsheetId, record },
    { spreadsheetId, tabName: "attendance", entityKey: record.attendance_id, sourceRev }
  );
}

export async function overrideAttendanceRecord(
  accessToken: string,
  spreadsheetId: string,
  attendanceId: string,
  overriddenAt: string
): Promise<void> {
  const sheets = getSheetsClient(accessToken);
  const res = await sheets.spreadsheets.values.get({
    spreadsheetId, range: "attendance!A2:Z",
  });
  const rows = res.data.values ?? [];
  const idx = rows.findIndex((r) => r[0] === attendanceId);
  if (idx === -1) throw new Error("Attendance record not found");

  const currentStatus = rows[idx][6] ?? "gps_fail";

  await sheets.spreadsheets.values.batchUpdate({
    spreadsheetId,
    requestBody: {
      valueInputOption: "RAW",
      data: [
        { range: `attendance!G${idx + 2}`, values: [["present"]] },
        { range: `attendance!K${idx + 2}`, values: [["TRUE"]] },
        { range: `attendance!L${idx + 2}`, values: [[overriddenAt]] },
        { range: `attendance!N${idx + 2}`, values: [[overriddenAt]] },
        { range: `attendance!O${idx + 2}`, values: [[currentStatus]] },
        { range: `attendance!P${idx + 2}`, values: [["present"]] },
      ],
    },
  });

  await mirrorRows(accessToken, spreadsheetId, "attendance", [attendanceId]);
}

export async function editAttendanceRecord(
  accessToken: string,
  spreadsheetId: string,
  attendanceId: string,
  newStatus: AttendanceStatus,
  editNote: string
): Promise<{ editedFrom: string; editedAt: string } | null> {
  const sheets = getSheetsClient(accessToken);
  const res = await sheets.spreadsheets.values.get({
    spreadsheetId, range: "attendance!A2:Z",
  });
  const rows = res.data.values ?? [];
  const idx = rows.findIndex((r) => r[0] === attendanceId);
  if (idx === -1) return null;

  const oldStatus = rows[idx][6] ?? "absent";
  const editedAt = new Date().toISOString();

  await sheets.spreadsheets.values.batchUpdate({
    spreadsheetId,
    requestBody: {
      valueInputOption: "RAW",
      data: [
        { range: `attendance!G${idx + 2}`, values: [[newStatus]] },
        { range: `attendance!K${idx + 2}`, values: [["FALSE"]] },
        { range: `attendance!N${idx + 2}`, values: [[editedAt]] },
        { range: `attendance!O${idx + 2}`, values: [[oldStatus]] },
        { range: `attendance!P${idx + 2}`, values: [[newStatus]] },
        { range: `attendance!Q${idx + 2}`, values: [[editNote]] },
      ],
    },
  });

  await mirrorRows(accessToken, spreadsheetId, "attendance", [attendanceId]);

  return { editedFrom: oldStatus, editedAt };
}

export async function markAbsentStudents(
  accessToken: string,
  spreadsheetId: string,
  sessionId: string,
  courseId: string,
  section: string,
  closedAt: string
): Promise<void> {
  const [students, existing] = await Promise.all([
    getStudents(accessToken, spreadsheetId, courseId, section),
    getAttendanceForSession(accessToken, spreadsheetId, sessionId),
  ]);
  const checkedIds = new Set(existing.map((a) => a.student_id));

  const absentStudents = students.filter((s) => !checkedIds.has(s.student_id));
  if (absentStudents.length === 0) return;

  // Generate attendance_id (UUID) once up front so Sheet and D1 share identical primary keys.
  const absentRecords: AttendanceRecord[] = absentStudents.map((s) => ({
    attendance_id: crypto.randomUUID(),
    session_id: sessionId,
    course_id: courseId,
    student_id: s.student_id,
    firstname: s.firstname,
    lastname: s.lastname,
    status: "absent",
    gps_pass: false,
    distance_m: 0,
    checked_at: closedAt,
    overridden: false,
    overridden_at: "",
    device_fingerprint: "",
    edited_at: "",
    edited_from: "",
    edited_to: "",
    edit_note: "",
    is_manual_entry: false,
    flagged: false,
    flagged_at: "",
    action_taken: null,
    action_taken_at: "",
    device_fingerprint_gpu: "",
    ip_address: "",
  }));

  const sheets = getSheetsClient(accessToken);
  // Batch all absent rows into a single append call
  // Reserved before the append, so a later edit of the new row always outranks it.
  const sourceRev = isD1Enabled() ? await nextSourceRev(spreadsheetId) : undefined;
  await sheets.spreadsheets.values.append({
    spreadsheetId,
    range: "attendance!A:Z",
    valueInputOption: "RAW",
    requestBody: {
      values: absentRecords.map((rec) => [
        rec.attendance_id,
        rec.session_id,
        rec.course_id,
        rec.student_id,
        rec.firstname,
        rec.lastname,
        rec.status,
        "FALSE",
        0,
        rec.checked_at,
        "FALSE",
        "",
        "", // device_fingerprint
        "", // edited_at
        "", // edited_from
        "", // edited_to
        "", // edit_note
        "FALSE", // is_manual_entry
        "FALSE", // flagged
        "", // flagged_at
        "", // action_taken
        "", // action_taken_at
        "", // device_fingerprint_gpu
        "", // ip_address
        "", // lat
        "", // lng
      ]),
    },
  });

  await safeD1Mirror(
    "markAbsentStudents",
    { spreadsheetId, records: absentRecords },
    { spreadsheetId, tabName: "attendance", entityKey: sessionId, sourceRev }
  );
}

function rowToAttendance(r: string[]): AttendanceRecord {
  return {
    attendance_id: r[0] ?? "",
    session_id: r[1] ?? "",
    course_id: r[2] ?? "",
    student_id: r[3] ?? "",
    firstname: r[4] ?? "",
    lastname: r[5] ?? "",
    status: (r[6] as AttendanceStatus) ?? "absent",
    gps_pass: r[7] === "TRUE",
    distance_m: parseFloat(r[8] ?? "0"),
    checked_at: r[9] ?? "",
    overridden: r[10] === "TRUE",
    overridden_at: r[11] ?? "",
    device_fingerprint: r[12] ?? "",
    edited_at: r[13] ?? "",
    edited_from: r[14] ?? "",
    edited_to: r[15] ?? "",
    edit_note: r[16] ?? "",
    is_manual_entry: r[17] === "TRUE",
    flagged: r[18] === "TRUE",
    flagged_at: r[19] || undefined,
    action_taken: (r[20] as AttendanceRecord["action_taken"]) || null,
    action_taken_at: r[21] || undefined,
    device_fingerprint_gpu: r[22] || undefined,
    ip_address: r[23] || undefined,
    lat: r[24] ? parseFloat(r[24]) : undefined,
    lng: r[25] ? parseFloat(r[25]) : undefined,
  };
}

// ─── Unified attendance action ────────────────────────────────────────────────

export async function updateAttendanceFields(
  accessToken: string,
  spreadsheetId: string,
  attendanceId: string,
  fields: Partial<{
    status: string;
    overridden: boolean;
    overridden_at: string;
    flagged: boolean;
    flagged_at: string;
    action_taken: string;
    action_taken_at: string;
    edit_note: string;
  }>
): Promise<{ found: boolean; previousStatus: string; previousOverridden: string }> {
  const sheets = getSheetsClient(accessToken);
  const res = await sheets.spreadsheets.values.get({
    spreadsheetId, range: "attendance!A2:Z",
  });
  const rows = (res.data.values ?? []) as string[][];
  const idx = rows.findIndex((r) => r[0] === attendanceId);
  if (idx === -1) return { found: false, previousStatus: "", previousOverridden: "" };

  const row = rows[idx];
  const rowNum = idx + 2;

  const updates: Array<{ range: string; values: string[][] }> = [];
  if (fields.status !== undefined)       updates.push({ range: `attendance!G${rowNum}`, values: [[fields.status]] });
  if (fields.overridden !== undefined)   updates.push({ range: `attendance!K${rowNum}`, values: [[fields.overridden ? "TRUE" : "FALSE"]] });
  if (fields.overridden_at !== undefined) updates.push({ range: `attendance!L${rowNum}`, values: [[fields.overridden_at]] });
  if (fields.flagged !== undefined)      updates.push({ range: `attendance!S${rowNum}`, values: [[fields.flagged ? "TRUE" : "FALSE"]] });
  if (fields.flagged_at !== undefined)   updates.push({ range: `attendance!T${rowNum}`, values: [[fields.flagged_at]] });
  if (fields.action_taken !== undefined) updates.push({ range: `attendance!U${rowNum}`, values: [[fields.action_taken]] });
  if (fields.action_taken_at !== undefined) updates.push({ range: `attendance!V${rowNum}`, values: [[fields.action_taken_at]] });
  if (fields.edit_note !== undefined)    updates.push({ range: `attendance!Q${rowNum}`, values: [[fields.edit_note]] });

  if (updates.length > 0) {
    await sheets.spreadsheets.values.batchUpdate({
      spreadsheetId,
      requestBody: { valueInputOption: "RAW", data: updates },
    });
    await mirrorRows(accessToken, spreadsheetId, "attendance", [attendanceId]);
  }

  return {
    found: true,
    previousStatus: row[6] ?? "",
    previousOverridden: row[10] ?? "FALSE",
  };
}

// ─── Generic helpers ──────────────────────────────────────────────────────────

/** Fetch all rows for a range, filter, rewrite remaining rows. Returns deleted count. */
async function deleteMatchingRows(
  accessToken: string,
  spreadsheetId: string,
  sheetRange: string,   // e.g. "students!A2:F"
  predicate: (row: string[]) => boolean
): Promise<number> {
  const sheets = getSheetsClient(accessToken);
  const res = await sheets.spreadsheets.values.get({ spreadsheetId, range: sheetRange });
  const rows = (res.data.values ?? []) as string[][];
  const kept = rows.filter((r) => !predicate(r));
  const deleted = rows.length - kept.length;
  if (deleted === 0) return 0;

  const [sheetName, a1] = sheetRange.split("!");
  const lastCol = a1.match(/:([A-Z]+)$/)?.[1];
  if (!lastCol) throw new Error(`deleteMatchingRows: range must look like "tab!A2:Z", got ${sheetRange}`);
  await rewriteDataRows(sheets, spreadsheetId, sheetName, lastCol, rows.length, kept);
  return deleted;
}

const colWidth = (col: string) => [...col].reduce((n, ch) => n * 26 + (ch.charCodeAt(0) - 64), 0);

/**
 * Replaces a tab's data rows (row 2 onward, columns A..lastCol) with `rows` in
 * ONE values.update: every row is padded to full width, and the rows left over
 * from the old, longer data (`previousCount`) are blanked in that same call.
 *
 * This used to be values.clear followed by values.update. When the second call
 * failed (timeout, quota, token expiry) the tab was left EMPTY — for the students
 * tab that is every course's roster, for attendance every check-in. A single
 * update either lands whole or not at all, so a failure now leaves the old rows.
 */
async function rewriteDataRows(
  sheets: ReturnType<typeof getSheetsClient>,
  spreadsheetId: string,
  tab: string,
  lastCol: string,
  previousCount: number,
  rows: unknown[][]
): Promise<void> {
  const width = colWidth(lastCol);
  const total = Math.max(previousCount, rows.length);
  if (total === 0) return;
  const values = Array.from({ length: total }, (_, i) => {
    const r = (rows[i] ?? []).slice(0, width).map((v) => (v == null ? "" : v));
    return r.length < width ? [...r, ...Array(width - r.length).fill("")] : r;
  });
  await sheets.spreadsheets.values.update({
    spreadsheetId,
    range: `${tab}!A2:${lastCol}${total + 1}`,
    valueInputOption: "RAW",
    requestBody: { values },
  });
}

// ─── Audit Log ────────────────────────────────────────────────────────────────

import { AuditLog } from "@/types";

async function ensureAuditLogSheet(
  accessToken: string,
  spreadsheetId: string
): Promise<void> {
  const sheets = getSheetsClient(accessToken);
  const meta = await sheets.spreadsheets.get({
    spreadsheetId,
    fields: "sheets.properties.title",
  });
  const exists = (meta.data.sheets ?? []).some(
    (s) => s.properties?.title === "audit_log"
  );
  if (!exists) {
    await sheets.spreadsheets.batchUpdate({
      spreadsheetId,
      requestBody: { requests: [{ addSheet: { properties: { title: "audit_log" } } }] },
    });
    await sheets.spreadsheets.values.update({
      spreadsheetId,
      range: "audit_log!A1:I1",
      valueInputOption: "RAW",
      requestBody: {
        values: [["log_id", "timestamp", "action", "entity_type", "entity_id", "changed_from", "changed_to", "note", "actor"]],
      },
    });
  }
}

export async function appendAuditLog(
  accessToken: string,
  spreadsheetId: string,
  entry: Omit<AuditLog, "log_id" | "timestamp" | "changed_from" | "changed_to"> & {
    actor?: string;
    changed_from?: unknown;
    changed_to?: unknown;
  }
): Promise<void> {
  try {
    await ensureAuditLogSheet(accessToken, spreadsheetId);
    const sheets = getSheetsClient(accessToken);
    // Generate log_id (UUID) and timestamp once up front so Sheet and D1 match 100%.
    const logId = crypto.randomUUID();
    const timestamp = new Date().toISOString();
    const changedFrom =
      typeof entry.changed_from === "string"
        ? entry.changed_from
        : JSON.stringify(entry.changed_from ?? {});
    const changedTo =
      typeof entry.changed_to === "string"
        ? entry.changed_to
        : JSON.stringify(entry.changed_to ?? {});
    const note = entry.note ?? "";
    const actor = entry.actor ?? "";

    await sheets.spreadsheets.values.append({
      spreadsheetId,
      range: "audit_log!A:I",
      valueInputOption: "RAW",
      requestBody: {
        values: [[
          logId,
          timestamp,
          entry.action,
          entry.entity_type,
          entry.entity_id,
          changedFrom,
          changedTo,
          note,
          actor,
        ]],
      },
    });

    await safeD1Mirror(
      "appendAuditLog",
      {
        spreadsheetId,
        entry: {
          log_id: logId,
          timestamp,
          action: entry.action,
          entity_type: entry.entity_type,
          entity_id: entry.entity_id,
          changed_from: changedFrom,
          changed_to: changedTo,
          note,
          actor,
        },
      },
      { spreadsheetId, tabName: "audit_log", entityKey: logId }
    );
  } catch {
    // Audit log failures should not break main operations
  }
}

export async function getAuditLog(
  accessToken: string,
  spreadsheetId: string,
  filters?: { entity_type?: string; action?: string; from?: string; to?: string }
): Promise<AuditLog[]> {
  await ensureAuditLogSheet(accessToken, spreadsheetId);
  const sheets = getSheetsClient(accessToken);
  const res = await sheets.spreadsheets.values.get({
    spreadsheetId,
    range: "audit_log!A2:H",
  });
  let entries: AuditLog[] = (res.data.values ?? []).map((r) => ({
    log_id: r[0] ?? "",
    timestamp: r[1] ?? "",
    action: (r[2] as AuditLog["action"]) ?? "update",
    entity_type: (r[3] as AuditLog["entity_type"]) ?? "student",
    entity_id: r[4] ?? "",
    changed_from: r[5] ?? "",
    changed_to: r[6] ?? "",
    note: r[7] ?? "",
    actor: r[8] ?? "",
  }));

  if (filters?.entity_type) entries = entries.filter((e) => e.entity_type === filters.entity_type);
  if (filters?.action) entries = entries.filter((e) => e.action === filters.action);
  if (filters?.from) entries = entries.filter((e) => e.timestamp >= filters.from!);
  if (filters?.to) entries = entries.filter((e) => e.timestamp <= filters.to!);

  return entries.sort((a, b) => b.timestamp.localeCompare(a.timestamp));
}

/** Full 9-column read of `audit_log!A2:I` (including `actor`) for D1 backfill & parity checks. */
export async function getAuditLogFull(
  accessToken: string,
  spreadsheetId: string
): Promise<AuditLog[]> {
  await ensureAuditLogSheet(accessToken, spreadsheetId);
  const sheets = getSheetsClient(accessToken);
  const res = await sheets.spreadsheets.values.get({
    spreadsheetId,
    range: "audit_log!A2:I",
  });
  return ((res.data.values ?? []) as string[][]).map((r) => ({
    log_id: r[0] ?? "",
    timestamp: r[1] ?? "",
    action: (r[2] as AuditLog["action"]) ?? "update",
    entity_type: (r[3] as AuditLog["entity_type"]) ?? "student",
    entity_id: r[4] ?? "",
    changed_from: r[5] ?? "",
    changed_to: r[6] ?? "",
    note: r[7] ?? "",
    actor: r[8] ?? "",
  }));
}

// ─── Student CRUD ─────────────────────────────────────────────────────────────

export async function addStudent(
  accessToken: string,
  spreadsheetId: string,
  student: Student
): Promise<void> {
  const sheets = getSheetsClient(accessToken);
  await sheets.spreadsheets.values.append({
    spreadsheetId,
    range: "students!A:F",
    valueInputOption: "RAW",
    requestBody: {
      values: [[
        student.student_id, student.firstname, student.lastname,
        student.course_id, student.section, student.order_num,
      ]],
    },
  });

  await safeD1Mirror(
    "addStudent",
    { spreadsheetId, student },
    {
      spreadsheetId,
      tabName: "students",
      entityKey: `${student.student_id}__${student.course_id}__${student.section}`,
    }
  );
}

export async function updateStudentById(
  accessToken: string,
  spreadsheetId: string,
  courseId: string,
  section: string,
  oldStudentId: string,
  updates: Partial<Pick<Student, "student_id" | "firstname" | "lastname">>
): Promise<boolean> {
  const sheets = getSheetsClient(accessToken);
  const res = await sheets.spreadsheets.values.get({ spreadsheetId, range: "students!A2:F" });
  const rows = (res.data.values ?? []) as string[][];
  const idx = rows.findIndex(
    (r) => r[0] === oldStudentId && r[3] === courseId && r[4] === section
  );
  if (idx === -1) return false;

  const row = [...rows[idx]];
  if (updates.student_id) row[0] = updates.student_id;
  if (updates.firstname !== undefined) row[1] = updates.firstname;
  if (updates.lastname !== undefined) row[2] = updates.lastname;

  await sheets.spreadsheets.values.update({
    spreadsheetId,
    range: `students!A${idx + 2}:F${idx + 2}`,
    valueInputOption: "RAW",
    requestBody: { values: [row] },
  });

  await safeD1Mirror(
    "updateStudentById",
    {
      spreadsheetId,
      courseId,
      section,
      oldStudentId,
      student: {
        student_id: row[0],
        firstname: row[1] ?? "",
        lastname: row[2] ?? "",
      },
    },
    {
      spreadsheetId,
      tabName: "students",
      entityKey: `${oldStudentId}__${courseId}__${section}`,
    }
  );
  return true;
}

export async function deleteStudentById(
  accessToken: string,
  spreadsheetId: string,
  courseId: string,
  section: string,
  studentId: string
): Promise<boolean> {
  const sheets = getSheetsClient(accessToken);
  const res = await sheets.spreadsheets.values.get({ spreadsheetId, range: "students!A2:F" });
  const rows = (res.data.values ?? []) as string[][];
  const kept = rows.filter(
    (r) => !(r[0] === studentId && r[3] === courseId && r[4] === section)
  );
  if (kept.length === rows.length) return false;

  // Resequence order_num for this course+section
  let counter = 1;
  const resequencedPairs: Array<{ student_id: string; order_num: number }> = [];
  const resequenced = kept.map((r) => {
    if (r[3] === courseId && r[4] === section) {
      const nextNum = counter++;
      resequencedPairs.push({ student_id: r[0] ?? "", order_num: nextNum });
      return [...r.slice(0, 5), String(nextNum)];
    }
    return r;
  });

  await rewriteDataRows(sheets, spreadsheetId, "students", "F", rows.length, resequenced);

  await safeD1Mirror(
    "deleteStudentById",
    {
      spreadsheetId,
      courseId,
      section,
      studentId,
      resequenced: resequencedPairs,
    },
    {
      spreadsheetId,
      tabName: "students",
      entityKey: `${studentId}__${courseId}__${section}`,
    }
  );
  return true;
}

export async function deleteAttendanceForStudent(
  accessToken: string,
  spreadsheetId: string,
  studentId: string,
  courseId: string
): Promise<number> {
  const deleted = await deleteMatchingRows(
    accessToken, spreadsheetId, "attendance!A2:Z",
    (r) => r[3] === studentId && r[2] === courseId
  );
  if (deleted > 0) {
    await safeD1Mirror(
      "deleteAttendanceForStudent",
      { spreadsheetId, studentId, courseId },
      { spreadsheetId, tabName: "attendance", entityKey: `${studentId}__${courseId}` }
    );
  }
  return deleted;
}

export async function getMaxOrderNum(
  accessToken: string,
  spreadsheetId: string,
  courseId: string,
  section: string
): Promise<number> {
  const students = await getStudents(accessToken, spreadsheetId, courseId, section);
  return students.reduce((max, s) => Math.max(max, s.order_num), 0);
}

// ─── Course CRUD ──────────────────────────────────────────────────────────────

export async function updateCourseById(
  accessToken: string,
  spreadsheetId: string,
  courseId: string,
  section: string,
  updates: Partial<Pick<Course, "title" | "course_id" | "section" | "lecturer" | "semester" | "year">>
): Promise<boolean> {
  const sheets = getSheetsClient(accessToken);
  const res = await sheets.spreadsheets.values.get({ spreadsheetId, range: "courses!A2:F" });
  const rows = (res.data.values ?? []) as string[][];
  const idx = rows.findIndex((r) => r[0] === courseId && r[2] === section);
  if (idx === -1) return false;

  const row = [...rows[idx]];
  if (updates.course_id !== undefined) row[0] = updates.course_id;
  if (updates.title !== undefined) row[1] = updates.title;
  if (updates.section !== undefined) row[2] = updates.section;
  if (updates.semester !== undefined) row[3] = updates.semester;
  if (updates.year !== undefined) row[4] = updates.year;
  if (updates.lecturer !== undefined) row[5] = updates.lecturer;

  await sheets.spreadsheets.values.update({
    spreadsheetId,
    range: `courses!A${idx + 2}:F${idx + 2}`,
    valueInputOption: "RAW",
    requestBody: { values: [row] },
  });

  await safeD1Mirror(
    "updateCourseById",
    {
      spreadsheetId,
      oldCourseId: courseId,
      oldSection: section,
      course: {
        course_id: row[0] ?? "",
        title: row[1] ?? "",
        section: row[2] ?? "",
        semester: row[3] ?? "",
        year: row[4] ?? "",
        lecturer: row[5] ?? "",
      },
    },
    { spreadsheetId, tabName: "courses", entityKey: `${courseId}__${section}` }
  );
  return true;
}

export async function deleteCourseById(
  accessToken: string,
  spreadsheetId: string,
  courseId: string,
  section: string
): Promise<void> {
  // Attendance must be deleted first (references sessions/students); the rest can run in parallel.
  await deleteMatchingRows(accessToken, spreadsheetId, "attendance!A2:Z", (r) => r[2] === courseId);
  const results = await Promise.allSettled([
    // Full width (through Z) — deleteMatchingRows clears and rewrites the range, so
    // a narrower range would leave trailing columns behind on the wrong rows.
    deleteMatchingRows(accessToken, spreadsheetId, "sessions!A2:Z", (r) => r[1] === courseId && r[2] === section),
    deleteMatchingRows(accessToken, spreadsheetId, "students!A2:F", (r) => r[3] === courseId && r[4] === section),
    deleteMatchingRows(accessToken, spreadsheetId, "courses!A2:F", (r) => r[0] === courseId && r[2] === section),
  ]);
  const failed = results.find((r) => r.status === "rejected");

  // Semester config
  let semesterConfig = false;
  if (!failed) {
    try {
      const sheets = getSheetsClient(accessToken);
      const res = await sheets.spreadsheets.values.get({ spreadsheetId, range: "semester_config!A2:R" });
      const rows = (res.data.values ?? []) as string[][];
      const kept = rows.filter((r) => !(r[0] === courseId && r[1] === section));
      if (kept.length < rows.length) {
        await rewriteDataRows(sheets, spreadsheetId, "semester_config", "R", rows.length, kept);
      }
      semesterConfig = true;
    } catch (e) {
      console.error(`[deleteCourseById] semester_config not deleted for ${courseId}/${section}`, e);
    }
  }

  // D1 only mirrors the deletions the Sheet actually confirmed.
  await safeD1Mirror(
    "deleteCourseById",
    {
      spreadsheetId,
      courseId,
      section,
      parts: {
        attendance: true,
        sessions: results[0].status === "fulfilled",
        students: results[1].status === "fulfilled",
        courses: results[2].status === "fulfilled",
        semesterConfig,
      },
    },
    { spreadsheetId, tabName: "courses", entityKey: `${courseId}__${section}` }
  );
  if (failed) throw failed.reason;
}

// ─── Session CRUD ─────────────────────────────────────────────────────────────

export async function updateSessionById(
  accessToken: string,
  spreadsheetId: string,
  sessionId: string,
  updates: Partial<Pick<Session,
    "week_label" | "date" | "period" | "closed_at" | "week_number" | "opened_at" |
    "period_count" | "period_end" | "check_in_mode" | "linked_session_id" | "part_number" |
    "otp" | "radius_m" | "late_after_min" | "otp_expire_min" | "late_enabled" |
    "start_time" | "end_time" | "gps_enabled" | "gps_mode" | "otp_enabled"
  >>
): Promise<boolean> {
  const sheets = getSheetsClient(accessToken);
  const res = await sheets.spreadsheets.values.get({ spreadsheetId, range: "sessions!A2:Z" });
  const rows = (res.data.values ?? []) as string[][];
  const idx = rows.findIndex((r) => r[0] === sessionId);
  if (idx === -1) return false;

  // Pad row to 26 columns so new fields always have indices
  const row = [...rows[idx]];
  while (row.length < 26) row.push("");

  if (updates.period !== undefined) row[3] = updates.period;
  if (updates.date !== undefined) row[4] = updates.date;
  if (updates.otp !== undefined) row[5] = updates.otp;
  if (updates.radius_m !== undefined) row[8] = String(updates.radius_m);
  if (updates.late_after_min !== undefined) row[9] = String(updates.late_after_min);
  if (updates.otp_expire_min !== undefined) row[10] = String(updates.otp_expire_min);
  if (updates.opened_at !== undefined) row[11] = updates.opened_at;
  if (updates.closed_at !== undefined) row[12] = updates.closed_at;
  if (updates.week_number !== undefined) row[13] = String(updates.week_number);
  if (updates.week_label !== undefined) row[14] = updates.week_label;
  if (updates.period_count !== undefined) row[16] = String(updates.period_count);
  if (updates.period_end !== undefined) row[17] = String(updates.period_end ?? "");
  if (updates.check_in_mode !== undefined) row[18] = updates.check_in_mode ?? "";
  if (updates.linked_session_id !== undefined) row[19] = updates.linked_session_id ?? "";
  if (updates.part_number !== undefined) row[20] = String(updates.part_number ?? "");
  if (updates.late_enabled !== undefined) row[21] = updates.late_enabled ? "TRUE" : "FALSE";
  if (updates.start_time !== undefined) row[22] = updates.start_time ?? "";
  if (updates.end_time !== undefined) row[23] = updates.end_time ?? "";
  if (updates.gps_mode !== undefined) row[24] = gpsModeToCell(updates.gps_mode);
  if (updates.gps_enabled !== undefined) row[24] = updates.gps_enabled ? "TRUE" : "FALSE";
  if (updates.otp_enabled !== undefined) row[25] = updates.otp_enabled ? "TRUE" : "FALSE";

  await sheets.spreadsheets.values.update({
    spreadsheetId,
    range: `sessions!A${idx + 2}:Z${idx + 2}`,
    valueInputOption: "RAW",
    requestBody: { values: [row] },
  });

  await mirrorRows(accessToken, spreadsheetId, "sessions", [sessionId]);
  return true;
}

export async function deleteSessionById(
  accessToken: string,
  spreadsheetId: string,
  sessionId: string
): Promise<void> {
  await deleteMatchingRows(accessToken, spreadsheetId, "attendance!A2:Z", (r) => r[1] === sessionId);
  await deleteMatchingRows(accessToken, spreadsheetId, "sessions!A2:Z", (r) => r[0] === sessionId);

  await safeD1Mirror(
    "deleteSessionById",
    { spreadsheetId, sessionId },
    { spreadsheetId, tabName: "sessions", entityKey: sessionId }
  );
}

export async function reopenSession(
  accessToken: string,
  spreadsheetId: string,
  sessionId: string,
  overrides?: { radius_m?: number; late_after_min?: number; otp_expire_min?: number; late_enabled?: boolean }
): Promise<{ otp: string; opened_at: string } | null> {
  const otp = generateOTP();
  const opened_at = new Date().toISOString();
  const ok = await updateSessionById(accessToken, spreadsheetId, sessionId, {
    closed_at: "", opened_at, otp, ...overrides,
  });
  if (ok) await deleteAutoAbsentForSession(accessToken, spreadsheetId, sessionId);
  return ok ? { otp, opened_at } : null;
}

// Retroactive fix for sessions that turned out to be taught online: turns off
// the geofence on each session and un-fails any gps_fail record from it, using
// the exact same fields the single-record "approve" action sets (see
// app/api/sheets/attendance/[attendanceId]/route.ts) so the two paths stay
// indistinguishable in the audit trail. Batched into one read+write per sheet
// regardless of how many sessions are selected.
export async function bulkDisableGpsForSessions(
  accessToken: string,
  spreadsheetId: string,
  sessionIds: string[]
): Promise<{ sessionsUpdated: number; recordsCleared: number; perSession: Record<string, number> }> {
  const sheets = getSheetsClient(accessToken);
  const idSet = new Set(sessionIds);

  // 1. Sessions: flip gps_enabled off for matching rows
  const sessRes = await sheets.spreadsheets.values.get({ spreadsheetId, range: "sessions!A2:Z" });
  const sessRows = (sessRes.data.values ?? []) as string[][];
  let sessionsUpdated = 0;
  const clearedIds: string[] = [];
  for (const row of sessRows) {
    if (idSet.has(row[0])) {
      while (row.length < 25) row.push("");
      row[24] = "FALSE";
      sessionsUpdated++;
    }
  }
  if (sessionsUpdated > 0) {
    await sheets.spreadsheets.values.update({
      spreadsheetId, range: "sessions!A2:Z",
      valueInputOption: "RAW", requestBody: { values: sessRows },
    });
  }

  // 2. Attendance: clear gps_fail → present for matching sessions
  const attRes = await sheets.spreadsheets.values.get({ spreadsheetId, range: "attendance!A2:Z" });
  const attRows = (attRes.data.values ?? []) as string[][];
  const now = new Date().toISOString();
  const perSession: Record<string, number> = {};
  for (const row of attRows) {
    if (idSet.has(row[1]) && row[6] === "gps_fail") {
      while (row.length < 22) row.push("");
      row[6] = "present";                          // status
      row[10] = "TRUE";                             // overridden
      row[11] = now;                                // overridden_at
      row[16] = "ปิด GPS check — สอนออนไลน์";        // edit_note
      row[20] = "approve";                           // action_taken
      row[21] = now;                                 // action_taken_at
      perSession[row[1]] = (perSession[row[1]] ?? 0) + 1;
      clearedIds.push(row[0]);
    }
  }
  const recordsCleared = Object.values(perSession).reduce((a, b) => a + b, 0);
  if (recordsCleared > 0) {
    await sheets.spreadsheets.values.update({
      spreadsheetId, range: "attendance!A2:Z",
      valueInputOption: "RAW", requestBody: { values: attRows },
    });
  }

  if (sessionsUpdated > 0) {
    const touched = sessRows.filter((r) => idSet.has(r[0])).map((r) => r[0]);
    await mirrorRows(accessToken, spreadsheetId, "sessions", touched);
  }
  await mirrorRows(accessToken, spreadsheetId, "attendance", clearedIds);

  return { sessionsUpdated, recordsCleared, perSession };
}

// ─── Attendance CRUD ──────────────────────────────────────────────────────────

export async function deleteAttendanceById(
  accessToken: string,
  spreadsheetId: string,
  attendanceId: string
): Promise<boolean> {
  const deleted = await deleteMatchingRows(
    accessToken, spreadsheetId, "attendance!A2:Z",
    (r) => r[0] === attendanceId
  );
  if (deleted > 0) {
    await safeD1Mirror(
      "deleteAttendanceById",
      { spreadsheetId, attendanceId },
      { spreadsheetId, tabName: "attendance", entityKey: attendanceId }
    );
  }
  return deleted > 0;
}

// Removes the "absent" rows auto-written by markAbsentStudents when a session closes,
// so students can check in normally after the session is reopened. Manually-entered or
// overridden absences (a teacher's explicit action) are left untouched.
export async function deleteAutoAbsentForSession(
  accessToken: string,
  spreadsheetId: string,
  sessionId: string
): Promise<number> {
  const deleted = await deleteMatchingRows(
    accessToken, spreadsheetId, "attendance!A2:Z",
    (r) => r[1] === sessionId && r[6] === "absent" && r[17] !== "TRUE" && r[10] !== "TRUE"
  );
  if (deleted > 0) {
    await safeD1Mirror(
      "deleteAutoAbsentForSession",
      { spreadsheetId, sessionId },
      { spreadsheetId, tabName: "attendance", entityKey: sessionId }
    );
  }
  return deleted;
}

// ─── Course stats ─────────────────────────────────────────────────────────────

export interface CourseStats {
  student_count: number;
  session_count: number;
  last_session_date: string;
  avg_attendance_pct: number;
  open_session_id?: string;
}

export async function getCourseStats(
  accessToken: string,
  spreadsheetId: string
): Promise<Record<string, CourseStats>> {
  const sheets = getSheetsClient(accessToken);
  const [stuRes, sessRes, attRes] = await Promise.all([
    sheets.spreadsheets.values.get({ spreadsheetId, range: "students!A2:F" }),
    sheets.spreadsheets.values.get({ spreadsheetId, range: "sessions!A2:U" }),
    sheets.spreadsheets.values.get({ spreadsheetId, range: "attendance!A2:Z" }),
  ]);

  const stats: Record<string, CourseStats> = {};

  const key = (courseId: string, section: string) => `${courseId}__${section}`;

  for (const r of stuRes.data.values ?? []) {
    const k = key(r[3] ?? "", r[4] ?? "");
    if (!stats[k]) stats[k] = { student_count: 0, session_count: 0, last_session_date: "", avg_attendance_pct: 0 };
    stats[k].student_count++;
  }

  for (const r of sessRes.data.values ?? []) {
    const k = key(r[1] ?? "", r[2] ?? "");
    if (!stats[k]) stats[k] = { student_count: 0, session_count: 0, last_session_date: "", avg_attendance_pct: 0 };
    if (r[12]) { // closed_at — session is closed
      stats[k].session_count++;
      if (!stats[k].last_session_date || r[4] > stats[k].last_session_date) {
        stats[k].last_session_date = r[4];
      }
    } else if (r[11] && r[15] !== "true") { // opened_at set, closed_at empty, not past session
      stats[k].open_session_id = r[0]; // session_id
    }
  }

  // Map sessionId → courseKey (course_id + section) for accurate per-section aggregation
  const sessionKeyMap = new Map<string, string>();
  for (const r of sessRes.data.values ?? []) {
    if (r[12]) sessionKeyMap.set(r[0], key(r[1] ?? "", r[2] ?? ""));
  }

  // Per-section attendance % aggregation
  const attCounts: Record<string, { attended: number; total: number }> = {};
  for (const r of attRes.data.values ?? []) {
    const sessionKey = sessionKeyMap.get(r[1]);
    if (!sessionKey) continue; // session not closed or not found
    if (!attCounts[sessionKey]) attCounts[sessionKey] = { attended: 0, total: 0 };
    attCounts[sessionKey].total++;
    if (r[6] === "present" || r[6] === "late") attCounts[sessionKey].attended++;
  }

  // Attach avg % to stats (course+section level)
  for (const k of Object.keys(stats)) {
    const ac = attCounts[k];
    if (ac && ac.total > 0) {
      stats[k].avg_attendance_pct = Math.round((ac.attended / ac.total) * 100);
    }
  }

  return stats;
}
