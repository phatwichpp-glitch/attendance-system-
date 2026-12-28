#!/usr/bin/env node
// Comprehensive 5-Gate Verification Suite (Gates 2, 3, 4, 5) for Cloudflare D1 Dual-Write.
//
// Runs the REAL:
//   - cloudflare/d1-proxy/migrations/0001_init.sql on real SQLite (node:sqlite)
//   - cloudflare/d1-proxy/src/index.ts Worker Proxy over local HTTP
//   - lib/sheets.ts + lib/d1-client.ts + lib/d1-mirror.ts + lib/d1-backfill.ts
// against an in-memory Google Sheet and an in-memory Upstash Redis spy.
//
// Exit code 0 = all gates passed 100%.

import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { createJiti } from "jiti";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");
const importSafetyDir = path.join(here, "import-safety");

// ── In-memory Redis mock implementing Upstash Redis list/kv methods used by d1-mirror ──
const fakeRedisState = {
  lists: new Map(), // key -> string[]
  kv: new Map(),
  ttls: new Map(),
  calls: { lpush: 0, ltrim: 0, expire: 0, rpop: 0, get: 0, set: 0 },
  reset() {
    this.lists.clear();
    this.kv.clear();
    this.ttls.clear();
    for (const k of Object.keys(this.calls)) this.calls[k] = 0;
  },
};

const fakeRedisClient = {
  async lpush(key, value) {
    fakeRedisState.calls.lpush++;
    const arr = fakeRedisState.lists.get(key) ?? [];
    arr.unshift(String(value));
    fakeRedisState.lists.set(key, arr);
    return arr.length;
  },
  async ltrim(key, start, stop) {
    fakeRedisState.calls.ltrim++;
    const arr = fakeRedisState.lists.get(key) ?? [];
    const end = stop < 0 ? arr.length + stop + 1 : stop + 1;
    fakeRedisState.lists.set(key, arr.slice(start, end));
    return "OK";
  },
  async expire(key, seconds) {
    fakeRedisState.calls.expire++;
    fakeRedisState.ttls.set(key, seconds);
    return 1;
  },
  async rpop(key) {
    fakeRedisState.calls.rpop++;
    const arr = fakeRedisState.lists.get(key) ?? [];
    return arr.pop() ?? null;
  },
  async get(key) {
    fakeRedisState.calls.get++;
    return fakeRedisState.kv.get(key) ?? null;
  },
  async set(key, value, opts) {
    fakeRedisState.calls.set++;
    if (opts?.nx && fakeRedisState.kv.has(key)) return null;
    fakeRedisState.kv.set(key, value);
    if (opts?.ex) fakeRedisState.ttls.set(key, opts.ex);
    return "OK";
  },
};

// Write a tiny temporary CJS shim in memory via jiti alias? We'll use a clean helper file or global hook.
// Actually let's use fake-redis.cjs? No, fake-redis.cjs returns null! Let's create a tiny test-only redis shim in globalThis.
const redisShimPath = path.join(here, ".tmp-d1-test-redis.cjs");
fs.writeFileSync(
  redisShimPath,
  "module.exports = { getRedis: () => globalThis.__d1TestRedis ?? null, isRedisConfigured: () => Boolean(globalThis.__d1TestRedis) };\n"
);
globalThis.__d1TestRedis = fakeRedisClient;

process.on("exit", () => {
  try {
    fs.unlinkSync(redisShimPath);
  } catch { /* ignore */ }
});

// ── D1DatabaseLike adapter over real Node SQLite (node:sqlite) ──
function createSqliteD1Adapter(sqliteDb) {
  function makeStmt(sql, boundValues = []) {
    return {
      bind(...values) {
        return makeStmt(sql, values);
      },
      async first(colName) {
        const stmt = sqliteDb.prepare(sql);
        const row = stmt.get(...boundValues);
        if (!row) return null;
        return colName ? row[colName] : { ...row };
      },
      async run() {
        const stmt = sqliteDb.prepare(sql);
        const info = stmt.run(...boundValues);
        return {
          results: [],
          success: true,
          meta: {
            changes: Number(info.changes ?? 0),
            last_row_id: Number(info.lastInsertRowid ?? 0),
          },
        };
      },
      async all() {
        const stmt = sqliteDb.prepare(sql);
        const rows = stmt.all(...boundValues).map((r) => ({ ...r }));
        return { results: rows, success: true };
      },
      _sql: sql,
      _bound: boundValues,
    };
  }

  return {
    prepare(query) {
      return makeStmt(query);
    },
    async batch(statements) {
      sqliteDb.exec("BEGIN");
      try {
        const results = [];
        for (const s of statements) {
          results.push(await s.run());
        }
        sqliteDb.exec("COMMIT");
        return results;
      } catch (err) {
        sqliteDb.exec("ROLLBACK");
        throw err;
      }
    },
  };
}

// ── Load real modules via jiti ──
const jiti = createJiti(import.meta.url, {
  alias: {
    googleapis: path.join(importSafetyDir, "fake-googleapis.cjs"),
    "@/lib/redis": redisShimPath,
    "@/": root + "/",
  },
  moduleCache: true,
});

await jiti.import(path.join(importSafetyDir, "fake-googleapis.cjs"));
const fakeSheets = globalThis.__fakeSheets;
const sheetsMod = await jiti.import(path.join(root, "lib/sheets.ts"));
const d1ClientMod = await jiti.import(path.join(root, "lib/d1-client.ts"));
const d1MirrorMod = await jiti.import(path.join(root, "lib/d1-mirror.ts"));
const d1BackfillMod = await jiti.import(path.join(root, "lib/d1-backfill.ts"));
const workerIndexMod = await jiti.import(path.join(root, "cloudflare/d1-proxy/src/index.ts"));

