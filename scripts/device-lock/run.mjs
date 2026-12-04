// "One device = one student per class meeting" (lib/device-lock.ts) end to end: runs the
// REAL app/api/sheets/checkin route + lib/device-lock.ts + lib/session-store.ts against
// the in-memory Google Sheet from scripts/import-safety (no Redis → device-lock's
// in-process store). Synthetic students only; nothing leaves the process.
//
//   node scripts/device-lock/run.mjs      exit 0 = every assertion held

import { createJiti } from "jiti";
import path from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "../..");
const fakes = path.join(root, "scripts/import-safety");
for (const k of ["UPSTASH_REDIS_REST_URL", "UPSTASH_REDIS_REST_TOKEN", "KV_REST_API_URL", "KV_REST_API_TOKEN", "VERCEL"]) delete process.env[k];

const jiti = createJiti(import.meta.url, {
  alias: {
    googleapis: path.join(fakes, "fake-googleapis.cjs"),
    "@/auth": path.join(fakes, "fake-auth.cjs"),
    "@/lib/redis": path.join(here, "null-redis.cjs"),
    "@/": root + "/",
  },
  moduleCache: true,
});
const g = await jiti.import("googleapis");
const fake = globalThis.__fakeSheets;
const route = await jiti.import("@/app/api/sheets/checkin/route");
const store = await jiti.import("@/lib/session-store");
const { courseIndexEntry } = await jiti.import("@/lib/checkin-rules");

// Simulated Google read quota: fail the Nth upcoming read of a tab.
const values = g.google.sheets().spreadsheets.values;
const realGet = values.get;
let failPlan = null;
values.get = async (args) => {
  const tab = args.range.split("!")[0];
  if (failPlan && failPlan.tab === tab && --failPlan.nth === 0) {
    failPlan = null;
    throw new Error("Quota exceeded for quota metric 'Read requests' (simulated)");
  }
  return realGet(args);
};
console.error = () => {}; // the route/lock log expected failures; keep the output readable

const SHEET = "FAKE_SHEET";
// A second teacher's spreadsheet. The fake API serves one set of tabs whatever the id,
// so their sessions/roster rows live in the same tabs; what matters here is that
// session-store (and so the device lock) files them under a different spreadsheet id.
const SHEET2 = "OTHER_TEACHER_SHEET";
const today = new Date().toISOString().slice(0, 10);
const A = "660000001", B = "660000002", C = "660000003";

function sessionRow(id, course, otp, otpEnabled, start) {
  return [id, course, "001", "1", today, otp, "18.79", "98.95", "1000", "15", "120",
    new Date(Date.now() - 60_000).toISOString(), "", "", "", "FALSE", "1", "", "", "", "", "TRUE", start, "",
    "FALSE", otpEnabled ? "TRUE" : "FALSE"];
}

async function reset() {
  fake.tabs.clear();
  fake.tabs.set("sessions", [["h"],
    sessionRow("s-otp", "251363", "123456", true, "08:00"),
    sessionRow("s-no1", "251364", "", false, "08:00"),
    sessionRow("s-no2", "251461", "", false, "08:00"),
    sessionRow("s-no3", "251461", "", false, "13:00"),
    // Opened by hand with its own OTP, same teacher, same 08:00 start (one room).
    sessionRow("s-otp2", "251462", "654321", true, "08:00"),
    // Another teacher's classes that also start at 08:00 (their own spreadsheet).
    sessionRow("t2-otp", "999001", "777777", true, "08:00"),
    sessionRow("t2-no", "999002", "", false, "08:00")]);
  fake.tabs.set("students", [["h"],
    [A, "Anong", "Aa", "251363", "001", "1"], [B, "Boon", "Bb", "251363", "001", "2"],
    [A, "Anong", "Aa", "251364", "001", "1"], [B, "Boon", "Bb", "251364", "001", "2"],
    [C, "Chai", "Cc", "251461", "001", "1"],
    [C, "Chai", "Cc", "251462", "001", "1"], [C, "Chai", "Cc", "999001", "001", "1"], [C, "Chai", "Cc", "999002", "001", "1"]]);
  for (const t of ["attendance", "audit_log", "courses", "semester_config"]) fake.tabs.set(t, [["h"]]);
  failPlan = null;
  const mk = (id, course, otpEnabled) => courseIndexEntry({ session_id: id, course_id: course, section: "001", period: "1",
    opened_at: new Date(Date.now() - 60_000).toISOString(), otp_expire_min: 120, otp_enabled: otpEnabled, gps_mode: "off" });
  await store.registerSession("s-otp", SHEET, "T", "123456", mk("s-otp", "251363", true));
  await store.registerSession("s-no1", SHEET, "T", undefined, mk("s-no1", "251364", false));
  await store.registerSession("s-no2", SHEET, "T", undefined, mk("s-no2", "251461", false));
  await store.registerSession("s-no3", SHEET, "T", undefined);
  await store.registerSession("s-otp2", SHEET, "T", "654321", mk("s-otp2", "251462", true));
  await store.registerSession("t2-otp", SHEET2, "T2", "777777", mk("t2-otp", "999001", true));
  await store.registerSession("t2-no", SHEET2, "T2", undefined, mk("t2-no", "999002", false));
}

