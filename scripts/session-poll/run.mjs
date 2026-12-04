// Measures how many Google Sheets read requests one open teacher session page (or
// projector tab) spends per minute: runs the REAL app/api/sheets/session/[sessionId]
// route against the in-memory Google Sheet from scripts/import-safety, driven by the
// same poll loop the page uses, for real wall-clock time, and counts every Sheets API
// read call (values.get / values.batchGet / spreadsheets.get). Synthetic data only.
//
//   node scripts/session-poll/run.mjs [--seconds 60] [--legacy]
//
// --legacy drives the route with the page's old loop (fetch now + setInterval 5 s,
// no visibility handling) instead of lib/visible-poll.ts — used to measure "before".
// Scenarios run concurrently; AsyncLocalStorage attributes each API call to its tab.

import { createJiti } from "jiti";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { AsyncLocalStorage } from "node:async_hooks";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "../..");
const fakes = path.join(root, "scripts/import-safety");
for (const k of ["UPSTASH_REDIS_REST_URL", "UPSTASH_REDIS_REST_TOKEN", "KV_REST_API_URL", "KV_REST_API_TOKEN", "VERCEL"]) delete process.env[k];

const args = process.argv.slice(2);
const SECONDS = Number(args[args.indexOf("--seconds") + 1]) || 60;
const LEGACY = args.includes("--legacy");

const jiti = createJiti(import.meta.url, {
  alias: {
    googleapis: path.join(fakes, "fake-googleapis.cjs"),
    "@/auth": path.join(fakes, "fake-auth.cjs"),
    "@/lib/redis": path.join(root, "scripts/device-lock/null-redis.cjs"),
    "@/": root + "/",
  },
  moduleCache: true,
});
const g = await jiti.import("googleapis");
const fake = globalThis.__fakeSheets;
const route = await jiti.import("@/app/api/sheets/session/[sessionId]/route");

// ── Count (and optionally fail) every Sheets read, per scenario ───────────────
const als = new AsyncLocalStorage();
const counts = new Map(); // tag → { sheetsReads, driveLists }
const quotaTags = new Set(); // scenarios whose reads all hit "quota exceeded"
const bump = (field) => {
  const tag = als.getStore();
  if (!tag) return;
  const c = counts.get(tag) ?? { sheetsReads: 0, driveLists: 0 };
  c[field]++;
  counts.set(tag, c);
};
const quotaError = () => Object.assign(
  new Error("Quota exceeded for quota metric 'Read requests' and limit 'Read requests per minute per user' of service 'sheets.googleapis.com' (simulated)"),
  { status: 429, code: 429, response: { status: 429 } },
);
const sheetsApi = g.google.sheets().spreadsheets;
for (const [obj, name] of [[sheetsApi.values, "get"], [sheetsApi.values, "batchGet"], [sheetsApi, "get"]]) {
  const real = obj[name];
  if (!real) continue;
  obj[name] = async (a) => {
    bump("sheetsReads");
    if (quotaTags.has(als.getStore())) throw quotaError();
    return real.call(obj, a);
  };
}
const drive = g.google.drive().files;
const realList = drive.list;
drive.list = async (a) => { bump("driveLists"); return realList.call(drive, a); };
console.error = () => {}; // the route logs the simulated quota failures

// ── Seed: one open session, 40 students, check-ins arriving over time ─────────
const SID = "sess-open";
const today = new Date().toISOString().slice(0, 10);
fake.tabs.set("sessions", [["h"], [SID, "251363", "001", "1", today, "123456", "18.79", "98.95", "1000", "15", "120",
  new Date().toISOString(), "", "", "", "FALSE", "1", "", "", "", "", "TRUE", "08:00", "", "FALSE", "TRUE"]]);
