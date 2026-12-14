// Proves that re-importing a setup bundle (.json) or a roster file never changes
// past class sessions or check-in records. Runs the REAL route handlers
// (app/api/sheets/import, app/api/sheets/academic-calendar) and the REAL
// lib/sheets.ts + lib/setup-bundle.ts against an in-memory Google Sheet seeded
// with opened sessions and attendance rows, then diffs every tab.
//
//   node scripts/import-safety/run.mjs                       # synthetic data
//   node scripts/import-safety/run.mjs <old.json> <new.json> # seed from a real
//        bundle (what the teacher imported before), then import the new one.
//        Student data is used in memory only and never printed.
//
// Exit code 0 = every safety assertion held.

import { createJiti } from "jiti";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "../..");
delete process.env.UPSTASH_REDIS_REST_URL;
delete process.env.UPSTASH_REDIS_REST_TOKEN;

const jiti = createJiti(import.meta.url, {
  alias: {
    googleapis: path.join(here, "fake-googleapis.cjs"),
    "@/auth": path.join(here, "fake-auth.cjs"),
    "@/lib/redis": path.join(here, "fake-redis.cjs"),
    "@/": root + "/",
  },
  moduleCache: true,
});

const fake = globalThis.__fakeSheets ?? (await jiti.import(path.join(here, "fake-googleapis.cjs")), globalThis.__fakeSheets);
const redisSpy = globalThis.__fakeRedis ?? (await jiti.import(path.join(here, "fake-redis.cjs")), globalThis.__fakeRedis);
const importRoute = await jiti.import(path.join(root, "app/api/sheets/import/route.ts"));
const calendarRoute = await jiti.import(path.join(root, "app/api/sheets/academic-calendar/route.ts"));
const { parseSetupBundle, bundleImportBody } = await jiti.import(path.join(root, "lib/setup-bundle.ts"));

// ── bundles ──────────────────────────────────────────────────────────────────
function syntheticBundle(otp, blackouts) {
  const mk = (id, title, section, days, start, end, n, base) => ({
    course_id: id, title, section, lecturer: "Test Lecturer",
    teaching_schedule: days.map((day) => ({ day, period: start === "08:00" ? "1" : "2", period_count: 1, start_time: start, end_time: end })),
    students: Array.from({ length: n }, (_, i) => [String(660000000 + base + i), `First${base + i}`, `Last${base + i}`, i + 1]),
  });
  return {
    kind: "attendance-setup-bundle", version: 1, label: otp ? "synthetic v3" : "synthetic v1",
    semester: { start: "2026-11-16", end: "2027-03-14" },
    rules: { otp_enabled: otp, gps_mode: "record", checkin_window_min: 60, late_enabled: true, late_after_min: 15, auto_open_lead_min: 5, gps_radius_m: 1000, attendance_threshold: 80 },
    blackouts,
    courses: [
      mk("251364", "Water Resource Engineering", "001 / 000", [1, 4], "08:00", "11:00", 49, 0),
      mk("251364", "Water Resource Engineering", "002 / 000", [1, 4], "08:00", "11:00", 50, 100),
      mk("251461", "Hydraulic Engineering", "001 / 000", [1, 4], "08:00", "11:00", 9, 200),
      mk("251364", "Water Resource Engineering", "701 / 000", [1, 4], "09:30", "11:00", 14, 300),
      mk("251363", "Engineering Hydrology", "001 / 000", [2, 5], "09:30", "11:00", 38, 400),
    ],
  };
}
const V1_BLACKOUTS = [
  { start: "2027-01-11", end: "2027-01-24", label: "midterm" },
  { start: "2027-03-15", end: "2027-06-20", label: "finals" },
];
const V3_BLACKOUTS = [
  { start: "2026-12-07", end: "2026-12-07", label: "a" }, { start: "2026-12-10", end: "2026-12-10", label: "b" },
  { start: "2026-12-16", end: "2026-12-16", label: "c" }, { start: "2026-12-31", end: "2027-01-01", label: "d" },
  ...V1_BLACKOUTS.slice(0, 1), { start: "2027-02-22", end: "2027-02-22", label: "e" }, ...V1_BLACKOUTS.slice(1),
];

