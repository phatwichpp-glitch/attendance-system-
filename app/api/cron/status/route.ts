import { NextResponse } from "next/server";
import { getSchedulerStatus } from "@/lib/scheduler-health";
import { listKnownAdminEmails, getAdminTokenStatus } from "@/lib/token-registry";

// Public, read-only heartbeat of the auto-open scheduler: when the last tick ran and
// whether that's stale (> 3 min), plus how many admins' Google tokens the scheduler
// can still use. Lets the operator confirm auto-open will work without signing in or
// having Redis credentials. Exposes only a timestamp and counts — no emails, no
// secrets. Public via the existing /api/cron prefix in proxy.ts.
export const dynamic = "force-dynamic";

// Token counts cost one Redis read per admin — cache them so hammering this public
// endpoint can't burn the Upstash quota.
const TOKEN_CACHE_MS = 60_000;
let tokenCache: { at: number; counts: Record<string, number> } | null = null;

async function tokenCounts(): Promise<Record<string, number> | null> {
  if (tokenCache && Date.now() - tokenCache.at < TOKEN_CACHE_MS) return tokenCache.counts;
  try {
    const emails = await listKnownAdminEmails();
    const statuses = await Promise.all(emails.map((e) => getAdminTokenStatus(e)));
    const counts: Record<string, number> = { ok: 0, invalid: 0, unknown: 0 };
    for (const s of statuses) counts[s] = (counts[s] ?? 0) + 1;
    tokenCache = { at: Date.now(), counts };
    return counts;
  } catch (e) {
    console.error("[cron/status] token counts failed", e);
    return null;
  }
}

export async function GET() {
  const [{ lastTickAt, stale, inSchedule }, tokens] = await Promise.all([getSchedulerStatus(), tokenCounts()]);
  return NextResponse.json(
    {
      lastTickAt: lastTickAt ? new Date(lastTickAt).toISOString() : null,
      ageSeconds: lastTickAt ? Math.round((Date.now() - lastTickAt) / 1000) : null,
      stale,
      // false = outside the cron's configured hours (06:00–20:59 Mon–Fri, Bangkok) —
      // no ticks are expected then, so an old lastTickAt is normal.
      inSchedule,
      // Admin accounts by Google-token health: "invalid" = auto-open is skipped for
      // that account until the teacher signs in again (Courses page shows a banner).
      tokens,
    },
    { headers: { "Cache-Control": "no-store" } }
  );
}
