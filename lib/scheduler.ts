// Background scheduler: auto-opens sessions at each course's scheduled class time and
// auto-closes them at OTP expiry, for courses with SemesterConfig.auto_open_enabled.
//
// Because Google Sheets is only reachable via each admin's own OAuth token, this cannot
// discover courses globally — it iterates admins known to lib/token-registry.ts (whoever
// has ever logged in), refreshes each one's access token from their stored refresh_token,
// then reads their spreadsheet exactly like any other request-scoped route would.

import {
  initializeSpreadsheet,
  getCourses,
  getAllSessions,
  getSemesterConfig,
  getAcademicBlackouts,
  closeSessionInSheet,
  markAbsentStudents,
} from "@/lib/sheets";
import { openSessionForCourse } from "@/lib/session-open";
import { GoogleTokenRefreshError, refreshGoogleAccessToken } from "@/lib/google-token";
import {
  listKnownAdminEmails,
  getAdminTokenHealth,
  getAdminRefreshToken,
  saveAdminRefreshToken,
  markAdminTokenInvalid,
  markAdminTokenOk,
} from "@/lib/token-registry";
import { getBangkokNow, toMinutes } from "@/lib/schedule-time";
import { getRedis } from "@/lib/redis";
import { getWeekLabel } from "@/lib/week-utils";
import { getPeriodLabel, addMinutes } from "@/lib/period-utils";
import { notifyAdminOnOpen } from "@/lib/notify";
import { recordTick } from "@/lib/scheduler-health";
import { registerSession } from "@/lib/session-store";
import { combinedCheckinPath } from "@/lib/checkin-rules";
import { Course, Session, SemesterConfig, AcademicBlackout, TeachingDay } from "@/types";
import { isThaiPublicHoliday as isPublicHoliday } from "@/lib/thai-holidays";
import { safeD1Mirror } from "@/lib/d1-mirror";
import { ensureTeacherBackfillOnce } from "@/lib/d1-backfill";
import { isD1Enabled } from "@/lib/d1-client";

// Blackout ranges are admin-wide (academic_calendar sheet, not per-course), so
// this is a plain string-range check against ISO "YYYY-MM-DD" dates — safe to
// compare lexicographically since the format is fixed-width and zero-padded.
function isBlackoutDate(dateStr: string, blackouts: AcademicBlackout[]): boolean {
  return blackouts.some((b) => dateStr >= b.start_date && dateStr <= b.end_date);
}

const TICK_INTERVAL_MS = 60_000;
const OPEN_WINDOW_TOLERANCE_MIN = 2; // a tick can be up to 2 min "late" and still catch the open
const INVALID_RETRY_MIN = 30;        // how often a token marked invalid is tried again

// Held (not released) until just under the tick interval, so duplicate triggers within
// the same minute — two cron hits, or cron + a second instance — collapse into one run.
const TICK_LOCK_KEY = "attendance:tick-lock";
const TICK_LOCK_TTL_S = 55;

declare global {
  var __attendanceSchedulerStarted: boolean | undefined;
}

let ticking = false;

/**
 * One guarded tick — shared by the in-process interval (persistent hosts) and
 * GET /api/cron/tick (serverless, driven by an external cron).
 */
export async function runSchedulerTick(): Promise<{ ran: boolean; skipped?: string }> {
  if (ticking) {
    console.warn("[scheduler] previous tick still running, skipping this tick");
    return { ran: false, skipped: "previous tick still running" };
  }

  const redis = getRedis();
  if (redis) {
    const acquired = await redis.set(TICK_LOCK_KEY, Date.now(), { nx: true, ex: TICK_LOCK_TTL_S });
    if (!acquired) return { ran: false, skipped: "another instance ticked within the last minute" };
  }

  ticking = true;
  try {
    await runTick();
    try {
      await recordTick();
    } catch (e) {
      console.error("[scheduler] failed to record tick timestamp", e);
    }
    return { ran: true };
  } finally {
    ticking = false;
  }
}

export function startScheduler(): void {
  // globalThis (not a module-local var) survives Next.js dev-mode module reloads,
  // so a hot-reload can't register a second overlapping interval.
  if (globalThis.__attendanceSchedulerStarted) return;
  globalThis.__attendanceSchedulerStarted = true;

  setInterval(() => {
    runSchedulerTick().catch((e) => console.error("[scheduler] tick failed", e));
  }, TICK_INTERVAL_MS);

  console.log("[scheduler] started, interval =", TICK_INTERVAL_MS, "ms");
}

