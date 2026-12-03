"use client";
import { useEffect, useState } from "react";
import Link from "next/link";
import Spinner from "@/components/Spinner";
import { IconCheck } from "@/components/icons";
import { Course } from "@/types";
import { combinedCheckinPath } from "@/lib/checkin-rules";
import {
  SetupBundle,
  bundleImportBody,
  effectiveGpsMode,
  parseLatLng,
} from "@/lib/setup-bundle";

type Phase = "review" | "running" | "done" | "failed";
type RowStatus = "waiting" | "running" | "done" | "failed";

const thaiDate = (iso: string) =>
  new Date(iso + "T00:00:00Z").toLocaleDateString("th-TH", { day: "numeric", month: "short", year: "2-digit", timeZone: "UTC" });

// Standard Thai weekday abbreviations (not a prefix of DAY_NAMES_TH: จันทร์ → จ.).
const DAY_ABBR_TH = ["อา.", "จ.", "อ.", "พ.", "พฤ.", "ศ.", "ส."] as const;

/** "จ. · พฤ. 08:00–11:00" — the bundle's schedule in the same short form the teacher wrote it. */
function scheduleText(c: SetupBundle["courses"][number]): string {
  const days = c.teaching_schedule.map((t) => DAY_ABBR_TH[t.day]).join(" · ");
  const t = c.teaching_schedule[0];
  return `${days} ${t.start_time}–${t.end_time}`;
}

interface LinePrefs {
  line_available: boolean;
  line_linked: boolean;
  line_notify: boolean;
  account_email?: string;
}

/**
 * After a setup import: get the teacher onto LINE notifications ("class opened"
 * messages) in the same sitting. Prefs are per Google account, so a teacher who
 * linked LINE under another account before sees here that this one isn't linked.
 */
function LineNotifyCard() {
  const [prefs, setPrefs] = useState<LinePrefs | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    fetch("/api/sheets/notification-prefs")
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => setPrefs(d))
      .catch(() => setPrefs(null));
  }, []);

  if (!prefs?.line_available) return null; // no LINE Official Account on this server

  const turnOn = async () => {
    setSaving(true);
    setError("");
    const res = await fetch("/api/sheets/notification-prefs", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ line_notify: true }),
    }).catch(() => null);
    if (res?.ok) setPrefs({ ...prefs, line_notify: true });
    else setError("เปิดไม่สำเร็จ — ลองที่หน้า Notifications แทน");
    setSaving(false);
  };

  const done = prefs.line_linked && prefs.line_notify;
  return (
    <div className="card space-y-2" style={done ? undefined : { border: "1px solid #EF9F27" }}>
      <p className="font-medium text-gray-900">LINE Notifications — แจ้งอาจารย์เมื่อระบบเปิดคาบ</p>
      {done ? (
        <p className="text-[13px]" style={{ color: "#3B6D11" }}>
          ✓ บัญชีนี้เชื่อม LINE และเปิดแจ้งเตือนไว้แล้ว — ทุกครั้งที่ระบบเปิดคาบให้ จะส่ง LINE แจ้งพร้อมลิงก์เช็คชื่อ
        </p>
      ) : prefs.line_linked ? (
        <>
          <p className="text-[13px]" style={{ color: "#5F5E5A" }}>
            บัญชีนี้เชื่อม LINE ไว้แล้ว แต่การแจ้งเตือนปิดอยู่
          </p>
          <button onClick={turnOn} disabled={saving} className="btn-primary text-[13px]" style={{ minHeight: 36 }}>
            {saving ? <Spinner className="h-4 w-4" /> : "เปิดแจ้งเตือนทาง LINE"}
          </button>
        </>
      ) : (
        <>
          <p className="text-[13px]" style={{ color: "#5F5E5A" }}>
            บัญชี {prefs.account_email ? <b>{prefs.account_email}</b> : "นี้"} ยังไม่ได้เชื่อม LINE — การตั้งค่า LINE แยกตามบัญชี Google
            ถ้าเคยเชื่อมไว้กับบัญชีอื่น ต้องเชื่อมใหม่กับบัญชีนี้ (ใช้เวลาประมาณ 2 นาที)
          </p>
          <Link href="/admin/notifications" className="btn-primary text-[13px] text-center block" style={{ minHeight: 36 }}>
            เชื่อม LINE
          </Link>
        </>
      )}
      {error && <p className="text-[12px]" style={{ color: "#A32D2D" }}>{error}</p>}
    </div>
  );
}

