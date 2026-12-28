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
//     `attendance:d1:inflight` and removes them only after D1 (or the dead-letter
//     list) has accepted them; a crashed claim is requeued after 2 minutes.

import { after } from "next/server";
import { getRedis } from "@/lib/redis";
import { getD1TimeoutMs, isD1Enabled, sendD1Op } from "@/lib/d1-client";
import { sendEmail } from "@/lib/email-notify";

export const D1_RETRY_KEY = "attendance:d1:retry";
export const D1_DEADLETTER_KEY = "attendance:d1:deadletter";
export const D1_RETRY_TTL_S = 7 * 24 * 60 * 60; // 7 days
export const D1_DEADLETTER_TTL_S = 30 * 24 * 60 * 60; // 30 days
export const D1_RETRY_CAP = 1000;
export const D1_DEADLETTER_CAP = 500;
export const D1_MAX_RETRIES = 5;
export const D1_INFLIGHT_KEY = "attendance:d1:inflight";
export const D1_LEASE_KEY = "attendance:d1:lease";
export const D1_DROPPED_KEY = "attendance:d1:dropped";
export const D1_REV_KEY_PREFIX = "attendance:d1:rev:";
export const D1_STALE_INFLIGHT_MS = 120_000;
export const D1_MAX_EVENT_AGE_MS = D1_RETRY_TTL_S * 1000;
const MIN_CALL_BUDGET_MS = 500;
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

/** The slice of the Upstash client the queue uses. */
interface QueueStore {
  lpush(key: string, value: string): Promise<number>;
  rpush(key: string, value: string): Promise<number>;
  ltrim(key: string, start: number, stop: number): Promise<unknown>;
  expire(key: string, seconds: number): Promise<unknown>;
  lmove(from: string, to: string, fromEnd: "right", toEnd: "left"): Promise<unknown>;
  lrem(key: string, count: number, value: string): Promise<unknown>;
  lrange(key: string, start: number, stop: number): Promise<unknown[]>;
  hset(key: string, fields: Record<string, number>): Promise<unknown>;
  hget(key: string, field: string): Promise<unknown>;
  hdel(key: string, field: string): Promise<unknown>;
  incrby(key: string, by: number): Promise<number>;
  get(key: string): Promise<unknown>;
}

// In-process fallback used ONLY when D1 fails and Upstash Redis is not
// configured (local dev). Never touched when D1 succeeds or is disabled.
const memLists = new Map<string, string[]>();
const memHash = new Map<string, number>();
const memCounters = new Map<string, number>();
const memList = (key: string) => {
  let list = memLists.get(key);
  if (!list) memLists.set(key, (list = []));
  return list;
};
const memoryStore: QueueStore = {
  lpush: async (k, v) => memList(k).unshift(v),
  rpush: async (k, v) => memList(k).push(v),
  ltrim: async (k, start, stop) => memLists.set(k, memList(k).slice(start, stop + 1)),
  expire: async () => 1,
  lmove: async (from, to) => {
    const v = memList(from).pop();
    if (v !== undefined) memList(to).unshift(v);
    return v ?? null;
  },
  lrem: async (k, _count, v) => {
    const i = memList(k).indexOf(v);
    if (i >= 0) memList(k).splice(i, 1);
  },
  lrange: async (k) => [...memList(k)],
  hset: async (k, fields) => {
    for (const [f, v] of Object.entries(fields)) memHash.set(`${k}:${f}`, v);
  },
  hget: async (k, f) => memHash.get(`${k}:${f}`) ?? null,
  hdel: async (k, f) => memHash.delete(`${k}:${f}`),
  incrby: async (k, by) => {
    const next = (memCounters.get(k) ?? 0) + by;
    memCounters.set(k, next);
    return next;
  },
  get: async (k) => memCounters.get(k) ?? null,
};

const store = (): QueueStore => (getRedis() as unknown as QueueStore | null) ?? memoryStore;

export function getMemoryD1Queues(): { retry: string[]; inflight: string[]; deadLetter: string[] } {
  return {
    retry: memList(D1_RETRY_KEY),
    inflight: memList(D1_INFLIGHT_KEY),
    deadLetter: memList(D1_DEADLETTER_KEY),
  };
}