const ids = Array.from({ length: 40 }, (_, i) => String(660000100 + i));
fake.tabs.set("students", [["h"], ...ids.map((id, i) => [id, `F${i}`, `L${i}`, "251363", "001", String(i + 1)])]);
fake.tabs.set("attendance", [["h"]]);
for (const t of ["audit_log", "courses", "semester_config"]) fake.tabs.set(t, [["h"]]);
let checkedIn = 0;
const arrivals = []; // { at, studentId, seenAt? }
function checkInOne() {
  const id = ids[checkedIn++ % ids.length];
  fake.tabs.get("attendance").push([`att-${checkedIn}`, SID, "251363", id, "F", "L", "present", "TRUE", "5",
    new Date().toISOString(), "FALSE", "", "fp"]);
  arrivals.push({ at: Date.now(), studentId: id, seenAt: null });
}

// ── One "tab": the page's fetchData, mapped the way the client maps it ────────
function makeTab(tag, { trackArrivals = false } = {}) {
  return async () => als.run(tag, async () => {
    const res = await route.GET(new Request(`http://local/api/sheets/session/${SID}`), { params: Promise.resolve({ sessionId: SID }) });
    if (res.status === 429) return "busy";
    if (!res.ok) return "ok"; // the old page ignores any other failure and polls again on schedule
    if (trackArrivals) {
      const d = await res.json();
      const seen = new Set(d.students.filter((s) => s.attendance).map((s) => s.student_id));
      for (const a of arrivals) if (!a.seenAt && seen.has(a.studentId)) a.seenAt = Date.now();
    }
    return "ok";
  });
}

class FakeDoc {
  visibilityState = "visible";
  listeners = new Set();
  addEventListener(_t, f) { this.listeners.add(f); }
  removeEventListener(_t, f) { this.listeners.delete(f); }
  set(v) { this.visibilityState = v; for (const f of this.listeners) f(); }
}

let poll = null;
if (!LEGACY) poll = await jiti.import("@/lib/visible-poll");
function start(fn, doc) {
  if (LEGACY) { // the page's old loop, verbatim: fetchData(); setInterval(fetchData, 5000)
    fn();
    const t = setInterval(fn, 5000);
    return () => clearInterval(t);
  }
  return poll.startVisiblePoll(fn, { doc });
}

// ── Scenarios ─────────────────────────────────────────────────────────────────
const scenarios = [
  { tag: "visible tab", doc: new FakeDoc(), trackArrivals: true },
  { tag: "hidden tab (teacher switched away)", doc: new FakeDoc(), hide: true },
  { tag: "visible tab while Google says quota exceeded", doc: new FakeDoc(), quota: true },
];
const stops = [];
for (const s of scenarios) {
  if (s.quota) quotaTags.add(s.tag);
  stops.push(start(makeTab(s.tag, s), s.doc));
}
// Hidden scenario: hide right after load; measure only what follows.
await new Promise((r) => setTimeout(r, 1500));
for (const s of scenarios.filter((x) => x.hide)) { s.doc.set("hidden"); }
counts.clear();
const t0 = Date.now();
// A check-in every ~3.3 s, at irregular offsets against the poll schedule.
const arrivalTimer = setInterval(checkInOne, 3_300);
await new Promise((r) => setTimeout(r, SECONDS * 1000));
clearInterval(arrivalTimer);
for (const stop of stops) stop();
const elapsed = (Date.now() - t0) / 1000;
await new Promise((r) => setTimeout(r, 300));

console.log(`mode: ${LEGACY ? "LEGACY (before)" : "lib/visible-poll (after)"} — measured over ${elapsed.toFixed(1)} s of wall-clock time`);
for (const s of scenarios) {
  const c = counts.get(s.tag) ?? { sheetsReads: 0, driveLists: 0 };
  const perMin = (n) => (n * 60 / elapsed).toFixed(1);
  console.log(`  ${s.tag.padEnd(46)} Sheets reads: ${String(c.sheetsReads).padStart(3)} (${perMin(c.sheetsReads)}/min)   Drive list: ${c.driveLists} (${perMin(c.driveLists)}/min)`);
}
const seen = arrivals.filter((a) => a.seenAt).map((a) => (a.seenAt - a.at) / 1000);
if (seen.length) {
  seen.sort((a, b) => a - b);
  const avg = seen.reduce((x, y) => x + y, 0) / seen.length;
  console.log(`  check-in → visible on the teacher's page: ${seen.length}/${arrivals.length} seen, avg ${avg.toFixed(1)} s, max ${seen.at(-1).toFixed(1)} s`);
}

