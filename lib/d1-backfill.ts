// Read-only Google Sheets -> Cloudflare D1 chunked idempotent backfill & checksum verification.
//
// Core invariants:
//   - NEVER writes to Google Sheets (100% read-only on AttendanceDB).
//   - Reads audit_log!A2:I (all 9 columns, including actor).
//   - Chunked idempotent UPSERT via Worker Proxy `backfillChunk`, stamped with a
//     revision taken BEFORE the Sheet read, so newer live writes always win.
//   - A Sheets read error is an error, never an empty tab.
//   - Verification is read-only unless `writeState` is set.
//   - `ensureTeacherBackfillOnce` is strictly opt-in via D1_AUTO_BACKFILL_ENABLED=true.

import { getSheetsClient } from "@/lib/sheets";
import { getRedis } from "@/lib/redis";
import { isD1Enabled, sendD1Op } from "@/lib/d1-client";
import { d1Key, nextSourceRev } from "@/lib/d1-mirror";
import {
  SHEET_TABS,
  SheetTabName,
  sheetRowToObject,
  computeTabChecksumSync,
  canonicalTupleForRow,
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
const RECONCILE_CHUNK_SIZE = 200;

export interface TabVerifySummary {
  tab: SheetTabName;
  sheetRowCount: number;
  d1RowCount: number;
  sheetChecksum: string;
  d1Checksum: string;
  matched: boolean;
  status: "verified" | "drift" | "error";
  /** Extra Sheet rows sharing a primary key with another row. */
  sheetDuplicateKeys: number;
  /** D1 rows with no Sheet counterpart. */
  extraInD1: number;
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

type SheetData = Record<SheetTabName, Record<string, unknown>[]>;
type OpOptions = { timeoutMs: number; bypassEnabledFlag: boolean };

// The only tab that may legitimately not exist yet.
function isMissingOptionalTab(tab: SheetTabName, err: unknown): boolean {
  if (tab !== "audit_log") return false;
  // A real HTTP 400 is required: an error without a status is never "no tab".
  // The HTTP response's own status wins over whatever the wrapper put on `code`.
  const e = err as { code?: unknown; status?: unknown; response?: { status?: unknown }; message?: string };
  const status = [e?.response?.status, e?.status, e?.code].find((v) => typeof v === "number");
  return status === 400 && String(e?.message).includes("Unable to parse range");
}

async function readSheet(
  accessToken: string,
  spreadsheetId: string
): Promise<{ tabs: SheetData; missing: Set<SheetTabName> }> {
  const sheets = getSheetsClient(accessToken);
  const tabs = {} as SheetData;
  const missing = new Set<SheetTabName>();

  await Promise.all(
    SHEET_TABS.map(async (tab) => {
      let rawRows: string[][];
      try {
        const res = await sheets.spreadsheets.values.get({
          spreadsheetId,
          range: TAB_READ_RANGES[tab],
        });
        rawRows = (res.data.values ?? []) as string[][];
      } catch (err) {
        if (!isMissingOptionalTab(tab, err)) {
          throw new Error(
            `Sheet read failed on ${tab}: ${err instanceof Error ? err.message : String(err)}`
          );
        }
        missing.add(tab);
        rawRows = [];
      }
      tabs[tab] = rawRows
        .map((row) => sheetRowToObject(tab, row))
        .filter((obj): obj is Record<string, unknown> => obj !== null);
    })
  );

  return { tabs, missing };
}

/** Reads all 7 AttendanceDB tabs strictly read-only. Throws on any read error. */
export async function readAllTabsFromSheet(
  accessToken: string,
  spreadsheetId: string
): Promise<SheetData> {
  return (await readSheet(accessToken, spreadsheetId)).tabs;
}

const sheetKeys = (tab: SheetTabName, rows: Record<string, unknown>[]) =>
  new Set(rows.map((r) => canonicalTupleForRow(tab, r).key));

async function listD1Keys(
  spreadsheetId: string,
  tab: SheetTabName,
  opOpts: OpOptions
): Promise<Array<{ key: string; rev: number }>> {
  const res = await sendD1Op<{ keys?: Array<{ key: string; rev: number }> }>(
    "listKeys",
    { spreadsheetId, tab },
    opOpts
  );
  if (!res.ok || !res.data?.keys) throw new Error(`listKeys failed on ${tab}: ${res.error ?? "unknown"}`);
  return res.data.keys;
}

/**
 * Chunked idempotent backfill from Google Sheet (read-only) into Cloudflare D1,
 * followed by full 7-tab verification and sync_state update. With `reconcile`,
 * D1 rows absent from the Sheet (and not newer than the snapshot) are
 * tombstoned; without it they are only reported as drift.
 */
export async function backfillSpreadsheetToD1(
  accessToken: string,
  spreadsheetId: string,
  options?: {
    teacherEmail?: string;
    displayName?: string;
    chunkSize?: number;
    bypassEnabledFlag?: boolean;
    reconcile?: boolean;
  }
): Promise<BackfillResult> {
  const chunkSize = Math.max(1, Math.min(200, options?.chunkSize ?? DEFAULT_CHUNK_SIZE));
  const opOpts: OpOptions = {
    timeoutMs: BACKFILL_TIMEOUT_MS,
    bypassEnabledFlag: options?.bypassEnabledFlag ?? false,
  };
  const setTeacher = async (backfillStatus: string, lastBackfillAt = "") => {
    if (!options?.teacherEmail) return;
    await sendD1Op(
      "upsertTeacher",
      {
        spreadsheetId,
        teacherEmail: options.teacherEmail,
        displayName: options.displayName ?? "",
        backfillStatus,
        lastBackfillAt,
      },
      opOpts
    );
  };

  await setTeacher("running");
  try {
    const sourceRev = await nextSourceRev(spreadsheetId);
    const { tabs: allTabs, missing } = await readSheet(accessToken, spreadsheetId);
    let totalRowsUpserted = 0;

    for (const tab of SHEET_TABS) {
      const rows = allTabs[tab];
      for (let i = 0; i < rows.length; i += chunkSize) {
        const chunk = rows.slice(i, i + chunkSize);
        const res = await sendD1Op(
          "backfillChunk",
          { spreadsheetId, tab, rows: chunk, sourceRev },
          opOpts
        );
        if (!res.ok) {
          throw new Error(`Backfill chunk failed on ${tab}[${i}..${i + chunk.length}]: ${res.error ?? "unknown"}`);
        }
        totalRowsUpserted += chunk.length;
      }

      if (!options?.reconcile || missing.has(tab)) continue;
      const keys = sheetKeys(tab, rows);
      const extra = (await listD1Keys(spreadsheetId, tab, opOpts))
        .filter((k) => !keys.has(k.key) && k.rev <= sourceRev)
        .map((k) => k.key);
      for (let i = 0; i < extra.length; i += RECONCILE_CHUNK_SIZE) {
        const res = await sendD1Op(
          "reconcileDelete",
          { spreadsheetId, tab, keys: extra.slice(i, i + RECONCILE_CHUNK_SIZE), sourceRev },
          opOpts
        );
        if (!res.ok) throw new Error(`Reconcile failed on ${tab}: ${res.error ?? "unknown"}`);
      }
    }

    const verified = await verifyTabsAgainstD1(spreadsheetId, allTabs, opOpts, true);
    await setTeacher(verified.allMatched ? "verified" : "error", new Date().toISOString());

    return {
      ok: verified.allMatched,
      spreadsheetId,
      totalRowsUpserted,
      tabs: verified.tabs,
    };
  } catch (err) {
    await setTeacher("error");
    throw err;
  }
}

/** Compares all 7 tabs against D1. Read-only unless `writeState` is set. */
export async function verifySpreadsheetAgainstD1(
  accessToken: string,
  spreadsheetId: string,
  options?: { bypassEnabledFlag?: boolean; writeState?: boolean }
): Promise<VerifyResult> {
  const allTabs = await readAllTabsFromSheet(accessToken, spreadsheetId);
  return verifyTabsAgainstD1(
    spreadsheetId,
    allTabs,
    { timeoutMs: BACKFILL_TIMEOUT_MS, bypassEnabledFlag: options?.bypassEnabledFlag ?? false },
    options?.writeState ?? false
  );
}

async function verifyTabsAgainstD1(
  spreadsheetId: string,
  allTabs: SheetData,
  opOpts: OpOptions,
  writeState: boolean
): Promise<VerifyResult> {
  const tabs = {} as Record<SheetTabName, TabVerifySummary>;
  let allMatched = true;
  const now = new Date().toISOString();

  for (const tab of SHEET_TABS) {
    const rows = allTabs[tab];
    const local = computeTabChecksumSync(tab, rows);
    const sheetDuplicateKeys = rows.length - local.rowCount;
    const remote = await sendD1Op<{ rowCount?: number; checksum?: string }>(
      "verifyTab",
      { spreadsheetId, tab },
      opOpts
    );

    const d1RowCount = remote.ok ? Number(remote.data?.rowCount ?? 0) : -1;
    const d1Checksum = remote.ok ? String(remote.data?.checksum ?? "") : "";
    const matched =
      remote.ok &&
      sheetDuplicateKeys === 0 &&
      d1RowCount === local.rowCount &&
      d1Checksum === local.checksum;
    if (!matched) allMatched = false;

    let extraInD1 = 0;
    if (remote.ok && !matched) {
      const keys = sheetKeys(tab, rows);
      extraInD1 = (await listD1Keys(spreadsheetId, tab, opOpts)).filter((k) => !keys.has(k.key)).length;
    }

    const status = matched ? "verified" : remote.ok ? "drift" : "error";
    const error = remote.ok ? undefined : (remote.error ?? "verify_failed");
    tabs[tab] = {
      tab,
      sheetRowCount: local.rowCount,
      d1RowCount,
      sheetChecksum: local.checksum,
      d1Checksum,
      matched,
      status,
      sheetDuplicateKeys,
      extraInD1,
      ...(error ? { error } : {}),
    };

    if (!writeState) continue;
    await sendD1Op(
      "upsertSyncState",
      {
        spreadsheetId,
        tabName: tab,
        sheetRowCount: local.rowCount,
        d1RowCount: Math.max(0, d1RowCount),
        checksumSha256: d1Checksum || local.checksum,
        status,
        lastSyncedAt: now,
        lastCheckedAt: now,
        lastError: matched
          ? ""
          : (error ??
            `mismatch sheet(${local.rowCount}) vs d1(${d1RowCount}), duplicates=${sheetDuplicateKeys}, extraInD1=${extraInD1}`),
      },
      opOpts
    );
  }

  return { allMatched, spreadsheetId, tabs };
}

// In-process guard for single-process hosts when Redis is not configured
// Keyed by resolved d1Key(...) so changing D1_REDIS_PREFIX isolates state cleanly.
const backfilledInProcess = new Set<string>();
const requestedInProcess = new Set<string>();
const needsBackfillKey = (id: string) => d1Key(`needs-backfill:${id}`);

/** Asks the next scheduler tick to backfill again (e.g. after a duplicate-file merge). */
export async function requestBackfill(spreadsheetId: string): Promise<void> {
  const needsKey = needsBackfillKey(spreadsheetId);
  const doneKey = d1Key(`backfilled:${spreadsheetId}`);
  requestedInProcess.add(needsKey);
  backfilledInProcess.delete(doneKey);
  await getRedis()?.set(needsKey, "1", { ex: BACKFILL_DONE_TTL_S });
}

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

  const redis = getRedis();

  try {
    const needsKey = needsBackfillKey(spreadsheetId);
    const doneKey = d1Key(`backfilled:${spreadsheetId}`);
    const lockKey = d1Key(`backfill-lock:${spreadsheetId}`);

    const requested =
      requestedInProcess.has(needsKey) ||
      Boolean(await redis?.get(needsKey));

    if (!requested) {
      if (backfilledInProcess.has(doneKey)) {
        return { ran: false, reason: "already_verified_local" };
      }
      if (redis && (await redis.get(doneKey))) {
        backfilledInProcess.add(doneKey);
        return { ran: false, reason: "already_verified_redis" };
      }

      // Check D1 teacher status first so we don't re-read Sheets after Redis eviction
      const statusRes = await sendD1Op<{
        teacher?: { backfill_status?: string } | null;
      }>("getTeacherStatus", { spreadsheetId });
      if (statusRes.ok && statusRes.data?.teacher?.backfill_status === "verified") {
        backfilledInProcess.add(doneKey);
        if (redis) {
          await redis.set(doneKey, "1", { ex: BACKFILL_DONE_TTL_S }).catch(() => {});
        }
        return { ran: false, reason: "already_verified_d1" };
      }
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
      backfilledInProcess.add(doneKey);
      requestedInProcess.delete(needsKey);
      if (redis) {
        await redis.set(doneKey, "1", { ex: BACKFILL_DONE_TTL_S }).catch(() => {});
        await redis.del(needsKey).catch(() => {});
      }
    }
    return { ran: true, ok: res.ok };
  } catch (err) {
    console.error(`[d1-backfill] ensureTeacherBackfillOnce(${spreadsheetId}) failed`, err);
    return { ran: false, reason: "error", ok: false };
  }
}
