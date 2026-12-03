// Tracks the last time the scheduler tick actually executed, so the admin UI can
// detect a dead/misconfigured cron on Vercel (e.g. CRON_SECRET unset, or the
// external cron itself never configured) or a stalled in-process interval locally.
// Previously nothing surfaced this at all — auto-open could silently never run
// for an entire semester with no signal anywhere.

import { getRedis } from "@/lib/redis";
import { getBangkokNow } from "@/lib/schedule-time";

const LAST_TICK_KEY = "attendance:last-tick";
const STALE_AFTER_MS = 3 * 60_000; // the tick is expected every 1 minute

let memoryLastTick: number | null = null;

export async function recordTick(): Promise<void> {
  const now = Date.now();
  const redis = getRedis();
  if (redis) {
    await redis.set(LAST_TICK_KEY, now);
    return;
  }
  memoryLastTick = now;
}

// When the external cron is configured to fire (cron-job.org job: "* 6-20 * * 1-5",
// Asia/Bangkok — every minute 06:00–20:59, Mon–Fri; confirmed 2026-12-03). Outside
// this window no ticks are expected, so a quiet heartbeat isn't a fault and the
// admin banner mustn't cry wolf every night and weekend. Keep in sync with the job;
// if classes ever move to the weekend, widen both together.
const CRON_DAYS = [1, 2, 3, 4, 5];
const CRON_FIRST_HOUR = 6;
const CRON_LAST_HOUR = 20;

/** Is `at` inside the external cron's firing window (plus the stale grace after its start)? */
export function isWithinCronSchedule(at: Date = new Date()): boolean {
  const { dayOfWeek, hhmm } = getBangkokNow(at);
  const minutes = parseInt(hhmm.slice(0, 2), 10) * 60 + parseInt(hhmm.slice(3, 5), 10);
  const graceMin = Math.ceil(STALE_AFTER_MS / 60_000);
  return CRON_DAYS.includes(dayOfWeek)
    && minutes >= CRON_FIRST_HOUR * 60 + graceMin       // first ticks need a moment to land
    && minutes < (CRON_LAST_HOUR + 1) * 60;
}

export async function getSchedulerStatus(): Promise<{ lastTickAt: number | null; stale: boolean; inSchedule: boolean }> {
  const redis = getRedis();
  const lastTickAt = redis ? await redis.get<number>(LAST_TICK_KEY) : memoryLastTick;
  const inSchedule = isWithinCronSchedule();
  const overdue = !lastTickAt || Date.now() - lastTickAt > STALE_AFTER_MS;
  // Only a fault while the cron is supposed to be firing.
  return { lastTickAt: lastTickAt ?? null, stale: inSchedule && overdue, inSchedule };
}