// ── Start local HTTP server running the REAL Cloudflare Worker Proxy handler ──
const PROXY_SECRET = "test-d1-proxy-secret-32-bytes-minimum-value-123456";
const ADMIN_SECRET = "test-d1-admin-secret-separate-value-9876543210";

const migrationSql = fs.readFileSync(
  path.join(root, "cloudflare/d1-proxy/migrations/0001_init.sql"),
  "utf8"
);

let sqliteDb;
let d1Adapter;
const chaosState = {
  delayMs: 0,
  forceStatus: 0,
  requestCount: 0,
  reset() {
    this.delayMs = 0;
    this.forceStatus = 0;
    this.requestCount = 0;
  },
};

function resetSqlite() {
  if (sqliteDb) sqliteDb.close();
  sqliteDb = new DatabaseSync(":memory:");
  sqliteDb.exec(migrationSql);
  d1Adapter = createSqliteD1Adapter(sqliteDb);
}

const server = http.createServer(async (req, res) => {
  chaosState.requestCount++;
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const bodyBuf = Buffer.concat(chunks);

  if (chaosState.delayMs > 0) {
    await new Promise((r) => setTimeout(r, chaosState.delayMs));
  }
  if (chaosState.forceStatus > 0) {
    res.writeHead(chaosState.forceStatus, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: false, error: `injected_${chaosState.forceStatus}` }));
    return;
  }

  const headers = new Headers();
  for (const [k, v] of Object.entries(req.headers)) {
    if (Array.isArray(v)) headers.set(k, v.join(", "));
    else if (v !== undefined) headers.set(k, v);
  }

  const request = new Request(`http://127.0.0.1${req.url}`, {
    method: req.method,
    headers,
    body: req.method === "GET" || req.method === "HEAD" ? undefined : bodyBuf,
  });

  const workerRes = await workerIndexMod.handleProxyRequest(request, {
    DB: d1Adapter,
    D1_PROXY_SECRET: PROXY_SECRET,
    D1_ADMIN_SECRET: ADMIN_SECRET,
  });

  const outBuf = Buffer.from(await workerRes.arrayBuffer());
  const outHeaders = {};
  workerRes.headers.forEach((v, k) => {
    outHeaders[k] = v;
  });
  res.writeHead(workerRes.status, outHeaders);
  res.end(outBuf);
});

await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const port = server.address().port;
const baseUrl = `http://127.0.0.1:${port}`;

// Configure env for D1 client
process.env.D1_PROXY_URL = baseUrl;
process.env.D1_PROXY_SECRET = PROXY_SECRET;
process.env.D1_ADMIN_SECRET = ADMIN_SECRET;
process.env.D1_TIMEOUT_MS = "2000";

const HEADERS = {
  courses: ["course_id", "title", "section", "semester", "year", "lecturer"],
  students: ["student_id", "firstname", "lastname", "course_id", "section", "order_num"],
  sessions: [
    "session_id", "course_id", "section", "period", "date", "otp",
    "lat", "lng", "radius_m", "late_after_min", "otp_expire_min",
    "opened_at", "closed_at", "week_number", "week_label", "is_past_session",
    "period_count", "period_end", "check_in_mode", "linked_session_id", "part_number",
    "late_enabled", "start_time", "end_time", "gps_enabled", "otp_enabled",
  ],
  attendance: [
    "attendance_id", "session_id", "course_id", "student_id", "firstname", "lastname",
    "status", "gps_pass", "distance_m", "checked_at", "overridden", "overridden_at",
    "device_fingerprint", "edited_at", "edited_from", "edited_to", "edit_note", "is_manual_entry",
    "flagged", "flagged_at", "action_taken", "action_taken_at",
    "device_fingerprint_gpu", "ip_address", "lat", "lng",
  ],
  semester_config: [
    "course_id", "section", "semester_start", "total_weeks", "teaching_schedule",
    "default_gps_radius", "default_otp_min", "default_late_min",
    "attendance_threshold", "created_at", "updated_at",
    "auto_open_enabled", "default_lat", "default_lng", "auto_open_lead_min",
    "otp_enabled", "gps_mode", "late_enabled",
  ],
  academic_calendar: ["id", "start_date", "end_date", "label", "created_at"],
  audit_log: ["log_id", "timestamp", "action", "entity_type", "entity_id", "changed_from", "changed_to", "note", "actor"],
};

function resetFakeSheets() {
  fakeSheets.tabs.clear();
  fakeSheets.writes.length = 0;
  fakeSheets.failNext = null;
  for (const [tab, hdr] of Object.entries(HEADERS)) {
    fakeSheets.tabs.set(tab, [[...hdr]]);
  }
}

function seedRawRow(tab, row) {
  fakeSheets.tabs.get(tab).push(row.map((v) => (v == null ? "" : String(v))));
}

let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`PASS  ${name}`);
  } catch (err) {
    failed++;
    console.error(`FAIL  ${name}`);
    console.error(`      ${err?.stack ?? err}`);
  }
}

const SHEET_ID = "SHEET_TEST_001";
const TOKEN = "FAKE_ACCESS_TOKEN";

// =============================================================================
// GATE 2: Real SQLite Schema + Idempotent Backfill (2 Rounds) + Admin Summary
// =============================================================================
console.log("\n=== GATE 2: Real Local SQLite/D1 Schema + Idempotent Backfill (2 Rounds) ===");

