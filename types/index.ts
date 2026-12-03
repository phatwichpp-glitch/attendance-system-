export interface Course {
  course_id: string;
  title: string;
  section: string;
  semester: string;
  year: string;
  lecturer: string;
}

export interface Student {
  student_id: string;
  firstname: string;
  lastname: string;
  course_id: string;
  section: string;
  order_num: number;
}

export interface Session {
  session_id: string;
  course_id: string;
  section: string;
  period: string;
  date: string;
  otp: string;
  lat: number;
  lng: number;
  radius_m: number;
  late_after_min: number;
  otp_expire_min: number;
  opened_at: string;
  closed_at: string;
  late_enabled?: boolean;         // false = check-ins are never marked "late" (defaults true)
  gps_enabled?: boolean;          // false = geofence is skipped entirely — online class (defaults true)
  // How the geofence result is used (see GpsMode). Sessions predating this field
  // only have gps_enabled — resolveGpsMode() in lib/checkin-rules.ts derives it.
  gps_mode?: GpsMode;
  // false = no OTP: students open the course's stable check-in link and enter
  // first name + last name + student ID, which must match the roster (defaults true).
  otp_enabled?: boolean;
  // Week labels
  week_number?: number;
  week_label?: string;
  is_past_session?: boolean;
  // Double period support
  period_count?: number;          // 1 (default) or 2
  period_end?: number;            // end period for single-check-in double
  check_in_mode?: "single" | "double"; // "double" = two separate check-ins
  linked_session_id?: string;     // links Part 1 ↔ Part 2
  part_number?: number;           // 1 or 2
  // Actual class start/end time as entered when the session was opened — may
  // differ from the fixed 6-period grid (e.g. an evening makeup class). Sessions
  // created before this field existed simply lack it; getPeriodLabel() falls
  // back to the standard period times in that case.
  start_time?: string;
  end_time?: string;
}

export type AttendanceStatus = "present" | "late" | "absent" | "gps_fail";

// "enforce" = outside the radius / no location → status gps_fail (original behavior)
// "record"  = location is collected and stored for later review, but never affects status
// "off"     = location isn't requested at all (online class)
export type GpsMode = "enforce" | "record" | "off";

export interface AttendanceRecord {
  attendance_id: string;
  session_id: string;
  course_id: string;
  student_id: string;
  firstname: string;
  lastname: string;
  status: AttendanceStatus;
  gps_pass: boolean;
  distance_m: number;
  checked_at: string;
  overridden: boolean;
  overridden_at: string;
  device_fingerprint?: string;
  // GPU-level fingerprint (canvas + WebGL renderer) — stable across browsers/incognito
  // on the same physical device, unlike device_fingerprint which is UA-based.
  device_fingerprint_gpu?: string;
  ip_address?: string;
  lat?: number;
  lng?: number;
  // Part 5 audit trail
  edited_at?: string;
  edited_from?: string;
  edited_to?: string;
  edit_note?: string;
  is_manual_entry?: boolean;
  // Unified action system
  flagged?: boolean;
  flagged_at?: string;
  action_taken?: "approve" | "flag" | "mark_absent" | "revoke" | "auto_flag" | null;
  action_taken_at?: string;
}

export type ConflictReason = "fingerprint" | "fingerprint_gpu" | "ip_proximity";

export interface DeviceConflict {
  id: string;
  fingerprint: string;
  tier: "confirmed" | "possible";
  reasons: ConflictReason[];
  students: {
    student_id: string;
    firstname: string;
    lastname: string;
    checked_at: string;
    status?: string;
  }[];
}

export interface StudentWithAttendance extends Student {
  attendance?: AttendanceRecord;
}

export interface SessionWithAttendance extends Session {
  students: StudentWithAttendance[];
  spreadsheetId: string;
}

export interface SummaryData {
  course: Course;
  sessions: Session[];
  students: Student[];
  attendance: AttendanceRecord[];
  grid: Record<string, Record<string, AttendanceStatus>>;
  totals: Record<string, StudentTotals>;
}

export interface StudentTotals {
  present_count: number;
  late_count: number;
  absent_count: number;
  gps_fail_count: number;
  total_sessions: number;
  percentage: number;
}

