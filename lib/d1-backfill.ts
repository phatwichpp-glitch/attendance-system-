// Read-only Google Sheets -> Cloudflare D1 chunked idempotent backfill & checksum verification.
//
// Core invariants:
//   - NEVER writes to Google Sheets (100% read-only on AttendanceDB).
//   - Reads audit_log!A2:I (all 9 columns, including actor).
//   - Chunked idempotent UPSERT via Worker Proxy `backfillChunk` (re-running
//     multiple times never duplicates rows).
//   - `ensureTeacherBackfillOnce` is strictly opt-in via D1_AUTO_BACKFILL_ENABLED=true.

import { getSheetsClient } from "@/lib/sheets";
import { getRedis } from "@/lib/redis";
import { isD1Enabled, sendD1Op } from "@/lib/d1-client";
import {
  SHEET_TABS,
  SheetTabName,
  sheetRowToObject,
  computeTabChecksumSync,
} from "@/lib/d1-canonical";

const TAB_READ_RANGES: Record<SheetTabName, string> = {
  courses: "courses!A2:F",
  students: "students!A2:F",
  sessions: "sessions!A2:Z",
  attendance: "attendance!A2:Z",
  semester_config: "semester_config!A2:R",
  academic_calendar: "academic_calendar!A2:E",
  audit_log: "audit_log!A2:I",
};

const DEFAULT_CHUNK_SIZE = 100;
const BACKFILL_TIMEOUT_MS = 8000;
const BACKFILL_LOCK_TTL_S = 300;
const BACKFILL_DONE_TTL_S = 365 * 24 * 60 * 60;

export interface TabVerifySummary {
  tab: SheetTabName;
  sheetRowCount: number;
  d1RowCount: number;
  sheetChecksum: string;
  d1Checksum: string;
  matched: boolean;
  error?: string;
}

export interface BackfillResult {
  ok: boolean;
  spreadsheetId: string;
  totalRowsUpserted: number;
  tabs: Record<SheetTabName, TabVerifySummary>;
}

export interface VerifyResult {
  allMatched: boolean;
  spreadsheetId: string;
  tabs: Record<SheetTabName, TabVerifySummary>;
}

/** Reads all 7 AttendanceDB tabs strictly read-only. Missing optional tabs yield []. */
export async function readAllTabsFromSheet(
  accessToken: string,
  spreadsheetId: string
): Promise<Record<SheetTabName, Record<string, unknown>[]>> {
  const sheets = getSheetsClient(accessToken);
  const result = {} as Record<SheetTabName, Record<string, unknown>[]>;

  await Promise.all(
    SHEET_TABS.map(async (tab) => {
      try {
        const res = await sheets.spreadsheets.values.get({
          spreadsheetId,
          range: TAB_READ_RANGES[tab],
        });
        const rawRows = (res.data.values ?? []) as string[][];
        const parsed: Record<string, unknown>[] = [];
        for (const row of rawRows) {
          const obj = sheetRowToObject(tab, row);
          if (obj) parsed.push(obj);
        }
        result[tab] = parsed;
      } catch {
        // Optional tabs (semester_config, academic_calendar, audit_log) may not exist yet
        result[tab] = [];
      }
    })
  );

  return result;
}

/**
 * Chunked idempotent backfill from Google Sheet (read-only) into Cloudflare D1,
 * followed by full 7-tab SHA-256 checksum verification and sync_state update.
 */
export async function backfillSpreadsheetToD1(
  accessToken: string,
  spreadsheetId: string,
  options?: {
    teacherEmail?: string;
    displayName?: string;
    chunkSize?: number;
    bypassEnabledFlag?: boolean;
  }
): Promise<BackfillResult> {
  const chunkSize = Math.max(1, Math.min(200, options?.chunkSize ?? DEFAULT_CHUNK_SIZE));
  const opOpts = {
    timeoutMs: BACKFILL_TIMEOUT_MS,
    bypassEnabledFlag: options?.bypassEnabledFlag ?? false,
  };

  if (options?.teacherEmail) {
    await sendD1Op(
      "upsertTeacher",
      {
        spreadsheetId,
        teacherEmail: options.teacherEmail,
        displayName: options.displayName ?? "",
        backfillStatus: "running",
      },
      opOpts
    );
  }

  const allTabs = await readAllTabsFromSheet(accessToken, spreadsheetId);
  let totalRowsUpserted = 0;

  for (const tab of SHEET_TABS) {
    const rows = allTabs[tab];
    for (let i = 0; i < rows.length; i += chunkSize) {
      const chunk = rows.slice(i, i + chunkSize);
      const res = await sendD1Op(
        "backfillChunk",
        { spreadsheetId, tab, rows: chunk },
        opOpts
      );
      if (!res.ok) {
        throw new Error(`Backfill chunk failed on ${tab}[${i}..${i + chunk.length}]: ${res.error ?? "unknown"}`);
      }
      totalRowsUpserted += chunk.length;
    }
  }

  const verified = await verifyTabsAgainstD1(spreadsheetId, allTabs, opOpts);

  if (options?.teacherEmail) {
    await sendD1Op(
      "upsertTeacher",
      {
        spreadsheetId,
        teacherEmail: options.teacherEmail,
        displayName: options.displayName ?? "",
        backfillStatus: verified.allMatched ? "verified" : "error",
        lastBackfillAt: new Date().toISOString(),
      },
      opOpts
    );
  }

  return {
    ok: verified.allMatched,
    spreadsheetId,
    totalRowsUpserted,
    tabs: verified.tabs,
  };
}

