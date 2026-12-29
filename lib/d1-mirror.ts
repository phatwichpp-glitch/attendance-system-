// Fail-open dual-write mirror + Redis retry queue + dead-letter alerting.
//
// Core invariants:
//   - Google Sheet is ALWAYS written first; safeD1Mirror runs AFTER Sheet succeeds.
//   - When D1_DUAL_WRITE_ENABLED !== "true" (or D1 proxy env vars missing):
//     returns immediately with 0 HTTP calls and 0 Redis calls.
//   - Every mirrored mutation carries a monotonic `sourceRev`, assigned here in
//     call order, so a late replay can never overwrite or revive newer data.
//   - Inside Next.js Route Handlers: uses `after()` so the response isn't delayed
//     by D1; outside request scope runs directly. All errors are caught.
//   - Failed events go to `attendance:d1:retry`. The cron claims them into
//     `attendance:d1:inflight:v2` and removes them only after D1 (or the dead-letter
//     list) has accepted them; a crashed claim is requeued after 2 minutes.

import { createHash } from "crypto";
import { after } from "next/server";
import { getRedis } from "@/lib/redis";
import { getD1TimeoutMs, isD1Enabled, sendD1Op } from "@/lib/d1-client";
import { sendEmail } from "@/lib/email-notify";

// Exported unprefixed/production key names (kept for reference and tests).
// All runtime Redis operations resolve keys dynamically via `d1Key(...)`.
export const D1_RETRY_KEY = "attendance:d1:retry";
export const D1_DEADLETTER_KEY = "attendance:d1:deadletter";
export const D1_RETRY_TTL_S = 7 * 24 * 60 * 60; // 7 days
export const D1_DEADLETTER_TTL_S = 30 * 24 * 60 * 60; // 30 days
export const D1_RETRY_CAP = 1000;
export const D1_DEADLETTER_CAP = 500;
export const D1_MAX_RETRIES = 5;
export const D1_INFLIGHT_KEY = "attendance:d1:inflight:v2"; // v1 was a LIST
export const D1_LEASE_KEY = "attendance:d1:lease";
export const D1_DROPPED_KEY = "attendance:d1:dropped";
export const D1_REV_KEY_PREFIX = "attendance:d1:rev:";
export const D1_STALE_INFLIGHT_MS = 120_000;
export const D1_MAX_EVENT_AGE_MS = D1_RETRY_TTL_S * 1000;
const D1_KEY_BASE = "attendance:d1:";
const D1_REDIS_PREFIX_RE = /^[a-zA-Z0-9_:-]{1,32}$/;

/**
 * Resolves a D1 Redis key dynamically from `process.env.D1_REDIS_PREFIX`.
 * Empty/unset keeps production keys (`attendance:d1:<suffix>`).
 * Non-empty values must match `/^[a-zA-Z0-9_:-]{1,32}$/` (e.g. `preview:`),
 * otherwise throws fail-closed so misconfigured envs can never touch prod keys.
 */
export function d1Key(suffix: string): string {
  const prefix = process.env.D1_REDIS_PREFIX ?? "";
  if (prefix !== "" && !D1_REDIS_PREFIX_RE.test(prefix)) {
    throw new Error(
      `[d1-mirror] Invalid D1_REDIS_PREFIX: must be empty or match ${D1_REDIS_PREFIX_RE.source}`
    );
  }
  return `${D1_KEY_BASE}${prefix}${suffix}`;
}
const MIN_CALL_BUDGET_MS = 500;
/** No new D1 request with less than this left. */
const MIN_OP_BUDGET_MS = 300;
const MIN_ALERT_BUDGET_MS = 2000;
const ROWS_PER_EVENT = 200;

export interface D1RetryEvent {
  eventId: string;
  spreadsheetId: string;
  tabName: string;
  op: string;
  payload: Record<string, unknown>;
  entityKey: string;
  retryCount: number;
  lastError: string;
  createdAt: string;
  updatedAt: string;
  /** First time this event was queued; survives requeues (per-item expiry). */
  enqueuedAt?: number;
}

export interface D1MirrorMeta {
  spreadsheetId: string;
  tabName: string;
  entityKey?: string;
  /** Revision already reserved by the caller (before it read what it sends). */
  sourceRev?: number;
}

