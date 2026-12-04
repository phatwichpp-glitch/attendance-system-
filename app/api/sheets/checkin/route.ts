import { NextRequest, NextResponse } from "next/server";
import {
  getSessionById,
  getAllSessions,
  getStudents,
  getStudentEnrollments,
  getAttendanceForSession,
  getAllAttendance,
  addAttendance,
  appendAuditLog,
} from "@/lib/sheets";
import { lookupSession, lookupAllByOTP, lookupByCourse } from "@/lib/session-store";
import { parseDeviceId, isDeviceBlocked, claimDevice, releaseDevice, type OwnerStillCheckedIn } from "@/lib/device-lock";
import { calculateDistance } from "@/lib/haversine";
import { isSheetsQuotaError, QUOTA_RETRY_AFTER_S } from "@/lib/sheets-quota";
import {
  CourseIndexEntry,
  CourseRef,
  MAX_LINK_COURSES,
  namesMatch,
  resolveGpsMode,
  strictestGpsMode,
} from "@/lib/checkin-rules";
import { AttendanceRecord, Session } from "@/types";

/** Course+section pairs a course link carries: `courses: [...]` (combined link),
 *  or the single `course_id` + `section` form. */
function parseCoursePairs(body: Record<string, unknown>): CourseRef[] {
  const raw: unknown[] = Array.isArray(body.courses)
    ? body.courses
    : typeof body.course_id === "string"
    ? [{ course_id: body.course_id, section: body.section }]
    : [];
  const pairs: CourseRef[] = [];
  for (const p of raw) {
    if (!p || typeof p !== "object") continue;
    const { course_id, section } = p as Record<string, unknown>;
    if (typeof course_id !== "string" || !course_id) continue;
    pairs.push({ course_id, section: typeof section === "string" ? section : "" });
    if (pairs.length >= MAX_LINK_COURSES) break;
  }
  return pairs;
}

/** Pre-check answer for a course link, built from the course index alone (no
 *  Sheets read) — merges several open sessions for a combined link. */
function publicInfoFromIndex(entries: CourseIndexEntry[]) {
  return {
    course_id: [...new Set(entries.map((e) => e.course_id))].join(" · "),
    section: entries.length === 1 ? entries[0].section : "",
    period: entries[0].period,
    // Courses sharing a combined link are expected to share rules; if they don't,
    // the first one decides which fields the form shows and the server still
    // enforces each session's own rules at submit.
    otp_enabled: entries[0].otp_enabled,
    gps_mode: strictestGpsMode(entries.map((e) => e.gps_mode)),
    closes_at: entries.map((e) => e.closes_at).sort().at(-1),
  };
}

// What an unauthenticated caller may learn about a session. The pre-check used to
// return the whole Session row — harmless while every entry point already carried
// the OTP, but the course link doesn't, so the row (OTP included) must not leak.
function publicSessionInfo(s: Session) {
  return {
    course_id: s.course_id,
    section: s.section,
    period: s.period,
    start_time: s.start_time,
    end_time: s.end_time,
    otp_enabled: s.otp_enabled !== false,
    gps_mode: resolveGpsMode(s),
    closes_at: new Date(new Date(s.opened_at).getTime() + s.otp_expire_min * 60_000).toISOString(),
  };
}

// GPS heuristic thresholds — advisory only (see step 8b below). Both are weak,
// false-positive-prone signals; they flag a record for teacher review, they never
// block a check-in or change its status.
const GPS_ACCURACY_SUSPICIOUS_M = 100; // fix too imprecise to trust against a small geofence
const GPS_TOO_PRECISE_M = 5;           // suspiciously exact + perfectly static readings

// ── Simple in-process rate limiter ────────────────────────────────────────────
// Campus WiFi NATs an entire classroom behind one public IP, so a strict per-IP
// cap would 429 a real class checking in together. Limit tightly per IP+student
// (blocks brute force / spam from one device) with a loose per-IP backstop.
// Replace with Redis/KV for multi-instance deployments.
const RATE_LIMIT_WINDOW_MS = 60_000;
const RATE_LIMIT_MAX_PER_STUDENT = 10;  // same IP + same student_id, real submissions only
const RATE_LIMIT_MAX_PER_IP = 300;      // backstop across a shared campus IP
// Separate, looser budget for name-preview lookups (see step 5b below) — these
// share the same debounced input as a student correcting typos while typing,
// so counting them against RATE_LIMIT_MAX_PER_STUDENT could lock a real student
// out of their own check-in before they ever submit it.
// 300 to match the per-IP backstop: a 30–50 student class behind one campus NAT
// previews several times each while typing (was 30 — the 31st preview in a minute
// got 429, which the page silently treats as "no preview", hiding the name check
// and the device-used notice until submit).
const PREVIEW_RATE_LIMIT_MAX_PER_IP = 300;
const ipHits = new Map<string, { count: number; windowStart: number }>();