// ── Behaviour checks for lib/visible-poll.ts (fast interval, a few seconds) ───
if (!LEGACY) {
  const assert = (await import("node:assert/strict")).default;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const results = [];
  async function behaviour(name, fn) {
    try { await fn(); results.push(`ok   ${name}`); }
    catch (e) { results.push(`FAIL ${name}\n     ${e.message.split("\n")[0]}`); process.exitCode = 1; }
  }
  const counter = (outcome = "ok") => { const f = async () => { f.n++; return typeof outcome === "function" ? outcome() : outcome; }; f.n = 0; return f; };

  await behaviour("measured: one Sheets read per poll, none while hidden", async () => {
    const vis = counts.get("visible tab"), hid = counts.get("hidden tab (teacher switched away)");
    assert.ok(vis.sheetsReads <= Math.floor(elapsed / 5) + 1, `visible: ${vis.sheetsReads} reads in ${elapsed.toFixed(0)} s`);
    assert.equal(hid?.sheetsReads ?? 0, 0, "hidden tab");
  });
  await behaviour("coming back to the tab refreshes at once", async () => {
    const doc = new FakeDoc(), f = counter();
    const stop = poll.startVisiblePoll(f, { intervalMs: 300, doc });
    await sleep(50); doc.set("hidden"); await sleep(1000);
    assert.equal(f.n, 1, "nothing while hidden");
    doc.set("visible"); await sleep(50);
    assert.equal(f.n, 2, "refreshed on return");
    stop();
  });
  await behaviour("flicking between tabs never polls faster than the interval", async () => {
    const doc = new FakeDoc(), f = counter();
    const t0 = Date.now();
    const stop = poll.startVisiblePoll(f, { intervalMs: 5000, doc });
    for (let i = 0; i < 20; i++) { await sleep(40); doc.set(i % 2 ? "visible" : "hidden"); }
    doc.set("visible"); await sleep(100);
    assert.ok(Date.now() - t0 < 5000, "test ran inside the first interval");
    assert.equal(f.n, 1, "20 switches, still only the first poll");
    stop();
  });
  await behaviour("a slow response never overlaps the next poll", async () => {
    const doc = new FakeDoc();
    let inFlight = 0, maxInFlight = 0;
    const f = async () => { inFlight++; maxInFlight = Math.max(maxInFlight, inFlight); await sleep(400); inFlight--; };
    const stop = poll.startVisiblePoll(f, { intervalMs: 100, doc });
    await sleep(1500); stop();
    assert.equal(maxInFlight, 1);
  });
  await behaviour("\"busy\" (quota) backs off, then the normal pace resumes", async () => {
    const doc = new FakeDoc();
    let busy = true;
    const f = counter(() => (busy ? "busy" : "ok"));
    const stop = poll.startVisiblePoll(f, { intervalMs: 100, busyMs: 1000, doc });
    await sleep(700);
    assert.equal(f.n, 1, "waits busyMs after a busy answer");
    busy = false; await sleep(1000); // the 1 s poll answers ok → back to 100 ms
    const before = f.n; await sleep(550);
    assert.ok(f.n - before >= 4, `normal pace again (${f.n - before} polls in 550 ms)`);
    stop();
  });
  await behaviour("stopping (page unmount) ends the loop", async () => {
    const doc = new FakeDoc(), f = counter();
    const stop = poll.startVisiblePoll(f, { intervalMs: 50, doc });
    await sleep(20); stop(); const n = f.n; await sleep(300);
    assert.equal(f.n, n);
    assert.equal(doc.listeners.size, 0);
  });
  console.log(results.join("\n"));
}
process.exit(process.exitCode ?? 0);
