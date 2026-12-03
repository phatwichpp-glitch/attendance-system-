import { NextResponse } from "next/server";
import { getSchedulerStatus } from "@/lib/scheduler-health";

// Public, read-only heartbeat of the auto-open scheduler: when the last tick ran and
// whether that's stale (> 3 min). Lets the operator confirm the external cron is
// alive without signing in as an admin (the Courses-page banner needs a session) or
// having Redis credentials. Exposes only the timestamp — no admins, no secrets.
// Public via the existing /api/cron prefix in proxy.ts.
export const dynamic = "force-dynamic";

export async function GET() {
  const { lastTickAt, stale, inSchedule } = await getSchedulerStatus();
  return NextResponse.json(
    {
      lastTickAt: lastTickAt ? new Date(lastTickAt).toISOString() : null,
      ageSeconds: lastTickAt ? Math.round((Date.now() - lastTickAt) / 1000) : null,
      stale,
      // false = outside the cron's configured hours (06:00–20:59 Mon–Fri, Bangkok) —
      // no ticks are expected then, so an old lastTickAt is normal.
      inSchedule,
    },
    { headers: { "Cache-Control": "no-store" } }
  );
}