function bumpCounter(key: string, max: number): boolean {
  const now = Date.now();
  const hit = ipHits.get(key);
  if (!hit || now - hit.windowStart >= RATE_LIMIT_WINDOW_MS) {
    ipHits.set(key, { count: 1, windowStart: now });
    return true;
  }
  if (hit.count >= max) return false;
  hit.count++;
  return true;
}

function checkRateLimit(ip: string, studentId?: string): boolean {
  if (!bumpCounter(ip, RATE_LIMIT_MAX_PER_IP)) return false;
  if (studentId && !bumpCounter(`${ip}|${studentId}`, RATE_LIMIT_MAX_PER_STUDENT)) return false;
  return true;
}

function checkPreviewRateLimit(ip: string): boolean {
  return bumpCounter(`preview|${ip}`, PREVIEW_RATE_LIMIT_MAX_PER_IP);
}

// Periodically purge stale entries to prevent unbounded growth
setInterval(() => {
  const now = Date.now();
  for (const [ip, hit] of ipHits) {
    if (now - hit.windowStart >= RATE_LIMIT_WINDOW_MS) ipHits.delete(ip);
  }
}, 5 * 60_000);

export async function POST(req: NextRequest) {
  const ip = req.headers.get("x-forwarded-for")?.split(",")[0].trim()
    ?? req.headers.get("x-real-ip")
    ?? "unknown";

  try {
    const body = await req.json();
    const {
      otp,
      student_id,
      lat,
      lng,
      spreadsheet_id: bodySpreadsheetId,
      device_fingerprint,
      device_fingerprint_gpu,
      accuracy,
      location_jitter_m,
      location_samples,
      firstname: typedFirstname,
      lastname: typedLastname,
    } = body;
    const deviceId = parseDeviceId(body.device_id);
    let session_id: string = body.session_id ?? "";
    const coursePairs = parseCoursePairs(body);

    const rateLimitOk = body.preview
      ? checkPreviewRateLimit(ip)
      : checkRateLimit(ip, typeof student_id === "string" ? student_id : undefined);
    if (!rateLimitOk) {
      return NextResponse.json(
        { error: "rate_limited", message: "Too many requests — please wait before retrying" },
        { status: 429 }
      );
    }

    // Resolve spreadsheet + access token.
    // QR mode:     session_id present        → look up by session_id
    // Course link: course pair(s) + sid      → the open session among those courses
    //                                          (several pairs = combined link; see below)
    // Manual mode: OTP only                  → look up by OTP (OTP index built while session is polled)
    let spreadsheetId: string = bodySpreadsheetId ?? "";
    let accessToken: string | undefined;

    if (session_id) {
      const stored = await lookupSession(session_id);
      spreadsheetId = bodySpreadsheetId ?? stored?.spreadsheetId ?? "";
      accessToken = stored?.accessToken;
    } else if (coursePairs.length > 0 && typeof bodySpreadsheetId === "string" && bodySpreadsheetId) {
      // Each hit remembers the course+section it was found under — the index key
      // itself, so this holds even for old entries that carry no course info.
      const hits = (await Promise.all(
        coursePairs.map(async (p) => {
          const h = await lookupByCourse(bodySpreadsheetId, p.course_id, p.section);
          return h ? { ...h, ref: p } : null;
        })
      )).filter((h): h is NonNullable<typeof h> => !!h);
      const unique = hits.filter((h, i) => hits.findIndex((x) => x.sessionId === h.sessionId) === i);
      if (unique.length === 0) {
        return NextResponse.json(
          { error: "not_open", message: "No check-in is open for this course right now" },
          { status: 404 }
        );
      }
      // Drop sessions the index already knows have closed. Entries without index
      // info (written before it carried any) stay in and are checked below.
      const nowMs = Date.now();
      const live = unique.filter((h) => !h.entry || new Date(h.entry.closes_at).getTime() >= nowMs);
      if (live.length === 0) {
        return NextResponse.json({ error: "session_expired" }, { status: 400 });
      }

      // Page-load pre-check answered from the index alone — no Sheets read, which
      // matters when a whole class opens the link within the same minute.
      if (!student_id && live.every((h) => h.entry)) {
        return NextResponse.json({ valid: true, session: publicInfoFromIndex(live.map((h) => h.entry!)) });
      }

      let chosen = live[0];
      if (live.length > 1 && student_id) {
        // Combined link with several classes open at once: pick the session whose
        // course+section this student is enrolled in (one roster read for all).
        if (typeof student_id !== "string" || !/^\d{9}$/.test(student_id)) {
          return NextResponse.json({ error: "not_found" }, { status: 404 });
        }
        const enrolled = await getStudentEnrollments(live[0].accessToken, bodySpreadsheetId, student_id);
        const match = live.find((h) =>
          enrolled.some((e) => e.course_id === h.ref.course_id && e.section === h.ref.section)
        );
        if (!match) {
          // Say which classes *are* open, so a student whose own class isn't open
          // yet (another section on the same link is) can tell that from a typo.
          return NextResponse.json({
            error: "not_found",
            open_courses: live.map((h) => ({ course_id: h.ref.course_id, section: h.ref.section })),
          }, { status: 404 });
        }
        chosen = match;
      }
      session_id = chosen.sessionId;
      spreadsheetId = chosen.spreadsheetId;
      accessToken = chosen.accessToken;
    } else if (typeof otp === "string" && otp) {
      const candidates = await lookupAllByOTP(otp);
      let chosen: (typeof candidates)[number] | undefined = candidates[0];
      if (candidates.length > 1 && typeof student_id === "string" && /^\d{9}$/.test(student_id)) {
        // One OTP shared by a combined class's sections: pick the session whose
        // course+section this student is enrolled in — one sessions read and one
        // roster read per spreadsheet (normally just one spreadsheet).
        chosen = undefined;
        const bySheet = new Map<string, typeof candidates>();
        for (const c of candidates) bySheet.set(c.spreadsheetId, [...(bySheet.get(c.spreadsheetId) ?? []), c]);
        for (const [sheetId, group] of bySheet) {
          const [sessions, enrolled] = await Promise.all([
            getAllSessions(group[0].accessToken, sheetId),
            getStudentEnrollments(group[0].accessToken, sheetId, student_id),
          ]);
          const match = group.find((c) => {
            const s = sessions.find((x) => x.session_id === c.sessionId);
            return !!s && enrolled.some((e) => e.course_id === s.course_id && e.section === s.section);
          });
          if (match) { chosen = match; break; }
        }
        if (!chosen) {
          return NextResponse.json({ error: "not_found" }, { status: 404 });
        }
      }
      if (chosen) {
        session_id = chosen.sessionId;
        spreadsheetId = chosen.spreadsheetId;
        accessToken = chosen.accessToken;
      }
    }

    if (!spreadsheetId || !accessToken) {
      return NextResponse.json(
        { error: "session_invalid", message: "Session not available" },
        { status: 404 }
      );
    }

    // 1. Find session
    const sessionData = await getSessionById(accessToken, spreadsheetId, session_id);
    if (!sessionData) {
      return NextResponse.json({ error: "session_not_found" }, { status: 404 });
    }

    // 2. Check OTP. When the session requires one, every real submission (and name
    // preview) must carry it — only the bare pre-check may omit it, which is how
    // the course link learns it should show an OTP field. Without OTP, identity is
    // instead checked by name further down.
    const otpRequired = sessionData.otp_enabled !== false;
    if (otpRequired) {
      if (otp ? sessionData.otp !== otp : !!student_id) {
        return NextResponse.json({ error: "invalid_otp" }, { status: 400 });
      }
    }

    // 3. Check closed
    if (sessionData.closed_at) {
      return NextResponse.json({ error: "session_expired" }, { status: 400 });
    }

    // 4. Check expiry
    const openedAt = new Date(sessionData.opened_at).getTime();
    const now = Date.now();
    const expiresAt = openedAt + sessionData.otp_expire_min * 60 * 1000;
    if (now > expiresAt) {
      return NextResponse.json({ error: "session_expired" }, { status: 400 });
    }

    // Pre-check only (no student_id) — QR mode / course link validate on page load
    if (!student_id) {
      return NextResponse.json({ valid: true, session: publicSessionInfo(sessionData) });
    }

    // Server-side validate student_id format (9 digits, no injection)
    if (typeof student_id !== "string" || !/^\d{9}$/.test(student_id)) {
      return NextResponse.json({ error: "not_found" }, { status: 404 });
    }

    // 5. Find student
    const students = await getStudents(
      accessToken,
      spreadsheetId,
      sessionData.course_id,
      sessionData.section
    );
    const student = students.find((s) => s.student_id === student_id);
    if (!student) {
      // Combined link with just one class open: name it (see the open_courses note above).
      return NextResponse.json({
        error: "not_found",
        ...(coursePairs.length > 1
          ? { open_courses: [{ course_id: sessionData.course_id, section: sessionData.section }] }
          : {}),
      }, { status: 404 });
    }

    // A device lock whose owner has no live check-in row any more (typed a wrong ID and
    // the teacher deleted it, or it was marked absent) is stale. Read only on a conflict.
    const ownerCheckedIn: OwnerStillCheckedIn = async ({ studentId, sessionId }) => {
      const rows = await getAllAttendance(accessToken!, spreadsheetId);
      return rows.some((a) => a.session_id === sessionId && a.student_id === studentId && a.status !== "absent");
    };

    // 5b. Preview mode — resolve the name so the student can confirm it's really
    // them *before* submitting (one mistyped digit can check in a classmate).
    // Passes the same session/OTP gates above but writes nothing. Not available
    // without an OTP: there the typed name *is* the identity check, and the course
    // link is public — previewing would hand out the roster one ID at a time.
    if (body.preview) {
      if (!otpRequired) {
        return NextResponse.json({ error: "preview_disabled" }, { status: 400 });
      }
      if (await isDeviceBlocked(spreadsheetId, sessionData, deviceId, student_id, ownerCheckedIn)) {
        return NextResponse.json({ error: "device_used" }, { status: 409 });
      }
      return NextResponse.json({
        valid: true,
        preview: true,
        student: { firstname: student.firstname, lastname: student.lastname },
        // A combined link / shared OTP serves several classes — tell the student
        // which one this check-in will land in, instead of the link's first course.
        course_id: sessionData.course_id,
        section: sessionData.section,
      });
    }

    // 5c. No-OTP mode — the typed first + last name must match this ID's roster
    // entry (see normalizePersonName for what's forgiven). Checked before the
    // duplicate lookup so a wrong name can't learn whether/when that ID checked in.
    if (!otpRequired) {
      const first = typeof typedFirstname === "string" ? typedFirstname : "";
      const last = typeof typedLastname === "string" ? typedLastname : "";
      if (!namesMatch(student, first, last)) {
        return NextResponse.json({ error: "name_mismatch" }, { status: 400 });
      }
    }

    // 6. Duplicate check
    const existing = await getAttendanceForSession(accessToken, spreadsheetId, session_id);
    const dup = existing.find((a) => a.student_id === student_id);
    if (dup) {
      return NextResponse.json({
        success: true,
        duplicate: true,
        status: "already_checked",
        original_status: dup.status,
        checked_at: dup.checked_at,
        student: { firstname: student.firstname, lastname: student.lastname },
        course_id: sessionData.course_id,
        section: sessionData.section,
        distance_m: dup.distance_m,
        gps_pass: dup.gps_pass,
      });
    }

    // 6b. One device = one student per class meeting (lib/device-lock.ts): claim the
    // device atomically *before* writing the row. Blocks on the random per-browser id
    // only — never on fingerprints, which collide across identical phones. After the
    // duplicate lookup, so the same student re-checking just gets their record back.
    // Fails open on any error; the other student is never named.
    if (await claimDevice(spreadsheetId, sessionData, deviceId, student_id, ownerCheckedIn) === "blocked") {
      return NextResponse.json({ error: "device_used" }, { status: 409 });
    }

    // 7. Calculate GPS distance. "off" skips it entirely (online class); "record"
    // measures and stores it for later review but never lets it change the status.
    // distance_m stays undefined when nothing was measured, so the student isn't
    // shown a misleading "0 m from class" for a check-in that had no location.
    const gpsMode = resolveGpsMode(sessionData);
    const hasCoords = typeof lat === "number" && typeof lng === "number"
      && Number.isFinite(lat) && Number.isFinite(lng);
    let gps_pass = false;
    let distance_m: number | undefined;
    if (gpsMode === "off") {
      gps_pass = true;
    } else if (hasCoords) {
      distance_m = Math.round(
        calculateDistance(lat, lng, sessionData.lat, sessionData.lng)
      );
      gps_pass = distance_m <= sessionData.radius_m;
    }

    // 8. Determine status
    const lateThreshold = openedAt + sessionData.late_after_min * 60 * 1000;
    let status: AttendanceRecord["status"];
    if (gpsMode === "enforce" && !gps_pass) {
      status = "gps_fail";
    } else if (sessionData.late_enabled !== false && now > lateThreshold) {
      status = "late";
    } else {
      status = "present";
    }

    // 9. Write attendance
    const checkedAt = new Date().toISOString();
    const record: AttendanceRecord = {
      attendance_id: crypto.randomUUID(),
      session_id,
      course_id: sessionData.course_id,
      student_id,
      firstname: student.firstname,
      lastname: student.lastname,
      status,
      gps_pass,
      distance_m: distance_m ?? 0,
      checked_at: checkedAt,
      overridden: false,
      overridden_at: "",
      device_fingerprint: device_fingerprint ?? "",
      device_fingerprint_gpu: device_fingerprint_gpu ?? "",
      ip_address: ip !== "unknown" ? ip : "",
      lat: hasCoords ? lat : undefined,
      lng: hasCoords ? lng : undefined,
    };

    // 9a. GPS anomaly heuristic — advisory only, doesn't touch status/gps_pass.
    // Skipped for online sessions: a home GPS reading (or its absence) says
    // nothing about cheating when there's no classroom to be spoofing.
    const flagNotes: string[] = [];
    if (gpsMode !== "off") {
      if (typeof accuracy === "number" && accuracy > GPS_ACCURACY_SUSPICIOUS_M) {
        flagNotes.push(`Auto-flagged: GPS accuracy ต่ำผิดปกติ (±${Math.round(accuracy)}m)`);
      } else if (
        typeof accuracy === "number" && accuracy <= GPS_TOO_PRECISE_M &&
        typeof location_jitter_m === "number" && (location_samples ?? 0) >= 2 && location_jitter_m === 0
      ) {
        flagNotes.push("Auto-flagged: ตำแหน่งนิ่งผิดปกติร่วมกับความแม่นยำสูงเกินจริง (สงสัยตำแหน่งปลอม)");
      }
    }

    // 9b. Device-conflict detection is intentionally NOT auto-flagged here.
    // Fingerprint matches (shared lab PCs, a borrowed phone) are common and not
    // reliably distinguishable from cheating at check-in time — silently
    // retro-editing an earlier, already-accepted student's record is unfair to
    // them. Device conflicts are instead surfaced non-destructively for teacher
    // review via the "confirmed conflicts" tier in the session view, computed
    // fresh from device_fingerprint/device_fingerprint_gpu matches across all
    // attendance rows (see lib/conflict-detection.ts) — no write needed here.

    if (flagNotes.length > 0) {
      record.flagged = true;
      record.flagged_at = checkedAt;
      record.action_taken = "auto_flag";
      record.edit_note = flagNotes.join(" / ");
    }

    try {
      await addAttendance(accessToken, spreadsheetId, record);
    } catch (e) {
      await releaseDevice(spreadsheetId, sessionData, deviceId, student_id); // don't leave a lock without a row
      throw e;
    }

    if (flagNotes.length > 0) {
      await appendAuditLog(accessToken, spreadsheetId, {
        action: "update", entity_type: "attendance", entity_id: record.attendance_id,
        changed_from: { flagged: false }, changed_to: { flagged: true },
        note: flagNotes.join(" / "),
      });
    }

    return NextResponse.json({
      success: true,
      status,
      student: { firstname: student.firstname, lastname: student.lastname },
      // Which class this landed in — a combined link covers several.
      course_id: sessionData.course_id,
      section: sessionData.section,
      checked_at: checkedAt,
      distance_m,
      gps_pass,
      gps_mode: gpsMode,
      flagged: record.flagged ?? false,
    });
  } catch (err) {
    console.error("[checkin]", err);
    if (isSheetsQuotaError(err)) {
      // Google's per-user read/write quota (shared with the teacher's own pages) ran
      // out — a minute-long limit, so tell the student to retry instead of a bare 500.
      // "rate_limited" is what every check-in page (cached old ones too) already shows
      // as the amber "please wait a moment and try again" card.
      return NextResponse.json(
        {
          error: "rate_limited",
          reason: "sheets_busy",
          message: "ระบบเช็คชื่อมีผู้ใช้งานพร้อมกันจำนวนมาก ยังไม่ได้บันทึกการเช็คชื่อ กรุณารอประมาณ 20 วินาทีแล้วกดเช็คชื่ออีกครั้ง",
        },
        { status: 429, headers: { "Retry-After": String(QUOTA_RETRY_AFTER_S) } }
      );
    }
    return NextResponse.json({ error: "Check-in failed" }, { status: 500 });
  }
}