// Logged on state change only (empty ↔ non-empty), not every 60s tick.
let lastRegistryWasEmpty: boolean | null = null;

async function runTick(): Promise<void> {
  const emails = await listKnownAdminEmails();

  const isEmpty = emails.length === 0;
  if (isEmpty !== lastRegistryWasEmpty) {
    if (isEmpty) {
      console.warn(
        "[scheduler] token registry is empty — auto-open is idle. An admin must sign in (fresh login) once to register."
      );
    } else {
      console.log(`[scheduler] token registry has ${emails.length} admin(s) — auto-open active`);
    }
    lastRegistryWasEmpty = isEmpty;
  }

  const d1Targets: D1Target[] = [];
  for (const email of emails) {
    try {
      await processAdmin(email, d1Targets);
    } catch (e) {
      console.error(`[scheduler] admin ${email} failed`, e);
      // one admin's failure must not block the rest
    }
  }

  // D1 bookkeeping runs only after every admin's classes are opened/closed.
  await syncD1Teachers(d1Targets);
}

interface D1Target {
  email: string;
  accessToken: string;
  spreadsheetId: string;
}

const D1_SYNC_BUDGET_MS = 10_000;
const D1_AUTO_BACKFILL_BUDGET_MS = 22_000;

// Best-effort teacher registry sync + opt-in one-time backfill (0 clicks for
// teachers). No-ops when D1_DUAL_WRITE_ENABLED !== "true"; never throws.
async function syncD1Teachers(targets: D1Target[]): Promise<void> {
  if (!isD1Enabled()) return;
  const budgetMs =
    process.env.D1_AUTO_BACKFILL_ENABLED === "true"
      ? D1_AUTO_BACKFILL_BUDGET_MS
      : D1_SYNC_BUDGET_MS;
  const deadline = Date.now() + budgetMs;

  // Register every teacher first (<1s total) so a large backfill never starves others.
  for (const { email, spreadsheetId } of targets) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        safeD1Mirror(
          "upsertTeacher",
          { spreadsheetId, teacherEmail: email },
          { spreadsheetId, tabName: "teachers", entityKey: spreadsheetId }
        ),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, remaining);
        }),
      ]);
    } catch (e) {
      console.error(`[scheduler] d1 teacher sync failed for ${maskEmail(email)}`, e);
    } finally {
      clearTimeout(timer);
    }
  }

  if (process.env.D1_AUTO_BACKFILL_ENABLED !== "true") return;

  for (const { email, accessToken, spreadsheetId } of targets) {
    const remaining = deadline - Date.now();
    if (remaining <= 1000) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        ensureTeacherBackfillOnce(accessToken, spreadsheetId, email, {
          budgetMs: Math.max(1000, remaining - 500),
        }),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, remaining);
        }),
      ]);
    } catch (e) {
      console.error(`[scheduler] d1 teacher backfill failed for ${maskEmail(email)}`, e);
    } finally {
      clearTimeout(timer);
    }
  }
}

// Logs name an admin without spelling out their address.
const maskEmail = (email: string) => email.replace(/^(.).*?(@.*)$/, "$1***$2");