const [oldPath, newPath] = process.argv.slice(2);
const load = (p) => {
  const r = parseSetupBundle(fs.readFileSync(p, "utf8"));
  if (!r.ok) throw new Error(`${path.basename(p)}: ${r.error}`);
  return r.bundle;
};
const unwrap = (b) => { const r = parseSetupBundle(JSON.stringify(b)); if (!r.ok) throw new Error(r.error); return r.bundle; };
const oldBundle = oldPath ? load(oldPath) : unwrap(syntheticBundle(false, V1_BLACKOUTS));
const newBundle = newPath ? load(newPath) : unwrap(syntheticBundle(true, V3_BLACKOUTS));
console.log(`seed  : ${oldBundle.label} (otp_enabled=${oldBundle.rules.otp_enabled})`);
console.log(`import: ${newBundle.label} (otp_enabled=${newBundle.rules.otp_enabled})`);

// ── seed the fake AttendanceDB the way the teacher's sheet looks today ────────
const HDR = {
  courses: ["course_id", "title", "section", "semester", "year", "lecturer"],
  students: ["student_id", "firstname", "lastname", "course_id", "section", "order_num"],
  sessions: Array.from({ length: 26 }, (_, i) => `s${i}`),
  attendance: Array.from({ length: 26 }, (_, i) => `a${i}`),
  semester_config: Array.from({ length: 18 }, (_, i) => `c${i}`),
  academic_calendar: ["id", "start_date", "end_date", "label", "created_at"],
  audit_log: Array.from({ length: 9 }, (_, i) => `l${i}`),
};
function seed() {
  fake.tabs.clear();
  fake.writes.length = 0;
  for (const [t, h] of Object.entries(HDR)) fake.tabs.set(t, [[...h]]);
  const put = (tab, row) => fake.tabs.get(tab).push(row.map((v) => (v == null ? "" : String(v))));
  // a course that is NOT in the bundle, with its own roster and history
  put("courses", ["999999", "Other Course", "001", "1", "2026", "Someone"]);
  put("students", ["660999001", "Keep", "Me", "999999", "001", 1]);
  for (const c of oldBundle.courses) {
    put("courses", [c.course_id, c.title, c.section, "1", "2026", c.lecturer]);
    for (const [id, f, l, o] of c.students) put("students", [id, f, l, c.course_id, c.section, o]);
    const cfg = bundleImportBody(oldBundle, c, null).semester_config;
    put("semester_config", [c.course_id, c.section, cfg.semester_start, cfg.total_weeks, JSON.stringify(cfg.teaching_schedule),
      cfg.default_gps_radius, cfg.default_otp_min, cfg.default_late_min, cfg.attendance_threshold, "2026-11-30T00:00:00Z",
      "2026-11-30T00:00:00Z", "TRUE", "", "", cfg.auto_open_lead_min, cfg.otp_enabled ? "TRUE" : "FALSE", cfg.gps_mode, "TRUE"]);
  }
  // opened sessions: every course on its past teaching days, incl. Tue 1 Dec and
  // (still open) Fri 4 Dec for 251363, each with check-in rows
  const dates = { 1: ["2026-11-30"], 4: ["2026-12-03"], 2: ["2026-12-01"], 5: ["2026-11-27", "2026-12-04"] };
  let sid = 0, aid = 0;
  for (const c of [...oldBundle.courses, { course_id: "999999", section: "001", teaching_schedule: [{ day: 1 }], students: [["660999001"]] }]) {
    for (const td of c.teaching_schedule) {
      for (const date of dates[td.day] ?? []) {
        const id = `sess-${++sid}`;
        const open = date === "2026-12-04";
        put("sessions", [id, c.course_id, c.section, td.period ?? "2", date, "", 0, 0, 1000, 20, 65,
          `${date}T02:25:00.000Z`, open ? "" : `${date}T03:30:00.000Z`, 3, "W3", "FALSE", 1, "", "", "", "",
          "TRUE", td.start_time ?? "09:30", td.end_time ?? "11:00", "RECORD", "FALSE"]);
        c.students.forEach(([stu], i) => {
          if (i % 7 === 6) return; // a few absentees
          put("attendance", [`att-${++aid}`, id, c.course_id, stu, "F", "L", i % 5 === 0 ? "late" : "present",
            "TRUE", 12, `${date}T02:3${i % 10}:00.000Z`, "FALSE", "", "fp", "", "", "", "", "FALSE",
            "FALSE", "", "", "", "gpu", "10.0.0.1", 18.79, 98.95]);
        });
      }
    }
  }
  put("audit_log", ["log-1", "2026-12-01T03:00:00Z", "import", "x", "", "", "", "", ""]);
  for (const b of oldBundle.blackouts) put("academic_calendar", [`bo-${b.start}`, b.start, b.end, b.label, "2026-11-30T00:00:00Z"]);
}

