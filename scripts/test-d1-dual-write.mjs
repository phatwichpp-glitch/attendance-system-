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
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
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
  hashes: new Map(), // "key:field" -> value
  failPush: null, // key whose lpush/rpush should throw
  calls: { lpush: 0, ltrim: 0, expire: 0, lmove: 0, get: 0, set: 0, eval: 0 },
  reset() {
    this.lists.clear();
    this.kv.clear();
    this.ttls.clear();
    this.hashes.clear();
    this.failPush = null;
    for (const k of Object.keys(this.calls)) this.calls[k] = 0;
  },
};

const listOf = (key) => {
  if (!fakeRedisState.lists.has(key)) fakeRedisState.lists.set(key, []);
  return fakeRedisState.lists.get(key);
};
const push = (method) => async (key, value) => {
  fakeRedisState.calls.lpush++;
  if (fakeRedisState.failPush === key) throw new Error("injected redis failure");
  listOf(key)[method](String(value));
  return listOf(key).length;
};
// Like Upstash, JSON strings come back parsed.
const parsed = (v) => {
  try {
    return JSON.parse(v);
  } catch {
    return v;
  }
};

const fakeRedisClient = {
  lpush: push("unshift"),
  rpush: push("push"),
  async ltrim(key, start, stop) {
    fakeRedisState.calls.ltrim++;
    fakeRedisState.lists.set(key, listOf(key).slice(start, stop + 1));
    return "OK";
  },
  async expire(key, seconds) {
    fakeRedisState.calls.expire++;
    fakeRedisState.ttls.set(key, seconds);
    return 1;
  },
  async lmove(from, to) {
    fakeRedisState.calls.lmove++;
    const v = listOf(from).pop();
    if (v === undefined) return null;
    listOf(to).unshift(v);
    return parsed(v);
  },
  async lrem(key, _count, value) {
    const raw = typeof value === "string" ? value : JSON.stringify(value);
    const i = listOf(key).indexOf(raw);
    if (i >= 0) listOf(key).splice(i, 1);
    return i >= 0 ? 1 : 0;
  },
  async lrange(key) {
    return listOf(key).map(parsed);
  },
  async hset(key, fields) {
    for (const [f, v] of Object.entries(fields)) fakeRedisState.hashes.set(`${key}:${f}`, v);
  },
  async hget(key, field) {
    return fakeRedisState.hashes.get(`${key}:${field}`) ?? null;
  },
  async hdel(key, field) {
    fakeRedisState.hashes.delete(`${key}:${field}`);
  },
  async incrby(key, by) {
    const next = Number(fakeRedisState.kv.get(key) ?? 0) + by;
    fakeRedisState.kv.set(key, next);
    return next;
  },
  // JS twins of the Lua scripts, picked by their "-- d1:<name>" header. The real
  // Lua is exercised separately; this models the same atomic transitions.
  async eval(script, keys, argv) {
    fakeRedisState.calls.eval++;
    const name = /^-- d1:(\w+)/.exec(script)?.[1];
    if (!name) {
      assert.match(script, /redis\.call\('INCR'/);
      const next = Math.max(Number(fakeRedisState.kv.get(keys[0]) ?? 0) + 1, Number(argv[0]));
      fakeRedisState.kv.set(keys[0], next);
      return next;
    }
    const hash = (key) => {
      if (!fakeRedisState.hashes.has(key)) fakeRedisState.hashes.set(key, new Map());
      return fakeRedisState.hashes.get(key);
    };
    const pushCapped = (key, value, cap, droppedKey) => {
      if (fakeRedisState.failPush === key) throw new Error("injected redis failure " + value);
      listOf(key).unshift(value);
      const over = listOf(key).length - Number(cap);
      if (over > 0) {
        listOf(key).splice(Number(cap));
        fakeRedisState.kv.set(droppedKey, Number(fakeRedisState.kv.get(droppedKey) ?? 0) + over);
      }
      return over;
    };
    switch (name) {
      case "push":
        fakeRedisState.ttls.set(keys[0], Number(argv[2]));
        return pushCapped(keys[0], argv[0], argv[1], keys[1]);
      case "claim": {
        for (const [key, other] of [[keys[0], "hashes"], [keys[1], "lists"], [keys[2], "lists"]]) {
          if (fakeRedisState[other].has(key)) throw new Error("d1 queue key has wrong type");
        }
        if (hash(keys[1]).has(argv[0])) return parsed(hash(keys[1]).get(argv[0]));
        const raw = listOf(keys[0]).pop();
        if (raw === undefined) return null;
        hash(keys[1]).set(argv[0], raw);
        hash(keys[2]).set(argv[0], Number(argv[1]));
        return parsed(raw);
      }
      case "ack":
        hash(keys[1]).delete(argv[0]);
        return hash(keys[0]).delete(argv[0]) ? 1 : 0;
      case "move": {
        if (!hash(keys[0]).has(argv[0])) return 0;
        pushCapped(keys[2], argv[1], argv[2], keys[3]);
        hash(keys[0]).delete(argv[0]);
        hash(keys[1]).delete(argv[0]);
        return 1;
      }
      case "requeue": {
        let n = 0;
        for (const [id, raw] of [...hash(keys[0])]) {
          if (Number(argv[0]) - (hash(keys[1]).get(id) ?? 0) < Number(argv[1])) continue;
          listOf(keys[2]).push(raw);
          hash(keys[0]).delete(id);
          hash(keys[1]).delete(id);
          n++;
        }
        return n;
      }
    }
    throw new Error(`unknown script ${name}`);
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
  async del(key) {
    fakeRedisState.kv.delete(key);
  },
};

// Test shims live in the OS temp dir so a run never touches the repository.
const shimDir = fs.mkdtempSync(path.join(os.tmpdir(), "d1-test-"));
function shim(name, source) {
  const file = path.join(shimDir, name);
  fs.writeFileSync(file, source);
  return file;
}
const redisShimPath = shim(
  "redis.cjs",
  "module.exports = { getRedis: () => globalThis.__d1TestRedis ?? null, isRedisConfigured: () => Boolean(globalThis.__d1TestRedis) };\n"
);
const emailShimPath = shim(
  "email.cjs",
  "module.exports = { sendEmail: async (...args) => { (globalThis.__d1TestEmails ??= []).push(args); } };\n"
);
globalThis.__d1TestRedis = fakeRedisClient;
process.on("exit", () => {
  try {
    fs.rmSync(shimDir, { recursive: true, force: true });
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
    "@/lib/email-notify": emailShimPath,
    "@/": root + "/",
  },
  moduleCache: true,
});

const fakeGoogle = await jiti.import(path.join(importSafetyDir, "fake-googleapis.cjs"));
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
  ops: [],
  onRequest: null,
  rawReply: null, // string -> answer 200 with exactly this body
  cutBody: false, // send 200 headers, then drop the connection mid-body
  reset() {
    this.delayMs = 0;
    this.forceStatus = 0;
    this.requestCount = 0;
    this.ops = [];
    this.onRequest = null;
    this.rawReply = null;
    this.cutBody = false;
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
  let op = "";
  try {
    op = JSON.parse(bodyBuf.toString()).op ?? "";
  } catch { /* not an op */ }
  chaosState.ops.push(op);
  chaosState.onRequest?.(op);

  if (chaosState.rawReply !== null) {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(chaosState.rawReply);
    return;
  }
  if (chaosState.cutBody) {
    res.writeHead(200, { "Content-Type": "application/json", "Content-Length": "100" });
    res.write('{"ok":');
    setTimeout(() => res.destroy(), 20);
    return;
  }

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

/** A correctly signed request, straight to the Worker over HTTP. */
function signed(pathname, body, { secret = PROXY_SECRET, timestamp, nonce, signPath, signMethod } = {}) {
  const raw = typeof body === "string" ? body : JSON.stringify(body);
  const sig = d1ClientMod.signD1Request({
    method: signMethod ?? "POST",
    path: signPath ?? pathname,
    body: raw,
    secret,
    timestamp,
    nonce,
  });
  return {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Timestamp": sig.timestamp,
      "X-Nonce": sig.nonce,
      "X-Signature": sig.signature,
    },
    body: raw,
  };
}
const post = (pathname, body, opts) => fetch(`${baseUrl}${pathname}`, signed(pathname, body, opts));
async function op(name, payload) {
  const res = await post("/v1/ops", { op: name, payload: { spreadsheetId: SHEET_ID, ...payload } });
  return { status: res.status, ...(await res.json()) };
}
const q = (sql, ...binds) => sqliteDb.prepare(sql).all(...binds).map((r) => ({ ...r }));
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
    "seen_nonces",
    "semester_config",
    "sessions",
    "students",
    "sync_outbox",
    "sync_state",
    "teachers",
    "tombstones",
  ]);
  for (const t of ["courses", "students", "sessions", "attendance", "semester_config", "academic_calendar", "audit_log"]) {
    assert.ok(q(`PRAGMA table_info(${t})`).some((c) => c.name === "source_rev"), `${t}.source_rev missing`);
  }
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

  const body = { op: "verifyTab", payload: { spreadsheetId: SHEET_ID, tab: "courses" } };
  const status = async (pathname, init) => (await fetch(`${baseUrl}${pathname}`, init)).status;
  assert.equal(await status("/v1/ops", signed("/v1/ops", body)), 200);

  const noSig = signed("/v1/ops", body);
  delete noSig.headers["X-Signature"];
  assert.equal(await status("/v1/ops", noSig), 401);
  const badSig = signed("/v1/ops", body);
  badSig.headers["X-Signature"] = "0".repeat(64);
  assert.equal(await status("/v1/ops", badSig), 401);
  const tampered = signed("/v1/ops", body);
  tampered.body += " ";
  assert.equal(await status("/v1/ops", tampered), 401);
  for (const skew of [-301_000, 301_000]) {
    assert.equal((await post("/v1/ops", body, { timestamp: String(Date.now() + skew) })).status, 401);
  }
  assert.equal((await post("/v1/ops", { op: "execRawSql", payload: {} })).status, 400);
  assert.equal(
    (await post("/v1/ops", { op: "verifyTab", payload: { ...body.payload, sql: "DROP TABLE courses" } })).status,
    400
  );
  assert.equal((await post("/v1/admin/summary", { spreadsheetId: SHEET_ID })).status, 401);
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
  const flush = await d1MirrorMod.flushD1RetryQueue({ maxItems: 20 });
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
    const res = await d1MirrorMod.flushD1RetryQueue({ maxItems: 20 });
    assert.equal(res.requeued, 1, `Attempt ${attempt} should requeue`);
    assert.equal(res.deadLettered, 0, `Attempt ${attempt} should not dead-letter yet`);
  }

  // 5th retry -> dead-letter!
  const res5 = await d1MirrorMod.flushD1RetryQueue({ maxItems: 20 });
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
  const flush = await d1MirrorMod.flushD1RetryQueue({ maxItems: 20 });

  assert.equal(flush.skipped, true);
  assert.equal(chaosState.requestCount, 0, "Kill switch MUST produce 0 HTTP calls to D1!");
  assert.equal(fakeRedisState.calls.lpush, 0, "Kill switch MUST produce 0 Redis LPUSH calls!");
  assert.equal(fakeRedisState.calls.lmove, 0, "Kill switch MUST produce 0 Redis LMOVE calls!");
  assert.equal(fakeRedisState.calls.eval, 0, "Kill switch MUST NOT touch the revision counter!");
  assert.equal((await sheetsMod.getCourses(TOKEN, SHEET_ID)).length, 1, "Google Sheet must still work normally");
});

