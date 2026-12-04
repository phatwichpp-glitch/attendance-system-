// One device = one student per class meeting.
//
// The check-in page sends a random per-browser id (crypto.randomUUID, kept in
// localStorage + a long-lived cookie — see app/check/CheckClient.tsx). Unlike
// device_fingerprint / device_fingerprint_gpu, which hash the browser/GPU and so
// collide across identical phones (a classroom full of the same iPhone), a random id
// only repeats on the *same* browser — safe to block on. Fingerprints are NEVER used
// to block; they stay advisory in the session view (lib/conflict-detection.ts).
//
// Priority 1 is never blocking the wrong student, so every failure here fails OPEN
// (the check-in goes through, the problem is logged):
//   • no / malformed device id (old cached page, storage disabled) → not checked
//   • Redis error or Redis absent → not checked (no persistent sheet column: the
//     attendance tab is a 26-column A–Z grid, and widening every teacher's sheet the
//     night before class was judged riskier than this gap)
//   • a lock whose owner no longer has a check-in row (wrong ID typed, teacher deleted
//     or marked the row absent) is stale and gets taken over — see isStale below
//
// "Class meeting" scope: same teacher spreadsheet + date + class start time. One
// teacher's classes that start at the same date+time are one room — sections and
// courses taught together, each with its own roster (e.g. Mon 08:00 = CE364 sec 1 +
// sec 2 + CE461) — so a device that checked a student into CE364 can't check someone
// else into CE461 at the same 08:00, whichever way they got there: a shared OTP
// (lib/scheduler.ts sharedOtpFor), separately opened sessions with their own OTPs, a
// combined no-OTP link, or a mix of OTP and no-OTP classes. Keying no-OTP sessions by
// session id let one phone check A into CE364 and B into CE461 (found 2026-12-04).
// The spreadsheet id keeps the scope inside one teacher's account: another teacher's
// class that happens to start at 08:00 too is a different spreadsheet, so never shares
// a lock. Sessions without a start time (rows from before start_time existed) fall back
// to the OTP, then to the session id.

import { getRedis } from "@/lib/redis";
import { DEVICE_BLOCK_ENABLED } from "@/lib/features";
import type { Session } from "@/types";

const TTL_S = 12 * 3600;
// A lock younger than this is trusted without looking for its check-in row: the
// owner's row may still be being written (two tabs racing). Overridable for tests.
// 30 s covers a row write (1–3 s) with margin; shorter = a wrong-ID check-in the teacher
// deleted stops blocking sooner.
const freshMs = () => Number(process.env.DEVICE_LOCK_FRESH_MS ?? 30_000);

// Never let a slow Redis stall a check-in: each call gets this long, then the caller's
// catch fails open.
const REDIS_TIMEOUT_MS = 1_500;
function withTimeout<T>(p: Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`device-lock: Redis timed out after ${REDIS_TIMEOUT_MS} ms`)), REDIS_TIMEOUT_MS);
    p.then((v) => { clearTimeout(t); resolve(v); }, (e) => { clearTimeout(t); reject(e); });
  });
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface Lock { s: string; sess: string; at: number }  // student, session, claimed-at ms

/** The client's device id if it's a well-formed UUID, else null (old clients send none). */
export function parseDeviceId(v: unknown): string | null {
  return typeof v === "string" && UUID_RE.test(v) ? v.toLowerCase() : null;
}

type MeetingRef = Pick<Session, "session_id" | "date" | "otp" | "otp_enabled" | "start_time">;

/** "8:00" / "08:00" / "08:00:00" → "08:00"; anything else → null. */
function normStart(t: string | undefined): string | null {
  const m = typeof t === "string" ? t.trim().match(/^(\d{1,2}):(\d{2})/) : null;
  return m ? `${m[1].padStart(2, "0")}:${m[2]}` : null;
}

function lockKey(spreadsheetId: string, s: MeetingRef, deviceId: string): string {
  const start = normStart(s.start_time);
  const meeting = start ? `at${start}`
    : s.otp_enabled !== false && s.otp ? `otp${s.otp}`
    : `sid${s.session_id}`;
  return `attendance:devlock:${spreadsheetId}:${s.date}:${meeting}:${deviceId}`;
}

