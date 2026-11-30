"use client";
import dynamic from "next/dynamic";
import Link from "next/link";
import { useEffect, useState } from "react";
import type { Dispatch, SetStateAction } from "react";
import Toggle from "@/components/Toggle";
import { Course, DAY_NAMES, GpsMode, TeachingDay } from "@/types";
import { PERIOD_STARTS, addMinutes, nearestPeriod } from "@/lib/period-utils";
import { countWeeksBetween } from "@/lib/week-utils";
import { MAX_LINK_COURSES, combinedCheckinPath } from "@/lib/checkin-rules";

const GpsMapPicker = dynamic(() => import("@/app/admin/setup/GpsMapPicker"), {
  ssr: false,
  loading: () => <div className="h-64 rounded-lg" style={{ backgroundColor: "#f3f4f6" }} />,
});

const DAY_SHORT = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

// Default map center (Chiang Mai) shown before the admin has picked a location.
const DEFAULT_MAP_LAT = 18.7883;
const DEFAULT_MAP_LNG = 98.9853;

export interface SemesterFormState {
  semester_start: string;
  semester_end: string;
  teaching_days: number[];
  day_start_time: Record<number, string>;         // HH:MM actual class start
  day_end_time: Record<number, string>;           // HH:MM actual class end (auto or override)
  day_period_count: Record<number, 1 | 2>;        // 1 (default) or 2
  day_check_in_mode: Record<number, "single" | "double">; // for double-period days
  default_gps_radius: number;
  default_otp_min: number;
  default_late_min: number;
  attendance_threshold: number;
  auto_open_enabled: boolean;
  default_lat?: number;
  default_lng?: number;
  auto_open_lead_min: number;
  otp_enabled: boolean;
  gps_mode: GpsMode;
  late_enabled: boolean;
}

/** True when auto-open needs a pinned classroom location — not for GPS-off courses,
 *  which never measure distance. */
export function semesterNeedsLocation(s: SemesterFormState): boolean {
  return s.auto_open_enabled && s.gps_mode !== "off" && (s.default_lat == null || s.default_lng == null);
}

const GPS_MODE_OPTIONS: { value: GpsMode; label: string; hint: string }[] = [
  { value: "enforce", label: "Enforce", hint: "อยู่นอกรัศมีหรือไม่มีตำแหน่ง = GPS Fail (ต้องให้อาจารย์ approve เองจึงจะนับว่ามาเรียน)" },
  { value: "record",  label: "Record only", hint: "เก็บตำแหน่งไว้ดูภายหลังเท่านั้น ไม่มีผลกับสถานะ — ไม่มีตำแหน่งหรืออยู่นอกรัศมีก็ยังนับว่ามาเรียน" },
  { value: "off",     label: "Off", hint: "ไม่ขอตำแหน่งเลย — เหมาะกับสอนออนไลน์ หรือไม่ต้องการตรวจตำแหน่ง" },
];

export const DEFAULT_SEMESTER_FORM: SemesterFormState = {
  semester_start: "",
  semester_end: "",
  teaching_days: [],
  day_start_time: {},
  day_end_time: {},
  day_period_count: {},
  day_check_in_mode: {},
  default_gps_radius: 200,
  default_otp_min: 15,
  default_late_min: 15,
  attendance_threshold: 80,
  auto_open_enabled: false,
  auto_open_lead_min: 3,
  otp_enabled: true,
  gps_mode: "enforce",
  late_enabled: true,
};

/** Derives the TeachingDay[] payload SemesterConfig expects from the form's per-day maps. */
export function buildTeachingSchedule(semester: SemesterFormState): TeachingDay[] {
  return semester.teaching_days.map((d) => {
    const pc = semester.day_period_count[d] ?? 1;
    const startTime = semester.day_start_time[d] ?? PERIOD_STARTS["2"];
    const endTime = semester.day_end_time[d] ?? addMinutes(startTime, pc >= 2 ? 180 : 90);
    const derivedPeriod = nearestPeriod(startTime);
    const derivedPeriodEnd = pc >= 2 ? parseInt(nearestPeriod(endTime), 10) : undefined;
    return {
      day: d,
      period: derivedPeriod,
      period_end: derivedPeriodEnd,
      period_count: pc,
      start_time: startTime,
      end_time: endTime,
      check_in_mode: pc >= 2 ? (semester.day_check_in_mode[d] ?? "single") : undefined,
    };
  });
}