export interface FlushRetryResult {
  processed: number;
  succeeded: number;
  requeued: number;
  deadLettered: number;
  recovered: number;
  /** Total events ever discarded because a queue hit its cap. */
  dropped: number;
  skipped?: boolean;
  timedOut?: boolean;
}

// Queue layout: retry / dead-letter are lists; inflight and lease are hashes
// keyed by a per-claim fencing id. Every transition is one Lua script (atomic),
// so a claim that was taken back can no longer ack or move the item.

// Push at the head, trim to the cap and count exactly what the trim removed.
const PUSH_SCRIPT = `-- d1:push
local over = redis.call('LPUSH', KEYS[1], ARGV[1]) - tonumber(ARGV[2])
if over > 0 then
  redis.call('LTRIM', KEYS[1], 0, tonumber(ARGV[2]) - 1)
  redis.call('INCRBY', KEYS[2], over)
end
redis.call('EXPIRE', KEYS[1], ARGV[3])
return over`;

// Types are checked before RPOP (a failed script is not rolled back). A repeated
// claimId (REST retry) gets its own item back instead of overwriting it.
const CLAIM_SCRIPT = `-- d1:claim
for i, want in ipairs({'list', 'hash', 'hash'}) do
  local t = redis.call('TYPE', KEYS[i]).ok
  if t ~= want and t ~= 'none' then return redis.error_reply('d1 queue key has type ' .. t) end
end
if redis.call('HEXISTS', KEYS[2], ARGV[1]) == 1 then return redis.call('HGET', KEYS[2], ARGV[1]) end
local raw = redis.call('RPOP', KEYS[1])
if not raw then return false end
redis.call('HSET', KEYS[2], ARGV[1], raw)
redis.call('HSET', KEYS[3], ARGV[1], ARGV[2])
redis.call('EXPIRE', KEYS[2], ARGV[3])
redis.call('EXPIRE', KEYS[3], ARGV[3])
return raw`;

const ACK_SCRIPT = `-- d1:ack
redis.call('HDEL', KEYS[2], ARGV[1])
return redis.call('HDEL', KEYS[1], ARGV[1])`;

// Claim -> retry or dead-letter, only while this claim still owns the item.
const MOVE_SCRIPT = `-- d1:move
if redis.call('HEXISTS', KEYS[1], ARGV[1]) == 0 then return 0 end
local over = redis.call('LPUSH', KEYS[3], ARGV[2]) - tonumber(ARGV[3])
if over > 0 then
  redis.call('LTRIM', KEYS[3], 0, tonumber(ARGV[3]) - 1)
  redis.call('INCRBY', KEYS[4], over)
end
redis.call('EXPIRE', KEYS[3], ARGV[4])
redis.call('HDEL', KEYS[1], ARGV[1])
redis.call('HDEL', KEYS[2], ARGV[1])
return 1`;

// Expired leases go back to the tail (claimed next). Not trimmed: that would
// cut the recovered item itself; the next head push restores the cap.
const REQUEUE_SCRIPT = `-- d1:requeue
local n = 0
for _, id in ipairs(redis.call('HKEYS', KEYS[1])) do
  local at = tonumber(redis.call('HGET', KEYS[2], id) or '0')
  if tonumber(ARGV[1]) - at >= tonumber(ARGV[2]) then
    redis.call('RPUSH', KEYS[3], redis.call('HGET', KEYS[1], id))
    redis.call('HDEL', KEYS[1], id)
    redis.call('HDEL', KEYS[2], id)
    n = n + 1
  end
end
if n > 0 then redis.call('EXPIRE', KEYS[3], ARGV[3]) end
return n`;

interface QueueStore {
  push(key: string, value: string, cap: number, ttlS: number): Promise<void>;
  claim(claimId: string): Promise<string | null>;
  ack(claimId: string): Promise<void>;
  /** False when the claim no longer owns the item (nothing was written). */
  move(claimId: string, key: string, value: string, cap: number, ttlS: number): Promise<boolean>;
  requeueStale(maxAgeMs: number): Promise<number>;
  dropped(): Promise<number>;
}

/** Upstash parses JSON replies; turn them back into a string. */
const asRaw = (v: unknown) => (typeof v === "string" ? v : JSON.stringify(v));