// =============================================================================
// AUDIT: one section per Codex finding
// =============================================================================
console.log("\n=== AUDIT: Codex blind-audit findings B1–B3, M1–M6, m1 ===");

function fresh() {
  resetSqlite();
  resetFakeSheets();
  fakeRedisState.reset();
  chaosState.reset();
  globalThis.__d1TestEmails = [];
  globalThis.__d1TestRedis = fakeRedisClient;
  process.env.D1_DUAL_WRITE_ENABLED = "true";
  process.env.D1_AUTO_BACKFILL_ENABLED = "false";
  process.env.D1_TIMEOUT_MS = "2000";
  delete process.env.D1_REDIS_PREFIX;
}

const att = (id, extra = {}) => ({
  attendance_id: id, session_id: "s1", course_id: "C1", student_id: "660000001",
  firstname: "ก", lastname: "ข", status: "present", gps_pass: true, distance_m: 1,
  checked_at: "2026-12-05T01:00:00.000Z", overridden: false, overridden_at: "", ...extra,
});
const attRow = (id) => q("SELECT * FROM attendance WHERE attendance_id = ?", id)[0];
const stu = (id, first = "ก") => ({ student_id: id, firstname: first, lastname: "ข", order_num: 1 });

await test("B1: delete rev=10 then replay rev=9 (update and insert) never revives the row", async () => {
  fresh();
  await op("addAttendance", { record: att("a1"), sourceRev: 5 });
  await op("deleteAttendanceById", { attendanceId: "a1", sourceRev: 10 });
  const upd = await op("updateAttendanceFields", { attendanceId: "a1", fields: { status: "late" }, sourceRev: 9 });
  assert.equal(upd.status, 200);
  await op("addAttendance", { record: att("a1"), sourceRev: 9 });
  await op("backfillChunk", { tab: "attendance", rows: [att("a1")], sourceRev: 9 });
  assert.equal(attRow("a1"), undefined);
  assert.equal(q("SELECT deleted_rev FROM tombstones WHERE record_key = 'a1'")[0].deleted_rev, 10);
});

await test("B1: update rev=20 is not overwritten by rev=15; stale delete keeps the newer row", async () => {
  fresh();
  await op("addAttendance", { record: att("a2"), sourceRev: 1 });
  await op("updateAttendanceFields", { attendanceId: "a2", fields: { status: "late" }, sourceRev: 20 });
  await op("updateAttendanceFields", { attendanceId: "a2", fields: { status: "absent" }, sourceRev: 15 });
  await op("addAttendance", { record: att("a2", { status: "absent" }), sourceRev: 15 });
  await op("deleteAttendanceById", { attendanceId: "a2", sourceRev: 15 });
  assert.equal(attRow("a2").status, "late");
  assert.equal(attRow("a2").source_rev, 20);
});

await test("B1: bulk deletes block inserts that had never reached D1 (session, course, roster)", async () => {
  fresh();
  await op("deleteSessionById", { sessionId: "s1", sourceRev: 10 });
  await op("addAttendance", { record: att("orphan"), sourceRev: 9 });
  await op("upsertStudents", { courseId: "C1", section: "1", students: [stu("660000001")], sourceRev: 30 });
  await op("addStudent", { student: { ...stu("660000002"), course_id: "C1", section: "1" }, sourceRev: 29 });
  await op("upsertStudents", { courseId: "C1", section: "1", students: [stu("660000003")], sourceRev: 28 });
  await op("deleteCourseById", { courseId: "C9", section: "1", sourceRev: 40 });
  await op("addAttendance", { record: att("orphan2", { session_id: "s9", course_id: "C9" }), sourceRev: 39 });
  assert.equal(q("SELECT * FROM attendance").length, 0);
  assert.deepEqual(q("SELECT student_id FROM students").map((r) => r.student_id), ["660000001"]);
  // A genuinely newer write is still accepted.
  await op("addAttendance", { record: att("new"), sourceRev: 50 });
  assert.ok(attRow("new"));
});

await test("B1: update arriving before its insert is answered row_missing (retried), not silently lost", async () => {
  fresh();
  const early = await op("editAttendanceRecord", {
    attendanceId: "a3", newStatus: "late", editedAt: "2026-12-05T02:00:00.000Z", sourceRev: 8,
  });
  assert.equal(early.status, 409);
  assert.equal(early.error, "row_missing");
});

await test("B1: source revisions use Redis INCR, stay monotonic and survive a lost counter key", async () => {
  fresh();
  const a = await d1MirrorMod.nextSourceRev(SHEET_ID);
  const b = await d1MirrorMod.nextSourceRev(SHEET_ID);
  assert.ok(fakeRedisState.calls.eval === 2 && b > a);
  fakeRedisState.kv.clear();
  await new Promise((r) => setTimeout(r, 5));
  assert.ok((await d1MirrorMod.nextSourceRev(SHEET_ID)) > b);
  globalThis.__d1TestRedis = null;
  const c = await d1MirrorMod.nextSourceRev(SHEET_ID);
  assert.ok((await d1MirrorMod.nextSourceRev(SHEET_ID)) > c);
  assert.equal((await op("addAttendance", { record: att("norev") })).status, 400);
});

const queued = (i, extra = {}) =>
  JSON.stringify({
    eventId: `ev-${i}`, spreadsheetId: SHEET_ID, tabName: "attendance", op: "addAttendance",
    payload: { spreadsheetId: SHEET_ID, record: att(`q${i}`), sourceRev: i + 1 },
    entityKey: `q${i}`, retryCount: 0, lastError: "", createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(), enqueuedAt: Date.now(), ...extra,
  });
const list = (key) => fakeRedisState.lists.get(key) ?? [];
const inflight = () => [...(fakeRedisState.hashes.get(d1MirrorMod.D1_INFLIGHT_KEY)?.values() ?? [])];
/** Puts an item inflight as if claimed `ageMs` ago. */
function claimed(raw, ageMs, claimId = "claim-x") {
  fakeRedisState.hashes.set(d1MirrorMod.D1_INFLIGHT_KEY, new Map([[claimId, raw]]));
  fakeRedisState.hashes.set(d1MirrorMod.D1_LEASE_KEY, new Map([[claimId, Date.now() - ageMs]]));
}
const RETRY = d1MirrorMod.D1_RETRY_KEY;
const DEAD = d1MirrorMod.D1_DEADLETTER_KEY;