export function clearMemoryD1Queues(): void {
  memLists.clear();
  memHash.clear();
  memCounters.clear();
}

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
        await redis.eval(REV_SCRIPT, [`${D1_REV_KEY_PREFIX}${spreadsheetId}`], [String(floor)])
      );
    }
  } catch (err) {
    console.error("[d1-mirror] revision counter unavailable — using clock", err);
  }
  lastLocalRev = Math.max(lastLocalRev + 1, floor);
  return lastLocalRev;
}

/** Upstash parses JSON replies; turn them back into the exact stored string. */
const asRaw = (v: unknown) => (typeof v === "string" ? v : JSON.stringify(v));

/** Returns false when the item could not be stored (caller must keep its copy). */
async function enqueueItem(
  key: string,
  cap: number,
  ttlS: number,
  serialized: string,
  end: "head" | "tail" = "head"
): Promise<boolean> {
  try {
    const q = store();
    const length = end === "head" ? await q.lpush(key, serialized) : await q.rpush(key, serialized);
    // Never trim after a tail push (recovered item): the trim would cut the very
    // item just stored. The next head push brings the list back under the cap.
    if (end === "head" && length > cap) {
      await q.ltrim(key, 0, cap - 1);
      await q.incrby(D1_DROPPED_KEY, length - cap);
      console.error(`[d1-mirror] ${key} over cap ${cap} — dropped ${length - cap}`);
    }
    await q.expire(key, ttlS);
    return true;
  } catch (err) {
    console.error(`[d1-mirror] failed to enqueue to ${key}`, err);
    return false;
  }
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
    await enqueueItem(
      D1_RETRY_KEY,
      D1_RETRY_CAP,
      D1_RETRY_TTL_S,
      JSON.stringify(failedEvent)
    );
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

  // Assigned before anything is deferred, so revisions follow Sheet write order.
  const sourceRev = await nextSourceRev(meta.spreadsheetId);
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
 * Puts claims older than `maxAgeMs` (a flush that crashed or was cut off) back at
 * the front of the retry queue. Replaying is safe: writes are revision-guarded.
 */
export async function requeueStaleInflight(maxAgeMs = D1_STALE_INFLIGHT_MS): Promise<number> {
  if (!isD1Enabled()) return 0;
  let recovered = 0;
  try {
    const q = store();
    for (const entry of await q.lrange(D1_INFLIGHT_KEY, 0, -1)) {
      const raw = asRaw(entry);
      const id = eventIdOf(raw);
      const claimedAt = Number((await q.hget(D1_LEASE_KEY, id)) ?? 0);
      if (!claimedAt) {
        // Claimed but the lease wasn't written yet (or never was): start its clock.
        await q.hset(D1_LEASE_KEY, { [id]: Date.now() });
        continue;
      }
      if (Date.now() - claimedAt < maxAgeMs) continue;
      if (!(await enqueueItem(D1_RETRY_KEY, D1_RETRY_CAP, D1_RETRY_TTL_S, raw, "tail"))) continue;
      await ack(raw);
      recovered++;
    }
  } catch (err) {
    console.error("[d1-mirror] failed to requeue stale inflight items", err);
  }
  return recovered;
}

function eventIdOf(raw: string): string {
  try {
    return String((JSON.parse(raw) as D1RetryEvent).eventId);
  } catch {
    return raw.slice(0, 80);
  }
}

async function claimRetryItem(): Promise<string | null> {
  try {
    const q = store();
    const entry = await q.lmove(D1_RETRY_KEY, D1_INFLIGHT_KEY, "right", "left");
    if (entry == null) return null;
    const raw = asRaw(entry);
    await q.hset(D1_LEASE_KEY, { [eventIdOf(raw)]: Date.now() });
    await q.expire(D1_INFLIGHT_KEY, D1_RETRY_TTL_S);
    return raw;
  } catch (err) {
    console.error("[d1-mirror] failed to claim from retry queue", err);
    return null;
  }
}

async function ack(raw: string): Promise<void> {
  try {
    const q = store();
    await q.lrem(D1_INFLIGHT_KEY, 1, raw);
    await q.hdel(D1_LEASE_KEY, eventIdOf(raw));
  } catch (err) {
    // Stays inflight and gets replayed later — harmless.
    console.error("[d1-mirror] failed to ack inflight item", err);
  }
}

const errorCode = (error: string) => error.split(":")[0].replace(/[^A-Za-z0-9_]/g, "_").slice(0, 64);

/** Metadata only — never the payload. */
function outboxMeta(e: D1RetryEvent, status: string): Record<string, unknown> {
  return {
    eventId: e.eventId,
    spreadsheetId: e.spreadsheetId,
    tableName: e.tabName,
    opName: e.op,
    recordKey: e.entityKey,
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
  const deadline = Date.now() + budgetMs;
  // Backstop for Redis/alert calls that have no timeout of their own. Anything
  // cut off stays inflight and is recovered by a later tick.
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    drainRetryQueue(stats, maxItems, deadline),
    new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        stats.timedOut = true;
        resolve();
      }, budgetMs);
    }),
  ]);
  clearTimeout(timer);
  return stats;
}