async function processAdmin(email: string, d1Targets: D1Target[]): Promise<void> {
  const who = maskEmail(email);
  const health = await getAdminTokenHealth(email);
  if (health.status === "invalid") {
    // Don't hammer a dead token every minute, but don't give up on it forever
    // either: until 2026-12-03 any one failed refresh (even a network blip) was
    // final, which silently disabled auto-open for every admin at once. Retry
    // every INVALID_RETRY_MIN; a token that works again is marked ok below.
    const since = health.lastErrorAt ? Date.now() - new Date(health.lastErrorAt).getTime() : Infinity;
    if (since < INVALID_RETRY_MIN * 60_000) {
      console.warn(`[scheduler] skip admin ${who} — token marked invalid (${health.lastError ?? "?"}), retry in ${Math.ceil((INVALID_RETRY_MIN * 60_000 - since) / 60_000)}m`);
      return;
    }
    console.log(`[scheduler] admin ${who} — retrying token marked invalid (${health.lastError ?? "?"})`);
  }

  const storedRefreshToken = await getAdminRefreshToken(email);
  if (!storedRefreshToken) {
    console.warn(`[scheduler] skip admin ${who} — no stored refresh token`);
    return;
  }

  let accessToken: string;
  try {
    const refreshed = await refreshGoogleAccessToken(storedRefreshToken);
    accessToken = refreshed.access_token;
    if (refreshed.refresh_token !== storedRefreshToken) {
      await saveAdminRefreshToken(email, refreshed.refresh_token);
    } else {
      await markAdminTokenOk(email);
    }
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (e instanceof GoogleTokenRefreshError && e.permanent) {
      // Google says the token is revoked/expired — only a fresh sign-in fixes it.
      console.warn(`[scheduler] skip admin ${who} — token refresh rejected: ${msg}`);
      await markAdminTokenInvalid(email, msg);
    } else {
      // Transient (network, timeout, Google 5xx) or server config — not this
      // token's fault. Leave its status alone and try again next tick.
      console.error(`[scheduler] admin ${who} — token refresh failed, will retry next tick: ${msg}`);
    }
    return; // this admin's courses are skipped this tick; banner covers the UX
  }

  const spreadsheetId = await initializeSpreadsheet(accessToken);
  d1Targets.push({ email, accessToken, spreadsheetId });
  const [courses, allSessions, blackouts] = await Promise.all([
    getCourses(accessToken, spreadsheetId),
    getAllSessions(accessToken, spreadsheetId),
    getAcademicBlackouts(accessToken, spreadsheetId),
  ]);

  // One SemesterConfig lookup per course per tick (shared between the open-check and
  // close-check passes below), not one per pass.
  const configCache = new Map<string, SemesterConfig | null>();
  const loadConfig = async (course: Course): Promise<SemesterConfig | null> => {
    const key = `${course.course_id}__${course.section}`;
    if (!configCache.has(key)) {
      configCache.set(
        key,
        await getSemesterConfig(accessToken, spreadsheetId, course.course_id, course.section)
      );
    }
    return configCache.get(key) ?? null;
  };

  const { dayOfWeek, hhmm, dateStr } = getBangkokNow();

  // One trace line per admin per tick, only while one of their auto-open classes
  // is inside its open window — enough to tell "never reached / skipped / opened"
  // apart in the logs without logging every idle minute.
  const trace: string[] = [];
  for (const course of courses) {
    const cfg = await loadConfig(course);
    if (!cfg?.auto_open_enabled) continue;
    const lead = cfg.auto_open_lead_min ?? 0;
    for (const td of cfg.teaching_schedule) {
      if (td.day !== dayOfWeek || !td.start_time) continue;
      const late = toMinutes(hhmm) - (toMinutes(td.start_time) - lead);
      if (late >= 0 && late < cfg.default_otp_min + lead) {
        trace.push(`${course.course_id}/${course.section}@${td.start_time}+${late}m`);
      }
    }
  }
  if (trace.length > 0) {
    const flags = [isPublicHoliday(dateStr) && "public-holiday", isBlackoutDate(dateStr, blackouts) && "blackout"]
      .filter(Boolean).join(",");
    console.log(`[scheduler] admin ${who} ${dateStr} ${hhmm} in window: ${trace.join(" ")}${flags ? ` (skipped: ${flags})` : ""}`);
  }

  const tick: OpenTickState = { otpByStart: new Map(), opened: [] };
  for (const course of courses) {
    try {
      const config = await loadConfig(course);
      if (!config?.auto_open_enabled) continue;
      await processCourseOpen(accessToken, spreadsheetId, course, config, allSessions, dayOfWeek, hhmm, dateStr, blackouts, tick);
    } catch (e) {
      console.error(`[scheduler] course ${course.course_id}/${course.section} open-check failed`, e);
    }
  }
  await notifyOpenedGroups(email, tick.opened);

  // Unlike the open pass above, auto-close runs for every course regardless of
  // auto_open_enabled — a manually-opened session's own client-side auto-close
  // (SessionClient.tsx) only fires while that admin's browser tab stays open, so
  // this tick is the only thing that reliably closes/marks-absent a session left
  // open in a background tab or after the tab was closed.
  for (const course of courses) {
    try {
      await processCourseAutoClose(accessToken, spreadsheetId, course, allSessions);
    } catch (e) {
      console.error(`[scheduler] course ${course.course_id}/${course.section} close-check failed`, e);
    }
  }
}