await test("B2: item stays in inflight while being sent and is removed only after D1 accepts it", async () => {
  fresh();
  fakeRedisState.lists.set(RETRY, [queued(1)]);
  let seenInflight = 0;
  chaosState.onRequest = (name) => {
    if (name === "addAttendance") seenInflight = inflight().length;
  };
  const res = await d1MirrorMod.flushD1RetryQueue();
  assert.equal(seenInflight, 1);
  assert.equal(res.succeeded, 1);
  assert.equal(inflight().length + list(RETRY).length, 0);
});

await test("B2: a claim left by a crashed process is requeued after 2 minutes (not before)", async () => {
  fresh();
  claimed(queued(2), 30_000);
  assert.equal(await d1MirrorMod.requeueStaleInflight(), 0);
  claimed(queued(2), 121_000);
  assert.equal(await d1MirrorMod.requeueStaleInflight(), 1);
  assert.equal(list(RETRY).length, 1);
  assert.equal(inflight().length, 0);
});

await test("B2: recovering a claim into a full retry queue does not drop it", async () => {
  fresh();
  fakeRedisState.lists.set(RETRY, Array.from({ length: d1MirrorMod.D1_RETRY_CAP }, (_, i) => queued(i)));
  claimed(queued("crashed", { eventId: "ev-crashed" }), 121_000);
  assert.equal(await d1MirrorMod.requeueStaleInflight(), 1);
  assert.equal(JSON.parse(list(RETRY).at(-1)).eventId, "ev-crashed");
});

await test("B2: a failed dead-letter write keeps the item inflight (no data loss)", async () => {
  fresh();
  fakeRedisState.lists.set(RETRY, [queued(3, { retryCount: 4 })]);
  chaosState.forceStatus = 500;
  fakeRedisState.failPush = DEAD;
  const res = await d1MirrorMod.flushD1RetryQueue();
  assert.equal(res.deadLettered, 0);
  assert.equal(inflight().length, 1);
});

await test("B2: flush obeys budgetMs against a hanging D1 and loses nothing", async () => {
  fresh();
  fakeRedisState.lists.set(RETRY, Array.from({ length: 10 }, (_, i) => queued(i)));
  chaosState.delayMs = 3000;
  const t0 = Date.now();
  await d1MirrorMod.flushD1RetryQueue({ maxItems: 10, budgetMs: 1500 });
  assert.ok(Date.now() - t0 < 2200, `took ${Date.now() - t0}ms`);
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(list(RETRY).length + inflight().length, 10);
});

await test("B2: cron route skips the replay when the tick left less than the 20s reserve", async () => {
  fresh();
  process.env.CRON_SECRET = "cron-test";
  const routeJiti = createJiti(import.meta.url, {
    alias: {
      "@/lib/scheduler": shim(
        "scheduler.cjs",
        "module.exports = { runSchedulerTick: async () => { globalThis.__advance(globalThis.__tickMs); return { ran: true }; } };\n"
      ),
      "@/lib/redis": redisShimPath,
      "@/lib/email-notify": emailShimPath,
      "@/": root + "/",
    },
    moduleCache: false,
  });
  const route = await routeJiti.import(path.join(root, "app/api/cron/tick/route.ts"));
  const { NextRequest } = await routeJiti.import("next/server");
  const realNow = Date.now;
  let offset = 0;
  Date.now = () => realNow() + offset;
  globalThis.__advance = (ms) => (offset += ms);
  try {
    const call = async (tickMs) => {
      globalThis.__tickMs = tickMs;
      const res = await route.GET(new NextRequest("http://x/api/cron/tick?key=cron-test"));
      return res.json();
    };
    fakeRedisState.lists.set(RETRY, [queued(1)]);
    assert.equal((await call(45_000)).d1Retry, undefined);
    assert.equal(chaosState.requestCount, 0);
    assert.equal((await call(1_000)).d1Retry.succeeded, 1);
  } finally {
    Date.now = realNow;
  }
});

await test("B3: any Sheets error (401/403/429/500/network) or missing required tab fails the backfill", async () => {
  for (const code of [401, 403, 429, 500, undefined]) {
    fresh();
    fakeSheets.failNext = { op: "get", tab: "attendance", error: Object.assign(new Error(`boom ${code}`), { code }) };
    await assert.rejects(
      d1BackfillMod.backfillSpreadsheetToD1(TOKEN, SHEET_ID, { teacherEmail: "t@x.th" }),
      /Sheet read failed on attendance/
    );
    assert.equal(q("SELECT backfill_status FROM teachers")[0].backfill_status, "error");
  }
  fresh();
  fakeSheets.failNext = { op: "get", tab: "audit_log", error: Object.assign(new Error("Quota"), { code: 429 }) };
  await assert.rejects(d1BackfillMod.verifySpreadsheetAgainstD1(TOKEN, SHEET_ID), /audit_log/);
  fresh();
  fakeSheets.tabs.delete("students");
  await assert.rejects(d1BackfillMod.verifySpreadsheetAgainstD1(TOKEN, SHEET_ID), /students/);
  fresh();
  fakeSheets.tabs.delete("audit_log");
  assert.equal((await d1BackfillMod.verifySpreadsheetAgainstD1(TOKEN, SHEET_ID)).allMatched, true);
});

await test("B3: CLI report + exit code (skipped/failed are non-zero unless --allow-skipped)", async () => {
  const { runTargets } = await import("./d1-cli-common.mjs");
  const lines = [];
  const deps = {
    getAdminRefreshToken: async (e) => (e.startsWith("skip") ? null : e),
    refreshGoogleAccessToken: async (t) => ({ access_token: t }),
    findSpreadsheet: async (t) => `sheet-${t}`,
  };
  const run = async (_t, _s, email) => {
    if (email.startsWith("err")) throw new Error("403");
    return !email.startsWith("drift");
  };
  const go = (emails, allowSkipped = false) =>
    runTargets({ tag: "t", emails, deps, run, allowSkipped, log: (l) => lines.push(l) });
  assert.equal(await go(["ok@x.th"]), 0);
  assert.equal(await go(["ok@x.th", "skip@x.th"]), 1);
  assert.equal(await go(["ok@x.th", "skip@x.th"], true), 0);
  assert.equal(await go(["err@x.th"], true), 1);
  assert.equal(await go(["drift@x.th"], true), 1);
  assert.equal(await go([]), 1);
  assert.match(lines.join("\n"), /SKIPPED\s+s\*\*\*@x\.th/);

  // The real CLIs, run from an empty temp cwd: no stored token -> skipped.
  const env = { ...process.env, D1_PROXY_URL: baseUrl, UPSTASH_REDIS_REST_URL: "", KV_REST_API_URL: "" };
  for (const cli of ["d1-verify.mjs", "d1-backfill.mjs"]) {
    const spawn = (...args) =>
      spawnSync(process.execPath, [path.join(here, cli), "--email", "nobody@x.th", ...args], {
        cwd: shimDir, env, encoding: "utf8", timeout: 60_000,
      });
    const strict = spawn();
    assert.equal(strict.status, 1, strict.stdout + strict.stderr);
    assert.match(strict.stdout, /verified=0 skipped=1 failed=0/);
    assert.equal(spawn("--allow-skipped").status, 0);
  }
});

await test("M1: signature binds method and path; strict timestamp; nonce is single-use", async () => {
  fresh();
  const body = { op: "verifyTab", payload: { spreadsheetId: SHEET_ID, tab: "courses" } };
  assert.equal((await post("/v1/ops", body, { signPath: "/v1/admin/summary" })).status, 401);
  assert.equal((await post("/v1/ops", body, { signMethod: "PUT" })).status, 401);
  for (const timestamp of [`0${Date.now()}`, `${Date.now()}0`, String(Date.now()).slice(0, 11), "1e12"]) {
    assert.equal((await post("/v1/ops", body, { timestamp })).status, 401, timestamp);
  }
  assert.equal((await post("/v1/ops", body, { timestamp: String(Math.floor(Date.now() / 1000)) })).status, 200);
  assert.equal((await post("/v1/ops", body, { nonce: "not-a-uuid" })).status, 401);
  const nonce = randomUUID();
  const init = signed("/v1/ops", body, { nonce });
  assert.equal((await fetch(`${baseUrl}/v1/ops`, init)).status, 200);
  const replay = await fetch(`${baseUrl}/v1/ops`, init);
  assert.equal(replay.status, 401);
  assert.equal((await replay.json()).error, "replay_detected");
});