await test("Gate 2.1: 0001_init.sql creates all 10 tables in SQLite", async () => {
  resetSqlite();
  const tables = sqliteDb
    .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
    .all()
    .map((r) => r.name);
  assert.deepEqual(tables, [
    "academic_calendar",
    "attendance",
    "audit_log",
    "courses",
    "semester_config",
    "sessions",
    "students",
    "sync_outbox",
    "sync_state",
    "teachers",
  ]);
});

await test("Gate 2.2: Backfill 2 rounds -> idempotent (no duplicate rows) & 100% SHA-256 checksum match across all 7 tabs", async () => {
  resetSqlite();
  resetFakeSheets();
  process.env.D1_DUAL_WRITE_ENABLED = "true";

  // Seed realistic Thai + multi-section data across all 7 tabs (including 9-col audit_log)
  seedRawRow("courses", ["251364", "วิศวกรรมแหล่งน้ำ", "001", "2", "2569", "อ.ธนพร"]);
  seedRawRow("courses", ["251363", "อุทกวิทยาวิศวกรรม", "001", "2", "2569", "อ.ธนพร"]);
  seedRawRow("students", ["660100001", "สมชาย", "ใจดี", "251364", "001", "1"]);
  seedRawRow("students", ["660100002", "สมหญิง", "รักเรียน", "251364", "001", "2"]);
  seedRawRow("students", ["660100003", "อนันต์", "สายน้ำ", "251363", "001", "1"]);
  seedRawRow("sessions", [
    "sess-bf-1", "251364", "001", "1", "2026-12-01", "123456",
    "18.2888", "99.4908", "200", "15", "30",
    "2026-12-01T01:00:00.000Z", "2026-12-01T01:30:00.000Z", "3", "W3", "FALSE",
    "1", "", "", "", "", "TRUE", "08:00", "09:30", "RECORD", "TRUE",
  ]);
  seedRawRow("attendance", [
    "att-bf-1", "sess-bf-1", "251364", "660100001", "สมชาย", "ใจดี",
    "present", "TRUE", "14.5", "2026-12-01T01:05:00.000Z", "FALSE", "",
    "fp-ua-1", "", "", "", "", "FALSE", "FALSE", "", "", "",
    "fp-gpu-1", "192.168.1.10", "18.2889", "99.4909",
  ]);
  seedRawRow("semester_config", [
    "251364", "001", "2026-11-16", "15", JSON.stringify([{ day: 1, period: "1", start_time: "08:00", end_time: "09:30" }]),
    "200", "30", "15", "80", "2026-11-16T00:00:00.000Z", "2026-11-16T00:00:00.000Z",
    "TRUE", "18.2888", "99.4908", "5", "TRUE", "record", "TRUE",
  ]);
  seedRawRow("academic_calendar", ["bo-1", "2027-01-11", "2027-01-24", "สอบกลางภาค", "2026-11-16T00:00:00.000Z"]);
  seedRawRow("audit_log", [
    "log-bf-1", "2026-12-01T02:00:00.000Z", "create", "attendance", "att-bf-1",
    "{}", "{\"status\":\"present\"}", "manual check", "teacher@lpru.ac.th",
  ]);

  // Round 1
  const r1 = await d1BackfillMod.backfillSpreadsheetToD1(TOKEN, SHEET_ID, {
    teacherEmail: "teacher@lpru.ac.th",
    chunkSize: 2,
  });
  assert.equal(r1.ok, true, "Round 1 backfill verification failed");
  assert.equal(r1.totalRowsUpserted, 10);
  assert.equal(fakeSheets.writes.length, 0, "Backfill MUST be strictly read-only on Google Sheets!");

  // Round 2 (idempotent re-run)
  const r2 = await d1BackfillMod.backfillSpreadsheetToD1(TOKEN, SHEET_ID, {
    teacherEmail: "teacher@lpru.ac.th",
    chunkSize: 2,
  });
  assert.equal(r2.ok, true, "Round 2 backfill verification failed");
  assert.equal(fakeSheets.writes.length, 0, "Round 2 backfill wrote to Google Sheets!");

  for (const tab of Object.keys(r1.tabs)) {
    assert.equal(r2.tabs[tab].matched, true, `Tab ${tab} did not match on round 2`);
    assert.equal(r2.tabs[tab].d1RowCount, r1.tabs[tab].sheetRowCount, `Row count doubled on ${tab}`);
    assert.equal(r2.tabs[tab].d1Checksum, r1.tabs[tab].sheetChecksum, `Checksum mismatch on ${tab}`);
  }

  // Verify audit_log column 9 (actor) was preserved in D1
  const auditRow = sqliteDb
    .prepare("SELECT actor FROM audit_log WHERE spreadsheet_id = ? AND log_id = ?")
    .get(SHEET_ID, "log-bf-1");
  assert.equal(auditRow.actor, "teacher@lpru.ac.th");

  // Verify POST /v1/admin/summary works with D1_ADMIN_SECRET
  const summaryRes = await d1ClientMod.fetchD1AdminSummary({
    spreadsheetId: SHEET_ID,
    includeChecksums: true,
  });
  assert.equal(summaryRes.ok, true);
  assert.equal(summaryRes.data.counts.courses, 2);
  assert.equal(summaryRes.data.counts.students, 3);
  assert.equal(summaryRes.data.counts.audit_log, 1);
  assert.equal(summaryRes.data.teachers.length, 1);
  assert.equal(summaryRes.data.teachers[0].backfill_status, "verified");
  assert.equal(summaryRes.data.syncState.length, 7);
});

// =============================================================================
// GATE 3: Security Rejection + Full Write-Path Parity (all 22+ functions)
// =============================================================================
console.log("\n=== GATE 3: Security Checks + Full Write-Path Parity (22+ write functions) ===");