// Per-admin state for one tick's open pass.
interface OpenedClass {
  course: Course;
  td: TeachingDay;
  leadMin: number;
  session: Session;
  spreadsheetId: string;
}
interface OpenTickState {
  // `${date}|${start_time}` → the OTP already in use for classes starting then.
  otpByStart: Map<string, string>;
  opened: OpenedClass[];
}

/**
 * One teacher can't teach two rooms at once, so classes of the same admin that
 * start at the same time are one combined class (e.g. two sections + another
 * course in one room). They share a single OTP — otherwise the teacher had to
 * write three codes on the board (2026-12-03). Reuses the code of a session
 * already open for that start time (opened earlier this tick, or on a previous
 * tick / manually), else lets openSessionForCourse generate a new one.
 */
function sharedOtpFor(
  tick: OpenTickState,
  allSessions: Session[],
  dateStr: string,
  startTime: string
): string | undefined {
  const key = `${dateStr}|${startTime}`;
  return tick.otpByStart.get(key) ?? allSessions.find((s) =>
    s.date === dateStr && s.start_time === startTime &&
    !!s.opened_at && !s.closed_at && s.otp_enabled !== false && /^\d{6}$/.test(s.otp)
  )?.otp;
}

/** One message per group of classes opened together (same start time + same OTP
 *  rule), listing every course, instead of one near-identical message per course. */
async function notifyOpenedGroups(email: string, opened: OpenedClass[]): Promise<void> {
  const groups = new Map<string, OpenedClass[]>();
  for (const o of opened) {
    const key = `${o.session.date}|${o.td.start_time}|${o.session.otp_enabled === false ? "no-otp" : o.session.otp}`;
    groups.set(key, [...(groups.get(key) ?? []), o]);
  }
  for (const group of groups.values()) {
    const first = group[0];
    try {
      const periodLabel = getPeriodLabel(parseInt(first.td.period, 10), first.td.period_end, first.td.start_time, first.td.end_time);
      const otpOff = first.session.otp_enabled === false;
      const baseUrl = process.env.NEXTAUTH_URL;
      // No-OTP classes get the stable course link (the one students already have
      // pinned); OTP classes keep the generic manual-entry page.
      const checkUrl = baseUrl
        ? otpOff
          ? `${baseUrl}${combinedCheckinPath(first.spreadsheetId, group.map((g) => ({ course_id: g.course.course_id, section: g.course.section })))}`
          : `${baseUrl}/check`
        : undefined;
      // Absolute clock time, not "expires in N minutes" — the message can arrive
      // up to `leadMin` minutes before class starts, so a relative countdown read
      // at message-open time would understate how long check-in actually stays open.
      const closesAtMs = new Date(first.session.opened_at).getTime() + first.session.otp_expire_min * 60_000;
      const closesClock = new Date(closesAtMs).toLocaleTimeString("th-TH", {
        timeZone: "Asia/Bangkok", hour: "2-digit", minute: "2-digit",
      });
      const courseLines = group.map((g) => `${g.course.title} (${g.course.course_id}) Sec.${g.course.section}`);
      const message = [
        group.length > 1
          ? `เปิดคาบเรียนอัตโนมัติแล้ว (${group.length} วิชา):\n${courseLines.map((l) => `• ${l}`).join("\n")}`
          : `เปิดคาบเรียนอัตโนมัติแล้ว: ${courseLines[0]}`,
        `${periodLabel} · ${first.session.date}${first.leadMin > 0 ? ` (เปิดล่วงหน้า ${first.leadMin} นาที)` : ""}`,
        otpOff
          ? `ไม่ใช้ OTP — นักศึกษาเช็คชื่อด้วยชื่อ-นามสกุล + รหัสนักศึกษา ได้ถึง ${closesClock} น.`
          : `OTP: ${first.session.otp} (ใช้ได้ถึง ${closesClock} น.)${group.length > 1 ? " — ใช้รหัสเดียวกันทุกวิชาในคาบนี้" : ""}`,
        checkUrl ? `ลิงก์เช็คชื่อ: ${checkUrl}` : undefined,
      ].filter(Boolean).join("\n");
      const subject = group.length > 1
        ? `เปิดคาบ ${group.length} วิชา (${first.td.start_time}) อัตโนมัติแล้ว`
        : `เปิดคาบ ${first.course.title} อัตโนมัติแล้ว`;
      await notifyAdminOnOpen(email, subject, message);
    } catch (e) {
      console.error(`[scheduler] failed to notify admin for ${group.length} opened session(s) at ${first.td.start_time}`, e);
    }
  }
}