const snap = (tab) => JSON.stringify(fake.tabs.get(tab));
const rows = (tab) => fake.tabs.get(tab).slice(1).filter((r) => r.some((v) => v !== ""));
const post = (route, body) => route.POST(new Request("http://test/api", { method: "POST", body: JSON.stringify(body) }));

/** Exactly what app/admin/import/SetupBundleImport.tsx runImport() does. */
async function runBundleImport(bundle) {
  for (const c of bundle.courses) {
    const res = await post(importRoute, bundleImportBody(bundle, c, null));
    if (!res.ok) return { failedAt: `${c.course_id} ${c.section}`, status: res.status };
  }
  const cal = await (await calendarRoute.GET()).json();
  const have = new Set(cal.blackouts.map((b) => `${b.start_date}|${b.end_date}`));
  for (const b of bundle.blackouts) {
    if (have.has(`${b.start}|${b.end}`)) continue;
    const r = await post(calendarRoute, { start_date: b.start, end_date: b.end, label: b.label });
    assert.ok(r.ok, "blackout POST failed");
  }
  return { failedAt: null };
}

const PROTECTED = ["sessions", "attendance", "audit_log"];
let failures = 0;
async function scenario(name, fn) {
  seed();
  const before = Object.fromEntries(PROTECTED.map((t) => [t, snap(t)]));
  const counts = { sessions: rows("sessions").length, attendance: rows("attendance").length };
  redisSpy.calls = 0;
  try {
    await fn();
    for (const t of PROTECTED) assert.equal(snap(t), before[t], `${t} tab changed`);
    const touched = [...new Set(fake.writes.map((w) => `${w.op}:${w.tab}`))].sort();
    for (const t of PROTECTED) assert.ok(!fake.writes.some((w) => w.tab === t), `a write hit the ${t} tab`);
    assert.equal(redisSpy.calls, 0, "import path asked for Redis");
    console.log(`PASS  ${name}\n      sessions ${counts.sessions}→${rows("sessions").length} · attendance ${counts.attendance}→${rows("attendance").length} · Redis calls 0 · writes: ${touched.join(", ")}`);
  } catch (e) {
    failures++;
    console.log(`FAIL  ${name}\n      ${e.message}`);
  }
}

const otherCourseKept = () => assert.ok(rows("students").some((r) => r[3] === "999999"), "roster of a course outside the bundle was lost");

await scenario("setup bundle (.json) — Import ทั้งหมด", async () => {
  const r = await runBundleImport(newBundle);
  assert.equal(r.failedAt, null);
  const cfg = rows("semester_config");
  assert.equal(cfg.length, newBundle.courses.length);
  assert.ok(cfg.every((r) => r[15] === (newBundle.rules.otp_enabled ? "TRUE" : "FALSE")), "otp_enabled not applied");
  assert.equal(rows("students").length, 1 + newBundle.courses.reduce((n, c) => n + c.students.length, 0));
  otherCourseKept();
  const keys = rows("academic_calendar").map((r) => `${r[1]}|${r[2]}`);
  assert.equal(new Set(keys).size, keys.length, "duplicate blackout rows");
  assert.equal(keys.length, new Set([...oldBundle.blackouts, ...newBundle.blackouts].map((b) => `${b.start}|${b.end}`)).size);
});