/** Inverse of buildTeachingSchedule — populates the form's per-day maps from a saved SemesterConfig. */
export function teachingScheduleToFormFields(schedule: TeachingDay[]): Pick<
  SemesterFormState,
  "teaching_days" | "day_start_time" | "day_end_time" | "day_period_count" | "day_check_in_mode"
> {
  const teaching_days: number[] = [];
  const day_start_time: Record<number, string> = {};
  const day_end_time: Record<number, string> = {};
  const day_period_count: Record<number, 1 | 2> = {};
  const day_check_in_mode: Record<number, "single" | "double"> = {};

  for (const td of schedule) {
    teaching_days.push(td.day);
    if (td.start_time) day_start_time[td.day] = td.start_time;
    if (td.end_time) day_end_time[td.day] = td.end_time;
    day_period_count[td.day] = (td.period_count ?? 1) >= 2 ? 2 : 1;
    if (td.check_in_mode) day_check_in_mode[td.day] = td.check_in_mode;
  }

  return { teaching_days, day_start_time, day_end_time, day_period_count, day_check_in_mode };
}

interface SemesterConfigFormProps {
  value: SemesterFormState;
  onChange: Dispatch<SetStateAction<SemesterFormState>>;
  /** When set, the Auto-Open card shows this course's Classroom Display link. */
  courseId?: string;
  section?: string;
  /** When set (with courseId/section), the Check-in Rules card shows the course's
   *  stable student check-in link. Unknown before the course exists (Import). */
  spreadsheetId?: string;
}