await test("Gate 3.1: Proxy rejects invalid HMAC, expired/future timestamp (>5m), unknown op, and raw SQL", async () => {
  // Health endpoint
  const h = await fetch(`${baseUrl}/health`);
  assert.equal(h.status, 200);
  const hJson = await h.json();
  assert.deepEqual(hJson, { ok: true });

  const body = JSON.stringify({ op: "verifyTab", payload: { spreadsheetId: SHEET_ID, tab: "courses" } });
  const now = String(Date.now());

  // 1) Missing signature -> 401
  const rNoSig = await fetch(`${baseUrl}/v1/ops`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Timestamp": now },
    body,
  });
  assert.equal(rNoSig.status, 401);

  // 2) Wrong HMAC signature -> 401
  const rBadSig = await fetch(`${baseUrl}/v1/ops`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Timestamp": now,
      "X-Signature": "0".repeat(64),
    },
    body,
  });
  assert.equal(rBadSig.status, 401);

  // 3) Tampered body with valid signature for original body -> 401
  const validSig = d1ClientMod.signD1Body(body, PROXY_SECRET, now);
  const rTampered = await fetch(`${baseUrl}/v1/ops`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Timestamp": validSig.timestamp,
      "X-Signature": validSig.signature,
    },
    body: body + " ",
  });
  assert.equal(rTampered.status, 401);

  // 4) Expired timestamp (> 5 min ago) -> 401
  const expiredTs = String(Date.now() - 301_000);
  const expSig = d1ClientMod.signD1Body(body, PROXY_SECRET, expiredTs);
  const rExpired = await fetch(`${baseUrl}/v1/ops`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Timestamp": expSig.timestamp,
      "X-Signature": expSig.signature,
    },
    body,
  });
  assert.equal(rExpired.status, 401);

  // 5) Future timestamp (> 5 min ahead) -> 401
  const futureTs = String(Date.now() + 301_000);
  const futSig = d1ClientMod.signD1Body(body, PROXY_SECRET, futureTs);
  const rFuture = await fetch(`${baseUrl}/v1/ops`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Timestamp": futSig.timestamp,
      "X-Signature": futSig.signature,
    },
    body,
  });
  assert.equal(rFuture.status, 401);

  // 6) Non-whitelisted operation -> 400
  const unknownBody = JSON.stringify({ op: "execRawSql", payload: { spreadsheetId: SHEET_ID } });
  const unkSig = d1ClientMod.signD1Body(unknownBody, PROXY_SECRET, now);
  const rUnknown = await fetch(`${baseUrl}/v1/ops`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Timestamp": unkSig.timestamp,
      "X-Signature": unkSig.signature,
    },
    body: unknownBody,
  });
  assert.equal(rUnknown.status, 400);

  // 7) Raw SQL field smuggled in whitelisted op -> 400
  const sqlBody = JSON.stringify({
    op: "verifyTab",
    payload: { spreadsheetId: SHEET_ID, tab: "courses", sql: "DROP TABLE courses" },
  });
  const sqlSig = d1ClientMod.signD1Body(sqlBody, PROXY_SECRET, now);
  const rSql = await fetch(`${baseUrl}/v1/ops`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Timestamp": sqlSig.timestamp,
      "X-Signature": sqlSig.signature,
    },
    body: sqlBody,
  });
  assert.equal(rSql.status, 400);

  // 8) Admin summary signed with proxy secret instead of admin secret -> 401
  const sumBody = JSON.stringify({ spreadsheetId: SHEET_ID });
  const wrongAdminSig = d1ClientMod.signD1Body(sumBody, PROXY_SECRET, now);
  const rWrongAdmin = await fetch(`${baseUrl}/v1/admin/summary`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Timestamp": wrongAdminSig.timestamp,
      "X-Signature": wrongAdminSig.signature,
    },
    body: sumBody,
  });
  assert.equal(rWrongAdmin.status, 401);
});

async function assertFullParity(label) {
  const v = await d1BackfillMod.verifySpreadsheetAgainstD1(TOKEN, SHEET_ID);
  for (const [tab, info] of Object.entries(v.tabs)) {
    assert.equal(
      info.matched,
      true,
      `[${label}] Parity drift on tab "${tab}": sheet(${info.sheetRowCount}, ${info.sheetChecksum}) vs d1(${info.d1RowCount}, ${info.d1Checksum})`
    );
  }
}

