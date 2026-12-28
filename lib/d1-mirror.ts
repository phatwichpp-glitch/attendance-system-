// Fail-open dual-write mirror + Redis retry queue + dead-letter alerting.
//
// Core invariants:
//   - Google Sheet is ALWAYS written first; safeD1Mirror runs AFTER Sheet succeeds.
//   - When D1_DUAL_WRITE_ENABLED !== "true" (or D1 proxy env vars missing):
//     returns immediately with 0 HTTP calls and 0 Redis calls.
//   - Inside Next.js Route Handlers: uses `after()` from "next/server" so the
//     response is never delayed and Vercel keeps the invocation alive until done.
//   - Outside request scope (scheduler, CLI, tests): catches `after()` scope error
//     and runs directly under the 2s timeout, catching all errors (Fail-Open).
//   - On D1 error/timeout: pushes event to Upstash Redis `attendance:d1:retry`
//     (TTL 7 days, capped at 1000 items). Cron calls `flushD1RetryQueue(20)` to
//     replay failed events; after 5 failed retries, moves to `attendance:d1:deadletter`
//     and sends a best-effort alert via DEV_ALERT_EMAIL if configured.

import { after } from "next/server";
import { getRedis } from "@/lib/redis";
import { isD1Enabled, sendD1Op } from "@/lib/d1-client";
import { sendEmail } from "@/lib/email-notify";

export const D1_RETRY_KEY = "attendance:d1:retry";
export const D1_DEADLETTER_KEY = "attendance:d1:deadletter";
export const D1_RETRY_TTL_S = 7 * 24 * 60 * 60; // 7 days
export const D1_DEADLETTER_TTL_S = 30 * 24 * 60 * 60; // 30 days
export const D1_RETRY_CAP = 1000;
export const D1_DEADLETTER_CAP = 500;
export const D1_MAX_RETRIES = 5;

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
  skipped?: boolean;
}

// In-process fallback queues used ONLY when D1 fails and Upstash Redis is not
// configured (local dev / unit tests). Never touched when D1 succeeds or is disabled.
const memoryRetryQueue: string[] = [];
const memoryDeadLetterQueue: string[] = [];

export function getMemoryD1Queues(): { retry: string[]; deadLetter: string[] } {
  return { retry: memoryRetryQueue, deadLetter: memoryDeadLetterQueue };
}

export function clearMemoryD1Queues(): void {
  memoryRetryQueue.length = 0;
  memoryDeadLetterQueue.length = 0;
}

async function enqueueItem(
  key: string,
  cap: number,
  ttlS: number,
  serialized: string,
  memFallback: string[]
): Promise<void> {
  try {
    const redis = getRedis();
    if (redis) {
      await redis.lpush(key, serialized);
      await redis.ltrim(key, 0, cap - 1);
      await redis.expire(key, ttlS);
      return;
    }
    memFallback.unshift(serialized);
    if (memFallback.length > cap) memFallback.length = cap;
  } catch (err) {
    console.error(`[d1-mirror] failed to enqueue to ${key}`, err);
  }
}