async function post(body) {
  const res = await route.POST(new Request("http://local/api/sheets/checkin", {
    method: "POST", headers: { "content-type": "application/json", "x-forwarded-for": `10.0.0.${caseNo}` }, body: JSON.stringify(body),
  }));
  const b = await res.json();
  return `${res.status} ${b.error ?? (b.duplicate ? "duplicate" : b.preview ? "preview" : b.status)}`;
}

let n = 0;
const newDevice = () => `00000000-0000-4000-8000-${String(++n).padStart(12, "0")}`;
const qr = (dev, sid, extra = {}) => ({ session_id: "s-otp", otp: "123456", spreadsheet_id: SHEET, student_id: sid, device_id: dev, ...extra });
const link = (dev, sid, first, last, courses) => ({ courses, spreadsheet_id: SHEET, student_id: sid, firstname: first, lastname: last, device_id: dev });
const L1 = [{ course_id: "251364", section: "001" }];
const COMB = [{ course_id: "251364", section: "001" }, { course_id: "251461", section: "001" }];
const cases = [];
let caseNo = 0; // own IP per case: the route rate-limits 10 submissions/min per IP+student
async function check(name, fn) {
  caseNo++;
  await reset();
  process.env.DEVICE_LOCK_FRESH_MS = "30000";
  try { await fn(); cases.push(`ok   ${name}`); }
  catch (e) { cases.push(`FAIL ${name}\n     ${e.message.split("\n")[0]}`); process.exitCode = 1; }
}

await check("OTP link: same browser, B is refused at preview and at submit", async () => {
  const X = newDevice();
  assert.equal(await post(qr(X, A)), "200 present");
  assert.equal(await post(qr(X, B, { preview: true })), "409 device_used");
  assert.equal(await post(qr(X, B)), "409 device_used");
  assert.equal(await post(qr(X, A)), "200 duplicate", "the owner re-checking still gets their record");
});

await check("typed OTP (bare /check): same browser, B is refused", async () => {
  const X = newDevice();
  assert.equal(await post({ otp: "123456", student_id: A, device_id: X }), "200 present");
  assert.equal(await post({ otp: "123456", student_id: B, device_id: X }), "409 device_used");
});

await check("no-OTP course link: same browser, B is refused", async () => {
  const X = newDevice();
  assert.equal(await post(link(X, A, "Anong", "Aa", L1)), "200 present");
  assert.equal(await post(link(X, B, "Boon", "Bb", L1)), "409 device_used");
});

await check("no-OTP COMBINED link, two classes open at 08:00: C into the other class is refused", async () => {
  const X = newDevice();
  assert.equal(await post(link(X, A, "Anong", "Aa", COMB)), "200 present");
  assert.equal(await post(link(X, C, "Chai", "Cc", COMB)), "409 device_used");
});

await check("combined room, two sessions opened separately with their own OTPs at 08:00: C is refused", async () => {
  const X = newDevice();
  assert.equal(await post(qr(X, A)), "200 present");
  const otp2 = (dev, sid, extra = {}) => ({ session_id: "s-otp2", otp: "654321", spreadsheet_id: SHEET, student_id: sid, device_id: dev, ...extra });
  assert.equal(await post(otp2(X, C, { preview: true })), "409 device_used");
  assert.equal(await post(otp2(X, C)), "409 device_used");
  assert.equal(await post({ otp: "654321", student_id: C, device_id: X }), "409 device_used", "typed OTP too");
});

await check("combined room, OTP class + no-OTP class at 08:00: B on the no-OTP link is refused", async () => {
  const X = newDevice();
  assert.equal(await post(qr(X, A)), "200 present");
  assert.equal(await post(link(X, B, "Boon", "Bb", L1)), "409 device_used");
});

await check("combined room, the other way round: no-OTP link first, then the OTP class", async () => {
  const X = newDevice();
  assert.equal(await post(link(X, B, "Boon", "Bb", L1)), "200 present");
  assert.equal(await post(qr(X, A, { preview: true })), "409 device_used");
  assert.equal(await post(qr(X, A)), "409 device_used");
});