await test("Gate 3.2: All 22+ lib/sheets.ts write paths maintain 100% Sheet <-> D1 parity + UUID & 9-col audit_log parity", async () => {
  resetSqlite();
  resetFakeSheets();
  fakeRedisState.reset();
  process.env.D1_DUAL_WRITE_ENABLED = "true";

  // 1) upsertCourse (insert + update)
  await sheetsMod.upsertCourse(TOKEN, SHEET_ID, {
    course_id: "251364", title: "Water Resource", section: "001",
    semester: "2", year: "2569", lecturer: "อ.ธนพร",
  });
  await sheetsMod.upsertCourse(TOKEN, SHEET_ID, {
    course_id: "251364", title: "วิศวกรรมแหล่งน้ำ", section: "001",
    semester: "2", year: "2569", lecturer: "อ.ธนพร",
  });
  await sheetsMod.upsertCourse(TOKEN, SHEET_ID, {
    course_id: "251363", title: "อุทกวิทยา", section: "002",
    semester: "2", year: "2569", lecturer: "อ.ธนพร",
  });

  // 2) updateCourseById (including section rename!)
  assert.equal(
    await sheetsMod.updateCourseById(TOKEN, SHEET_ID, "251363", "002", {
      section: "001", title: "อุทกวิทยาวิศวกรรม",
    }),
    true
  );

  // 3) upsertSemesterConfig (insert + update)
  const cfg = {
    course_id: "251364", section: "001", semester_start: "2026-11-16", total_weeks: 15,
    teaching_schedule: [{ day: 1, period: "1", start_time: "08:00", end_time: "09:30" }],
    default_gps_radius: 200, default_otp_min: 30, default_late_min: 15, attendance_threshold: 80,
    created_at: "", updated_at: "", auto_open_enabled: true, default_lat: 18.2888, default_lng: 99.4908,
    auto_open_lead_min: 5, otp_enabled: true, gps_mode: "record", late_enabled: true,
  };
  await sheetsMod.upsertSemesterConfig(TOKEN, SHEET_ID, cfg);
  const loadedCfg = await sheetsMod.getSemesterConfig(TOKEN, SHEET_ID, "251364", "001");
  await sheetsMod.upsertSemesterConfig(TOKEN, SHEET_ID, { ...loadedCfg, default_gps_radius: 350, gps_mode: "enforce" });
  await sheetsMod.upsertSemesterConfig(TOKEN, SHEET_ID, { ...cfg, course_id: "251363", section: "001", gps_mode: "off" });

  // 4) addAcademicBlackout + deleteAcademicBlackout
  const bo1 = await sheetsMod.addAcademicBlackout(TOKEN, SHEET_ID, {
    start_date: "2027-01-11", end_date: "2027-01-24", label: "สอบกลางภาค",
  });
  const bo2 = await sheetsMod.addAcademicBlackout(TOKEN, SHEET_ID, {
    start_date: "2027-03-15", end_date: "2027-03-25", label: "สอบปลายภาค",
  });
  assert.equal(await sheetsMod.deleteAcademicBlackout(TOKEN, SHEET_ID, bo2.id), true);
  assert.ok(bo1.id);

  // 5) upsertStudents (2 courses)
  await sheetsMod.upsertStudents(TOKEN, SHEET_ID, "251364", "001", [
    { student_id: "660100001", firstname: "สมชาย", lastname: "ใจดี", course_id: "251364", section: "001", order_num: 1 },
    { student_id: "660100002", firstname: "สมหญิง", lastname: "รักเรียน", course_id: "251364", section: "001", order_num: 2 },
    { student_id: "660100003", firstname: "กิตติ", lastname: "มั่นคง", course_id: "251364", section: "001", order_num: 3 },
    { student_id: "660100004", firstname: "นภา", lastname: "สดใส", course_id: "251364", section: "001", order_num: 4 },
  ]);
  await sheetsMod.upsertStudents(TOKEN, SHEET_ID, "251363", "001", [
    { student_id: "660200001", firstname: "ธนา", lastname: "วงศ์ดี", course_id: "251363", section: "001", order_num: 1 },
  ]);

  // 6) addStudent + updateStudentById + deleteStudentById (with order_num resequencing!)
  await sheetsMod.addStudent(TOKEN, SHEET_ID, {
    student_id: "660100005", firstname: "ปิติ", lastname: "ดีมาก", course_id: "251364", section: "001", order_num: 5,
  });
  assert.equal(
    await sheetsMod.updateStudentById(TOKEN, SHEET_ID, "251364", "001", "660100005", {
      student_id: "660100055", firstname: "ปิติพงษ์",
    }),
    true
  );
  assert.equal(await sheetsMod.deleteStudentById(TOKEN, SHEET_ID, "251364", "001", "660100002"), true);
  await assertFullParity("after course/config/blackout/student CRUD");

  // 7) createSession + updateSessionById
  await sheetsMod.createSession(TOKEN, SHEET_ID, {
    session_id: "sess-1", course_id: "251364", section: "001", period: "1", date: "2026-12-01",
    otp: "111222", lat: 18.2888, lng: 99.4908, radius_m: 200, late_after_min: 15, otp_expire_min: 30,
    opened_at: "2026-12-01T01:00:00.000Z", closed_at: "", week_number: 3, week_label: "W3",
    is_past_session: false, period_count: 1, late_enabled: true, start_time: "08:00", end_time: "09:30",
    gps_enabled: true, gps_mode: "enforce", otp_enabled: true,
  });
  await sheetsMod.createSession(TOKEN, SHEET_ID, {
    session_id: "sess-2", course_id: "251364", section: "001", period: "2", date: "2026-12-03",
    otp: "333444", lat: 18.2888, lng: 99.4908, radius_m: 200, late_after_min: 15, otp_expire_min: 30,
    opened_at: "2026-12-03T02:30:00.000Z", closed_at: "", week_number: 3, week_label: "W3",
    is_past_session: false, period_count: 1, late_enabled: true, start_time: "09:30", end_time: "11:00",
    gps_enabled: true, gps_mode: "record", otp_enabled: false,
  });
  await sheetsMod.createSession(TOKEN, SHEET_ID, {
    session_id: "sess-del", course_id: "251363", section: "001", period: "1", date: "2026-12-04",
    otp: "555666", lat: 0, lng: 0, radius_m: 200, late_after_min: 15, otp_expire_min: 30,
    opened_at: "2026-12-04T01:00:00.000Z", closed_at: "", week_number: 3, week_label: "W3",
    is_past_session: false, period_count: 1, late_enabled: true, start_time: "08:00", end_time: "09:30",
    gps_enabled: false, gps_mode: "off", otp_enabled: true,
  });
  assert.equal(
    await sheetsMod.updateSessionById(TOKEN, SHEET_ID, "sess-1", {
      week_label: "W3m", radius_m: 250, gps_mode: "enforce",
    }),
    true
  );

  // 8) addAttendance + overrideAttendanceRecord + editAttendanceRecord + updateAttendanceFields
  await sheetsMod.addAttendance(TOKEN, SHEET_ID, {
    attendance_id: "att-1", session_id: "sess-1", course_id: "251364", student_id: "660100001",
    firstname: "สมชาย", lastname: "ใจดี", status: "gps_fail", gps_pass: false, distance_m: 412.3,
    checked_at: "2026-12-01T01:05:00.000Z", overridden: false, overridden_at: "",
    device_fingerprint: "fp1", device_fingerprint_gpu: "gpu1", ip_address: "10.0.0.5", lat: 18.29, lng: 99.49,
  });
  await sheetsMod.addAttendance(TOKEN, SHEET_ID, {
    attendance_id: "att-2", session_id: "sess-1", course_id: "251364", student_id: "660100003",
    firstname: "กิตติ", lastname: "มั่นคง", status: "late", gps_pass: true, distance_m: 15.2,
    checked_at: "2026-12-01T01:20:00.000Z", overridden: false, overridden_at: "",
  });
  // Manual absent record (must survive reopenSession / deleteAutoAbsentForSession!)
  await sheetsMod.addAttendance(TOKEN, SHEET_ID, {
    attendance_id: "att-manual-abs", session_id: "sess-1", course_id: "251364", student_id: "660100004",
    firstname: "นภา", lastname: "สดใส", status: "absent", gps_pass: false, distance_m: 0,
    checked_at: "2026-12-01T01:25:00.000Z", overridden: false, overridden_at: "", is_manual_entry: true,
  });
  await sheetsMod.addAttendance(TOKEN, SHEET_ID, {
    attendance_id: "att-gps-s2", session_id: "sess-2", course_id: "251364", student_id: "660100001",
    firstname: "สมชาย", lastname: "ใจดี", status: "gps_fail", gps_pass: false, distance_m: 800,
    checked_at: "2026-12-03T02:35:00.000Z", overridden: false, overridden_at: "",
  });
  await sheetsMod.addAttendance(TOKEN, SHEET_ID, {
    attendance_id: "att-del-1", session_id: "sess-2", course_id: "251364", student_id: "660100003",
    firstname: "กิตติ", lastname: "มั่นคง", status: "present", gps_pass: true, distance_m: 5,
    checked_at: "2026-12-03T02:36:00.000Z", overridden: false, overridden_at: "",
  });
  await sheetsMod.addAttendance(TOKEN, SHEET_ID, {
    attendance_id: "att-c2", session_id: "sess-del", course_id: "251363", student_id: "660200001",
    firstname: "ธนา", lastname: "วงศ์ดี", status: "present", gps_pass: true, distance_m: 0,
    checked_at: "2026-12-04T01:05:00.000Z", overridden: false, overridden_at: "",
  });

  await sheetsMod.overrideAttendanceRecord(TOKEN, SHEET_ID, "att-1", "2026-12-01T01:10:00.000Z");
  await sheetsMod.editAttendanceRecord(TOKEN, SHEET_ID, "att-2", "present", "อนุโลมรถติด");
  await sheetsMod.updateAttendanceFields(TOKEN, SHEET_ID, "att-2", {
    flagged: true, flagged_at: "2026-12-01T01:22:00.000Z",
    action_taken: "flag", action_taken_at: "2026-12-01T01:22:00.000Z", edit_note: "ตรวจซ้ำ",
  });

  // 9) closeSessionInSheet + markAbsentStudents (UUID parity!)
  await sheetsMod.closeSessionInSheet(TOKEN, SHEET_ID, "sess-1", "2026-12-01T01:30:00.000Z");
  await sheetsMod.markAbsentStudents(TOKEN, SHEET_ID, "sess-1", "251364", "001", "2026-12-01T01:30:00.000Z");
  // Verify exact UUID for auto-absent student 660100055 matches between Sheet and D1
  const sheetAbs = (await sheetsMod.getAttendanceForSession(TOKEN, SHEET_ID, "sess-1"))
    .find((a) => a.student_id === "660100055");
  const d1Abs = sqliteDb
    .prepare("SELECT attendance_id, status FROM attendance WHERE spreadsheet_id=? AND session_id=? AND student_id=?")
    .get(SHEET_ID, "sess-1", "660100055");
  assert.ok(sheetAbs?.attendance_id, "Sheet missing auto-absent row");
  assert.equal(d1Abs?.attendance_id, sheetAbs.attendance_id, "markAbsentStudents UUID mismatch between Sheet and D1!");
  await assertFullParity("after closeSession + markAbsentStudents");

  // 10) reopenSession (exercises updateSessionById + deleteAutoAbsentForSession)
  const reopened = await sheetsMod.reopenSession(TOKEN, SHEET_ID, "sess-1", { otp_expire_min: 45 });
  assert.ok(reopened?.otp);
  // Auto-absent for 660100055 must be gone, manual absent for 660100004 must remain!
  const d1AbsAfter = sqliteDb
    .prepare("SELECT attendance_id FROM attendance WHERE spreadsheet_id=? AND session_id=? AND student_id=?")
    .get(SHEET_ID, "sess-1", "660100055");
  const d1ManualAfter = sqliteDb
    .prepare("SELECT attendance_id FROM attendance WHERE spreadsheet_id=? AND attendance_id=?")
    .get(SHEET_ID, "att-manual-abs");
  assert.equal(d1AbsAfter, undefined, "Auto-absent row was not removed on reopen");
  assert.equal(d1ManualAfter?.attendance_id, "att-manual-abs", "Manual absent row should be preserved");
  await assertFullParity("after reopenSession");

  // 11) bulkDisableGpsForSessions
  const bulk = await sheetsMod.bulkDisableGpsForSessions(TOKEN, SHEET_ID, ["sess-2"]);
  assert.equal(bulk.sessionsUpdated, 1);
  assert.equal(bulk.recordsCleared, 1);
  await assertFullParity("after bulkDisableGpsForSessions");

  // 12) deleteAttendanceById + deleteAttendanceForStudent + deleteSessionById
  assert.equal(await sheetsMod.deleteAttendanceById(TOKEN, SHEET_ID, "att-del-1"), true);
  assert.equal(await sheetsMod.deleteAttendanceForStudent(TOKEN, SHEET_ID, "660100003", "251364"), 1);
  await sheetsMod.deleteSessionById(TOKEN, SHEET_ID, "sess-del");
  await assertFullParity("after attendance/session deletes");

  // 13) appendAuditLog + getAuditLogFull (UUID + timestamp + 9-column actor parity!)
  await sheetsMod.appendAuditLog(TOKEN, SHEET_ID, {
    action: "update",
    entity_type: "attendance",
    entity_id: "att-1",
    changed_from: { status: "gps_fail" },
    changed_to: { status: "present" },
    note: "อนุมัติออนไลน์",
    actor: "teacher@lpru.ac.th",
  });
  const fullAudit = await sheetsMod.getAuditLogFull(TOKEN, SHEET_ID);
  assert.equal(fullAudit.length, 1);
  assert.equal(fullAudit[0].actor, "teacher@lpru.ac.th");
  const d1Audit = sqliteDb
    .prepare("SELECT log_id, timestamp, actor, note FROM audit_log WHERE spreadsheet_id=?")
    .get(SHEET_ID);
  assert.equal(d1Audit.log_id, fullAudit[0].log_id, "appendAuditLog UUID mismatch!");
  assert.equal(d1Audit.timestamp, fullAudit[0].timestamp, "appendAuditLog timestamp mismatch!");
  assert.equal(d1Audit.actor, "teacher@lpru.ac.th", "appendAuditLog 9th col (actor) mismatch!");
  await assertFullParity("after appendAuditLog");

  // 14) deleteCourseById (5-table cascade delete for 251363, preserving 251364!)
  await sheetsMod.deleteCourseById(TOKEN, SHEET_ID, "251363", "001");
  await assertFullParity("after deleteCourseById (final parity across all 7 tabs)");
});