async function popRetryItem(): Promise<string | null> {
  try {
    const redis = getRedis();
    if (redis) {
      const raw = await redis.rpop<string | Record<string, unknown>>(D1_RETRY_KEY);
      if (raw == null) return null;
      return typeof raw === "string" ? raw : JSON.stringify(raw);
    }
    return memoryRetryQueue.pop() ?? null;
  } catch (err) {
    console.error("[d1-mirror] failed to pop from retry queue", err);
    return null;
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
    };
    console.warn(
      `[d1-mirror] op=${event.op} failed (${failedEvent.lastError}) — queuing for retry`
    );
    await enqueueItem(
      D1_RETRY_KEY,
      D1_RETRY_CAP,
      D1_RETRY_TTL_S,
      JSON.stringify(failedEvent),
      memoryRetryQueue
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

  const now = new Date().toISOString();
  const event: D1RetryEvent = {
    eventId: crypto.randomUUID(),
    spreadsheetId: meta.spreadsheetId,
    tabName: meta.tabName,
    op,
    payload,
    entityKey: meta.entityKey ?? "",
    retryCount: 0,
    lastError: "",
    createdAt: now,
    updatedAt: now,
  };

  let scheduledWithAfter = false;
  try {
    after(async () => {
      await executeMirror(event);
    });
    scheduledWithAfter = true;
  } catch {
    // Called outside a Next.js request scope (e.g. scheduler, CLI script, tests).
    scheduledWithAfter = false;
  }

  if (!scheduledWithAfter) {
    await executeMirror(event);
  }
}

/**
 * Drains up to `limit` queued D1 events from `attendance:d1:retry`.
 * Called by `GET /api/cron/tick`. Events failing `D1_MAX_RETRIES` (5) times
 * are moved to `attendance:d1:deadletter` and trigger a best-effort developer alert.
 */
export async function flushD1RetryQueue(limit = 20): Promise<FlushRetryResult> {
  if (!isD1Enabled()) {
    return {
      processed: 0,
      succeeded: 0,
      requeued: 0,
      deadLettered: 0,
      skipped: true,
    };
  }

  let processed = 0;
  let succeeded = 0;
  let requeued = 0;
  let deadLettered = 0;
  const toRequeue: D1RetryEvent[] = [];
  const newlyDeadLettered: D1RetryEvent[] = [];

  for (let i = 0; i < limit; i++) {
    const raw = await popRetryItem();
    if (!raw) break;

    let item: D1RetryEvent;
    try {
      item = JSON.parse(raw) as D1RetryEvent;
    } catch {
      continue; // drop corrupted entry
    }

    processed++;
    const now = new Date().toISOString();
    const res = await sendD1Op(item.op, item.payload);

    if (res.ok) {
      succeeded++;
      // Best-effort outbox audit log in D1
      await sendD1Op("recordOutboxEvent", {
        eventId: item.eventId,
        spreadsheetId: item.spreadsheetId,
        tabName: item.tabName,
        opName: item.op,
        entityKey: item.entityKey,
        payloadJson: JSON.stringify(item.payload),
        retryCount: item.retryCount + 1,
        status: "resolved",
        lastError: "",
        createdAt: item.createdAt,
        updatedAt: now,
      });
      continue;
    }

    const nextRetryCount = (item.retryCount ?? 0) + 1;
    const updated: D1RetryEvent = {
      ...item,
      retryCount: nextRetryCount,
      lastError: res.error ?? "retry_failed",
      updatedAt: now,
    };

    if (nextRetryCount >= D1_MAX_RETRIES) {
      deadLettered++;
      newlyDeadLettered.push(updated);
      await enqueueItem(
        D1_DEADLETTER_KEY,
        D1_DEADLETTER_CAP,
        D1_DEADLETTER_TTL_S,
        JSON.stringify(updated),
        memoryDeadLetterQueue
      );
      // Best-effort outbox audit record if D1 happens to accept it
      await sendD1Op("recordOutboxEvent", {
        eventId: updated.eventId,
        spreadsheetId: updated.spreadsheetId,
        tabName: updated.tabName,
        opName: updated.op,
        entityKey: updated.entityKey,
        payloadJson: JSON.stringify(updated.payload),
        retryCount: updated.retryCount,
        status: "dead_letter",
        lastError: updated.lastError,
        createdAt: updated.createdAt,
        updatedAt: now,
      });
    } else {
      requeued++;
      toRequeue.push(updated);
    }
  }

  // Push still-retryable items back after the batch loop so we don't spin on them
  for (const item of toRequeue) {
    await enqueueItem(
      D1_RETRY_KEY,
      D1_RETRY_CAP,
      D1_RETRY_TTL_S,
      JSON.stringify(item),
      memoryRetryQueue
    );
  }

  if (newlyDeadLettered.length > 0) {
    await alertDeveloperDeadLetters(newlyDeadLettered);
  }

  return { processed, succeeded, requeued, deadLettered };
}

async function alertDeveloperDeadLetters(items: D1RetryEvent[]): Promise<void> {
  const apiKey = process.env.DEV_ALERT_RESEND_API_KEY;
  const to = process.env.DEV_ALERT_EMAIL;
  if (!apiKey || !to) return;

  try {
    const lines = items.map(
      (it) =>
        `• [${it.tabName}] ${it.op} (sheet=${it.spreadsheetId}, retries=${it.retryCount}): ${it.lastError}`
    );
    const html = `<p>พบงานสำรองข้อมูล Cloudflare D1 ล้มเหลวครบ ${D1_MAX_RETRIES} ครั้งและย้ายเข้า dead-letter queue (${items.length} รายการ):</p><pre style="white-space: pre-wrap; font-size: 13px;">${escapeHtml(lines.join("\n"))}</pre><p>ข้อมูลหลักใน Google Sheet ยังปลอดภัย สามารถรัน <code>scripts/d1-backfill.mjs</code> เพื่อซิงก์ย้อนหลังได้</p>`;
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