// In-process fallback for local dev (no Redis env). Production always has Redis.
const memory = new Map<string, { v: Lock; exp: number }>();
interface Store {
  setNx(key: string, v: Lock): Promise<boolean>;
  get(key: string): Promise<Lock | null>;
  set(key: string, v: Lock): Promise<void>;
  del(key: string): Promise<void>;
}
function store(): Store | null {
  const redis = getRedis();
  if (redis) {
    return {
      setNx: async (k, v) => (await withTimeout(redis.set(k, v, { nx: true, ex: TTL_S }))) === "OK",
      get: async (k) => (await withTimeout(redis.get<Lock>(k))) ?? null,
      set: async (k, v) => { await withTimeout(redis.set(k, v, { ex: TTL_S })); },
      del: async (k) => { await withTimeout(redis.del(k)); },
    };
  }
  if (process.env.VERCEL) return null; // per-instance memory would be meaningless on serverless
  const live = (k: string) => { const e = memory.get(k); if (e && e.exp < Date.now()) memory.delete(k); return memory.get(k)?.v ?? null; };
  return {
    setNx: async (k, v) => { if (live(k)) return false; memory.set(k, { v, exp: Date.now() + TTL_S * 1000 }); return true; },
    get: async (k) => live(k),
    set: async (k, v) => { memory.set(k, { v, exp: Date.now() + TTL_S * 1000 }); },
    del: async (k) => { memory.delete(k); },
  };
}

/**
 * Does the lock's owner still have a live check-in? Called only on a conflict (rare),
 * so the caller may do a sheet read. Return true = the owner really checked in with
 * this device; false = stale (no row, or row marked absent) → the lock is taken over.
 */
export type OwnerStillCheckedIn = (owner: { studentId: string; sessionId: string }) => Promise<boolean>;

async function blockingOwner(st: Store, key: string, studentId: string, ownerCheckedIn: OwnerStillCheckedIn): Promise<Lock | null> {
  const cur = await st.get(key);
  if (!cur || cur.s === studentId) return null;
  if (Date.now() - cur.at < freshMs()) return cur;
  try {
    return (await ownerCheckedIn({ studentId: cur.s, sessionId: cur.sess })) ? cur : null;
  } catch (e) {
    // The lock exists, so its owner really submitted from this device; a stale lock
    // (owner's row deleted) is the rare case. When the sheet can't be read — typically
    // Google's per-user read quota, which the teacher's own session page also spends —
    // trust the lock rather than letting a second student through unnoticed.
    console.error("[device-lock] owner check failed — keeping the lock", e);
    return cur;
  }
}

/** Preview: would this device be refused for `studentId`? Never claims. Fails open. */
export async function isDeviceBlocked(
  spreadsheetId: string, s: MeetingRef, deviceId: string | null, studentId: string, ownerCheckedIn: OwnerStillCheckedIn
): Promise<boolean> {
  if (!DEVICE_BLOCK_ENABLED || !deviceId) return false;
  try {
    const st = store();
    if (!st) return false;
    return (await blockingOwner(st, lockKey(spreadsheetId, s, deviceId), studentId, ownerCheckedIn)) !== null;
  } catch (e) {
    console.error("[device-lock] preview check failed — allowing", e);
    return false;
  }
}

/**
 * Submit: atomically claim this device for `studentId` before the attendance row is
 * written (SET NX — two tabs racing can't both pass). Returns "blocked" only when
 * another student holds a live lock; anything unexpected returns "ok" (fail open).
 */
export async function claimDevice(
  spreadsheetId: string, s: MeetingRef, deviceId: string | null, studentId: string, ownerCheckedIn: OwnerStillCheckedIn
): Promise<"ok" | "blocked"> {
  if (!DEVICE_BLOCK_ENABLED || !deviceId) return "ok";
  try {
    const st = store();
    if (!st) return "ok";
    const key = lockKey(spreadsheetId, s, deviceId);
    const mine: Lock = { s: studentId, sess: s.session_id, at: Date.now() };
    if (await st.setNx(key, mine)) return "ok";
    if (await blockingOwner(st, key, studentId, ownerCheckedIn)) return "blocked";
    const cur = await st.get(key);
    if (!cur || cur.s !== studentId) await st.set(key, mine); // stale → take it over
    return "ok";
  } catch (e) {
    console.error("[device-lock] claim failed — allowing", e);
    return "ok";
  }
}

/** Undo a claim when the check-in itself failed, so the student isn't left locked out. */
export async function releaseDevice(spreadsheetId: string, s: MeetingRef, deviceId: string | null, studentId: string): Promise<void> {
  if (!DEVICE_BLOCK_ENABLED || !deviceId) return;
  try {
    const st = store();
    if (!st) return;
    const key = lockKey(spreadsheetId, s, deviceId);
    const cur = await st.get(key);
    if (cur && cur.s === studentId) await st.del(key);
  } catch (e) {
    console.error("[device-lock] release failed", e);
  }
}