// =============================================================================
// GATE 4: Chaos / Fail-Open (5s slow D1 > 2s timeout + HTTP 500 + Retry + Dead-letter)
// =============================================================================
console.log("\n=== GATE 4: Chaos / Fail-Open + Redis Retry Queue + Dead-Letter (5 retries) ===");

await test("Gate 4.1: Slow D1 (5s delay > 2s timeout) fails open in ~2s, Sheet succeeds, event queued to attendance:d1:retry", async () => {
  resetSqlite();
  resetFakeSheets();
  fakeRedisState.reset();
  chaosState.reset();
  process.env.D1_DUAL_WRITE_ENABLED = "true";
  process.env.D1_TIMEOUT_MS = "2000";

  chaosState.delayMs = 5000;
  const t0 = Date.now();
  await sheetsMod.addAttendance(TOKEN, SHEET_ID, {
    attendance_id: "att-chaos-slow", session_id: "sess-c", course_id: "251364", student_id: "660100001",
    firstname: "สมชาย", lastname: "ใจดี", status: "present", gps_pass: true, distance_m: 10,
    checked_at: "2026-12-05T01:00:00.000Z", overridden: false, overridden_at: "",
  });
  const elapsed = Date.now() - t0;

  assert.ok(elapsed < 4000, `Expected timeout around 2000ms, took ${elapsed}ms`);
  const sheetAtt = await sheetsMod.getAllAttendance(TOKEN, SHEET_ID);
  assert.equal(sheetAtt.length, 1, "Google Sheet write must succeed despite D1 timeout");
  const retryList = fakeRedisState.lists.get(d1MirrorMod.D1_RETRY_KEY) ?? [];
  assert.equal(retryList.length, 1, "Failed slow event must be pushed to attendance:d1:retry");
  assert.equal(fakeRedisState.ttls.get(d1MirrorMod.D1_RETRY_KEY), 7 * 24 * 60 * 60, "Retry queue TTL must be 7 days");
  const parsed = JSON.parse(retryList[0]);
  assert.match(parsed.lastError, /timeout_2000ms/);
});