async function drainRetryQueue(
  stats: FlushRetryResult,
  maxItems: number,
  deadline: number
): Promise<void> {
  const remaining = () => deadline - Date.now();
  const callOptions = () => ({ timeoutMs: Math.min(getD1TimeoutMs(), Math.max(1, remaining())) });
  const toRequeue: Array<{ raw: string; item: D1RetryEvent }> = [];
  const newlyDeadLettered: D1RetryEvent[] = [];

  stats.recovered = await requeueStaleInflight();

  for (let i = 0; i < maxItems && remaining() >= MIN_CALL_BUDGET_MS; i++) {
    const raw = await claimRetryItem();
    if (!raw) break;

    let item: D1RetryEvent;
    try {
      item = JSON.parse(raw) as D1RetryEvent;
    } catch {
      await ack(raw); // drop corrupted entry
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
      await ack(raw);
      if (remaining() >= MIN_CALL_BUDGET_MS) {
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
      toRequeue.push({ raw, item: updated });
      continue;
    }

    const stored = await enqueueItem(
      D1_DEADLETTER_KEY,
      D1_DEADLETTER_CAP,
      D1_DEADLETTER_TTL_S,
      JSON.stringify(updated)
    );
    if (!stored) continue; // still inflight — retried later
    await ack(raw);
    stats.deadLettered++;
    newlyDeadLettered.push(updated);
    if (remaining() >= MIN_CALL_BUDGET_MS) {
      await sendD1Op("recordOutboxEvent", outboxMeta(updated, "dead_letter"), callOptions());
    }
  }

  // Requeue after the loop so we don't spin on them; ack only once stored.
  for (const { raw, item } of toRequeue) {
    if (await enqueueItem(D1_RETRY_KEY, D1_RETRY_CAP, D1_RETRY_TTL_S, JSON.stringify(item))) {
      await ack(raw);
      stats.requeued++;
    }
  }

  try {
    stats.dropped = Number((await store().get(D1_DROPPED_KEY)) ?? 0);
  } catch {
    // reporting only
  }

  if (newlyDeadLettered.length > 0) {
    await alertDeveloperDeadLetters(newlyDeadLettered);
  }
}

async function alertDeveloperDeadLetters(items: D1RetryEvent[]): Promise<void> {
  const apiKey = process.env.DEV_ALERT_RESEND_API_KEY;
  const to = process.env.DEV_ALERT_EMAIL;
  if (!apiKey || !to) return;

  try {
    const lines = items.map(
      (it) =>
        `• [${it.tabName}] ${it.op} (sheet=${it.spreadsheetId}, key=${it.entityKey}, rev=${it.payload?.sourceRev ?? 0}, retries=${it.retryCount}): ${errorCode(it.lastError)}`
    );
    const html = `<p>พบงานสำรองข้อมูล Cloudflare D1 ล้มเหลวครบ ${D1_MAX_RETRIES} ครั้งหรือค้างเกิน 7 วัน และย้ายเข้า dead-letter queue (${items.length} รายการ):</p><pre style="white-space: pre-wrap; font-size: 13px;">${escapeHtml(lines.join("\n"))}</pre><p>ข้อมูลหลักใน Google Sheet ยังปลอดภัย สามารถรัน <code>scripts/d1-backfill.mjs</code> เพื่อซิงก์ย้อนหลังได้</p>`;
    await sendEmail(
      apiKey,
      to,
      `[ระบบเช็คชื่อ] D1 Dual-Write dead-letter (${items.length} รายการ)`,
      html
    );
  } catch (err) {
    console.error("[d1-mirror] failed to send dead-letter developer alert", err);
  }
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}