export default function SemesterConfigForm({
  value: semester,
  onChange: setSemester,
  courseId,
  section,
  spreadsheetId,
}: SemesterConfigFormProps) {
  const [linkCopied, setLinkCopied] = useState(false);
  // Other courses of this admin that can be folded into one combined link (for
  // classes taught together). Pure link-building — nothing is saved.
  const [otherCourses, setOtherCourses] = useState<Course[]>([]);
  const [combineWith, setCombineWith] = useState<string[]>([]); // "course_id__section" keys
  const canShowLink = !!(courseId && section && spreadsheetId);

  useEffect(() => {
    if (!canShowLink) return;
    fetch("/api/sheets/courses")
      .then((r) => r.json())
      .then((d) => setOtherCourses(
        ((d.courses ?? []) as Course[]).filter((c) => !(c.course_id === courseId && c.section === section))
      ))
      .catch(() => {});
  }, [canShowLink, courseId, section]);

  const linkCourses = [
    { course_id: courseId ?? "", section: section ?? "" },
    ...otherCourses
      .filter((c) => combineWith.includes(`${c.course_id}__${c.section}`))
      .map((c) => ({ course_id: c.course_id, section: c.section })),
  ];
  // Only ever rendered client-side (after the page's own data fetch), so reading
  // window here can't cause a hydration mismatch.
  const courseLink = canShowLink && typeof window !== "undefined"
    ? window.location.origin + combinedCheckinPath(spreadsheetId!, linkCourses)
    : "";
  const toggleCombine = (key: string) => setCombineWith((cur) =>
    cur.includes(key) ? cur.filter((k) => k !== key)
    : cur.length + 1 < MAX_LINK_COURSES ? [...cur, key] : cur
  );
  const copyCourseLink = () => {
    if (!courseLink) return;
    navigator.clipboard.writeText(courseLink).then(() => {
      setLinkCopied(true);
      setTimeout(() => setLinkCopied(false), 2000);
    }).catch(() => {});
  };
  // "ok" = the scheduler holds a working refresh token for this account,
  // "unknown" = never registered (needs one fresh login), "invalid" = token died.
  const [tokenStatus, setTokenStatus] = useState<"ok" | "invalid" | "unknown" | null>(null);
  // True when the scheduler tick itself hasn't run recently at all (e.g. CRON_SECRET
  // missing on Vercel, or the external cron was never configured) — independent of
  // whether this account's own token is valid.
  const [schedulerStale, setSchedulerStale] = useState(false);

  useEffect(() => {
    fetch("/api/sheets/token-status")
      .then((r) => r.json())
      .then((d) => {
        setTokenStatus(d.status ?? null);
        setSchedulerStale(!!d.schedulerStale);
      })
      .catch(() => {});
  }, []);

  return (
    <>
      <div className="card space-y-4">
        <h2 className="font-medium text-gray-900">Semester Info</h2>

        <div className="grid grid-cols-2 gap-3">
          <div>
            <label className="block text-[13px] font-medium text-gray-700 mb-1">
              Semester Start Date <span className="text-red-500">*</span>
            </label>
            <input
              type="date"
              className="input text-[13px]"
              value={semester.semester_start}
              onChange={(e) => setSemester((s) => ({ ...s, semester_start: e.target.value }))}
            />
          </div>
          <div>
            <label className="block text-[13px] font-medium text-gray-700 mb-1">
              Semester End Date <span className="text-red-500">*</span>
            </label>
            <input
              type="date"
              className="input text-[13px]"
              min={semester.semester_start || undefined}
              value={semester.semester_end}
              onChange={(e) => setSemester((s) => ({ ...s, semester_end: e.target.value }))}
            />
          </div>
        </div>

        {semester.semester_start && semester.semester_end && (
          countWeeksBetween(semester.semester_start, semester.semester_end) > 0 ? (
            <p className="text-[12px]" style={{ color: "#185FA5" }}>
              ✓ รวม {countWeeksBetween(semester.semester_start, semester.semester_end)} สัปดาห์ (คำนวณจากช่วงวันที่)
            </p>
          ) : (
            <p className="text-[12px]" style={{ color: "#A32D2D" }}>
              วันสุดท้ายของภาคเรียนต้องไม่มาก่อนวันเปิดภาคเรียน
            </p>
          )
        )}

        <div>
          <label className="block text-[13px] font-medium text-gray-700 mb-2">Teaching Days</label>
          <div className="grid grid-cols-4 gap-2 sm:grid-cols-7">
            {DAY_SHORT.map((name, i) => {
              const selected = semester.teaching_days.includes(i);
              return (
                <button
                  key={i}
                  type="button"
                  onClick={() => setSemester((s) => ({
                    ...s,
                    teaching_days: selected
                      ? s.teaching_days.filter((d) => d !== i)
                      : [...s.teaching_days, i],
                  }))}
                  className="rounded-lg py-2 text-[13px] font-medium transition-colors"
                  style={{
                    backgroundColor: selected ? "#185FA5" : "#f3f4f6",
                    color: selected ? "white" : "#374151",
                    border: "none",
                    cursor: "pointer",
                  }}
                >
                  {name}
                </button>
              );
            })}
          </div>
        </div>

        {semester.teaching_days.length > 0 && (
          <div className="space-y-3">
            <label className="block text-[13px] font-medium text-gray-700">Teaching Day Settings</label>
            {[...semester.teaching_days].sort((a, b) => a - b).map((d) => {
              const pc = semester.day_period_count[d] ?? 1;
              const cim = semester.day_check_in_mode[d] ?? "single";
              const startTimeVal = semester.day_start_time[d] ?? PERIOD_STARTS["2"];
              const endTimeVal = semester.day_end_time[d] ?? addMinutes(startTimeVal, pc === 1 ? 90 : 180);
              const timeInvalid = !!startTimeVal && !!endTimeVal && endTimeVal <= startTimeVal;
              return (
                <div key={d} className="rounded-lg p-3 space-y-3" style={{ border: "0.5px solid rgba(0,0,0,0.1)", backgroundColor: "#f9fafb" }}>
                  {/* Time range inputs */}
                  <div className="flex items-center gap-2">
                    <span className="text-[13px] font-medium w-24 flex-shrink-0" style={{ color: "#5F5E5A" }}>{DAY_NAMES[d]}</span>
                    <input
                      type="time"
                      className="input text-[13px] flex-1"
                      value={startTimeVal}
                      onChange={(e) => {
                        const startTime = e.target.value;
                        const endTime = addMinutes(startTime, pc === 1 ? 90 : 180);
                        setSemester((s) => ({
                          ...s,
                          day_start_time: { ...s.day_start_time, [d]: startTime },
                          day_end_time:   { ...s.day_end_time,   [d]: endTime },
                        }));
                      }}
                    />
                    <span className="text-[13px] flex-shrink-0" style={{ color: "#9ca3af" }}>–</span>
                    <input
                      type="time"
                      className="input text-[13px] flex-1"
                      style={timeInvalid ? { borderColor: "#E57373" } : undefined}
                      value={endTimeVal}
                      onChange={(e) => setSemester((s) => ({
                        ...s,
                        day_end_time: { ...s.day_end_time, [d]: e.target.value },
                      }))}
                    />
                  </div>
                  {timeInvalid && (
                    <p className="text-[11px]" style={{ color: "#A32D2D" }}>
                      เวลาสิ้นสุดต้องอยู่หลังเวลาเริ่มเรียนของวัน{DAY_NAMES[d]}
                    </p>
                  )}
                  {/* Period duration */}
                  <div className="flex gap-2">
                    {([1, 2] as const).map((n) => (
                      <button
                        key={n}
                        type="button"
                        onClick={() => {
                          const startTime = semester.day_start_time[d] ?? PERIOD_STARTS["2"];
                          const newEndTime = addMinutes(startTime, n === 1 ? 90 : 180);
                          setSemester((s) => ({
                            ...s,
                            day_period_count: { ...s.day_period_count, [d]: n },
                            day_end_time:     { ...s.day_end_time, [d]: newEndTime },
                          }));
                        }}
                        className="flex-1 rounded-lg text-[12px] font-medium transition-colors"
                        style={{
                          padding: "6px 0",
                          border: pc === n ? "2px solid #185FA5" : "1px solid #d1d5db",
                          backgroundColor: pc === n ? "#E6F1FB" : "white",
                          color: pc === n ? "#185FA5" : "#374151",
                        }}
                      >
                        {n === 1 ? "Single Period" : "Double Period"}
                      </button>
                    ))}
                  </div>
                  {/* Check-in mode for double period */}
                  {pc >= 2 && (
                    <>
                      <div className="flex gap-2">
                        {(["single", "double"] as const).map((m) => (
                          <button
                            key={m}
                            type="button"
                            onClick={() => setSemester((s) => ({
                              ...s,
                              day_check_in_mode: { ...s.day_check_in_mode, [d]: m },
                            }))}
                            className="flex-1 rounded-lg text-[12px] transition-colors"
                            style={{
                              padding: "4px 0",
                              border: cim === m ? "2px solid #185FA5" : "1px solid #d1d5db",
                              backgroundColor: cim === m ? "#E6F1FB" : "white",
                              color: cim === m ? "#185FA5" : "#374151",
                            }}
                          >
                            {m === "single" ? "1 Check-in" : "2 Check-ins"}
                          </button>
                        ))}
                      </div>
                      <p className="text-[11px]" style={{ color: "#9ca3af" }}>
                        เปลี่ยนโหมดนี้หลังเปิดคาบเรียนไปแล้วไม่ได้ — ถ้าเลือกผิดต้องลบ session แล้วเปิดใหม่
                      </p>
                    </>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>

      <div className="card space-y-4">
        <div>
          <h2 className="font-medium text-gray-900">Check-in Rules</h2>
          <p className="text-[11px] mt-0.5" style={{ color: "#5F5E5A" }}>
            ใช้กับทุกคาบของวิชานี้ — ทั้งคาบที่ระบบเปิดอัตโนมัติ, Quick Open และเป็นค่าเริ่มต้นตอนเปิดคาบเอง
          </p>
        </div>

        {/* OTP */}
        <div className="space-y-1.5">
          <Toggle
            label="Require OTP"
            checked={semester.otp_enabled}
            onChange={(v) => setSemester((s) => ({ ...s, otp_enabled: v }))}
          />
          <p className="text-[11px]" style={{ color: "#5F5E5A" }}>
            {semester.otp_enabled
              ? "นักศึกษากรอกรหัส OTP 6 หลักของคาบนั้น (อาจารย์จดบนกระดาน/ฉายจอ หรือนักศึกษาสแกน QR)"
              : "ไม่ใช้ OTP — นักศึกษาเปิดลิงก์ประจำวิชา แล้วกรอกชื่อ-นามสกุล + รหัสนักศึกษา ซึ่งต้องตรงกับรายชื่อในระบบ เช็คชื่อได้เฉพาะช่วงเวลาที่คาบเปิดรับอยู่"}
          </p>
        </div>

        {/* Course link — works for every session of this course, in either OTP mode */}
        {courseLink && (
          <div className="rounded-lg px-3 py-2.5 space-y-2"
            style={{ backgroundColor: semester.otp_enabled ? "#f9fafb" : "#E6F1FB", border: "0.5px solid rgba(0,0,0,0.08)" }}>
            <p className="text-[12px] font-medium" style={{ color: "#374151" }}>Course Check-in Link</p>
            <div className="flex gap-2">
              <input readOnly value={courseLink} className="input text-[12px] flex-1 min-w-0"
                onFocus={(e) => e.currentTarget.select()} />
              <button type="button" onClick={copyCourseLink} className="btn-outline text-[12px] shrink-0"
                style={{ minHeight: 34, padding: "6px 12px" }}>
                {linkCopied ? "Copied ✓" : "Copy"}
              </button>
            </div>
            <p className="text-[11px]" style={{ color: "#5F5E5A" }}>
              ส่งลิงก์นี้เข้ากลุ่ม LINE ของรายวิชาครั้งเดียว (ปักหมุดไว้) — ใช้ได้ทุกคาบ ลิงก์จะพาไปคาบที่เปิดอยู่ตอนนั้นเอง
              {semester.otp_enabled ? " และยังต้องกรอก OTP เหมือนเดิม" : ""}
              {" "}กด Save ก่อนเพื่อให้ค่าที่เปลี่ยนมีผล
            </p>
            {otherCourses.length > 0 && (
              <details open={combineWith.length > 0}>
                <summary className="text-[12px] cursor-pointer" style={{ color: "#185FA5" }}>
                  Combine with other courses{combineWith.length > 0 ? ` (${combineWith.length})` : ""} — ลิงก์เดียวสำหรับคาบเรียนรวม
                </summary>
                <div className="mt-2 space-y-1.5">
                  {otherCourses.map((c) => {
                    const key = `${c.course_id}__${c.section}`;
                    return (
                      <label key={key} className="flex items-center gap-2 text-[12px]" style={{ color: "#374151" }}>
                        <input type="checkbox" checked={combineWith.includes(key)} onChange={() => toggleCombine(key)} />
                        <span>{c.course_id} Sec {c.section}{c.title ? ` — ${c.title}` : ""}</span>
                      </label>
                    );
                  })}
                  <p className="text-[11px]" style={{ color: "#5F5E5A" }}>
                    นักศึกษาของทุกวิชาที่เลือกใช้ลิงก์เดียวกันได้ — ระบบหาให้เองว่ารหัสนั้นอยู่วิชาไหนในคาบที่เปิดอยู่ตอนนั้น
                    (ติ๊กทุกวิชาของอาจารย์ก็ได้ ให้มีลิงก์เดียวใช้ทั้งเทอม) ควรตั้ง Check-in Rules ของทุกวิชาที่รวมให้เหมือนกัน
                  </p>
                </div>
              </details>
            )}
          </div>
        )}

        <div className="h-px" style={{ backgroundColor: "rgba(0,0,0,0.08)" }} />

        {/* GPS */}
        <div className="space-y-2">
          <label className="block text-[13px] text-gray-700">GPS Check</label>
          <div className="flex gap-2">
            {GPS_MODE_OPTIONS.map((opt) => (
              <button
                key={opt.value}
                type="button"
                onClick={() => setSemester((s) => ({ ...s, gps_mode: opt.value }))}
                className="flex-1 rounded-lg text-[12px] font-medium transition-colors"
                style={{
                  padding: "6px 0",
                  border: semester.gps_mode === opt.value ? "2px solid #185FA5" : "1px solid #d1d5db",
                  backgroundColor: semester.gps_mode === opt.value ? "#E6F1FB" : "white",
                  color: semester.gps_mode === opt.value ? "#185FA5" : "#374151",
                }}
              >
                {opt.label}
              </button>
            ))}
          </div>
          <p className="text-[11px]" style={{ color: "#5F5E5A" }}>
            {GPS_MODE_OPTIONS.find((o) => o.value === semester.gps_mode)?.hint}
          </p>
        </div>
        <div className={semester.gps_mode === "off" ? "opacity-40 pointer-events-none" : ""}>
          <SemesterSlider label="GPS Radius" value={semester.default_gps_radius} min={50} max={1000} step={10} unit="m"
            onChange={(v) => setSemester((s) => ({ ...s, default_gps_radius: v }))} />
        </div>

        <div className="h-px" style={{ backgroundColor: "rgba(0,0,0,0.08)" }} />

        {/* Check-in window */}
        <div>
          <SemesterSlider
            label={semester.otp_enabled ? "OTP Duration" : "Check-in Window"}
            value={semester.default_otp_min} min={1} max={180} step={1} unit="min"
            onChange={(v) => setSemester((s) => ({ ...s, default_otp_min: v }))} />
          <p className="text-[11px] mt-1" style={{ color: "#5F5E5A" }}>
            {semester.otp_enabled
              ? "รหัส OTP ใช้ได้กี่นาทีหลังคาบเปิด — หมดเวลาแล้วระบบปิดคาบและบันทึกคนที่ไม่ได้เช็คชื่อเป็นขาด"
              : "เปิดรับเช็คชื่อกี่นาทีหลังคาบเปิด (แนะนำ 10 นาที) — หมดเวลาแล้วระบบปิดคาบและบันทึกคนที่ไม่ได้เช็คชื่อเป็นขาด"}
          </p>
        </div>

        <div className="h-px" style={{ backgroundColor: "rgba(0,0,0,0.08)" }} />

        {/* Late */}
        <Toggle
          label="Enable late status"
          checked={semester.late_enabled}
          onChange={(v) => setSemester((s) => ({ ...s, late_enabled: v }))}
        />
        <div className={semester.late_enabled ? "" : "opacity-40 pointer-events-none"}>
          <SemesterSlider label="Late After" value={semester.default_late_min} min={1} max={90} step={1} unit="min"
            onChange={(v) => setSemester((s) => ({ ...s, default_late_min: v }))} />
        </div>
        {!semester.late_enabled && (
          <p className="text-[11px] -mt-2" style={{ color: "#5F5E5A" }}>
            ปิดสถานะสาย — ทุกคนที่เช็คชื่อทันในเวลาที่เปิดรับนับเป็น Present
          </p>
        )}

        <div className="h-px" style={{ backgroundColor: "rgba(0,0,0,0.08)" }} />
        <div>
          <div className="flex justify-between text-[13px] mb-1">
            <label className="text-gray-700">Attendance Threshold</label>
            <span className="font-medium" style={{ color: "#185FA5" }}>{semester.attendance_threshold}%</span>
          </div>
          <input
            type="number" min={0} max={100}
            className="input text-[13px] w-24"
            value={semester.attendance_threshold}
            onChange={(e) => setSemester((s) => ({ ...s, attendance_threshold: parseInt(e.target.value, 10) || 80 }))}
          />
        </div>
      </div>

      <div className="card space-y-4">
        <h2 className="font-medium text-gray-900">Auto-Open</h2>
        <Toggle
          label="เปิดคาบเรียนอัตโนมัติตามตารางสอน"
          checked={semester.auto_open_enabled}
          onChange={(v) => setSemester((s) => ({ ...s, auto_open_enabled: v }))}
        />
        {semester.auto_open_enabled && (
          <>
            <SemesterSlider
              label="Auto-Open Lead Time"
              value={semester.auto_open_lead_min}
              min={0} max={15} step={1} unit="min"
              onChange={(v) => setSemester((s) => ({ ...s, auto_open_lead_min: v }))}
            />
            <p className="text-[11px] -mt-2" style={{ color: "#5F5E5A" }}>
              ระบบจะเปิดคาบและส่งแจ้งเตือน (LINE/ลิงก์เช็คชื่อ) ก่อนเวลาเรียนจริงตามจำนวนนาทีนี้ — ตั้งเป็น 0
              ถ้าต้องการให้เปิดตรงเวลาเรียนพอดี แก้ค่านี้ได้ตลอดเวลา
            </p>
            {tokenStatus === "ok" && (
              <p className="text-[12px]" style={{ color: "#3B6D11" }}>
                ✓ ระบบพร้อมเปิดคาบอัตโนมัติแทนบัญชีนี้แล้ว
              </p>
            )}
            {(tokenStatus === "unknown" || tokenStatus === "invalid") && (
              <div className="rounded-lg px-3 py-2 text-[12px]" style={{ backgroundColor: "#FCEBEB", color: "#A32D2D" }}>
                {tokenStatus === "invalid"
                  ? "สิทธิ์เปิดคาบอัตโนมัติของบัญชีนี้หมดอายุ — กรุณาออกจากระบบแล้วเข้าสู่ระบบใหม่"
                  : "ระบบยังไม่ได้รับสิทธิ์เปิดคาบแทนบัญชีนี้ — กรุณาออกจากระบบแล้วเข้าสู่ระบบใหม่ 1 ครั้ง"}
              </div>
            )}
            {schedulerStale && (
              <div className="rounded-lg px-3 py-2 text-[12px]" style={{ backgroundColor: "#FEF3E2", color: "#8C5A0B" }}>
                ไม่พบสัญญาณว่าตัวจับเวลาเปิดคาบอัตโนมัติทำงานล่าสุด — session อาจไม่เปิดให้เองตามเวลา
                กรุณาตรวจสอบการตั้งค่า cron/CRON_SECRET กับผู้ดูแลระบบที่ดูแลการ deploy
              </div>
            )}
            {/* A GPS-off course never measures distance — no classroom pin needed. */}
            {semester.gps_mode !== "off" && (
              <>
                <p className="text-[11px]" style={{ color: "#5F5E5A" }}>
                  เลือกตำแหน่งห้องเรียนบนแผนที่ ใช้สำหรับตรวจ GPS ตอนระบบเปิดคาบให้อัตโนมัติ (ไม่มีอุปกรณ์ ณ ตอนเปิด)
                </p>
                <GpsMapPicker
                  lat={semester.default_lat ?? DEFAULT_MAP_LAT}
                  lng={semester.default_lng ?? DEFAULT_MAP_LNG}
                  radiusM={semester.default_gps_radius}
                  onPick={(coords) => setSemester((s) => ({ ...s, default_lat: coords.lat, default_lng: coords.lng }))}
                />
                {(semester.default_lat == null || semester.default_lng == null) && (
                  <p className="text-[12px]" style={{ color: "#A32D2D" }}>
                    กรุณาเลือกตำแหน่งบนแผนที่ก่อนเปิดใช้งาน auto-open
                  </p>
                )}
              </>
            )}
            <div className="rounded-lg px-3 py-2.5 space-y-1.5 text-[12px]"
              style={{ backgroundColor: "#f9fafb", border: "0.5px solid rgba(0,0,0,0.08)" }}>
              <p className="font-medium" style={{ color: "#374151" }}>ใช้คู่กับ auto-open:</p>
              <p style={{ color: "#5F5E5A" }}>
                <Link href="/admin/notifications" className="underline" style={{ color: "#185FA5" }}>
                  ตั้งค่าแจ้งเตือนทาง LINE
                </Link>
                {" "}— รับ{semester.otp_enabled ? " OTP และ" : ""}ลิงก์เช็คชื่อทันทีที่ระบบเปิดคาบให้
              </p>
              {courseId && section && (
                <p style={{ color: "#5F5E5A" }}>
                  <Link
                    href={`/projector/course/${courseId}?section=${encodeURIComponent(section)}`}
                    target="_blank"
                    className="underline"
                    style={{ color: "#185FA5" }}
                  >
                    เปิด Classroom Display
                  </Link>
                  {" "}— ลิงก์คงที่สำหรับเปิดค้างบนจอห้องเรียน จะโชว์ QR/OTP เองเมื่อคาบเปิด
                </p>
              )}
            </div>
          </>
        )}
      </div>
    </>
  );
}

function SemesterSlider({ label, value, min, max, step, unit, onChange }: {
  label: string; value: number; min: number; max: number; step: number; unit: string;
  onChange: (v: number) => void;
}) {
  return (
    <div>
      <div className="flex items-center justify-between gap-2 mb-1">
        <label className="text-[13px] text-gray-700">{label}</label>
        <div className="flex items-center gap-1">
          <input
            type="number"
            min={min} max={max} step={step}
            value={value}
            onChange={(e) => {
              const v = parseInt(e.target.value, 10);
              if (!isNaN(v)) onChange(Math.min(max, Math.max(min, v)));
            }}
            className="input text-center text-[13px] font-medium"
            style={{ width: 64, minHeight: 32, color: "#185FA5" }}
          />
          <span className="text-[12px]" style={{ color: "#5F5E5A" }}>{unit}</span>
        </div>
      </div>
      <input
        type="range" min={min} max={max} step={step} value={value}
        onChange={(e) => onChange(parseInt(e.target.value, 10))}
        className="w-full"
        style={{ accentColor: "#185FA5" }}
      />
    </div>
  );
}