await test("Gate 4.2: D1 HTTP 500 fails open, queues to Redis, and flushD1RetryQueue recovers 100% when D1 returns", async () => {
  chaosState.delayMs = 0;
  chaosState.forceStatus = 500;

  await sheetsMod.addAttendance(TOKEN, SHEET_ID, {
    attendance_id: "att-chaos-500", session_id: "sess-c", course_id: "251364", student_id: "660100002",
    firstname: "สมหญิง", lastname: "รักเรียน", status: "late", gps_pass: true, distance_m: 20,
    checked_at: "2026-12-05T01:15:00.000Z", overridden: false, overridden_at: "",
  });
  await sheetsMod.appendAuditLog(TOKEN, SHEET_ID, {
    action: "create", entity_type: "attendance", entity_id: "att-chaos-500",
    changed_from: {}, changed_to: { status: "late" }, note: "during outage", actor: "system",
  });

  // 1 from slow test + 2 from HTTP 500 = 3 queued
  assert.equal((fakeRedisState.lists.get(d1MirrorMod.D1_RETRY_KEY) ?? []).length, 3);

  // Restore D1 and flush via Cron helper
  chaosState.forceStatus = 0;
  const flush = await d1MirrorMod.flushD1RetryQueue(20);
  assert.equal(flush.processed, 3);
  assert.equal(flush.succeeded, 3);
  assert.equal(flush.requeued, 0);
  assert.equal(flush.deadLettered, 0);
  assert.equal((fakeRedisState.lists.get(d1MirrorMod.D1_RETRY_KEY) ?? []).length, 0);

  // Verify sync_outbox recorded 3 resolved rows AND full parity with Sheet!
  const outboxResolved = sqliteDb
    .prepare("SELECT COUNT(*) as c FROM sync_outbox WHERE status = 'resolved'")
    .get();
  assert.equal(outboxResolved.c, 3);
  await assertFullParity("after Chaos recovery flush");
});