/** Compares all 7 tabs in Google Sheet (read-only) against D1 row counts & SHA-256 checksums. */
export async function verifySpreadsheetAgainstD1(
  accessToken: string,
  spreadsheetId: string,
  options?: { bypassEnabledFlag?: boolean }
): Promise<VerifyResult> {
  const allTabs = await readAllTabsFromSheet(accessToken, spreadsheetId);
  return verifyTabsAgainstD1(spreadsheetId, allTabs, {
    timeoutMs: BACKFILL_TIMEOUT_MS,
    bypassEnabledFlag: options?.bypassEnabledFlag ?? false,
  });
}

async function verifyTabsAgainstD1(
  spreadsheetId: string,
  allTabs: Record<SheetTabName, Record<string, unknown>[]>,
  opOpts: { timeoutMs: number; bypassEnabledFlag: boolean }
): Promise<VerifyResult> {
  const tabs = {} as Record<SheetTabName, TabVerifySummary>;
  let allMatched = true;
  const now = new Date().toISOString();

  for (const tab of SHEET_TABS) {
    const local = computeTabChecksumSync(tab, allTabs[tab]);
    const remote = await sendD1Op<{ rowCount?: number; checksum?: string }>(
      "verifyTab",
      { spreadsheetId, tab },
      opOpts
    );

    if (!remote.ok || !remote.data) {
      allMatched = false;
      const errMsg = remote.error ?? "verify_failed";
      tabs[tab] = {
        tab,
        sheetRowCount: local.rowCount,
        d1RowCount: -1,
        sheetChecksum: local.checksum,
        d1Checksum: "",
        matched: false,
        error: errMsg,
      };
      await sendD1Op(
        "upsertSyncState",
        {
          spreadsheetId,
          tabName: tab,
          sheetRowCount: local.rowCount,
          d1RowCount: 0,
          checksumSha256: local.checksum,
          status: "error",
          lastSyncedAt: now,
          lastCheckedAt: now,
          lastError: errMsg,
        },
        opOpts
      );
      continue;
    }

    const d1RowCount = Number(remote.data.rowCount ?? 0);
    const d1Checksum = String(remote.data.checksum ?? "");
    const matched = d1RowCount === local.rowCount && d1Checksum === local.checksum;
    if (!matched) allMatched = false;

    tabs[tab] = {
      tab,
      sheetRowCount: local.rowCount,
      d1RowCount,
      sheetChecksum: local.checksum,
      d1Checksum,
      matched,
    };

    await sendD1Op(
      "upsertSyncState",
      {
        spreadsheetId,
        tabName: tab,
        sheetRowCount: local.rowCount,
        d1RowCount,
        checksumSha256: d1Checksum,
        status: matched ? "verified" : "drift",
        lastSyncedAt: now,
        lastCheckedAt: now,
        lastError: matched
          ? ""
          : `mismatch sheet(${local.rowCount}) vs d1(${d1RowCount})`,
      },
      opOpts
    );
  }

  return { allMatched, spreadsheetId, tabs };
}

// In-process guard for single-process hosts when Redis is not configured
const backfilledInProcess = new Set<string>();

/**
 * Opt-in one-time automatic backfill per teacher (0 clicks, 0 files for teachers).
 * Strictly gated by `D1_AUTO_BACKFILL_ENABLED === "true"` AND `isD1Enabled()`.
 * Default is OFF so production rollout never triggers unexpected Sheets API spikes.
 */
export async function ensureTeacherBackfillOnce(
  accessToken: string,
  spreadsheetId: string,
  teacherEmail: string
): Promise<{ ran: boolean; reason?: string; ok?: boolean }> {
  if (process.env.D1_AUTO_BACKFILL_ENABLED !== "true" || !isD1Enabled()) {
    return { ran: false, reason: "disabled" };
  }

  if (backfilledInProcess.has(spreadsheetId)) {
    return { ran: false, reason: "already_verified_local" };
  }

  const redis = getRedis();
  const doneKey = `attendance:d1:backfilled:${spreadsheetId}`;
  const lockKey = `attendance:d1:backfill-lock:${spreadsheetId}`;

  try {
    if (redis) {
      const done = await redis.get(doneKey);
      if (done) {
        backfilledInProcess.add(spreadsheetId);
        return { ran: false, reason: "already_verified_redis" };
      }
    }

    // Check D1 teacher status first so we don't re-read Sheets after Redis eviction
    const statusRes = await sendD1Op<{
      teacher?: { backfill_status?: string } | null;
    }>("getTeacherStatus", { spreadsheetId });
    if (statusRes.ok && statusRes.data?.teacher?.backfill_status === "verified") {
      backfilledInProcess.add(spreadsheetId);
      if (redis) {
        await redis.set(doneKey, "1", { ex: BACKFILL_DONE_TTL_S }).catch(() => {});
      }
      return { ran: false, reason: "already_verified_d1" };
    }

    if (redis) {
      const acquired = await redis.set(lockKey, Date.now(), {
        nx: true,
        ex: BACKFILL_LOCK_TTL_S,
      });
      if (!acquired) return { ran: false, reason: "lock_held" };
    }

    const res = await backfillSpreadsheetToD1(accessToken, spreadsheetId, {
      teacherEmail,
    });
    if (res.ok) {
      backfilledInProcess.add(spreadsheetId);
      if (redis) {
        await redis.set(doneKey, "1", { ex: BACKFILL_DONE_TTL_S }).catch(() => {});
      }
    }
    return { ran: true, ok: res.ok };
  } catch (err) {
    console.error(`[d1-backfill] ensureTeacherBackfillOnce(${spreadsheetId}) failed`, err);
    return { ran: false, reason: "error", ok: false };
  }
}