await check("another teacher's OTP class also at 08:00 is NOT the same room: C is allowed", async () => {
  const X = newDevice();
  assert.equal(await post(qr(X, A)), "200 present");
  const t2 = (extra = {}) => ({ session_id: "t2-otp", otp: "777777", spreadsheet_id: SHEET2, student_id: C, device_id: X, ...extra });
  assert.equal(await post(t2({ preview: true })), "200 preview");
  assert.equal(await post(t2()), "200 present");
});

await check("another teacher's no-OTP class also at 08:00 is NOT the same room: C is allowed", async () => {
  const X = newDevice();
  assert.equal(await post(link(X, A, "Anong", "Aa", L1)), "200 present");
  const t2Link = { courses: [{ course_id: "999002", section: "001" }], spreadsheet_id: SHEET2, student_id: C, firstname: "Chai", lastname: "Cc", device_id: X };
  assert.equal(await post(t2Link), "200 present");
});

await check("no-OTP, a later class of the same day is a different meeting", async () => {
  const X = newDevice();
  assert.equal(await post(link(X, A, "Anong", "Aa", L1)), "200 present");
  assert.equal(await post({ session_id: "s-no3", spreadsheet_id: SHEET, student_id: C, firstname: "Chai", lastname: "Cc", device_id: X }), "200 present");
});

await check(">30 s later with a normal sheet read: still refused", async () => {
  process.env.DEVICE_LOCK_FRESH_MS = "0";
  const X = newDevice();
  assert.equal(await post(qr(X, A)), "200 present");
  assert.equal(await post(qr(X, B)), "409 device_used");
});

await check(">30 s later and the owner-check read hits Google's quota: still refused", async () => {
  process.env.DEVICE_LOCK_FRESH_MS = "0";
  const X = newDevice();
  assert.equal(await post(qr(X, A)), "200 present");
  failPlan = { tab: "attendance", nth: 1 }; // preview: the owner check is the only attendance read
  assert.equal(await post(qr(X, B, { preview: true })), "409 device_used");
  failPlan = { tab: "attendance", nth: 2 }; // submit: 1st read = duplicate check, 2nd = owner check
  assert.equal(await post(qr(X, B)), "409 device_used");
});

await check("stale lock (owner's row deleted by the teacher) is taken over", async () => {
  process.env.DEVICE_LOCK_FRESH_MS = "0";
  const X = newDevice();
  assert.equal(await post(qr(X, A)), "200 present");
  fake.tabs.set("attendance", [["h"]]);
  assert.equal(await post(qr(X, B)), "200 present");
});

// Google's quota on the check-in itself: the student must get a Thai "try again" (the
// page's rate_limited card), not a bare 500 — and nothing half-done that blocks the retry.
async function postFull(body) {
  const res = await route.POST(new Request("http://local/api/sheets/checkin", {
    method: "POST", headers: { "content-type": "application/json", "x-forwarded-for": `10.0.0.${caseNo}` }, body: JSON.stringify(body),
  }));
  return { status: res.status, retryAfter: res.headers.get("retry-after"), body: await res.json() };
}
const THAI = /^[^A-Za-z]*[\u0E00-\u0E7F]/; // starts in Thai

await check("Google read quota during a check-in → 429 rate_limited + Thai retry message; the retry succeeds", async () => {
  const X = newDevice();
  for (const tab of ["sessions", "students", "attendance"]) {
    failPlan = { tab, nth: 1 };
    const r = await postFull(qr(X, A));
    assert.equal(r.status, 429, `quota on the ${tab} read`);
    assert.equal(r.body.error, "rate_limited");
    assert.match(r.body.message, THAI);
    assert.equal(r.retryAfter, "20");
  }
  assert.equal(await post(qr(X, A)), "200 present");
});

await check("Google write quota on the attendance append → 429, the device lock is released, the retry succeeds", async () => {
  const X = newDevice();
  const realAppend = values.append;
  values.append = async () => { values.append = realAppend; throw Object.assign(new Error("Quota exceeded for quota metric 'Write requests' (simulated)"), { status: 429 }); };
  const r = await postFull(qr(X, A));
  assert.equal(r.status, 429);
  assert.equal(r.body.error, "rate_limited");
  assert.equal(await post(qr(X, A)), "200 present");
  assert.equal(await post(qr(X, B)), "409 device_used", "and the lock still protects the device afterwards");
});

await check("design limit (unchanged): another browser = another device id = allowed", async () => {
  assert.equal(await post(qr(newDevice(), A)), "200 present");
  assert.equal(await post(qr(newDevice(), B)), "200 present");
});

await check("fail-open (unchanged): a page that sends no device id is never blocked", async () => {
  const X = newDevice();
  assert.equal(await post(qr(X, A)), "200 present");
  assert.equal(await post(qr("", B)), "200 present");
});

console.log(cases.join("\n"));
process.exit(process.exitCode ?? 0);