async function processCourseOpen(
  accessToken: string,
  spreadsheetId: string,
  course: Course,
  config: SemesterConfig,
  allSessions: Session[],
  dayOfWeek: number,
  hhmm: string,
  dateStr: string,
  blackouts: AcademicBlackout[],
  tick: OpenTickState
): Promise<void> {
  if (isPublicHoliday(dateStr)) return; // don't auto-open classes on a Thai public holiday
  if (isBlackoutDate(dateStr, blackouts)) return; // admin-defined no-class range (e.g. exam week)

  const todaysSchedule = config.teaching_schedule.filter((td) => td.day === dayOfWeek);

  // A course can ask to open (and be notified) a few minutes before its scheduled
  // class time instead of exactly at it, so the teacher has the OTP in hand before
  // students arrive rather than scrambling for it right as class starts.
  const leadMin = config.auto_open_lead_min ?? 0;

  for (const td of todaysSchedule) {
    if (!td.start_time) continue; // can't schedule without a start time
    const effectiveStartTime = leadMin > 0 ? addMinutes(td.start_time, -leadMin) : td.start_time;

    // Catch-up window: open at the scheduled time, or on any later tick while
    // check-in would still be open. It used to be only OPEN_WINDOW_TOLERANCE_MIN
    // (2 min) wide, so one missed or slow cron tick in those minutes meant the
    // class never opened that day (reported 2026-12-03). minutesLate also shrinks
    // the late/close allowances below, so a late open still closes on schedule.
    const minutesLate = toMinutes(hhmm) - toMinutes(effectiveStartTime);
    const checkinSpanMin = config.default_otp_min + leadMin;
    if (minutesLate < 0 || minutesLate >= checkinSpanMin) continue;

    // Opened once for this occurrence already (and since deleted, e.g. a cancelled
    // class)? Don't bring it back on the next tick of the wider window.
    const redis = getRedis();
    const openedKey = `attendance:autoopened:${spreadsheetId}:${course.course_id}:${course.section}:${dateStr}:${td.period}`;
    if (redis && (await redis.get(openedKey))) continue;

    // Idempotency — but scoped to this occurrence, not the whole day, so teachers can
    // re-run a class (or a test) later the same day. Skip only when a same-period session
    //   (a) is still open right now (e.g. manually opened just before the scheduled time
    //       — don't stack a duplicate on top of a running class), or
    //   (b) was opened at/after this occurrence's effective start minus tolerance
    //       (covers both ticks that land inside the same open window).
    // Bangkok is UTC+7 year-round, so the fixed offset is safe.
    const windowStartMs =
      new Date(`${dateStr}T${effectiveStartTime}:00+07:00`).getTime() -
      OPEN_WINDOW_TOLERANCE_MIN * 60_000;
    const blocked = allSessions.some((s) =>
      s.course_id === course.course_id &&
      s.section === course.section &&
      s.date === dateStr &&
      s.period === td.period &&
      !!s.opened_at &&
      (!s.closed_at || new Date(s.opened_at).getTime() >= windowStartMs)
    );
    if (blocked) {
      console.log(
        `[scheduler] skip ${course.course_id}/${course.section} ${dateStr} period ${td.period} — a same-period session is still open or was already opened for this scheduled time`
      );
      continue;
    }

    // A GPS-off course never measures distance, so it doesn't need a classroom pin.
    const gpsOff = config.gps_mode === "off";
    if (!gpsOff && (config.default_lat == null || config.default_lng == null)) {
      console.warn(
        `[scheduler] ${course.course_id}/${course.section} has auto_open_enabled but no default_lat/lng — skipping`
      );
      continue;
    }

    const weekInfo = getWeekLabel(
      new Date(dateStr),
      new Date(config.semester_start),
      config.teaching_schedule.map((d) => d.day)
    );

    // late_after_min / otp_expire_min are both measured from opened_at (see
    // checkin route + processCourseAutoClose below). Opening `leadMin` minutes
    // early would otherwise silently eat into both windows — a student walking
    // in exactly at the official start time would already have burned `leadMin`
    // minutes of their "on time" allowance, and OTP would expire that much
    // sooner than the admin configured. Padding both by leadMin keeps them
    // anchored to the real class start regardless of how early the session opened;
    // subtracting minutesLate does the same for a catch-up open after a missed tick.
    const otpEnabled = config.otp_enabled !== false;
    const result = await openSessionForCourse(accessToken, spreadsheetId, {
      otp: otpEnabled ? sharedOtpFor(tick, allSessions, dateStr, td.start_time) : undefined,
      course_id: course.course_id,
      section: course.section,
      period: td.period,
      lat: config.default_lat ?? 0,
      lng: config.default_lng ?? 0,
      radius_m: config.default_gps_radius,
      late_after_min: Math.max(0, config.default_late_min + leadMin - minutesLate),
      otp_expire_min: checkinSpanMin - minutesLate,
      late_enabled: config.late_enabled !== false,
      gps_mode: config.gps_mode ?? "enforce",
      otp_enabled: config.otp_enabled !== false,
      week_number: weekInfo.weekNumber,
      week_label: weekInfo.label,
      date: dateStr,
      period_count: td.period_count ?? 1,
      check_in_mode: td.check_in_mode,
      start_time: td.start_time,
      end_time: td.end_time,
    });

    // The session is already open — a failed marker write must not stop the OTP
    // being shared with its group and the LINE notification below (worst case: a
    // session deleted mid-window could be re-opened once).
    if (redis) {
      try {
        await redis.set(openedKey, result.session.session_id, { ex: 36 * 3600 });
      } catch (e) {
        console.error(`[scheduler] failed to write opened-marker for ${course.course_id}/${course.section} — continuing`, e);
      }
    }
    console.log(
      `[scheduler] auto-opened ${course.course_id}/${course.section} period ${td.period} on ${dateStr} (lead=${leadMin}min` +
      (minutesLate > 0 ? `, caught up ${minutesLate}min late` : "") +
      (otpEnabled ? `, otp shared with ${td.start_time} group` : "") + ")"
    );

    if (otpEnabled) tick.otpByStart.set(`${dateStr}|${td.start_time}`, result.session.otp);
    // Notified per group after the whole open pass — see notifyOpenedGroups.
    tick.opened.push({ course, td, leadMin, session: result.session, spreadsheetId });
  }
}