function redisStore(redis: NonNullable<ReturnType<typeof getRedis>>): QueueStore {
  const run = (script: string, keys: string[], args: unknown[]) =>
    redis.eval(script, keys, args.map(String));
  return {
    async push(key, value, cap, ttlS) {
      await run(PUSH_SCRIPT, [key, d1Key("dropped")], [value, cap, ttlS]);
    },
    async claim(claimId) {
      const v = await run(
        CLAIM_SCRIPT,
        [d1Key("retry"), d1Key("inflight:v2"), d1Key("lease")],
        [claimId, Date.now(), D1_RETRY_TTL_S]
      );
      return v ? asRaw(v) : null;
    },
    async ack(claimId) {
      await run(ACK_SCRIPT, [d1Key("inflight:v2"), d1Key("lease")], [claimId]);
    },
    async move(claimId, key, value, cap, ttlS) {
      const moved = await run(
        MOVE_SCRIPT,
        [d1Key("inflight:v2"), d1Key("lease"), key, d1Key("dropped")],
        [claimId, value, cap, ttlS]
      );
      return Number(moved) === 1;
    },
    async requeueStale(maxAgeMs) {
      return Number(
        await run(
          REQUEUE_SCRIPT,
          [d1Key("inflight:v2"), d1Key("lease"), d1Key("retry")],
          [Date.now(), maxAgeMs, D1_RETRY_TTL_S]
        )
      );
    },
    async dropped() {
      return Number((await redis.get(d1Key("dropped"))) ?? 0);
    },
  };
}

// In-process fallback used ONLY when D1 fails and Upstash Redis is not
// configured (local dev). Each method is synchronous, hence atomic.
const memLists = new Map<string, string[]>();
const memInflight = new Map<string, { raw: string; claimedAt: number }>();
let memDropped = 0;
const memList = (key: string) => {
  let list = memLists.get(key);
  if (!list) memLists.set(key, (list = []));
  return list;
};
function memPush(key: string, value: string, cap: number) {
  const list = memList(key);
  list.unshift(value);
  if (list.length > cap) memDropped += list.splice(cap).length;
}
const memoryStore: QueueStore = {
  async push(key, value, cap) {
    memPush(key, value, cap);
  },
  async claim(claimId) {
    const raw = memList(d1Key("retry")).pop();
    if (raw === undefined) return null;
    memInflight.set(claimId, { raw, claimedAt: Date.now() });
    return raw;
  },
  async ack(claimId) {
    memInflight.delete(claimId);
  },
  async move(claimId, key, value, cap) {
    if (!memInflight.delete(claimId)) return false;
    memPush(key, value, cap);
    return true;
  },
  async requeueStale(maxAgeMs) {
    let n = 0;
    for (const [id, { raw, claimedAt }] of memInflight) {
      if (Date.now() - claimedAt < maxAgeMs) continue;
      memList(d1Key("retry")).push(raw);
      memInflight.delete(id);
      n++;
    }
    return n;
  },
  async dropped() {
    return memDropped;
  },
};

const store = (): QueueStore => {
  const redis = getRedis();
  return redis ? redisStore(redis) : memoryStore;
};

export function getMemoryD1Queues(): { retry: string[]; inflight: string[]; deadLetter: string[] } {
  return {
    retry: memList(d1Key("retry")),
    inflight: [...memInflight.values()].map((c) => c.raw),
    deadLetter: memList(d1Key("deadletter")),
  };
}

export function clearMemoryD1Queues(): void {
  memLists.clear();
  memInflight.clear();
  memDropped = 0;
}

let enqueueFailures = 0;
/** Events this process could neither mirror nor queue. */
export const getD1EnqueueFailures = () => enqueueFailures;

// INCR, then raised to a wall-clock floor: revisions stay comparable with the
// no-Redis ones and survive the counter key being lost.
const REV_SCRIPT = `local v = redis.call('INCR', KEYS[1])
if v < tonumber(ARGV[1]) then
  redis.call('SET', KEYS[1], ARGV[1])
  return tonumber(ARGV[1])
end
return v`;

let lastLocalRev = 0;