await test("M1: secrets under 32 chars fail closed; admin endpoint never accepts the proxy secret", async () => {
  fresh();
  const call = async (pathname, secret, env) =>
    (await workerIndexMod.handleProxyRequest(
      new Request(`http://x${pathname}`, signed(pathname, {}, { secret })),
      { DB: d1Adapter, ...env }
    )).status;
  assert.equal(await call("/v1/ops", "short", { D1_PROXY_SECRET: "short" }), 500);
  assert.equal(await call("/v1/ops", PROXY_SECRET, {}), 500);
  const s = PROXY_SECRET;
  assert.equal(await call("/v1/admin/summary", s, { D1_PROXY_SECRET: s }), 503);
  assert.equal(await call("/v1/admin/summary", s, { D1_PROXY_SECRET: s, D1_ADMIN_SECRET: s }), 503);
  assert.equal(await call("/v1/admin/summary", "short", { D1_PROXY_SECRET: s, D1_ADMIN_SECRET: "short" }), 503);
  delete process.env.D1_ADMIN_SECRET;
  const r = await d1ClientMod.fetchD1AdminSummary({});
  process.env.D1_ADMIN_SECRET = ADMIN_SECRET;
  assert.equal(r.ok, false);
  assert.equal(chaosState.requestCount, 0);
});

await test("M2: HTTP 200 with unreadable / non-JSON / non-ok body is a failure and gets queued", async () => {
  for (const [set, expected] of [
    [() => (chaosState.rawReply = "<html>"), "invalid_json"],
    [() => (chaosState.rawReply = ""), "invalid_json"],
    [() => (chaosState.rawReply = '{"ok":false}'), "invalid_json"],
    [() => (chaosState.cutBody = true), "response_read_error"],
  ]) {
    fresh();
    set();
    await d1MirrorMod.safeD1Mirror("addAttendance", { spreadsheetId: SHEET_ID, record: att("m2") }, {
      spreadsheetId: SHEET_ID, tabName: "attendance",
    });
    assert.equal(list(RETRY).length, 1);
    assert.equal(JSON.parse(list(RETRY)[0]).lastError, expected);
  }
});

await test("M3: plain upsertTeacher keeps backfill_status=verified", async () => {
  fresh();
  await op("upsertTeacher", { teacherEmail: "t@x.th", backfillStatus: "verified", lastBackfillAt: "2026-12-01" });
  await op("upsertTeacher", { teacherEmail: "t@x.th" });
  const row = q("SELECT backfill_status, last_backfill_at FROM teachers")[0];
  assert.deepEqual(row, { backfill_status: "verified", last_backfill_at: "2026-12-01" });
});

await test("M3: duplicate-file merge only flags a backfill; the next scheduler pass runs it", async () => {
  fresh();
  await op("upsertTeacher", { teacherEmail: "t@x.th", backfillStatus: "verified" });
  const drive = fakeGoogle.google.drive();
  const list0 = drive.files.list;
  drive.files.list = async () => ({ data: { files: [{ id: SHEET_ID }, { id: "DUP" }] } });
  try {
    process.env.D1_AUTO_BACKFILL_ENABLED = "true";
    chaosState.reset();
    await sheetsMod.initializeSpreadsheet(TOKEN);
    assert.equal(chaosState.requestCount, 0, "merge must not call D1 inside the request");
    assert.ok(fakeRedisState.kv.has(`attendance:d1:needs-backfill:${SHEET_ID}`));
    const res = await d1BackfillMod.ensureTeacherBackfillOnce(TOKEN, SHEET_ID, "t@x.th");
    assert.equal(res.ran, true);
    assert.equal(fakeRedisState.kv.has(`attendance:d1:needs-backfill:${SHEET_ID}`), false);
  } finally {
    drive.files.list = list0;
  }
});

await test("M3: scheduler closes classes before any D1 teacher sync", async () => {
  fresh();
  const schedJiti = createJiti(import.meta.url, {
    alias: {
      googleapis: path.join(importSafetyDir, "fake-googleapis.cjs"),
      "@/lib/redis": redisShimPath,
      "@/lib/email-notify": emailShimPath,
      "@/lib/token-registry": shim("registry.cjs", `module.exports = {
        listKnownAdminEmails: async () => ["t@x.th"], getAdminTokenHealth: async () => ({ status: "ok" }),
        getAdminRefreshToken: async () => "r", saveAdminRefreshToken: async () => {},
        markAdminTokenOk: async () => {}, markAdminTokenInvalid: async () => {}, recordTick: async () => {} };\n`),
      "@/lib/google-token": shim("google-token.cjs", `class GoogleTokenRefreshError extends Error {}
        module.exports = { GoogleTokenRefreshError, refreshGoogleAccessToken: async () => ({ access_token: "a", refresh_token: "r" }) };\n`),
      "@/lib/notify": shim("notify.cjs", "module.exports = { notifyAdminOnOpen: async () => {} };\n"),
      "@/lib/session-store": shim("session-store.cjs", "module.exports = { registerSession: async () => {} };\n"),
      "@/": root + "/",
    },
    moduleCache: false,
  });
  seedRawRow("courses", ["C1", "t", "1", "2", "2569", "x"]);
  seedRawRow("sessions", ["s1", "C1", "1", "1", "2026-12-01", "123456", "0", "0", "200", "15", "30",
    "2026-12-01T01:00:00.000Z", "", "3", "W3"]);
  const scheduler = await schedJiti.import(path.join(root, "lib/scheduler.ts"));
  let closedAtSync;
  chaosState.onRequest = (name) => {
    if (name === "upsertTeacher") closedAtSync = fakeSheets.tabs.get("sessions")[1][12];
  };
  await scheduler.runSchedulerTick();
  assert.ok(closedAtSync, "teacher sync ran before the class was closed (or never ran)");
});

await test("M4: verify is read-only unless writeState; duplicate Sheet keys are drift", async () => {
  fresh();
  seedRawRow("students", ["660000001", "ก", "ข", "C1", "1", "1"]);
  await d1BackfillMod.backfillSpreadsheetToD1(TOKEN, SHEET_ID);
  sqliteDb.exec("DELETE FROM sync_state");
  chaosState.reset();
  await d1BackfillMod.verifySpreadsheetAgainstD1(TOKEN, SHEET_ID);
  assert.equal(q("SELECT * FROM sync_state").length, 0);
  assert.ok(chaosState.ops.every((o) => o === "verifyTab"), chaosState.ops.join());
  await d1BackfillMod.verifySpreadsheetAgainstD1(TOKEN, SHEET_ID, { writeState: true });
  assert.equal(q("SELECT * FROM sync_state").length, 7);

  seedRawRow("students", ["660000001", "ก", "ข", "C1", "1", "1"]);
  const v = await d1BackfillMod.verifySpreadsheetAgainstD1(TOKEN, SHEET_ID);
  assert.equal(v.tabs.students.sheetDuplicateKeys, 1);
  assert.equal(v.tabs.students.status, "drift");
  assert.equal((await d1BackfillMod.backfillSpreadsheetToD1(TOKEN, SHEET_ID)).ok, false);
});

await test("M4: reconcile tombstones D1-only rows but keeps rows newer than the snapshot", async () => {
  fresh();
  await op("addAttendance", { record: att("ghost"), sourceRev: 5 });
  await op("upsertCourse", { course: { course_id: "C|1", section: "1" }, sourceRev: 5 });
  await op("addAttendance", { record: att("live"), sourceRev: 8e15 });
  const plain = await d1BackfillMod.backfillSpreadsheetToD1(TOKEN, SHEET_ID);
  assert.equal(plain.ok, false);
  assert.equal(plain.tabs.attendance.extraInD1, 2);
  assert.ok(attRow("ghost"), "without reconcile nothing is deleted");
  await d1BackfillMod.backfillSpreadsheetToD1(TOKEN, SHEET_ID, { reconcile: true });
  assert.equal(attRow("ghost"), undefined);
  assert.ok(attRow("live"));
  assert.equal(q("SELECT * FROM courses").length, 0);
  assert.equal(q("SELECT * FROM tombstones WHERE record_key = 'ghost'").length, 1);
});

async function seedCourse() {
  await sheetsMod.upsertCourse(TOKEN, SHEET_ID, { course_id: "C1", title: "t", section: "1", semester: "2", year: "2569", lecturer: "x" });
  await sheetsMod.upsertStudents(TOKEN, SHEET_ID, "C1", "1", [{ ...stu("660000001"), course_id: "C1", section: "1" }]);
  await sheetsMod.upsertSemesterConfig(TOKEN, SHEET_ID, {
    course_id: "C1", section: "1", semester_start: "2026-11-16", total_weeks: 15, teaching_schedule: [],
    default_gps_radius: 200, default_otp_min: 15, default_late_min: 15, attendance_threshold: 80,
  });
}