export interface Settings {
  radius_m: number;
  otp_expire_min: number;
  late_after_min: number;
  late_enabled: boolean;
  gps_enabled: boolean;           // legacy — superseded by gps_mode, kept so old saved prefs still load
  gps_mode: GpsMode;
  otp_enabled: boolean;
  save_gps_fail: boolean;
  warn_low_accuracy: boolean;
  show_countdown: boolean;
}

export const DEFAULT_SETTINGS: Settings = {
  radius_m: 200,
  otp_expire_min: 15,
  late_after_min: 15,
  late_enabled: true,
  gps_enabled: true,
  gps_mode: "enforce",
  otp_enabled: true,
  save_gps_fail: true,
  warn_low_accuracy: true,
  show_countdown: false,
};

// Part 1 / Part 2 — Semester Config
export interface TeachingDay {
  day: number;            // 0 = Sunday … 6 = Saturday
  period: string;         // "1"–"6" nearest period label (derived from start_time)
  period_end?: number;    // end period for double periods
  period_count?: number;  // 1 (default) or 2
  check_in_mode?: "single" | "double";
  start_time?: string;    // "HH:MM" actual class start (may differ from standard period)
  end_time?: string;      // "HH:MM" actual class end
}

export interface SemesterConfig {
  course_id: string;
  section: string;
  semester_start: string;      // ISO date "YYYY-MM-DD"
  total_weeks: number;
  teaching_schedule: TeachingDay[];
  default_gps_radius: number;
  default_otp_min: number;
  default_late_min: number;
  attendance_threshold: number;
  created_at: string;
  updated_at: string;
  auto_open_enabled?: boolean;   // scheduler opens/closes sessions automatically at class time
  default_lat?: number;          // classroom location used for auto-opened sessions (no device present)
  default_lng?: number;
  auto_open_lead_min?: number;   // open (and notify) this many minutes before the scheduled class time
  // Check-in rules — applied to every session of this course (auto-open, Quick
  // Open, and as the defaults on the manual Open Session page). Rows predating
  // these columns read as the original behavior: OTP on, GPS enforced, late on.
  otp_enabled?: boolean;
  gps_mode?: GpsMode;
  late_enabled?: boolean;
}

export type CheckInState =
  | "loading"
  | "session_invalid"
  | "session_expired"
  | "not_open"          // course link opened while no session is open for that course
  | "name_mismatch"     // no-OTP mode: typed name doesn't match the roster entry for that ID
  | "device_used"       // this browser already checked a different student into this class meeting
  | "ready"
  | "submitting"
  | "success_present"
  | "success_late"
  | "gps_fail"
  | "already_present"
  | "already_gps_fail"
  | "not_found"
  | "rate_limited"
  | "error";

export interface CheckInResult {
  success: boolean;
  status?: AttendanceStatus | "already_checked";
  student?: { firstname: string; lastname: string };
  checked_at?: string;
  distance_m?: number;
  gps_pass?: boolean;
  duplicate?: boolean;
  error?: string;
}

export interface ApiResponse<T> {
  data?: T;
  error?: string;
}

export const PERIODS = [
  { value: "1", label: "คาบ 1 (08:00–09:30)" },
  { value: "2", label: "คาบ 2 (09:30–11:00)" },
  { value: "3", label: "คาบ 3 (11:00–12:30)" },
  { value: "4", label: "คาบ 4 (13:00–14:30)" },
  { value: "5", label: "คาบ 5 (14:30–16:00)" },
  { value: "6", label: "คาบ 6 (16:00–17:30)" },
] as const;

export const DAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"] as const;
export const DAY_NAMES_TH = ["อาทิตย์", "จันทร์", "อังคาร", "พุธ", "พฤหัสบดี", "ศุกร์", "เสาร์"] as const;

// ─── Audit Log ────────────────────────────────────────────────────────────────

// A date range during which the scheduler should never auto-open a session for
// any course in this admin's spreadsheet (e.g. midterm/final exam week) — a
// manual "Open Session" is unaffected, this only suppresses the automatic tick.
export interface AcademicBlackout {
  id: string;
  start_date: string;   // ISO date "YYYY-MM-DD", inclusive
  end_date: string;      // ISO date "YYYY-MM-DD", inclusive
  label: string;
  created_at: string;
}

export interface AuditLog {
  log_id: string;
  timestamp: string;
  action: "create" | "update" | "delete";
  entity_type: "student" | "attendance" | "course" | "session";
  entity_id: string;
  changed_from: string;
  changed_to: string;
  note: string;
  actor?: string;
}