await scenario("setup bundle imported twice in a row (teacher double-clicks / re-runs)", async () => {
  await runBundleImport(newBundle);
  const cal = snap("academic_calendar");
  await runBundleImport(newBundle);
  assert.equal(snap("academic_calendar"), cal, "second run changed the calendar");
});

await scenario("setup bundle — a course fails midway, teacher presses นำเข้าอีกครั้ง", async () => {
  fake.failNext = { op: "update", tab: "semester_config" };
  const first = await runBundleImport(newBundle);
  assert.ok(first.failedAt, "injected failure did not surface");
  assert.equal((await runBundleImport(newBundle)).failedAt, null);
  otherCourseKept();
});

const xlsxCourse = newBundle.courses[newBundle.courses.length - 1];
const xlsxBody = { course_id: xlsxCourse.course_id, title: xlsxCourse.title, section: xlsxCourse.section, lecturer: xlsxCourse.lecturer,
  students: xlsxCourse.students.map(([student_id, firstname, lastname, order_num]) => ({ student_id, firstname, lastname, order_num })) };

await scenario("roster file (.xlsx / Google Drive) — Confirm Import with Semester Setup", async () => {
  const res = await post(importRoute, { ...xlsxBody, semester_config: bundleImportBody(newBundle, xlsxCourse, null).semester_config });
  assert.ok(res.ok);
  otherCourseKept();
});

await scenario("roster file (.xlsx / Google Drive) — ข้ามการตั้งค่าภาคการศึกษา", async () => {
  const cfg = snap("semester_config");
  assert.ok((await post(importRoute, xlsxBody)).ok);
  assert.equal(snap("semester_config"), cfg, "skip-semester import changed semester_config");
  otherCourseKept();
});

// A teacher who turned OTP off for a course must not get it back by re-importing
// that course's roster (the Import form used to default to OTP on and overwrote it).
await scenario("roster re-import keeps a course's OTP off / GPS record / late off", async () => {
  const row = fake.tabs.get("semester_config").find((r) => r[0] === xlsxCourse.course_id && r[1] === xlsxCourse.section);
  row[15] = "FALSE"; row[16] = "record"; row[17] = "FALSE";
  const noRules = Object.fromEntries(Object.entries(bundleImportBody(newBundle, xlsxCourse, null).semester_config).filter(([k]) => !["otp_enabled", "gps_mode", "late_enabled"].includes(k)));
  assert.ok((await post(importRoute, { ...xlsxBody, semester_config: noRules })).ok);
  const after = rows("semester_config").find((r) => r[0] === xlsxCourse.course_id && r[1] === xlsxCourse.section);
  assert.deepEqual([after[15], after[16], after[17]], ["FALSE", "record", "FALSE"], "check-in rules were reset by a re-import");
  // an explicitly sent rule still wins
  assert.ok((await post(importRoute, { ...xlsxBody, semester_config: { ...noRules, otp_enabled: true } })).ok);
  const again = rows("semester_config").find((r) => r[0] === xlsxCourse.course_id && r[1] === xlsxCourse.section);
  assert.deepEqual([again[15], again[16], again[17]], ["TRUE", "record", "FALSE"]);
  otherCourseKept();
});