await test("M5: deleteCourseById mirrors only what the Sheet confirmed deleting", async () => {
  fresh();
  await seedCourse();
  fakeSheets.failNext = { op: "get", tab: "semester_config" };
  await sheetsMod.deleteCourseById(TOKEN, SHEET_ID, "C1", "1");
  assert.equal(q("SELECT * FROM courses").length, 0);
  assert.equal(q("SELECT * FROM semester_config").length, 1, "config stays: Sheet did not delete it");

  fresh();
  await seedCourse();
  fakeSheets.failNext = { op: "get", tab: "students" };
  await assert.rejects(sheetsMod.deleteCourseById(TOKEN, SHEET_ID, "C1", "1"), /students/);
  assert.equal(q("SELECT * FROM students").length, 1);
  assert.equal(q("SELECT * FROM semester_config").length, 1);
  assert.equal(q("SELECT * FROM courses").length, 0);
});

await test("M5: period_end/part_number 0 keeps Sheet and D1 identical", async () => {
  fresh();
  await sheetsMod.createSession(TOKEN, SHEET_ID, {
    session_id: "s0", course_id: "C1", section: "1", period: "1", date: "2026-12-01", otp: "1",
    lat: 0, lng: 0, radius_m: 1, late_after_min: 1, otp_expire_min: 1, opened_at: "x", closed_at: "",
  });
  await assertFullParity("create");
  await sheetsMod.updateSessionById(TOKEN, SHEET_ID, "s0", { period_end: 0, part_number: 0 });
  assert.deepEqual(q("SELECT period_end, part_number FROM sessions")[0], { period_end: 0, part_number: 0 });
  await assertFullParity("update to 0");
});

await test("M6: oversized streaming body is cut off with 413 without being buffered", async () => {
  fresh();
  let pulled = 0;
  const endless = new ReadableStream({
    pull(c) {
      pulled++;
      c.enqueue(new Uint8Array(64 * 1024));
    },
  });
  const res = await workerIndexMod.handleProxyRequest(
    new Request("http://x/v1/ops", { method: "POST", body: endless, duplex: "half" }),
    { DB: d1Adapter, D1_PROXY_SECRET: PROXY_SECRET }
  );
  assert.equal(res.status, 413);
  assert.ok(pulled < 40, `pulled ${pulled} chunks`);
});

await test("M6: roster replacement is one atomic batch; over-limit is rejected whole", async () => {
  fresh();
  const many = (n) => Array.from({ length: n }, (_, i) => stu(String(660000000 + i)));
  const replace = (students, sourceRev) => op("upsertStudents", { courseId: "C1", section: "1", students, sourceRev });
  const sizes = [];
  const batch0 = d1Adapter.batch;
  d1Adapter.batch = (stmts) => (sizes.push(stmts.length), batch0(stmts));
  assert.equal((await replace(many(450), 1)).status, 200);
  assert.ok(sizes.some((n) => n > 450), `roster split into ${sizes.join()}`);
  d1Adapter.batch = batch0;
  const big = await replace(many(501), 2);
  assert.equal(big.status, 400);
  assert.match(big.error, /payload_too_large/);
  assert.equal((await replace([stu("1"), { firstname: "no id" }], 3)).status, 400);
  sqliteDb.exec("CREATE TRIGGER boom BEFORE INSERT ON students WHEN NEW.student_id = 'boom' BEGIN SELECT RAISE(ABORT, 'x'); END");
  assert.equal((await replace([stu("2"), stu("boom")], 4)).status, 500);
  assert.equal(q("SELECT * FROM students").length, 450, "roster must be untouched after failures");
});

await test("m1: outbox + alert email carry metadata only; summary is tenant-filtered", async () => {
  fresh();
  process.env.DEV_ALERT_EMAIL = "dev@x.th";
  process.env.DEV_ALERT_RESEND_API_KEY = "k";
  const secretRow = att("p1", { firstname: "ลับเฉพาะ", ip_address: "10.9.8.7", lat: 18.123456, lng: 99.1 });
  fakeRedisState.lists.set(RETRY, [
    queued(1, { retryCount: 4, payload: { spreadsheetId: SHEET_ID, record: { ...secretRow, session_id: "" }, sourceRev: 7 } }),
  ]);
  const res = await d1MirrorMod.flushD1RetryQueue();
  delete process.env.DEV_ALERT_EMAIL;
  delete process.env.DEV_ALERT_RESEND_API_KEY;
  assert.equal(res.deadLettered, 1);
  const outbox = q("SELECT * FROM sync_outbox");
  assert.equal(outbox[0].source_rev, 7);
  assert.equal(outbox[0].table_name, "attendance");
  for (const text of [JSON.stringify(outbox), JSON.stringify(globalThis.__d1TestEmails)]) {
    for (const pii of ["ลับเฉพาะ", "10.9.8.7", "18.123456"]) assert.ok(!text.includes(pii), pii);
  }
  assert.equal(globalThis.__d1TestEmails.length, 1);
  await op("recordOutboxEvent", { eventId: "other", spreadsheetId: "OTHER", opName: "addStudent", status: "dead_letter" });
  const mine = await d1ClientMod.fetchD1AdminSummary({ spreadsheetId: SHEET_ID });
  assert.deepEqual(mine.data.outbox, [{ status: "dead_letter", count: 1 }]);
});

await test("m1: queue cap increments the dropped counter; events older than 7 days are dead-lettered unsent", async () => {
  fresh();
  fakeRedisState.lists.set(RETRY, Array.from({ length: d1MirrorMod.D1_RETRY_CAP }, (_, i) => queued(i)));
  chaosState.forceStatus = 500;
  await d1MirrorMod.safeD1Mirror("addAttendance", { spreadsheetId: SHEET_ID, record: att("cap") }, {
    spreadsheetId: SHEET_ID, tabName: "attendance",
  });
  assert.equal(list(RETRY).length, d1MirrorMod.D1_RETRY_CAP);
  assert.equal(fakeRedisState.kv.get(d1MirrorMod.D1_DROPPED_KEY), 1);

  fresh();
  fakeRedisState.lists.set(RETRY, [queued(1, { enqueuedAt: Date.now() - 8 * 86400_000 })]);
  const res = await d1MirrorMod.flushD1RetryQueue();
  assert.equal(res.deadLettered, 1);
  assert.ok(!chaosState.ops.includes("addAttendance"));
  assert.equal(JSON.parse(list(DEAD)[0]).lastError, "expired");
});

// ── Round 2 ──
await test("R2-B1: disjoint updates of one row delivered out of order keep both fields", async () => {
  fresh();
  await sheetsMod.addAttendance(TOKEN, SHEET_ID, att("d1"));
  await sheetsMod.createSession(TOKEN, SHEET_ID, {
    session_id: "s1", course_id: "C1", section: "1", period: "1", date: "2026-12-01", otp: "1",
    lat: 0, lng: 0, radius_m: 1, late_after_min: 1, otp_expire_min: 1, opened_at: "x", closed_at: "",
  });
  chaosState.forceStatus = 500; // hold every update in the queue
  await sheetsMod.editAttendanceRecord(TOKEN, SHEET_ID, "d1", "late", "note-A");
  await sheetsMod.updateAttendanceFields(TOKEN, SHEET_ID, "d1", { flagged: true, flagged_at: "t" });
  await sheetsMod.updateSessionById(TOKEN, SHEET_ID, "s1", { week_label: "W9" });
  await sheetsMod.closeSessionInSheet(TOKEN, SHEET_ID, "s1", "2026-12-01T02:00:00.000Z");
  chaosState.forceStatus = 0;
  // Deliver newest first.
  for (const raw of list(RETRY).slice()) {
    const e = JSON.parse(raw);
    assert.equal((await d1ClientMod.sendD1Op(e.op, e.payload)).ok, true);
  }
  const row = attRow("d1");
  assert.deepEqual([row.status, row.edit_note, row.flagged], ["late", "note-A", 1]);
  const sess = q("SELECT week_label, closed_at FROM sessions")[0];
  assert.deepEqual(sess, { week_label: "W9", closed_at: "2026-12-01T02:00:00.000Z" });
  await assertFullParity("out-of-order updates");
});

await test("R2-B1: override and bulk GPS-off mirror full rows too", async () => {
  fresh();
  await sheetsMod.createSession(TOKEN, SHEET_ID, {
    session_id: "s1", course_id: "C1", section: "1", period: "1", date: "2026-12-01", otp: "1",
    lat: 0, lng: 0, radius_m: 1, late_after_min: 1, otp_expire_min: 1, opened_at: "x", closed_at: "",
  });
  await sheetsMod.addAttendance(TOKEN, SHEET_ID, att("g1", { status: "gps_fail" }));
  await sheetsMod.addAttendance(TOKEN, SHEET_ID, att("g2", { status: "gps_fail" }));
  chaosState.reset();
  await sheetsMod.overrideAttendanceRecord(TOKEN, SHEET_ID, "g1", "2026-12-01T01:10:00.000Z");
  await sheetsMod.bulkDisableGpsForSessions(TOKEN, SHEET_ID, ["s1"]);
  assert.ok(chaosState.ops.every((o) => o === "backfillChunk"), chaosState.ops.join());
  await assertFullParity("override + bulk");
});