// Runs for every course (see call site) so a session opened manually and left in
// a background/closed browser tab still gets closed + absentees marked, instead
// of depending on SessionClient.tsx's client-side interval, which only runs while
// that admin's tab stays open. As a side effect, this also keeps session-store's
// sessionId/OTP → access-token mapping alive for any still-open session (its TTL
// is otherwise a fixed 4h from last registration — too short for a double-period
// class if the admin isn't actively polling the session page).
async function processCourseAutoClose(
  accessToken: string,
  spreadsheetId: string,
  course: Course,
  allSessions: Session[]
): Promise<void> {
  const now = Date.now();
  const sessionsForCourse = allSessions.filter(
    (s) => s.course_id === course.course_id && s.section === course.section
  );

  for (const s of sessionsForCourse) {
    if (!s.opened_at || s.closed_at) continue; // not open, or already closed

    const openedAtMs = new Date(s.opened_at).getTime();
    const expiresAtMs = openedAtMs + s.otp_expire_min * 60_000;
    if (now >= expiresAtMs) {
      const closedAt = new Date().toISOString();
      try {
        await closeSessionInSheet(accessToken, spreadsheetId, s.session_id, closedAt);
        await markAbsentStudents(accessToken, spreadsheetId, s.session_id, s.course_id, s.section, closedAt);
        console.log(`[scheduler] auto-closed session ${s.session_id} (${s.course_id}/${s.section})`);
      } catch (e) {
        console.error(`[scheduler] failed to auto-close session ${s.session_id}`, e);
      }
      continue;
    }

    try {
      await registerSession(s.session_id, spreadsheetId, accessToken, s.otp);
    } catch (e) {
      console.error(`[scheduler] failed to refresh session-store TTL for ${s.session_id}`, e);
    }
  }
}
