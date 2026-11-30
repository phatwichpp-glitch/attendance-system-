// Store mapping sessionId → { spreadsheetId, accessToken } so the public
// (unauthenticated) check-in endpoint can write to the teacher's spreadsheet.
// Also indexes OTP → sessionId for manual check-in mode. Populated when a teacher
// opens a session (and refreshed by the admin browser's polling).
//
// Two backends behind the same async API:
//   - Upstash Redis when configured (required on Vercel — serverless instances
//     don't share memory, so the instance that serves a student's check-in is
//     rarely the one where the session was registered). Entries carry a TTL and
//     the access token is sealed (AES-256-GCM) before leaving the process.
//   - In-process Map otherwise (local dev, single-process hosts).
//
// Entries expire after SESSION_TTL to prevent stale token retention.

import { getRedis } from "@/lib/redis";
import { sealSecret, openSecret } from "@/lib/secret-box";
import type { CourseIndexEntry } from "@/lib/checkin-rules";

const SESSION_TTL_S = 4 * 60 * 60; // 4 hours
const SESSION_TTL_MS = SESSION_TTL_S * 1000;

const sessionKey = (sessionId: string) => `attendance:session:${sessionId}`;
const otpKey = (otp: string) => `attendance:otp:${otp}`;
// Course index: spreadsheet + course + section → the most recently opened session,
// backing the stable per-course check-in link (lib/checkin-rules.ts). Keyed by
// spreadsheetId too, since course codes are only unique within one admin's sheet.
const courseKey = (spreadsheetId: string, courseId: string, section: string) =>
  `attendance:course:${spreadsheetId}:${courseId}:${section}`;

interface RedisEntry {
  spreadsheetId: string;
  sealedAccessToken: string;
}

// ─── In-memory fallback ───────────────────────────────────────────────────────

interface MemEntry {
  spreadsheetId: string;
  accessToken: string;
  expiresAt: number;
}

const store = new Map<string, MemEntry>();
const otpIndex = new Map<string, string>(); // OTP → sessionId
const courseIndex = new Map<string, CourseIndexEntry>(); // courseKey → latest opened session

function evictExpired(): void {
  const now = Date.now();
  for (const [sid, entry] of store) {
    if (entry.expiresAt <= now) {
      store.delete(sid);
    }
  }
  for (const [otp, sid] of otpIndex) {
    if (!store.has(sid)) {
      otpIndex.delete(otp);
    }
  }
  for (const [key, entry] of courseIndex) {
    if (!store.has(entry.sessionId)) {
      courseIndex.delete(key);
    }
  }
}

// ─── Public API ───────────────────────────────────────────────────────────────

/**
 * @param course Pass only when the session is being *opened* (new session, Part 2
 * activation, reopen) — it points the course's stable check-in link at this
 * session (build it with courseIndexEntry()). Periodic TTL refreshes (admin
 * polling, scheduler tick) must omit it, so an older still-open session (e.g. a
 * Part 1 page left open) can't steal the link back from a newer one.
 */
export async function registerSession(
  sessionId: string,
  spreadsheetId: string,
  accessToken: string,
  otp?: string,
  course?: CourseIndexEntry
): Promise<void> {
  const redis = getRedis();
  if (redis) {
    const entry: RedisEntry = { spreadsheetId, sealedAccessToken: sealSecret(accessToken) };
    await redis.set(sessionKey(sessionId), entry, { ex: SESSION_TTL_S });
    if (otp) await redis.set(otpKey(otp), sessionId, { ex: SESSION_TTL_S });
    if (course) {
      await redis.set(courseKey(spreadsheetId, course.course_id, course.section), course, { ex: SESSION_TTL_S });
    }
    return;
  }

  evictExpired();
  store.set(sessionId, { spreadsheetId, accessToken, expiresAt: Date.now() + SESSION_TTL_MS });
  if (otp) otpIndex.set(otp, sessionId);
  if (course) courseIndex.set(courseKey(spreadsheetId, course.course_id, course.section), course);
}

/** Resolves a course's stable check-in link to its most recently opened session.
 *  `entry` carries that session's rules + closing time as of when it was opened
 *  (absent for entries written before entries were objects — just a sessionId);
 *  the caller still has to treat the session row itself as the source of truth. */
export async function lookupByCourse(
  spreadsheetId: string,
  courseId: string,
  section: string
): Promise<{ sessionId: string; spreadsheetId: string; accessToken: string; entry?: CourseIndexEntry } | undefined> {
  const key = courseKey(spreadsheetId, courseId, section);
  const redis = getRedis();
  const raw = redis ? await redis.get<CourseIndexEntry | string>(key) : courseIndex.get(key);
  if (!raw) return undefined;
  const entry = typeof raw === "string" ? undefined : raw;
  const sessionId = typeof raw === "string" ? raw : raw.sessionId;
  const data = await lookupSession(sessionId);
  // The stored spreadsheetId must match the link's — the link is public, so this
  // stops a crafted link from borrowing another admin's session.
  if (!data || data.spreadsheetId !== spreadsheetId) return undefined;
  return { sessionId, ...data, entry };
}

export async function lookupSession(
  sessionId: string
): Promise<{ spreadsheetId: string; accessToken: string } | undefined> {
  const redis = getRedis();
  if (redis) {
    const entry = await redis.get<RedisEntry>(sessionKey(sessionId));
    if (!entry) return undefined;
    try {
      return { spreadsheetId: entry.spreadsheetId, accessToken: openSecret(entry.sealedAccessToken) };
    } catch {
      return undefined; // NEXTAUTH_SECRET changed since the entry was written
    }
  }

  const entry = store.get(sessionId);
  if (!entry) return undefined;
  if (entry.expiresAt <= Date.now()) {
    store.delete(sessionId);
    return undefined;
  }
  return { spreadsheetId: entry.spreadsheetId, accessToken: entry.accessToken };
}

export async function lookupByOTP(
  otp: string
): Promise<{ sessionId: string; spreadsheetId: string; accessToken: string } | undefined> {
  const redis = getRedis();
  if (redis) {
    const sessionId = await redis.get<string>(otpKey(otp));
    if (!sessionId) return undefined;
    const data = await lookupSession(sessionId);
    if (!data) return undefined;
    return { sessionId, ...data };
  }

  const sessionId = otpIndex.get(otp);
  if (!sessionId) return undefined;
  const data = await lookupSession(sessionId);
  if (!data) return undefined;
  return { sessionId, ...data };
}