/** Strictly increasing revision for one spreadsheet's mutations. Never throws. */
export async function nextSourceRev(spreadsheetId: string): Promise<number> {
  const floor = Date.now() * 1000;
  try {
    const redis = getRedis();
    if (redis) {
      return Number(
        await redis.eval(REV_SCRIPT, [d1Key(`rev:${spreadsheetId}`)], [String(floor)])
      );
    }
  } catch (err) {
    console.error("[d1-mirror] revision counter unavailable — using clock", err);
  }
  lastLocalRev = Math.max(lastLocalRev + 1, floor);
  return lastLocalRev;
}

async function executeMirror(event: D1RetryEvent): Promise<void> {
  try {
    const res = await sendD1Op(event.op, event.payload);
    if (res.ok || res.skipped) return;

    const failedEvent: D1RetryEvent = {
      ...event,
      lastError: res.error ?? "unknown_d1_error",
      updatedAt: new Date().toISOString(),
      enqueuedAt: Date.now(),
    };
    console.warn(
      `[d1-mirror] op=${event.op} failed (${failedEvent.lastError}) — queuing for retry`
    );
    try {
      await store().push(d1Key("retry"), JSON.stringify(failedEvent), D1_RETRY_CAP, D1_RETRY_TTL_S);
    } catch (queueErr) {
      // Error name only: Upstash messages echo the command, i.e. the payload.
      enqueueFailures++;
      console.error(
        `[d1-mirror] ALERT event LOST (not mirrored, not queued) #${enqueueFailures} ` +
          JSON.stringify({
            op: event.op,
            table: event.tabName,
            spreadsheetId: event.spreadsheetId,
            recordKey: redactKey(event.entityKey),
            sourceRev: event.payload.sourceRev,
            error: queueErr instanceof Error ? queueErr.name : "unknown",
          })
      );
    }
  } catch (err) {
    // Absolute fail-open safety net — never propagate any exception
    console.error(`[d1-mirror] unexpected error in executeMirror(${event.op})`, err);
  }
}

/**
 * Schedules a non-blocking, fail-open mirror write to Cloudflare D1.
 * Must be called ONLY after the primary Google Sheet write has succeeded.
 */
export async function safeD1Mirror(
  op: string,
  payload: Record<string, unknown>,
  meta: D1MirrorMeta
): Promise<void> {
  if (!isD1Enabled()) return;

  // Fail closed on invalid D1_REDIS_PREFIX so misconfigured preview/staging
  // environments never write to production Redis keys (fail-open for Sheets).
  try {
    d1Key("retry");
  } catch (err) {
    enqueueFailures++;
    console.error("[d1-mirror] invalid D1_REDIS_PREFIX — skipping mirror (fail-closed)", err);
    return;
  }

  // Assigned before anything is deferred, so revisions follow Sheet write order.
  const sourceRev = meta.sourceRev ?? (await nextSourceRev(meta.spreadsheetId));
  const now = new Date().toISOString();

  // markAbsentStudents rows are independent: split so no request exceeds the
  // proxy's row limit. (Roster replacement must stay whole and is never split.)
  const records = op === "markAbsentStudents" ? (payload.records as unknown[]) : null;
  const payloads = records
    ? Array.from({ length: Math.ceil(records.length / ROWS_PER_EVENT) }, (_, i) => ({
        ...payload,
        records: records.slice(i * ROWS_PER_EVENT, (i + 1) * ROWS_PER_EVENT),
      }))
    : [payload];

  for (const part of payloads) {
    const event: D1RetryEvent = {
      eventId: crypto.randomUUID(),
      spreadsheetId: meta.spreadsheetId,
      tabName: meta.tabName,
      op,
      payload: { ...part, sourceRev },
      entityKey: meta.entityKey ?? "",
      retryCount: 0,
      lastError: "",
      createdAt: now,
      updatedAt: now,
    };

    try {
      after(() => executeMirror(event));
    } catch {
      // Called outside a Next.js request scope (e.g. scheduler, CLI script, tests).
      await executeMirror(event);
    }
  }
}

/**
 * Takes back claims older than `maxAgeMs` (a flush that crashed or was cut off).
 * Replaying is safe: writes are revision-guarded.
 */
