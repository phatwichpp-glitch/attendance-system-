import { NextRequest, NextResponse } from "next/server";
import { timingSafeEqual } from "crypto";
import { runSchedulerTick } from "@/lib/scheduler";
import { flushD1RetryQueue } from "@/lib/d1-mirror";

// Serverless replacement for the in-process setInterval (which cannot survive on
// Vercel — see instrumentation.ts): an external cron (cron-job.org, or Vercel Cron
// on a paid plan) hits this route every minute. Public path in proxy.ts; auth is
// CRON_SECRET instead of a session, accepted as either
//   Authorization: Bearer <secret>   (what Vercel Cron sends automatically)
//   ?key=<secret>                    (easier to configure on cron-job.org)
// Duplicate/overlapping triggers are collapsed by the Redis lock inside
// runSchedulerTick, so an over-eager cron cannot double-open sessions.

export const maxDuration = 60; // seconds — a tick does several Sheets round-trips per admin
const D1_FLUSH_BUDGET_MS = 12_000;
const D1_RESERVE_MS = 20_000;

function secretsMatch(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

export async function GET(req: NextRequest) {
  const secret = process.env.CRON_SECRET;
  if (!secret) {
    return NextResponse.json(
      { error: "CRON_SECRET is not configured on the server" },
      { status: 503 }
    );
  }

  const provided =
    req.headers.get("authorization")?.replace(/^Bearer\s+/i, "") ??
    req.nextUrl.searchParams.get("key") ??
    "";
  if (!secretsMatch(provided, secret)) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  const startedAt = Date.now();
  try {
    const result = await runSchedulerTick();
    // Best-effort drain of any failed D1 dual-write events queued in Redis.
    // Never fails the cron tick even if D1 or Redis is unavailable.
    let d1Retry: Awaited<ReturnType<typeof flushD1RetryQueue>> | undefined;
    try {
      // The replay always leaves at least D1_RESERVE_MS of maxDuration unused.
      const budgetMs = Math.min(
        D1_FLUSH_BUDGET_MS,
        startedAt + maxDuration * 1000 - D1_RESERVE_MS - Date.now()
      );
      if (budgetMs >= 1000) d1Retry = await flushD1RetryQueue({ maxItems: 10, budgetMs });
    } catch (d1Err) {
      console.error("[cron] d1 retry flush failed", d1Err);
    }
    return NextResponse.json(d1Retry && !d1Retry.skipped ? { ...result, d1Retry } : result);
  } catch (e) {
    console.error("[cron] tick failed", e);
    return NextResponse.json({ ran: false, error: "tick failed" }, { status: 500 });
  }
}