await test("Gate 4.3: Persistent failure moves event to attendance:d1:deadletter after 5 retries", async () => {
  fakeRedisState.reset();
  chaosState.reset();
  chaosState.forceStatus = 500;

  await sheetsMod.addAttendance(TOKEN, SHEET_ID, {
    attendance_id: "att-chaos-dl", session_id: "sess-c", course_id: "251364", student_id: "660100099",
    firstname: "ทดสอบ", lastname: "เดดเลตเตอร์", status: "present", gps_pass: true, distance_m: 5,
    checked_at: "2026-12-05T01:20:00.000Z", overridden: false, overridden_at: "",
  });
  assert.equal((fakeRedisState.lists.get(d1MirrorMod.D1_RETRY_KEY) ?? []).length, 1);

  for (let attempt = 1; attempt <= 4; attempt++) {
    const res = await d1MirrorMod.flushD1RetryQueue(20);
    assert.equal(res.requeued, 1, `Attempt ${attempt} should requeue`);
    assert.equal(res.deadLettered, 0, `Attempt ${attempt} should not dead-letter yet`);
  }

  // 5th retry -> dead-letter!
  const res5 = await d1MirrorMod.flushD1RetryQueue(20);
  assert.equal(res5.deadLettered, 1, "5th retry must move to dead-letter");
  assert.equal((fakeRedisState.lists.get(d1MirrorMod.D1_RETRY_KEY) ?? []).length, 0);
  const dl = fakeRedisState.lists.get(d1MirrorMod.D1_DEADLETTER_KEY) ?? [];
  assert.equal(dl.length, 1);
  assert.equal(JSON.parse(dl[0]).retryCount, 5);
});

// =============================================================================
// GATE 5: Kill Switch Test (D1_DUAL_WRITE_ENABLED=false -> 0 HTTP, 0 Redis)
// =============================================================================
console.log("\n=== GATE 5: Emergency Kill Switch (D1_DUAL_WRITE_ENABLED=false) ===");

await test("Gate 5.1: D1_DUAL_WRITE_ENABLED=false makes 0 HTTP calls to D1 and 0 Redis retry pushes", async () => {
  resetFakeSheets();
  fakeRedisState.reset();
  chaosState.reset();
  process.env.D1_DUAL_WRITE_ENABLED = "false";
  // Keep URL & secret set to prove the kill switch alone blocks everything
  process.env.D1_PROXY_URL = baseUrl;
  process.env.D1_PROXY_SECRET = PROXY_SECRET;

  await sheetsMod.upsertCourse(TOKEN, SHEET_ID, {
    course_id: "999001", title: "Kill Switch Course", section: "001",
    semester: "2", year: "2569", lecturer: "อ.ทดสอบ",
  });
  await sheetsMod.addStudent(TOKEN, SHEET_ID, {
    student_id: "660999001", firstname: "ทดสอบ", lastname: "คิลสวิตช์",
    course_id: "999001", section: "001", order_num: 1,
  });
  await sheetsMod.createSession(TOKEN, SHEET_ID, {
    session_id: "sess-ks", course_id: "999001", section: "001", period: "1", date: "2026-12-06",
    otp: "000111", lat: 18.28, lng: 99.49, radius_m: 200, late_after_min: 15, otp_expire_min: 30,
    opened_at: "2026-12-06T01:00:00.000Z", closed_at: "",
  });
  await sheetsMod.addAttendance(TOKEN, SHEET_ID, {
    attendance_id: "att-ks-1", session_id: "sess-ks", course_id: "999001", student_id: "660999001",
    firstname: "ทดสอบ", lastname: "คิลสวิตช์", status: "present", gps_pass: true, distance_m: 1,
    checked_at: "2026-12-06T01:02:00.000Z", overridden: false, overridden_at: "",
  });
  await sheetsMod.appendAuditLog(TOKEN, SHEET_ID, {
    action: "create", entity_type: "attendance", entity_id: "att-ks-1",
    note: "kill switch", actor: "test",
  });
  const flush = await d1MirrorMod.flushD1RetryQueue(20);

  assert.equal(flush.skipped, true);
  assert.equal(chaosState.requestCount, 0, "Kill switch MUST produce 0 HTTP calls to D1!");
  assert.equal(fakeRedisState.calls.lpush, 0, "Kill switch MUST produce 0 Redis LPUSH calls!");
  assert.equal(fakeRedisState.calls.rpop, 0, "Kill switch MUST produce 0 Redis RPOP calls!");
  assert.equal((await sheetsMod.getCourses(TOKEN, SHEET_ID)).length, 1, "Google Sheet must still work normally");
});

server.close();
if (sqliteDb) sqliteDb.close();

console.log(`\nSummary: ${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