export async function requeueStaleInflight(maxAgeMs = D1_STALE_INFLIGHT_MS): Promise<number> {
  if (!isD1Enabled()) return 0;
  try {
    return await store().requeueStale(maxAgeMs);
  } catch {
    console.error("[d1-mirror] failed to requeue stale inflight items");
    return 0;
  }
}

export interface D1Claim {
  claimId: string;
  raw: string;
}

export async function claimRetryItem(): Promise<D1Claim | null> {
  try {
    const claimId = crypto.randomUUID();
    const raw = await store().claim(claimId);
    return raw === null ? null : { claimId, raw };
  } catch {
    console.error("[d1-mirror] failed to claim from retry queue");
    return null;
  }
}

export async function ackRetryItem(claimId: string): Promise<void> {
  try {
    await store().ack(claimId);
  } catch {
    // Stays inflight and gets replayed later — harmless.
    console.error("[d1-mirror] failed to ack inflight item");
  }
}

/** False when the item was not moved (store error, or the claim was taken back). */
async function moveClaim(
  claimId: string,
  key: string,
  item: D1RetryEvent,
  cap: number,
  ttlS: number
): Promise<boolean> {
  try {
    return await store().move(claimId, key, JSON.stringify(item), cap, ttlS);
  } catch {
    console.error(`[d1-mirror] failed to move inflight item to ${key}`);
    return false;
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Student ids never leave the queue. They hide in composite keys (manual
 * attendance_id is `<session>_<student_id>`), so only a pure UUID stays plain.
 */
function redactKey(key: string): string {
  return !key || UUID.test(key)
    ? key
    : `stu_${createHash("sha256").update(key).digest("hex").slice(0, 12)}`;
}

const errorCode = (error: string) => error.split(":")[0].replace(/[^A-Za-z0-9_]/g, "_").slice(0, 64);

/** Metadata only — never the payload. */
function outboxMeta(e: D1RetryEvent, status: string): Record<string, unknown> {
  return {
    eventId: e.eventId,
    spreadsheetId: e.spreadsheetId,
    tableName: e.tabName,
    opName: e.op,
    recordKey: redactKey(e.entityKey),
    sourceRev: Number(e.payload?.sourceRev ?? 0),
    errorCode: errorCode(e.lastError ?? ""),
    retryCount: e.retryCount,
    status,
    createdAt: e.createdAt,
    updatedAt: e.updatedAt,
  };
}

/**
 * Replays queued D1 events within a hard time budget (called by the cron tick).
 * Events failing `D1_MAX_RETRIES` times, or older than 7 days, move to
 * `attendance:d1:deadletter` and trigger a best-effort developer alert.
 */
export async function flushD1RetryQueue(
  options: { maxItems?: number; budgetMs?: number } = {}
): Promise<FlushRetryResult> {
  const stats: FlushRetryResult = {
    processed: 0,
    succeeded: 0,
    requeued: 0,
    deadLettered: 0,
    recovered: 0,
    dropped: 0,
  };
  if (!isD1Enabled()) return { ...stats, skipped: true };

  const { maxItems = 10, budgetMs = 12_000 } = options;
  if (budgetMs < MIN_CALL_BUDGET_MS) return { ...stats, skipped: true };
  // Validate D1_REDIS_PREFIX fail-closed before touching Redis.
  d1Key("retry");
  await drainRetryQueue(stats, maxItems, Date.now() + budgetMs);
  return stats;
}

// Nothing is abandoned in the background: no claim starts after the deadline and
// every D1 request is aborted by it.
async function drainRetryQueue(
  stats: FlushRetryResult,
  maxItems: number,
  deadline: number
): Promise<void> {
  // Gates new work only: ack/move still record the outcome of work already done.
  const expiredBudget = () => deadline - Date.now() < MIN_OP_BUDGET_MS;
  const callOptions = () => ({ timeoutMs: Math.min(getD1TimeoutMs(), deadline - Date.now()) });
  const toRequeue: Array<{ claimId: string; item: D1RetryEvent }> = [];
  const newlyDeadLettered: D1RetryEvent[] = [];

  stats.recovered = await requeueStaleInflight();

  for (let i = 0; i < maxItems; i++) {
    if (expiredBudget()) {
      stats.timedOut = true;
      break;
    }
    const claim = await claimRetryItem();
    if (!claim) break;
    const { claimId, raw } = claim;
    if (expiredBudget()) {
      stats.timedOut = true;
      break; // stays inflight; the next flush takes it back
    }

    let item: D1RetryEvent;
    try {
      item = JSON.parse(raw) as D1RetryEvent;
    } catch {
      await ackRetryItem(claimId); // drop corrupted entry
      continue;
    }

    stats.processed++;
    const now = new Date().toISOString();
    const enqueuedAt = item.enqueuedAt ?? Date.parse(item.createdAt);
    const expired = Date.now() - enqueuedAt > D1_MAX_EVENT_AGE_MS;
    const res = expired
      ? { ok: false, error: "expired" }
      : await sendD1Op(item.op, item.payload, callOptions());

    if (res.ok) {
      stats.succeeded++;
      await ackRetryItem(claimId);
      if (!expiredBudget()) {
        await sendD1Op(
          "recordOutboxEvent",
          outboxMeta({ ...item, retryCount: item.retryCount + 1, lastError: "", updatedAt: now }, "resolved"),
          callOptions()
        );
      }
      continue;
    }

    const updated: D1RetryEvent = {
      ...item,
      enqueuedAt,
      retryCount: (item.retryCount ?? 0) + (expired ? 0 : 1),
      lastError: res.error ?? "retry_failed",
      updatedAt: now,
    };

    if (!expired && updated.retryCount < D1_MAX_RETRIES) {
      toRequeue.push({ claimId, item: updated });
      continue;
    }

    if (
      !(await moveClaim(claimId, d1Key("deadletter"), updated, D1_DEADLETTER_CAP, D1_DEADLETTER_TTL_S))
    ) {
      continue; // still inflight — retried later
    }
    stats.deadLettered++;
    newlyDeadLettered.push(updated);
    if (!expiredBudget()) {
      await sendD1Op("recordOutboxEvent", outboxMeta(updated, "dead_letter"), callOptions());
    }
  }

  // Requeue after the loop so we don't spin on the same items.
  for (const { claimId, item } of toRequeue) {
    if (await moveClaim(claimId, d1Key("retry"), item, D1_RETRY_CAP, D1_RETRY_TTL_S)) {
      stats.requeued++;
    }
  }

  if (Date.now() < deadline) {
    try {
      stats.dropped = await store().dropped();
    } catch {
      // reporting only
    }
  }

  if (newlyDeadLettered.length > 0) {
    await alertDeveloperDeadLetters(newlyDeadLettered, deadline - Date.now());
  }
}

async function alertDeveloperDeadLetters(items: D1RetryEvent[], remainingMs: number): Promise<void> {
  const apiKey = process.env.DEV_ALERT_RESEND_API_KEY;
  const to = process.env.DEV_ALERT_EMAIL;
  if (!apiKey || !to) return;
  if (remainingMs < MIN_ALERT_BUDGET_MS) {
    console.error(`[d1-mirror] ALERT ${items.length} dead-lettered event(s); no time left to email`);
    return;
  }

  try {
    const lines = items.map(
      (it) =>
        `• [${it.tabName}] ${it.op} (sheet=${it.spreadsheetId}, key=${redactKey(it.entityKey)}, rev=${it.payload?.sourceRev ?? 0}, retries=${it.retryCount}): ${errorCode(it.lastError)}`
    );
    const html = `<p>พบงานสำรองข้อมูล Cloudflare D1 ล้มเหลวครบ ${D1_MAX_RETRIES} ครั้งหรือค้างเกิน 7 วัน และย้ายเข้า dead-letter queue (${items.length} รายการ):</p><pre style="white-space: pre-wrap; font-size: 13px;">${escapeHtml(lines.join("\n"))}</pre><p>ข้อมูลหลักใน Google Sheet ยังปลอดภัย สามารถรัน <code>scripts/d1-backfill.mjs</code> เพื่อซิงก์ย้อนหลังได้</p>`;
    await sendEmail(
      apiKey,
      to,
      `[ระบบเช็คชื่อ] D1 Dual-Write dead-letter (${items.length} รายการ)`,
      html,
      AbortSignal.timeout(remainingMs)
    );
  } catch (err) {
    console.error("[d1-mirror] failed to send dead-letter developer alert", err);
  }
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}