// The Import page's client logic (pure helpers): rules are only sent once known.
{
  const { importRulesPayload, isIncompleteCourseLink } = await jiti.import(path.join(root, "lib/checkin-rules.ts"));
  const form = { otp_enabled: true, gps_mode: "enforce", late_enabled: true };
  try {
    for (const st of ["pending", "unknown"]) assert.deepEqual(importRulesPayload(st, form), {}, `${st}: rules must not be sent`);
    assert.deepEqual(importRulesPayload("known", { ...form, otp_enabled: false }).otp_enabled, false);
    assert.equal(importRulesPayload("new", form).gps_mode, "enforce");
    // end to end: lookup failed -> nothing sent -> a course with OTP off stays off
    seed();
    const row = fake.tabs.get("semester_config").find((r) => r[0] === xlsxCourse.course_id && r[1] === xlsxCourse.section);
    row[15] = "FALSE";
    const sc = { ...Object.fromEntries(Object.entries(bundleImportBody(newBundle, xlsxCourse, null).semester_config).filter(([k]) => !["otp_enabled", "gps_mode", "late_enabled"].includes(k))), ...importRulesPayload("unknown", form) };
    assert.ok((await post(importRoute, { ...xlsxBody, semester_config: sc })).ok);
    assert.equal(rows("semester_config").find((r) => r[0] === xlsxCourse.course_id && r[1] === xlsxCourse.section)[15], "FALSE");
    // check page: only a course link (c=) without sid is "incomplete"
    const L = (o) => isIncompleteCourseLink({ sessionId: "", otp: "", courseCount: 0, sid: "", ...o });
    assert.equal(L({ courseCount: 1 }), true);
    assert.equal(L({ courseCount: 1, sid: "x" }), false);
    assert.equal(L({}), false, "plain /check must stay Manual Check-In");
    assert.equal(L({ otp: "123456" }), false);
    assert.equal(L({ sessionId: "s", courseCount: 1 }), false);
    console.log("PASS  import rules only sent when known · incomplete course link detected, Manual Check-In untouched");
  } catch (e) { failures++; console.log(`FAIL  import rules / incomplete link\n      ${e.message}`); }
}

// Before the rewriteDataRows fix, upsertStudents did values.clear then
// values.update: if the update failed, the students tab was left EMPTY (every
// course's roster). Now one update either lands or nothing changes.
await scenario("roster write fails mid-import (timeout/quota) — roster must survive", async () => {
  const before = snap("students");
  fake.failNext = { op: "update", tab: "students" };
  const res = await post(importRoute, bundleImportBody(newBundle, newBundle.courses[0], null));
  fake.failNext = null;
  assert.equal(res.status, 500);
  assert.equal(snap("students"), before, `roster changed after a failed write (${rows("students").length} rows left)`);
});

// deleteMatchingRows now rewrites in one call too — deleting one class meeting
// must leave every other session/check-in row exactly as it was (no shifted or
// leftover cells from rows Sheets returned shorter than full width).
seed();
{
  const { deleteSessionById } = await jiti.import(path.join(root, "lib/sheets.ts"));
  const victim = rows("sessions")[0][0];
  const keepS = structuredClone(rows("sessions").filter((r) => r[0] !== victim));
  const keepA = structuredClone(rows("attendance").filter((r) => r[1] !== victim));
  await deleteSessionById("FAKE_TOKEN", "FAKE_SHEET", victim);
  const norm = (rs) => JSON.stringify(rs.map((r) => { const o = [...r]; while (o.length && o[o.length - 1] === "") o.pop(); return o; }));
  try {
    assert.equal(norm(rows("sessions")), norm(keepS), "other sessions changed");
    assert.equal(norm(rows("attendance")), norm(keepA), "other check-ins changed");
    console.log(`PASS  delete one class meeting — other ${keepS.length} sessions / ${keepA.length} check-ins intact`);
  } catch (e) { failures++; console.log(`FAIL  delete one class meeting\n      ${e.message}`); }
}

// Negative control: prove the harness really catches a write to a protected tab.
{
  const before = failures;
  await scenario("(control — must FAIL) something appends to attendance", async () => {
    await (await jiti.import(path.join(here, "fake-googleapis.cjs"))).google.sheets().spreadsheets.values.append({
      range: "attendance!A:Z", requestBody: { values: [["x"]] },
    });
  });
  if (failures === before + 1) { failures--; console.log("      ↑ expected: the harness detects protected-tab writes"); }
  else { failures++; console.log("CONTROL did not fail — harness is blind"); }
}

console.log(failures ? `\n${failures} scenario(s) FAILED` : "\nall scenarios passed");
process.exit(failures ? 1 : 0);