await test("R2-B2: a claim that was taken back can neither ack nor move the new claim", async () => {
  fresh();
  fakeRedisState.lists.set(RETRY, [queued(1)]);
  const first = await d1MirrorMod.claimRetryItem();
  assert.equal(await d1MirrorMod.requeueStaleInflight(0), 1);
  const second = await d1MirrorMod.claimRetryItem();
  assert.notEqual(second.claimId, first.claimId);
  await d1MirrorMod.ackRetryItem(first.claimId);
  assert.equal(inflight().length, 1, "stale ack must not remove the new claim");
  await d1MirrorMod.ackRetryItem(second.claimId);
  assert.equal(inflight().length, 0);

  // A flush whose claim is taken back mid-request must not requeue a duplicate.
  fresh();
  fakeRedisState.lists.set(RETRY, [queued(1)]);
  chaosState.forceStatus = 500;
  chaosState.onRequest = () => {
    const claims = fakeRedisState.hashes.get(d1MirrorMod.D1_INFLIGHT_KEY);
    for (const [id, raw] of claims) {
      claims.delete(id);
      list(RETRY).push(raw);
    }
  };
  const res = await d1MirrorMod.flushD1RetryQueue();
  assert.equal(res.requeued, 0);
  assert.equal(list(RETRY).length, 1);
});

await test("R2-B2: no claim starts after the deadline; a tiny budget touches nothing", async () => {
  fresh();
  fakeRedisState.lists.set(RETRY, [queued(0), queued(1), queued(2)]);
  assert.equal((await d1MirrorMod.flushD1RetryQueue({ budgetMs: 499 })).skipped, true);
  assert.equal(fakeRedisState.calls.eval, 0);
  chaosState.delayMs = 700;
  const res = await d1MirrorMod.flushD1RetryQueue({ budgetMs: 600 });
  assert.equal(res.timedOut, true);
  assert.equal(res.processed, 1);
  assert.equal(list(RETRY).length, 3);
  assert.equal(inflight().length, 0);
});

await test("R2-B2: a failed initial enqueue is reported with metadata only", async () => {
  fresh();
  chaosState.forceStatus = 500;
  fakeRedisState.failPush = RETRY;
  const before = d1MirrorMod.getD1EnqueueFailures();
  const lines = [];
  const orig = console.error;
  console.error = (...a) => lines.push(a.join(" "));
  try {
    await d1MirrorMod.safeD1Mirror(
      "addStudent",
      { spreadsheetId: SHEET_ID, student: { ...stu("660000009", "ลับเฉพาะ"), course_id: "C1", section: "1" } },
      { spreadsheetId: SHEET_ID, tabName: "students", entityKey: "660000009__C1__1" }
    );
  } finally {
    console.error = orig;
  }
  assert.equal(d1MirrorMod.getD1EnqueueFailures(), before + 1);
  const text = lines.join("\n");
  assert.match(text, /event LOST/);
  assert.match(text, /stu_[0-9a-f]{12}/);
  assert.ok(!text.includes("660000009") && !text.includes("ลับเฉพาะ"), text);
});

await test("R2-B3: an error without a real 400 status is never treated as a missing tab", async () => {
  for (const extra of [{}, { code: "400" }, { code: 500 }]) {
    fresh();
    const error = Object.assign(new Error("Unable to parse range: audit_log"), extra);
    fakeSheets.failNext = { op: "get", tab: "audit_log", error };
    await assert.rejects(d1BackfillMod.verifySpreadsheetAgainstD1(TOKEN, SHEET_ID), /audit_log/);
  }
  for (const extra of [{ status: 400 }, { code: 400 }, { response: { status: 400 } }]) {
    fresh();
    const error = Object.assign(new Error("Unable to parse range: audit_log"), extra);
    fakeSheets.failNext = { op: "get", tab: "audit_log", error };
    assert.equal((await d1BackfillMod.verifySpreadsheetAgainstD1(TOKEN, SHEET_ID)).allMatched, true);
  }
});

await test("R2-m1: student ids are hashed in the outbox and alert email", async () => {
  for (const [tabName, entityKey] of [["students", "660000009__C1__1"], ["attendance", "660000009__C1"]]) {
    fresh();
    process.env.DEV_ALERT_EMAIL = "dev@x.th";
    process.env.DEV_ALERT_RESEND_API_KEY = "k";
    fakeRedisState.lists.set(RETRY, [queued(1, { retryCount: 4, tabName, entityKey })]);
    chaosState.forceStatus = 500;
    chaosState.onRequest = (name) => (chaosState.forceStatus = name === "recordOutboxEvent" ? 0 : 500);
    // The server reads forceStatus after onRequest, so only the replay fails.
    await d1MirrorMod.flushD1RetryQueue();
    delete process.env.DEV_ALERT_EMAIL;
    delete process.env.DEV_ALERT_RESEND_API_KEY;
    const outbox = q("SELECT record_key FROM sync_outbox");
    assert.match(outbox[0].record_key, /^stu_[0-9a-f]{12}$/);
    assert.ok(!JSON.stringify(globalThis.__d1TestEmails).includes("660000009"));
    assert.equal(globalThis.__d1TestEmails.length, 1);
  }
});

await test("R2-m1: blank spreadsheetId on admin summary is 400; absent is the global summary", async () => {
  fresh();
  for (const spreadsheetId of ["", "   ", null, 5]) {
    const res = await post("/v1/admin/summary", { spreadsheetId }, { secret: ADMIN_SECRET });
    assert.equal(res.status, 400, JSON.stringify(spreadsheetId));
    assert.equal((await res.json()).error, "invalid_spreadsheet_id");
  }
  assert.equal((await post("/v1/admin/summary", {}, { secret: ADMIN_SECRET })).status, 200);
});

await test("R2-B1: an insert's revision is reserved before its Sheet append", async () => {
  fresh();
  chaosState.forceStatus = 500;
  await sheetsMod.addAttendance(TOKEN, SHEET_ID, att("p1"));
  await sheetsMod.editAttendanceRecord(TOKEN, SHEET_ID, "p1", "late", "n");
  const [edit, insert] = list(RETRY).map((r) => JSON.parse(r).payload.sourceRev);
  assert.ok(insert < edit);
});

// ── Round 3 ──
const SESSION = {
  session_id: "s3", course_id: "C1", section: "1", period: "1", date: "2026-12-01", otp: "1",
  lat: 0, lng: 0, radius_m: 1, late_after_min: 1, otp_expire_min: 1, opened_at: "x", closed_at: "",
};

await test("R3-B1: a failed re-read emits nothing; bulk GPS-off keeps otp_enabled (column Z)", async () => {
  fresh();
  await sheetsMod.addAttendance(TOKEN, SHEET_ID, att("r3"));
  chaosState.reset();
  // The update's own read succeeds; the mirror's re-read fails.
  const orig = console.error;
  const lines = [];
  console.error = (...a) => lines.push(a.join(" "));
  try {
    fakeSheets.failNext = { op: "get", tab: "attendance", skip: 1 };
    await sheetsMod.editAttendanceRecord(TOKEN, SHEET_ID, "r3", "late", "n");
  } finally {
    console.error = orig;
    fakeSheets.failNext = null;
  }
  assert.equal(fakeSheets.tabs.get("attendance")[1][6], "late");
  assert.equal(chaosState.ops.length + list(RETRY).length, 0);
  assert.equal(attRow("r3").status, "present");
  assert.match(lines.join(), /re-read of attendance failed — not mirrored/);

  fresh();
  await sheetsMod.createSession(TOKEN, SHEET_ID, { ...SESSION, otp_enabled: false });
  await sheetsMod.bulkDisableGpsForSessions(TOKEN, SHEET_ID, ["s3"]);
  assert.equal(fakeSheets.tabs.get("sessions")[1][25], "FALSE");
  await assertFullParity("bulk keeps column Z");
});