/**
 * Review-then-import for a setup bundle (lib/setup-bundle.ts): every course, its
 * roster, schedule and check-in rules, plus the no-auto-open ranges, in one click.
 * Imports run one at a time — /api/sheets/import rewrites the whole students tab,
 * so two in flight would overwrite each other's rosters.
 */
export default function SetupBundleImport({ bundle, onCancel }: { bundle: SetupBundle; onCancel: () => void }) {
  const [existing, setExisting] = useState<Course[] | null>(null);
  const [spreadsheetId, setSpreadsheetId] = useState("");
  const [coordsText, setCoordsText] = useState("");
  const [overwriteAck, setOverwriteAck] = useState(false);
  const [phase, setPhase] = useState<Phase>("review");
  const [rows, setRows] = useState<RowStatus[]>(() => bundle.courses.map(() => "waiting"));
  const [error, setError] = useState("");
  const [blackoutWarning, setBlackoutWarning] = useState("");
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    fetch("/api/sheets/courses")
      .then((r) => r.json())
      .then((d) => {
        setExisting((d.courses ?? []) as Course[]);
        if (d.spreadsheetId) setSpreadsheetId(d.spreadsheetId);
      })
      .catch(() => setExisting([]));
  }, []);

  const classroom = coordsText.trim() ? parseLatLng(coordsText) : null;
  const coordsInvalid = !!coordsText.trim() && !classroom;
  const gpsMode = effectiveGpsMode(bundle, classroom);
  const totalStudents = bundle.courses.reduce((n, c) => n + c.students.length, 0);
  const overlap = (existing ?? []).length === 0 ? [] : bundle.courses.filter((c) =>
    existing!.some((e) => e.course_id === c.course_id && e.section === c.section)
  );
  const link = spreadsheetId && typeof window !== "undefined"
    ? window.location.origin + combinedCheckinPath(
        spreadsheetId, bundle.courses.map((c) => ({ course_id: c.course_id, section: c.section }))
      )
    : "";

  const runImport = async () => {
    setPhase("running");
    setError("");
    for (let i = 0; i < bundle.courses.length; i++) {
      const c = bundle.courses[i];
      setRows((r) => r.map((s, j) => (j === i ? "running" : s)));
      const res = await fetch("/api/sheets/import", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(bundleImportBody(bundle, c, classroom)),
      }).catch(() => null);
      if (!res?.ok) {
        setRows((r) => r.map((s, j) => (j === i ? "failed" : s)));
        setError(`นำเข้า ${c.course_id} section ${c.section} ไม่สำเร็จ — กดนำเข้าอีกครั้งได้เลย วิชาที่สำเร็จแล้วจะถูกอัปเดตโดยไม่ซ้ำ`);
        setPhase("failed");
        return;
      }
      setRows((r) => r.map((s, j) => (j === i ? "done" : s)));
    }

    // No-auto-open ranges — skip ones already there, so a re-run never duplicates them.
    if (bundle.blackouts.length > 0) {
      try {
        const cal = await fetch("/api/sheets/academic-calendar").then((r) => r.json());
        const have = new Set(((cal.blackouts ?? []) as { start_date: string; end_date: string }[])
          .map((b) => `${b.start_date}|${b.end_date}`));
        const failed: string[] = [];
        for (const b of bundle.blackouts) {
          if (have.has(`${b.start}|${b.end}`)) continue;
          const res = await fetch("/api/sheets/academic-calendar", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ start_date: b.start, end_date: b.end, label: b.label }),
          }).catch(() => null);
          if (!res?.ok) failed.push(`${thaiDate(b.start)} – ${thaiDate(b.end)}`);
        }
        if (failed.length) setBlackoutWarning(`ตั้งช่วงไม่เปิดคาบอัตโนมัติไม่สำเร็จ: ${failed.join(", ")} — เพิ่มเองที่เมนู Calendar`);
      } catch {
        setBlackoutWarning("ตั้งช่วงไม่เปิดคาบอัตโนมัติไม่สำเร็จ — เพิ่มเองที่เมนู Calendar");
      }
    }

    if (!spreadsheetId) {
      const d = await fetch("/api/sheets/courses").then((r) => r.json()).catch(() => null);
      if (d?.spreadsheetId) setSpreadsheetId(d.spreadsheetId);
    }
    setPhase("done");
  };

  const copyLink = () => {
    if (!link) return;
    navigator.clipboard.writeText(link).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 2500);
    }).catch(() => {});
  };

  // ── Done ──
  if (phase === "done") {
    return (
      <div className="space-y-4">
        <div className="card text-center py-8 space-y-3">
          <div className="w-12 h-12 rounded-full flex items-center justify-center mx-auto" style={{ backgroundColor: "#EAF3DE" }}>
            <IconCheck size={20} className="text-[#3B6D11]" />
          </div>
          <p className="font-medium text-gray-900">
            นำเข้าเสร็จแล้ว — {bundle.courses.length} วิชา/section รวม {totalStudents} คน
          </p>
          <p className="text-[12px]" style={{ color: "#5F5E5A" }}>
            ระบบจะเปิด–ปิดการเช็คชื่อเองตามตารางเรียน ไม่ต้องทำอะไรเพิ่ม
          </p>
        </div>
        <div className="card space-y-3" style={{ border: "1px solid #185FA5" }}>
          <p className="font-medium text-gray-900">Check-in Link — ลิงก์เดียวใช้ได้ทุกวิชาทั้งเทอม</p>
          {link ? (
            <div className="flex gap-2">
              <input readOnly value={link} className="input text-[12px] flex-1 min-w-0" onFocus={(e) => e.currentTarget.select()} />
              <button onClick={copyLink} className="btn-primary text-[13px] shrink-0" style={{ minHeight: 36, padding: "6px 16px" }}>
                {copied ? "Copied ✓" : "Copy"}
              </button>
            </div>
          ) : (
            <p className="text-[12px]" style={{ color: "#A32D2D" }}>
              สร้างลิงก์ไม่ได้ — เปิด Semester Settings ของวิชาใดก็ได้ แล้วคัดลอกจากการ์ด Check-in Rules แทน
            </p>
          )}
          <p className="text-[12px]" style={{ color: "#5F5E5A" }}>
            ส่งลิงก์นี้เข้ากลุ่ม LINE ของแต่ละวิชาแล้วปักหมุด — นักศึกษาเปิดลิงก์ตอนเริ่มคาบ
            {bundle.rules.otp_enabled ? " แล้วกรอก OTP + รหัสนักศึกษา" : " แล้วกรอกชื่อ-นามสกุล + รหัสนักศึกษา"}
          </p>
        </div>
        <LineNotifyCard />
        {blackoutWarning && (
          <div className="rounded-lg px-4 py-3 text-[13px]" style={{ backgroundColor: "#FEF3E2", color: "#8C5A0B" }}>
            {blackoutWarning}
          </div>
        )}
        <Link href="/admin" className="btn-outline w-full text-center block">ไปหน้า Courses</Link>
      </div>
    );
  }

  const running = phase === "running";

  return (
    <div className="space-y-4">
      <div className="card space-y-1">
        <p className="text-[11px] font-medium uppercase tracking-wide" style={{ color: "#185FA5" }}>Setup File</p>
        <h2 className="font-medium text-gray-900 text-[16px]">{bundle.label || "ไฟล์ตั้งค่ารายวิชา"}</h2>
        <p className="text-[12px]" style={{ color: "#5F5E5A" }}>
          ตรวจรายละเอียดด้านล่าง แล้วกด Import ครั้งเดียว ระบบจะสร้างทุกวิชาพร้อมรายชื่อ ตารางสอน และกติกาการเช็คชื่อให้
        </p>
      </div>

      {/* Courses */}
      <div className="card overflow-x-auto">
        <table className="w-full text-[13px]">
          <thead>
            <tr className="text-left" style={{ color: "#5F5E5A" }}>
              <th className="py-1.5 pr-3 font-medium">วิชา</th>
              <th className="py-1.5 pr-3 font-medium">Section</th>
              <th className="py-1.5 pr-3 font-medium">วัน / เวลา</th>
              <th className="py-1.5 pr-3 font-medium text-right">นักศึกษา</th>
              <th className="py-1.5 w-6" />
            </tr>
          </thead>
          <tbody>
            {bundle.courses.map((c, i) => (
              <tr key={`${c.course_id}__${c.section}`} className="border-t border-gray-100">
                <td className="py-2 pr-3">
                  <span className="font-mono">{c.course_id}</span>
                  {c.title && <span className="text-gray-500"> {c.title}</span>}
                </td>
                <td className="py-2 pr-3 font-mono">{c.section}</td>
                <td className="py-2 pr-3 whitespace-nowrap">{scheduleText(c)}</td>
                <td className="py-2 pr-3 text-right">{c.students.length}</td>
                <td className="py-2">
                  {rows[i] === "running" && <Spinner className="h-4 w-4 text-[#185FA5]" />}
                  {rows[i] === "done" && <span style={{ color: "#3B6D11" }}>✓</span>}
                  {rows[i] === "failed" && <span style={{ color: "#A32D2D" }}>✕</span>}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        <p className="text-[12px] mt-2" style={{ color: "#5F5E5A" }}>รวม {totalStudents} คน</p>
      </div>

      {/* Semester + rules */}
      <div className="card space-y-1.5 text-[13px]" style={{ color: "#374151" }}>
        <p><span className="text-gray-500">ภาคเรียน:</span> {thaiDate(bundle.semester.start)} – {thaiDate(bundle.semester.end)}</p>
        <p>
          <span className="text-gray-500">เช็คชื่อ:</span>{" "}
          {bundle.rules.otp_enabled ? "ใช้ OTP" : "ไม่ใช้ OTP (กรอกชื่อ-นามสกุล + รหัส)"}
          {" · "}เปิดรับ {bundle.rules.checkin_window_min} นาที
          {" · "}{bundle.rules.late_enabled ? `สายหลังเริ่มเรียน ${bundle.rules.late_after_min} นาที` : "ไม่นับสาย"}
          {" · "}เปิดคาบอัตโนมัติก่อนเวลาเรียน {bundle.rules.auto_open_lead_min} นาที
        </p>
        {bundle.blackouts.length > 0 && (
          <div>
            <p className="text-gray-500">ไม่เปิดคาบอัตโนมัติช่วง:</p>
            <ul className="list-disc pl-5">
              {bundle.blackouts.map((b) => (
                <li key={`${b.start}|${b.end}`}>{thaiDate(b.start)} – {thaiDate(b.end)} · {b.label}</li>
              ))}
            </ul>
          </div>
        )}
      </div>

      {/* Optional classroom location — only matters when the bundle wants GPS */}
      {bundle.rules.gps_mode !== "off" && (
        <div className="card space-y-2">
          <label className="block text-[13px] font-medium text-gray-700">พิกัดห้องเรียน (ไม่บังคับ)</label>
          <input
            className="input text-[13px]"
            placeholder="เช่น 18.79…, 98.95…"
            value={coordsText}
            onChange={(e) => setCoordsText(e.target.value)}
            disabled={running}
            style={coordsInvalid ? { borderColor: "#E57373" } : undefined}
          />
          <p className="text-[11px]" style={{ color: coordsInvalid ? "#A32D2D" : "#5F5E5A" }}>
            {coordsInvalid
              ? "อ่านพิกัดไม่ได้ — วางตัวเลข 2 ตัวคั่นด้วยจุลภาค เช่นที่คัดลอกจาก Google Maps"
              : gpsMode === "off"
              ? "เปิด Google Maps → คลิกขวาที่ตึกเรียน → กดตัวเลขพิกัดบนสุดเพื่อคัดลอก แล้ววางที่นี่ · เว้นว่างได้ = ไม่ขอตำแหน่งจากนักศึกษาเลย (ตั้งทีหลังได้ใน Semester Settings)"
              : "✓ จะเก็บตำแหน่งของนักศึกษาไว้ดูภายหลัง (ไม่มีผลกับการนับ)"}
          </p>
        </div>
      )}

      {overlap.length > 0 && (
        <div className="rounded-lg px-4 py-3 space-y-2 text-[13px]" style={{ backgroundColor: "#FCEBEB", color: "#A32D2D" }}>
          <p className="font-medium">
            วิชาเหล่านี้มีอยู่แล้วในบัญชีนี้ รายชื่อเดิมจะถูกแทนที่ด้วยรายชื่อจากไฟล์:{" "}
            {overlap.map((c) => `${c.course_id} sec ${c.section}`).join(", ")}
          </p>
          <label className="flex items-center gap-2 text-[12px]">
            <input type="checkbox" checked={overwriteAck} onChange={(e) => setOverwriteAck(e.target.checked)} disabled={running} />
            เข้าใจแล้ว ให้แทนที่รายชื่อเดิม
          </label>
        </div>
      )}

      {error && (
        <div className="rounded-lg px-4 py-3 text-[13px]" style={{ backgroundColor: "#FCEBEB", color: "#A32D2D" }}>{error}</div>
      )}

      <div className="flex gap-3">
        <button onClick={onCancel} disabled={running} className="btn-outline flex-1">Back</button>
        <button
          onClick={runImport}
          disabled={running || existing === null || coordsInvalid || (overlap.length > 0 && !overwriteAck)}
          className="btn-primary flex-1"
        >
          {running ? <Spinner className="h-4 w-4" /> : null}
          {running ? "กำลังนำเข้า…" : phase === "failed" ? "นำเข้าอีกครั้ง" : `Import ทั้งหมด (${bundle.courses.length} วิชา)`}
        </button>
      </div>
    </div>
  );
}