await test("R3-B2: inflight:v2, duplicate claimId and wrong-type guards, no op under 300ms", async () => {
  assert.equal(d1MirrorMod.D1_INFLIGHT_KEY, "attendance:d1:inflight:v2");

  fresh();
  fakeRedisState.lists.set(RETRY, [queued(1), queued(2)]);
  const uuid = crypto.randomUUID;
  crypto.randomUUID = () => "00000000-0000-4000-8000-000000000000";
  try {
    const a = await d1MirrorMod.claimRetryItem();
    const b = await d1MirrorMod.claimRetryItem();
    assert.equal(a.raw, b.raw);
  } finally {
    crypto.randomUUID = uuid;
  }
  assert.equal(list(RETRY).length, 1);
  assert.equal(inflight().length, 1);

  fresh();
  fakeRedisState.lists.set(RETRY, [queued(1)]);
  fakeRedisState.lists.set(d1MirrorMod.D1_INFLIGHT_KEY, ["legacy"]);
  assert.equal(await d1MirrorMod.claimRetryItem(), null);
  assert.equal(list(RETRY).length, 1, "nothing popped");

  fresh();
  fakeRedisState.lists.set(RETRY, [queued(1), queued(2), queued(3)]);
  chaosState.delayMs = 400;
  const res = await d1MirrorMod.flushD1RetryQueue({ budgetMs: 600 });
  assert.equal(res.timedOut, true);
  assert.equal(res.processed, 1);
  assert.equal(chaosState.ops.length, 1, "no second request with <300ms left");
});

await test("R3-B2: the alert email is skipped under 2s and abortable otherwise", async () => {
  for (const [budgetMs, emails] of [[1500, 0], [8000, 1]]) {
    fresh();
    process.env.DEV_ALERT_EMAIL = "dev@x.th";
    process.env.DEV_ALERT_RESEND_API_KEY = "k";
    fakeRedisState.lists.set(RETRY, [queued(1, { retryCount: 4 })]);
    chaosState.forceStatus = 500;
    const res = await d1MirrorMod.flushD1RetryQueue({ budgetMs });
    delete process.env.DEV_ALERT_EMAIL;
    delete process.env.DEV_ALERT_RESEND_API_KEY;
    assert.equal(res.deadLettered, 1);
    assert.equal(globalThis.__d1TestEmails.length, emails);
    if (emails) assert.ok(globalThis.__d1TestEmails[0][4] instanceof AbortSignal);
  }
});

await test("R3-B3: response.status 500 beats code 400 on audit_log", async () => {
  fresh();
  const error = Object.assign(new Error("Unable to parse range: audit_log"), { code: 400, response: { status: 500 } });
  fakeSheets.failNext = { op: "get", tab: "audit_log", error };
  await assert.rejects(d1BackfillMod.verifySpreadsheetAgainstD1(TOKEN, SHEET_ID), /audit_log/);
});

await test("R3-m1: a manual attendance_id (<session>_<student_id>) is hashed; a UUID stays", async () => {
  for (const [entityKey, plain] of [
    [`${crypto.randomUUID()}_660000009`, false],
    ["6f1e2d3c-1111-4222-8333-944455556666", true],
  ]) {
    fresh();
    process.env.DEV_ALERT_EMAIL = "dev@x.th";
    process.env.DEV_ALERT_RESEND_API_KEY = "k";
    fakeRedisState.lists.set(RETRY, [queued(1, { retryCount: 4, tabName: "attendance", entityKey })]);
    chaosState.forceStatus = 500;
    chaosState.onRequest = (name) => (chaosState.forceStatus = name === "recordOutboxEvent" ? 0 : 500);
    await d1MirrorMod.flushD1RetryQueue();
    delete process.env.DEV_ALERT_EMAIL;
    delete process.env.DEV_ALERT_RESEND_API_KEY;
    const key = q("SELECT record_key FROM sync_outbox")[0].record_key;
    if (plain) assert.equal(key, entityKey);
    else {
      assert.match(key, /^stu_[0-9a-f]{12}$/);
      assert.ok(!JSON.stringify(globalThis.__d1TestEmails).includes("660000009"));
    }
  }
});

// ── D1_REDIS_PREFIX namespace isolation ──
console.log("\n=== D1_REDIS_PREFIX: Preview / Staging Key Isolation ===");

function allFakeRedisKeys() {
  return [
    ...new Set([
      ...fakeRedisState.lists.keys(),
      ...fakeRedisState.hashes.keys(),
      ...fakeRedisState.kv.keys(),
      ...fakeRedisState.ttls.keys(),
    ]),
  ];
}

await test('D1_REDIS_PREFIX="preview:" writes all D1 keys strictly under attendance:d1:preview:* (0 prod keys)', async () => {
  fresh();
  process.env.D1_REDIS_PREFIX = "preview:";
  const prodForbidden = new Set([
    "attendance:d1:retry",
    "attendance:d1:inflight:v2",
    "attendance:d1:deadletter",
    "attendance:d1:dropped",
    "attendance:d1:lease",
    `attendance:d1:rev:${SHEET_ID}`,
    `attendance:d1:needs-backfill:${SHEET_ID}`,
    `attendance:d1:backfilled:${SHEET_ID}`,
    `attendance:d1:backfill-lock:${SHEET_ID}`,
  ]);
  const assertIsolated = (label) => {
    const keys = allFakeRedisKeys();
    assert.ok(keys.length > 0, `[${label}] expected at least one preview key`);
    for (const k of keys) {
      assert.ok(k.startsWith("attendance:d1:preview:"), `[${label}] leaked non-preview key: ${k}`);
      assert.ok(!prodForbidden.has(k), `[${label}] touched production key: ${k}`);
    }
  };

  try {
    // 1) rev counter
    const rev1 = await d1MirrorMod.nextSourceRev(SHEET_ID);
    const rev2 = await d1MirrorMod.nextSourceRev(SHEET_ID);
    assert.ok(rev2 > rev1);
    assert.ok(fakeRedisState.kv.has(`attendance:d1:preview:rev:${SHEET_ID}`));
    assertIsolated("rev");

    // 2) enqueue + dropped counter when capped
    fakeRedisState.lists.set(
      "attendance:d1:preview:retry",
      Array.from({ length: d1MirrorMod.D1_RETRY_CAP }, (_, i) => queued(i))
    );
    chaosState.forceStatus = 500;
    await d1MirrorMod.safeD1Mirror(
      "addAttendance",
      { spreadsheetId: SHEET_ID, record: att("prev-cap") },
      { spreadsheetId: SHEET_ID, tabName: "attendance", entityKey: "prev-cap" }
    );
    assert.equal(list("attendance:d1:preview:retry").length, d1MirrorMod.D1_RETRY_CAP);
    assert.equal(fakeRedisState.kv.get("attendance:d1:preview:dropped"), 1);
    assertIsolated("enqueue+dropped");

    // 3) claim + lease + inflight + ack
    fakeRedisState.reset();
    chaosState.forceStatus = 500;
    await d1MirrorMod.safeD1Mirror(
      "addAttendance",
      { spreadsheetId: SHEET_ID, record: att("prev-1") },
      { spreadsheetId: SHEET_ID, tabName: "attendance", entityKey: "prev-1" }
    );
    assert.equal(list("attendance:d1:preview:retry").length, 1);
    const claim = await d1MirrorMod.claimRetryItem();
    assert.ok(claim?.claimId);
    assert.equal(fakeRedisState.hashes.get("attendance:d1:preview:inflight:v2")?.size, 1);
    assert.equal(fakeRedisState.hashes.get("attendance:d1:preview:lease")?.size, 1);
    assertIsolated("claim+lease");

    await d1MirrorMod.ackRetryItem(claim.claimId);
    assert.equal(fakeRedisState.hashes.get("attendance:d1:preview:inflight:v2")?.size, 0);
    assert.equal(fakeRedisState.hashes.get("attendance:d1:preview:lease")?.size, 0);
    assertIsolated("ack");

    // 4) requeueStaleInflight
    fakeRedisState.hashes.set("attendance:d1:preview:inflight:v2", new Map([["stale-1", queued(10)]]));
    fakeRedisState.hashes.set("attendance:d1:preview:lease", new Map([["stale-1", Date.now() - 121_000]]));
    assert.equal(await d1MirrorMod.requeueStaleInflight(), 1);
    assert.equal(list("attendance:d1:preview:retry").length, 1);
    assertIsolated("requeueStaleInflight");

    // 5) flush -> requeue, then deadletter
    const flushRequeue = await d1MirrorMod.flushD1RetryQueue({ maxItems: 5 });
    assert.equal(flushRequeue.requeued, 1);
    assert.equal(list("attendance:d1:preview:retry").length, 1);
    assertIsolated("flush-requeue");

    fakeRedisState.lists.set("attendance:d1:preview:retry", [queued(11, { retryCount: 4 })]);
    const flushDead = await d1MirrorMod.flushD1RetryQueue({ maxItems: 5 });
    assert.equal(flushDead.deadLettered, 1);
    assert.equal(list("attendance:d1:preview:deadletter").length, 1);
    assertIsolated("deadletter");

    // 6) backfill keys (needs-backfill, backfill-lock, backfilled)
    chaosState.forceStatus = 0;
    process.env.D1_AUTO_BACKFILL_ENABLED = "true";
    await d1BackfillMod.requestBackfill(SHEET_ID);
    assert.ok(fakeRedisState.kv.has(`attendance:d1:preview:needs-backfill:${SHEET_ID}`));
    const bf = await d1BackfillMod.ensureTeacherBackfillOnce(TOKEN, SHEET_ID, "preview@lpru.ac.th");
    assert.equal(bf.ran, true);
    assert.equal(bf.ok, true);
    assert.equal(fakeRedisState.kv.has(`attendance:d1:preview:needs-backfill:${SHEET_ID}`), false);
    assert.ok(fakeRedisState.kv.has(`attendance:d1:preview:backfilled:${SHEET_ID}`));
    assert.ok(fakeRedisState.kv.has(`attendance:d1:preview:backfill-lock:${SHEET_ID}`));
    assertIsolated("backfill");
  } finally {
    delete process.env.D1_REDIS_PREFIX;
    process.env.D1_AUTO_BACKFILL_ENABLED = "false";
  }
});

await test('D1_REDIS_PREFIX="bad*prefix " (and other invalid values) fail closed with 0 prod Redis writes', async () => {
  const invalidPrefixes = [
    "bad*prefix ",
    "bad?prefix",
    "bad[0]",
    "bad]prefix",
    "preview:\n",
    "   ",
    "a".repeat(33),
  ];
  try {
    for (const bad of invalidPrefixes) {
      process.env.D1_REDIS_PREFIX = bad;
      assert.throws(() => d1MirrorMod.d1Key("retry"), /Invalid D1_REDIS_PREFIX/, JSON.stringify(bad));
    }

    fresh();
    process.env.D1_REDIS_PREFIX = "bad*prefix ";
    process.env.D1_AUTO_BACKFILL_ENABLED = "true";
    chaosState.forceStatus = 500;

    // Direct entry points throw / fail closed with 0 Redis & 0 D1 writes
    await assert.rejects(d1MirrorMod.flushD1RetryQueue(), /Invalid D1_REDIS_PREFIX/);
    await assert.rejects(d1BackfillMod.requestBackfill(SHEET_ID), /Invalid D1_REDIS_PREFIX/);

    // Fail-open app paths never crash Sheets, yet touch 0 Redis keys
    const beforeLost = d1MirrorMod.getD1EnqueueFailures();
    await d1MirrorMod.safeD1Mirror(
      "addAttendance",
      { spreadsheetId: SHEET_ID, record: att("bad-pref") },
      { spreadsheetId: SHEET_ID, tabName: "attendance", entityKey: "bad-pref" }
    );
    assert.equal(d1MirrorMod.getD1EnqueueFailures(), beforeLost + 1);
    await d1MirrorMod.nextSourceRev(SHEET_ID);
    assert.equal(await d1MirrorMod.claimRetryItem(), null);
    assert.equal(await d1MirrorMod.requeueStaleInflight(), 0);
    const bf = await d1BackfillMod.ensureTeacherBackfillOnce(TOKEN, SHEET_ID, "t@x.th");
    assert.equal(bf.ran, false);
    assert.equal(bf.reason, "error");

    assert.equal(allFakeRedisKeys().length, 0, `Expected 0 Redis keys, got: ${allFakeRedisKeys().join(", ")}`);
    assert.equal(fakeRedisState.calls.eval, 0);
    assert.equal(fakeRedisState.calls.set, 0);
    assert.equal(fakeRedisState.calls.get, 0);
    assert.equal(chaosState.requestCount, 0);

    // When D1 is disabled, invalid D1_REDIS_PREFIX does NOT throw on gated paths
    process.env.D1_DUAL_WRITE_ENABLED = "false";
    assert.equal((await d1MirrorMod.flushD1RetryQueue()).skipped, true);
    assert.equal(await d1MirrorMod.requeueStaleInflight(), 0);
    await d1MirrorMod.safeD1Mirror(
      "addAttendance",
      { spreadsheetId: SHEET_ID, record: att("bad-off") },
      { spreadsheetId: SHEET_ID, tabName: "attendance" }
    );
    assert.equal((await d1BackfillMod.ensureTeacherBackfillOnce(TOKEN, SHEET_ID, "t@x.th")).reason, "disabled");
  } finally {
    delete process.env.D1_REDIS_PREFIX;
    process.env.D1_DUAL_WRITE_ENABLED = "true";
    process.env.D1_AUTO_BACKFILL_ENABLED = "false";
  }
});

await test('D1_REDIS_PREFIX="" (and unset) preserves exact production key names 100%', async () => {
  try {
    for (const val of ["", undefined]) {
      fresh();
      if (val === undefined) delete process.env.D1_REDIS_PREFIX;
      else process.env.D1_REDIS_PREFIX = val;

      assert.equal(d1MirrorMod.d1Key("retry"), "attendance:d1:retry");
      assert.equal(d1MirrorMod.d1Key("inflight:v2"), "attendance:d1:inflight:v2");
      assert.equal(d1MirrorMod.d1Key("deadletter"), "attendance:d1:deadletter");
      assert.equal(d1MirrorMod.d1Key("dropped"), "attendance:d1:dropped");
      assert.equal(d1MirrorMod.d1Key("lease"), "attendance:d1:lease");
      assert.equal(d1MirrorMod.d1Key(`rev:${SHEET_ID}`), `attendance:d1:rev:${SHEET_ID}`);
      assert.equal(d1MirrorMod.d1Key(`needs-backfill:${SHEET_ID}`), `attendance:d1:needs-backfill:${SHEET_ID}`);
      assert.equal(d1MirrorMod.d1Key(`backfilled:${SHEET_ID}`), `attendance:d1:backfilled:${SHEET_ID}`);
      assert.equal(d1MirrorMod.d1Key(`backfill-lock:${SHEET_ID}`), `attendance:d1:backfill-lock:${SHEET_ID}`);

      chaosState.forceStatus = 500;
      await d1MirrorMod.safeD1Mirror(
        "addAttendance",
        { spreadsheetId: SHEET_ID, record: att("prod-default") },
        { spreadsheetId: SHEET_ID, tabName: "attendance", entityKey: "prod-default" }
      );
      assert.ok(fakeRedisState.kv.has(`attendance:d1:rev:${SHEET_ID}`));
      assert.equal(list("attendance:d1:retry").length, 1);
    }
  } finally {
    delete process.env.D1_REDIS_PREFIX;
  }
});

await test("Resumable auto-backfill pauses on budgetMs, saves cursor, releases lock, and completes on next tick", async () => {
  fresh();
  const RESUME_SHEET = "SHEET_RESUME_001";
  seedRawRow("courses", ["C1", "Course 1", "1", "2", "2569", "T"]);
  for (let i = 1; i <= 10; i++) {
    seedRawRow("attendance", [
      `att-res-${i}`, "sess-1", "C1", `6600${i}`, `F${i}`, `L${i}`, "present",
      "TRUE", "10", "2026-12-01T01:05:00Z", "FALSE", "", `fp-${i}`, "", "",
      "", "", "FALSE", "FALSE", "", "", "", "gpu", "1.1.1.1", "18.2", "99.5",
    ]);
  }
  const origAuto = process.env.D1_AUTO_BACKFILL_ENABLED;
  try {
    process.env.D1_AUTO_BACKFILL_ENABLED = "true";
    chaosState.delayMs = 40;
    const p1 = await d1BackfillMod.ensureTeacherBackfillOnce(TOKEN, RESUME_SHEET, "resume@lpru.ac.th", {
      budgetMs: 140,
      chunkSize: 2,
    });
    assert.equal(p1.ran, true);
    assert.equal(p1.reason, "partial");
    assert.equal(p1.ok, false);
    assert.ok(fakeRedisState.kv.has(`attendance:d1:backfill-cursor:${RESUME_SHEET}`));
    assert.equal(fakeRedisState.kv.has(`attendance:d1:backfill-lock:${RESUME_SHEET}`), false);

    chaosState.delayMs = 0;
    const p2 = await d1BackfillMod.ensureTeacherBackfillOnce(TOKEN, RESUME_SHEET, "resume@lpru.ac.th", {
      budgetMs: 5000,
      chunkSize: 2,
    });
    assert.equal(p2.ran, true);
    assert.equal(p2.ok, true);
    assert.equal(fakeRedisState.kv.has(`attendance:d1:backfill-cursor:${RESUME_SHEET}`), false);
    assert.ok(fakeRedisState.kv.has(`attendance:d1:backfilled:${RESUME_SHEET}`));

    const v = await d1BackfillMod.verifySpreadsheetAgainstD1(TOKEN, RESUME_SHEET, { bypassEnabledFlag: true });
    assert.equal(v.allMatched, true);
  } finally {
    chaosState.delayMs = 0;
    process.env.D1_AUTO_BACKFILL_ENABLED = origAuto;
  }
});

server.close();
if (sqliteDb) sqliteDb.close();

console.log(`\nSummary: ${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
