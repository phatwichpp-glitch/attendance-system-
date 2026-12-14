"use client";
import { isIncompleteCourseLink } from "@/lib/checkin-rules";
import { useState, useEffect, useRef, useCallback } from "react";
import { useSearchParams } from "next/navigation";
import { CheckInState, GpsMode } from "@/types";
import { useClock } from "@/lib/hooks/useClock";
import { calculateDistance } from "@/lib/haversine";

// Largest pairwise distance between GPS samples taken a few seconds apart. Real
// GPS fixes drift slightly even when stationary; a perfectly static reading
// combined with unrealistically high accuracy is a pattern seen with mock-location
// tools. This is a weak, best-effort heuristic — used server-side only to flag a
// check-in for teacher review, never to block it.
function computeJitterM(samples: { lat: number; lng: number }[]): number {
  let max = 0;
  for (let i = 0; i < samples.length; i++) {
    for (let j = i + 1; j < samples.length; j++) {
      const d = calculateDistance(samples[i].lat, samples[i].lng, samples[j].lat, samples[j].lng);
      if (d > max) max = d;
    }
  }
  return Math.round(max);
}

// ── Fingerprint ──────────────────────────────────────────────────────────────
function djb2(str: string): string {
  let hash = 5381;
  for (let i = 0; i < str.length; i++) {
    hash = ((hash << 5) + hash) + str.charCodeAt(i);
    hash = hash & hash;
  }
  return Math.abs(hash).toString(36);
}

function generateFingerprint(): string {
  const components = [
    navigator.userAgent,
    navigator.language,
    screen.width + "x" + screen.height + "x" + screen.colorDepth,
    Intl.DateTimeFormat().resolvedOptions().timeZone,
    navigator.hardwareConcurrency?.toString() || "",
    navigator.platform || "",
  ];
  return djb2(components.join("|"));
}

function getOrCreateFingerprint(): string {
  if (typeof window === "undefined") return "";
  try {
    const KEY = "device_fp";
    const stored = localStorage.getItem(KEY);
    if (stored) return stored;
    const fp = generateFingerprint();
    localStorage.setItem(KEY, fp);
    return fp;
  } catch {
    return "";
  }
}

// Random per-browser device id — what check-in actually blocks on ("one device, one
// student per class", lib/device-lock.ts). Unlike the fingerprints above it can't
// collide across identical phones. Kept in localStorage *and* a long-lived cookie so
// clearing one doesn't mint a new id; returns "" if storage is unavailable.
const DEVICE_KEY = "checkin_device_id";
function randomUuid(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") return crypto.randomUUID();
  const b = crypto.getRandomValues(new Uint8Array(16));
  b[6] = (b[6] & 0x0f) | 0x40; b[8] = (b[8] & 0x3f) | 0x80;
  const h = Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}
function getOrCreateDeviceId(): string {
  const valid = (v: string | null | undefined): v is string =>
    !!v && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);
  // Each store in its own try: one being blocked (e.g. localStorage in some private
  // modes) must not stop the other from keeping the id.
  let id: string | null = null;
  try { id = localStorage.getItem(DEVICE_KEY); } catch { /* storage blocked */ }
  if (!valid(id)) {
    try { id = document.cookie.match(/(?:^|; )cdid=([0-9a-fA-F-]{36})/)?.[1] ?? null; } catch { /* cookies blocked */ }
  }
  if (!valid(id)) {
    try { id = randomUuid(); } catch { return ""; }
  }
  try { localStorage.setItem(DEVICE_KEY, id); } catch { /* storage blocked */ }
  try {
    document.cookie = `cdid=${id}; max-age=${400 * 24 * 3600}; path=/; samesite=lax${location.protocol === "https:" ? "; secure" : ""}`;
  } catch { /* cookies blocked */ }
  return id;
}

// GPU-level fingerprint: canvas render quirks + WebGL renderer/vendor strings.
// Unlike generateFingerprint() (UA-based), this is driven by the GPU/driver, so it
// stays the same across different browsers or incognito mode on the same physical
// device — closing the "switch browser to dodge the same-device check" loophole.
function generateGpuFingerprint(): string {
  try {
    const canvas = document.createElement("canvas");
    canvas.width = 220;
    canvas.height = 30;

    let canvasStr = "";
    const ctx = canvas.getContext("2d");
    if (ctx) {
      ctx.textBaseline = "top";
      ctx.font = "14px Arial";
      ctx.fillStyle = "#f60";
      ctx.fillRect(0, 0, 100, 20);
      ctx.fillStyle = "#069";
      ctx.fillText("device-check αβγ", 2, 2);
      ctx.strokeStyle = "rgba(102, 204, 0, 0.7)";
      ctx.strokeRect(10, 10, 150, 10);
      canvasStr = canvas.toDataURL();
    }

    let glStr = "";
    const gl = (canvas.getContext("webgl") ?? canvas.getContext("experimental-webgl")) as WebGLRenderingContext | null;
    if (gl) {
      const dbg = gl.getExtension("WEBGL_debug_renderer_info");
      if (dbg) {
        glStr = [
          gl.getParameter(dbg.UNMASKED_VENDOR_WEBGL),
          gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL),
        ].join("|");
      }
    }

    if (!canvasStr && !glStr) return "";
    return djb2(canvasStr + "|" + glStr);
  } catch {
    return "";
  }
}

// ── API ──────────────────────────────────────────────────────────────────────
interface Result {
  status?: string;
  original_status?: string;
  student?: { firstname: string; lastname: string };
  checked_at?: string;
  distance_m?: number;
  gps_pass?: boolean;
  duplicate?: boolean;
  flagged?: boolean;
  gps_mode?: GpsMode;
  course_id?: string;
  section?: string;
  error?: string;
  open_courses?: CourseLabel[];
}

interface CourseLabel { course_id: string; section: string }

// Student page language. Thai by default; `&lang=en` on the link (for an
// international-program section) or the header switch picks English, and the
// switch is remembered on the device.
type Lang = "th" | "en";
const LANG_KEY = "checkin_lang";
type Tr = (th: string, en: string) => string;

// Sections are stored registrar-style ("001 / 000") — students know "001".
const shortSec = (sec: string) => sec.split("/")[0].trim();
const courseText = (c: CourseLabel) => `${c.course_id} · Sec ${shortSec(c.section)}`;

// Public session info returned by the check-in pre-check (see publicSessionInfo
// in the check-in route) — never includes the OTP.
interface PublicSessionInfo {
  course_id: string;
  section: string;
  period: string;
  otp_enabled?: boolean;
  gps_mode?: GpsMode;
}

// No-OTP course link: remember who checked in on this device, so next class the
// student only has to open the link and tap Check In. Per-device convenience only.
const IDENTITY_KEY = "checkin_identity";
interface SavedIdentity { student_id: string; firstname: string; lastname: string }

function loadIdentity(): SavedIdentity | null {
  try {
    const raw = localStorage.getItem(IDENTITY_KEY);
    if (!raw) return null;
    const v = JSON.parse(raw) as Partial<SavedIdentity>;
    if (typeof v.student_id !== "string" || typeof v.firstname !== "string" || typeof v.lastname !== "string") return null;
    return v as SavedIdentity;
  } catch {
    return null;
  }
}

function saveIdentity(v: SavedIdentity): void {
  try { localStorage.setItem(IDENTITY_KEY, JSON.stringify(v)); } catch { /* storage unavailable */ }
}

const RETRY_DELAYS = [1000, 2000, 4000];
async function fetchCheckin(body: object, retries = 3): Promise<Response> {
  try {
    return await fetch("/api/sheets/checkin", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  } catch (e) {
    if (retries > 0) {
      await new Promise((r) => setTimeout(r, RETRY_DELAYS[RETRY_DELAYS.length - retries]));
      return fetchCheckin(body, retries - 1);
    }
    throw e;
  }
}

// In-app browsers (LINE especially, since check-in links are routinely shared
// in LINE chats/groups) frequently have broken or restricted Geolocation
// support in their embedded WebView — the permission prompt may never appear,
// or "Allow" silently does nothing. All of them expose their own "open in
// browser" option in their UI, which reliably works where a JS redirect
// wouldn't (most in-app browsers block/ignore those). Detecting this up front
// and pointing the student at that built-in escape hatch heads off the
// problem before they ever hit the GPS step.
function detectInAppBrowser(): string | null {
  const ua = navigator.userAgent;
  if (/\bLine\//i.test(ua)) return "LINE";
  if (/FBAN|FBAV|FB_IAB/i.test(ua)) return "Facebook";
  if (/Instagram/i.test(ua)) return "Instagram";
  if (/BytedanceWebview|TikTok/i.test(ua)) return "TikTok";
  // Generic Android in-app WebView marker (e.g. other apps' embedded browsers
  // not named above) — still steer these into the same "open in browser" flow
  // rather than falling through to a bare denied/unavailable message.
  if (/; ?wv\)/i.test(ua)) return "in-app";
  return null;
}

// ── Types ────────────────────────────────────────────────────────────────────
interface SessionInfo { courseId: string; period: string; section: string; }
// "denied" = user/browser explicitly refused permission (retry won't re-prompt,
// needs a manual settings change). "unavailable" = permission is fine but no
// fix could be obtained (weak signal, timeout) — retrying can genuinely help.
// "unsupported" = this browser/WebView has no Geolocation API at all.
type GpsStatus = "loading" | "ready" | "denied" | "unavailable" | "unsupported";
type PreviewState =
  | { status: "idle" }
  | { status: "loading" }
  | { status: "found"; name: string; course?: CourseLabel }
  | { status: "notfound"; open?: CourseLabel[] }
  | { status: "device_used" };

// ── CSS keyframes & pseudo-class overrides ───────────────────────────────────
const CSS = `
  @keyframes gpsPulse { 0%,100%{opacity:1} 50%{opacity:0.3} }
  @keyframes fadeInUp { from{opacity:0;transform:translateY(8px)} to{opacity:1;transform:translateY(0)} }
  @keyframes spin { to{transform:rotate(360deg)} }
  ._ci-btn:active:not(:disabled) { transform: scale(0.98) !important; }
  ._ci-input:focus { border-color: #185FA5 !important; box-shadow: 0 0 0 3px rgba(24,95,165,0.12) !important; }
  * { -webkit-tap-highlight-color: transparent; box-sizing: border-box; }
`;

// ── Static style objects ─────────────────────────────────────────────────────
const PAGE: React.CSSProperties = {
  minHeight: "100vh",
  backgroundColor: "#f9fafb",
  display: "flex",
  flexDirection: "column",
  alignItems: "center",
  padding: "28px 16px 32px",
  fontFamily: "-apple-system, BlinkMacSystemFont, 'Segoe UI', Helvetica, Arial, sans-serif",
  WebkitTapHighlightColor: "transparent",
};
const INNER: React.CSSProperties = {
  width: "100%",
  maxWidth: 420,
  display: "flex",
  flexDirection: "column",
  gap: 10,
};
const CARD: React.CSSProperties = {
  backgroundColor: "white",
  border: "0.5px solid rgba(0,0,0,0.12)",
  borderRadius: 16,
  padding: 24,
};
const LABEL: React.CSSProperties = {
  display: "block",
  fontSize: 11,
  fontWeight: 700,
  color: "#374151",
  marginBottom: 6,
  letterSpacing: "0.06em",
  textTransform: "uppercase",
};
const INPUT_BASE: React.CSSProperties = {
  width: "100%",
  border: "1.5px solid #d1d5db",
  borderRadius: 10,
  padding: "14px 16px",
  fontSize: 18,
  fontFamily: "ui-monospace, 'Cascadia Code', 'Courier New', monospace",
  letterSpacing: 3,
  textAlign: "center",
  outline: "none",
  backgroundColor: "white",
  color: "#111827",
  transition: "border-color 0.15s, box-shadow 0.15s",
  display: "block",
};
// Names aren't codes — proportional font, no letter spacing, room for Thai vowels/tones.
const NAME_INPUT: React.CSSProperties = {
  ...INPUT_BASE,
  fontFamily: "inherit",
  letterSpacing: 0,
  fontSize: 17,
};
const INPUT_SUB: React.CSSProperties = {
  fontSize: 11,
  color: "#9ca3af",
  textAlign: "center",
  marginTop: 4,
};
const BTN: React.CSSProperties = {
  width: "100%",
  height: 52,
  borderRadius: 12,
  backgroundColor: "#185FA5",
  color: "white",
  fontSize: 16,
  fontWeight: 600,
  border: "none",
  cursor: "pointer",
  display: "flex",
  alignItems: "center",
  justifyContent: "center",
  gap: 8,
  marginTop: 20,
  transition: "background-color 0.15s, transform 0.1s",
};
const BTN_DISABLED: React.CSSProperties = {
  backgroundColor: "#d1d5db",
  cursor: "not-allowed",
};

function resultCard(variant: "green" | "amber" | "blue" | "red"): React.CSSProperties {
  const v = {
    green: ["#EAF3DE", "#97C459"],
    amber: ["#FAEEDA", "#EF9F27"],
    blue:  ["#E6F1FB", "#7AB8F5"],
    red:   ["#FCEBEB", "#F09595"],
  }[variant];
  return { ...CARD, backgroundColor: v[0], border: `1px solid ${v[1]}`, animation: "fadeInUp 0.3s ease" };
}

function rTitle(color: string): React.CSSProperties {
  return { fontSize: 22, fontWeight: 700, color, margin: "12px 0 0", textAlign: "center" };
}
const R_NAME: React.CSSProperties = { fontSize: 16, color: "#374151", margin: "6px 0 0", textAlign: "center" };
const R_TIME: React.CSSProperties = { fontSize: 14, fontFamily: "ui-monospace, monospace", color: "#6b7280", margin: "6px 0 0", textAlign: "center" };
const R_DIST: React.CSSProperties = { fontSize: 12, color: "#9ca3af", margin: "4px 0 0", textAlign: "center" };
const R_SUB:  React.CSSProperties = { fontSize: 13, color: "#6b7280", margin: "8px 0 0", textAlign: "center", lineHeight: 1.6 };

// ── Component ─────────────────────────────────────────────────────────────────
export default function CheckClient() {
  const sp = useSearchParams();
  const sessionId = sp.get("s") ?? "";
  const otp       = sp.get("o") ?? "";
  const sid       = sp.get("sid") ?? "";
  // Stable course link (/check?c=…&sec=…[&c=…&sec=…]&sid=…) — resolves to the open
  // session among those courses; several pairs = a combined link for classes
  // taught together. See combinedCheckinPath().
  const sectionParams = sp.getAll("sec");
  const coursePairs = sp.getAll("c")
    .map((c, i) => ({ course_id: c, section: sectionParams[i] ?? "" }))
    .filter((p) => p.course_id);
  const pairsKey     = JSON.stringify(coursePairs);
  const isCombined   = coursePairs.length > 1;
  const isCourseLink = !sessionId && coursePairs.length > 0 && !!sid;
  // A course link (c=…) that lost its sid — e.g. cut off when copied or forwarded —
  // is clearly *not* a manual check-in: say so instead of showing an OTP field.
  // Links without any c= keep the deliberate Manual Check-In behaviour.
  const linkIncomplete = isIncompleteCourseLink({ sessionId, otp, courseCount: coursePairs.length, sid });
  const isManual  = !sessionId && !otp && !isCourseLink && !linkIncomplete;
  const langParam = sp.get("lang");

  const [lang, setLang]               = useState<Lang>(langParam === "en" ? "en" : "th");
  const tr: Tr = (th, en) => (lang === "en" ? en : th);
  const switchLang = () => {
    const next: Lang = lang === "en" ? "th" : "en";
    setLang(next);
    try { localStorage.setItem(LANG_KEY, next); } catch { /* storage unavailable */ }
  };
  const [state, setState]             = useState<CheckInState>("loading");
  // Classes open right now on a combined link, when the student's isn't one of them.
  const [openCourses, setOpenCourses] = useState<CourseLabel[] | null>(null);
  const [studentId, setStudentId]     = useState("");
  const [manualOtp, setManualOtp]     = useState("");
  const [firstname, setFirstname]     = useState("");
  const [lastname, setLastname]       = useState("");
  // Session rules, learned from the pre-check. Manual mode can't know them until
  // submit, so it keeps the original assumptions (OTP on, GPS enforced).
  const [otpEnabled, setOtpEnabled]   = useState(true);
  // False until the pre-check has answered — before that (and when it answers "closed")
  // we don't know whether the class uses an OTP, so messages must not mention one.
  const [rulesKnown, setRulesKnown]   = useState(false);
  const [gpsMode, setGpsMode]         = useState<GpsMode>("enforce");
  const [gpsStatus, setGpsStatus]     = useState<GpsStatus>("loading");
  const [gpsCoords, setGpsCoords]     = useState<{ lat: number; lng: number } | null>(null);
  const [gpsAccuracy, setGpsAccuracy] = useState<number | null>(null);
  const [showHelp, setShowHelp]       = useState(false);
  const [result, setResult]           = useState<Result | null>(null);
  const [session, setSession]         = useState<SessionInfo | null>(null);
  const [inAppBrowser, setInAppBrowser] = useState<string | null>(null);
  // Keyed by the input it was fetched for — stale results are ignored by
  // derivation instead of being cleared with a synchronous setState in an effect.
  const [previewResult, setPreviewResult] = useState<{ key: string; state: PreviewState } | null>(null);
  const inputRef     = useRef<HTMLInputElement>(null);
  const fingerprintRef = useRef("");
  const gpuFingerprintRef = useRef("");
  const deviceIdRef = useRef("");
  // Has the page learned its session (pre-check passed / manual mode)? A "busy, try
  // again" on the pre-check itself needs a reload, not a return to an unloaded form.
  const sessionLoadedRef = useRef(false);
  const gpsSamplesRef = useRef<{ lat: number; lng: number; accuracy: number }[]>([]);
  const clock = useClock(lang === "en" ? "en-GB" : "th-TH");

  const requestGps = useCallback(() => {
    if (!("geolocation" in navigator)) {
      setGpsStatus("unsupported");
      return;
    }
    setGpsStatus("loading");
    gpsSamplesRef.current = [];
    let settled = false;
    // Watch (not single-shot) so we can measure jitter between fixes — a real
    // GPS receiver drifts a little even standing still, a useful (soft) signal
    // against a fixed/mocked coordinate. Keeps reporting the most accurate fix
    // seen so far as soon as one arrives.
    const watchId = navigator.geolocation.watchPosition(
      (pos) => {
        settled = true;
        gpsSamplesRef.current.push({
          lat: pos.coords.latitude,
          lng: pos.coords.longitude,
          accuracy: pos.coords.accuracy,
        });
        const best = gpsSamplesRef.current.reduce((a, b) => (b.accuracy < a.accuracy ? b : a));
        setGpsCoords({ lat: best.lat, lng: best.lng });
        setGpsAccuracy(best.accuracy);
        setGpsStatus("ready");
      },
      (err) => {
        settled = true;
        // code 1 = PERMISSION_DENIED (needs a settings change); codes 2/3 =
        // POSITION_UNAVAILABLE/TIMEOUT (permission is fine, signal isn't —
        // showing "enable permission" instructions here would be actively
        // wrong and is exactly the kind of thing that reads as "I granted it
        // and it still doesn't work").
        setGpsStatus((s) => (s === "ready" ? s : err.code === 1 ? "denied" : "unavailable"));
      },
      { enableHighAccuracy: true, timeout: 12000 }
    );
    // Indoor/classroom GPS fixes routinely take 5-15s to lock (weak signal
    // through walls/roof) — the previous 3s cutoff killed the watch before a
    // real fix (or even the browser's own timeout error) had a chance to land,
    // leaving the UI stuck on "Getting Location..." forever with no error and
    // no way to retry. This is a safety net for WebViews that silently never
    // call either callback; the 1s margin over the request's own `timeout`
    // lets a normal timeout error fire and be handled above first.
    setTimeout(() => {
      navigator.geolocation.clearWatch(watchId);
      if (!settled) setGpsStatus((s) => (s === "loading" ? "unavailable" : s));
    }, 13000);
  }, []);

  useEffect(() => {
    fingerprintRef.current = getOrCreateFingerprint();
    gpuFingerprintRef.current = generateGpuFingerprint();
    deviceIdRef.current = getOrCreateDeviceId();
    setInAppBrowser(detectInAppBrowser());
    // A language in the link wins; otherwise this device's last choice.
    if (langParam !== "en" && langParam !== "th") {
      try {
        const saved = localStorage.getItem(LANG_KEY);
        if (saved === "en" || saved === "th") setLang(saved);
      } catch { /* storage unavailable */ }
    }

    if (linkIncomplete) return; // nothing to look up — the card below explains

    // Manual mode doesn't know the session's GPS rule yet — ask up front as before.
    if (isManual) { sessionLoadedRef.current = true; requestGps(); setState("ready"); return; }

    // QR / course link: learn the session's rules first, so an online (GPS off)
    // class never triggers a location prompt at all.
    const applySession = (info: PublicSessionInfo) => {
      sessionLoadedRef.current = true;
      setSession({ courseId: info.course_id, period: info.period, section: info.section });
      const mode: GpsMode = info.gps_mode ?? "enforce";
      setOtpEnabled(info.otp_enabled !== false);
      setRulesKnown(true);
      setGpsMode(mode);
      if (mode !== "off") requestGps();
      if (isCourseLink && info.otp_enabled === false) {
        const saved = loadIdentity();
        if (saved) {
          setStudentId(saved.student_id);
          setFirstname(saved.firstname);
          setLastname(saved.lastname);
        }
      }
    };

    let precheck: object;
    if (isCourseLink) {
      precheck = { courses: coursePairs, spreadsheet_id: sid };
    } else if (sessionId && otp) {
      precheck = { session_id: sessionId, otp, spreadsheet_id: sid };
    } else {
      setState("session_invalid");
      return;
    }

    fetchCheckin(precheck)
      .then((r) => r.json())
      .then((d) => {
        if (d.error === "not_open") { setState("not_open"); return; }
        if (d.error === "session_expired") { setState("session_expired"); return; }
        if (d.error === "rate_limited") { setState("rate_limited"); return; } // Google quota — retry shortly
        if (d.valid && d.session) {
          applySession(d.session as PublicSessionInfo);
          setState("ready");
        } else {
          setState("session_invalid");
        }
      })
      .catch(() => setState("session_invalid"));
  }, []); // eslint-disable-line react-hooks/exhaustive-deps -- intentionally runs once on mount; all inputs are URL params that don't change

  useEffect(() => {
    if (state === "ready") setTimeout(() => inputRef.current?.focus(), 100);
  }, [state]);

  // Which inputs this check-in needs. The OTP is typed in manual mode and on a
  // course link whose session uses one (QR links carry it in the URL); a no-OTP
  // course link instead asks for the student's name, matched against the roster.
  const showOtpField   = isManual || (isCourseLink && rulesKnown && otpEnabled);
  const showNameFields = isCourseLink && rulesKnown && !otpEnabled;

  // Name preview — once the ID (and OTP when typed) is complete, resolve the
  // student's name so they can confirm it's really them before submitting.
  // One mistyped digit that matches a classmate would otherwise check them in.
  // Not used without OTP: the server refuses it there (the typed name is the check).
  const previewKey = `${studentId}|${showOtpField ? manualOtp : ""}`;
  const previewActive = otpEnabled && /^\d{9}$/.test(studentId)
    && (!showOtpField || /^\d{6}$/.test(manualOtp)) && state === "ready";
  const preview: PreviewState =
    previewActive && previewResult?.key === previewKey ? previewResult.state : { status: "idle" };

  useEffect(() => {
    if (!previewActive) return;
    const key = previewKey;
    let cancelled = false;
    const t = setTimeout(async () => {
      setPreviewResult({ key, state: { status: "loading" } });
      try {
        const body = isManual
          ? { otp: manualOtp, student_id: studentId, preview: true, device_id: deviceIdRef.current }
          : isCourseLink
          ? { courses: coursePairs, spreadsheet_id: sid, otp: manualOtp, student_id: studentId, preview: true, device_id: deviceIdRef.current }
          : { session_id: sessionId, otp, spreadsheet_id: sid, student_id: studentId, preview: true, device_id: deviceIdRef.current };
        const res = await fetch("/api/sheets/checkin", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        });
        const d = await res.json();
        if (cancelled) return;
        if (res.ok && d.student) {
          setPreviewResult({ key, state: {
            status: "found",
            name: `${d.student.firstname} ${d.student.lastname}`.trim(),
            course: d.course_id ? { course_id: d.course_id, section: d.section ?? "" } : undefined,
          } });
        } else if (res.status === 404 && d.error === "not_found") {
          setPreviewResult({ key, state: { status: "notfound", open: d.open_courses } });
        } else if (res.status === 409 && d.error === "device_used") {
          setPreviewResult({ key, state: { status: "device_used" } });
        } else {
          setPreviewResult({ key, state: { status: "idle" } }); // network/session issues surface at submit instead
        }
      } catch {
        if (!cancelled) setPreviewResult({ key, state: { status: "idle" } });
      }
    }, 350);
    return () => { cancelled = true; clearTimeout(t); };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- previewKey encodes studentId+manualOtp, pairsKey the course pairs
  }, [previewActive, previewKey, isManual, isCourseLink, pairsKey, state, sessionId, otp, sid]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!/^\d{9}$/.test(studentId)) return;
    if (showOtpField && !/^\d{6}$/.test(manualOtp)) return;
    // Last name is optional — some registrar records have a single name part.
    if (showNameFields && !firstname.trim() && !lastname.trim()) return;
    setState("submitting");
    try {
      const samples = gpsSamplesRef.current;
      const locationSignals = gpsMode === "off" ? {} : {
        lat: gpsCoords?.lat ?? null,
        lng: gpsCoords?.lng ?? null,
        accuracy: gpsAccuracy ?? undefined,
        location_jitter_m: samples.length >= 2 ? computeJitterM(samples) : undefined,
        location_samples: samples.length,
      };
      const device = { device_fingerprint: fingerprintRef.current, device_fingerprint_gpu: gpuFingerprintRef.current, device_id: deviceIdRef.current };
      const body = isManual
        ? { otp: manualOtp, student_id: studentId, ...device, ...locationSignals }
        : isCourseLink
        ? {
            courses: coursePairs, spreadsheet_id: sid, student_id: studentId,
            ...(otpEnabled ? { otp: manualOtp } : { firstname: firstname.trim(), lastname: lastname.trim() }),
            ...device, ...locationSignals,
          }
        : { session_id: sessionId, otp, student_id: studentId, spreadsheet_id: sid, ...device, ...locationSignals };

      const res  = await fetchCheckin(body);
      const data = await res.json() as Result;

      if (!res.ok) {
        if (data.error === "session_expired") { setState("session_expired"); return; }
        if (data.error === "not_open") { setState("not_open"); return; }
        if (data.error === "name_mismatch") { setState("name_mismatch"); return; }
        if (data.error === "device_used") { setState("device_used"); return; }
        if (data.error && ["session_invalid", "session_not_found", "invalid_otp"].includes(data.error)) { setState("session_invalid"); return; }
        if (data.error === "not_found") { setOpenCourses(data.open_courses ?? null); setState("not_found"); return; }
        if (data.error === "rate_limited") { setState("rate_limited"); return; }
        setState("error"); return;
      }

      // Remember this device's student for the next class (no-OTP course link only).
      if (showNameFields) {
        saveIdentity({ student_id: studentId, firstname: firstname.trim(), lastname: lastname.trim() });
      }

      setResult(data);
      if (data.duplicate) { setState(data.original_status === "gps_fail" ? "already_gps_fail" : "already_present"); return; }
      if (data.status === "gps_fail") { setState("gps_fail"); return; }
      setState(data.status === "late" ? "success_late" : "success_present");
      if (navigator.vibrate) navigator.vibrate([100, 50, 100]);
    } catch {
      setState("error");
    }
  };

  const reset = () => {
    // A course link whose pre-check never answered doesn't know the class's rules
    // yet — start over (re-run the pre-check) rather than show a form built on guesses.
    if (isCourseLink && !rulesKnown) { window.location.reload(); return; }
    setStudentId(""); setManualOtp(""); setResult(null); setState("ready");
  };
  // Back to the form with everything still filled in — for a typo in the name.
  const backToForm = () => { setResult(null); setState("ready"); };
  const fmt   = (iso: string) => lang === "en"
    ? new Date(iso).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" })
    : new Date(iso).toLocaleTimeString("th-TH", { hour: "2-digit", minute: "2-digit" }) + " น.";

  // The student's own class, once known. A combined link (or shared OTP) serves
  // several classes, and its pre-check can only list them all — showing the first
  // one there made another class's students think they had the wrong course.
  const myCourse: CourseLabel | null =
    result?.course_id ? { course_id: result.course_id, section: result.section ?? "" }
    : preview.status === "found" && preview.course ? preview.course
    : null;

  // Header course line
  const isTerminal  = state === "session_invalid" || state === "session_expired";
  const headerText  = isTerminal ? "Session Closed"
    : myCourse ? courseText(myCourse)
    : session ? (isCombined && !session.section
        ? `${tr("เปิดอยู่", "Open now")}: ${session.courseId}`
        : `${session.courseId} · ${tr("คาบ", "Period")} ${session.period}`)
    : isManual ? "Manual Check-In" : null;
  const footerCourse = myCourse ? courseText(myCourse)
    : session ? (session.section ? courseText({ course_id: session.courseId, section: session.section }) : session.courseId)
    : "";
  const headerColor = isTerminal ? "#A32D2D" : "#374151";

  const submitting  = state === "submitting";
  // Only an enforced GPS check is worth waiting for — in record mode a missing
  // location never changes the result, so the student shouldn't be held up by it.
  const canSubmit   = studentId.length === 9
    && (!showOtpField || manualOtp.length === 6)
    && (!showNameFields || !!firstname.trim() || !!lastname.trim())
    && (gpsMode !== "enforce" || gpsStatus !== "loading")
    && preview.status !== "notfound" && preview.status !== "loading" && preview.status !== "device_used";

  return (
    <>
      <style>{CSS}</style>
      <div style={PAGE}>
        <div style={INNER}>

          {/* ── Header ─────────────────────────────────────────────────── */}
          <div style={{ marginBottom: 4 }}>
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
              <span style={{ fontSize: 11, color: "#9ca3af", fontWeight: 600, textTransform: "uppercase", letterSpacing: "0.08em" }}>
                Attendance
              </span>
              <button
                type="button"
                onClick={switchLang}
                aria-label={lang === "en" ? "เปลี่ยนเป็นภาษาไทย" : "Switch to English"}
                style={{
                  fontSize: 12, fontWeight: 600, color: "#185FA5", background: "white",
                  border: "1px solid #c7dcf0", borderRadius: 999, padding: "4px 12px", cursor: "pointer",
                }}
              >
                {lang === "en" ? "ภาษาไทย" : "English"}
              </button>
            </div>
            {headerText && (
              <p style={{ fontSize: 15, fontWeight: 600, color: headerColor, margin: "3px 0 0", textAlign: "center" }}>
                {headerText}
              </p>
            )}
            {clock.combined && (
              <p style={{ fontSize: 12, color: "#888", margin: "4px 0 0", textAlign: "center" }}>
                {clock.combined}
              </p>
            )}
          </div>

          {/* ── In-app browser warning ───────────────────────────────────── */}
          {/* Only matters when GPS can fail the check-in — in record/off mode the
              in-app browser works fine and the warning would just add friction. */}
          {inAppBrowser && gpsMode === "enforce" && (
            <div style={{
              backgroundColor: "#FAEEDA", border: "1px solid #EF9F27", borderRadius: 12,
              padding: "12px 14px", fontSize: 12, color: "#78350F", lineHeight: 1.6,
            }}>
              <strong>
                {inAppBrowser === "in-app"
                  ? tr("⚠ เปิดผ่านแอปอยู่ — ระบบตำแหน่งอาจไม่ทำงาน", "⚠ Opened inside an app — location may not work")
                  : tr(`⚠ เปิดผ่านแอป ${inAppBrowser} อยู่ — ระบบตำแหน่งอาจไม่ทำงาน`, `⚠ Opened inside ${inAppBrowser} — location may not work`)}
              </strong>
              <br />
              {tr(
                "กดปุ่มเมนู (⋯ หรือจุดสามจุด) ที่มุมหน้าจอ แล้วเลือก \"เปิดด้วยเบราว์เซอร์\" หรือ \"Open in Browser\" เพื่อเปิดหน้านี้ใน Chrome/Safari แทน",
                "Tap the menu (⋯) in the corner of the screen and choose \"Open in Browser\" to open this page in Chrome/Safari instead."
              )}
            </div>
          )}

          {/* ── Loading (pre-check) ─────────────────────────────────────── */}
          {/* ── Course link without its sid (cut off) ───────────────────── */}
          {linkIncomplete && (
            <div style={resultCard("amber")}>
              <ResultIcon type="x" color="#854F0B" />
              <p style={rTitle("#854F0B")}>{tr("ลิงก์ไม่ครบ", "Incomplete link")}</p>
              <p style={{ ...R_SUB, color: "#92400E" }}>
                {tr("ลิงก์เช็คชื่อนี้ถูกตัดท้ายหรือคัดลอกไม่ครบ กรุณาขอลิงก์ใหม่จากอาจารย์ผู้สอน แล้วเปิดลิงก์ทั้งเส้น", "This check-in link was cut off or copied incompletely. Please ask your instructor for the link again and open the whole link.")}
              </p>
            </div>
          )}

          {!linkIncomplete && state === "loading" && (
            <div style={CARD}>
              <div style={{ textAlign: "center", padding: "40px 0" }}>
                <SpinEl size={32} />
                <p style={{ fontSize: 13, color: "#9ca3af", marginTop: 14 }}>{tr("กำลังตรวจสอบคาบเรียน...", "Checking the class...")}</p>
              </div>
            </div>
          )}

          {/* ── Terminal: session invalid / expired ─────────────────────── */}
          {isTerminal && (
            <div style={resultCard("red")}>
              <ResultIcon type="x" color="#A32D2D" />
              <p style={rTitle("#A32D2D")}>Session Closed</p>
              <p style={R_SUB}>
                {state === "session_expired"
                  ? isCourseLink && !(rulesKnown && otpEnabled)
                    ? tr("หมดเวลาเช็คชื่อของคาบนี้แล้ว", "Check-in for this class has closed.")
                    : tr("คาบเรียนนี้ปิดแล้ว หรือรหัส OTP หมดอายุ", "This class is closed, or the OTP has expired.")
                  : isManual ? tr("ไม่พบรหัส OTP นี้ หรือยังไม่มีคาบเรียนที่เปิดอยู่", "This OTP wasn't found, or no class is open right now.")
                  : isCourseLink ? (rulesKnown && otpEnabled
                    ? tr("รหัส OTP ไม่ถูกต้อง หรือลิงก์นี้ไม่ถูกต้อง", "Wrong OTP, or this link isn't valid.")
                    : tr("ลิงก์นี้ไม่ถูกต้อง หรือยังไม่มีคาบเรียนที่เปิดอยู่", "This link isn't valid, or no class is open right now."))
                  : tr("QR code อาจหมดอายุหรือไม่ถูกต้อง", "This QR code may have expired or isn't valid.")}
              </p>
              <p style={{ ...R_SUB, marginTop: 4 }}>{tr("กรุณาติดต่ออาจารย์ผู้สอน", "Please contact your instructor.")}</p>
              {(isManual || (isCourseLink && state === "session_invalid")) && <RetryBtn onClick={reset} />}
            </div>
          )}

          {/* ── Course link opened while nothing is open ─────────────────── */}
          {state === "not_open" && (
            <div style={resultCard("blue")}>
              <ResultIcon type="clock" color="#185FA5" />
              <p style={rTitle("#185FA5")}>{tr("ยังไม่เปิดเช็คชื่อ", "Check-in Not Open Yet")}</p>
              <p style={{ ...R_SUB, color: "#1e3a5f" }}>
                {tr("ตอนนี้ยังไม่มีคาบเรียนที่เปิดให้เช็คชื่อสำหรับวิชานี้", "No class is open for check-in on this link right now.")}
              </p>
              <p style={{ ...R_SUB, color: "#1e3a5f", marginTop: 4 }}>
                {tr("ลิงก์นี้ใช้ได้ทุกคาบ — เปิดลิงก์เดิมอีกครั้งเมื่อถึงเวลาเรียน", "This link works for every class — open it again when class starts.")}
              </p>
              <button onClick={() => window.location.reload()} className="_ci-btn" style={{ ...BTN, marginTop: 16 }}>
                {tr("ลองอีกครั้ง", "Try Again")}
              </button>
            </div>
          )}

          {/* ── This device already checked someone else into this class ── */}
          {state === "device_used" && (
            <div style={{ animation: "fadeInUp 0.3s ease" }}>
              <DeviceUsedNotice />
              <button onClick={backToForm} className="_ci-btn" style={{ ...BTN, backgroundColor: "white", color: "#374151", border: "1px solid #d1d5db", marginTop: 12 }}>
                {tr("แก้รหัสนักศึกษา", "Edit student ID")}
              </button>
            </div>
          )}

          {/* ── Name doesn't match the roster (no-OTP mode) ─────────────── */}
          {state === "name_mismatch" && (
            <div style={resultCard("red")}>
              <ResultIcon type="user" color="#A32D2D" />
              <p style={rTitle("#A32D2D")}>{tr("ชื่อไม่ตรงกับรายชื่อ", "Name Doesn't Match")}</p>
              <p style={{ ...R_SUB, color: "#7f1d1d" }}>
                {tr("ชื่อ-นามสกุลที่กรอกไม่ตรงกับรายชื่อของรหัส", "The name you typed doesn't match the class list for ID")}{" "}
                <span style={{ fontFamily: "monospace" }}>{studentId}</span>
              </p>
              <p style={{ ...R_SUB, color: "#7f1d1d", marginTop: 4 }}>
                {tr(
                  "ตรวจตัวสะกดให้ตรงกับรายชื่อที่อาจารย์ใช้ (ไม่ต้องใส่คำนำหน้าชื่อ) และตรวจว่ารหัสนักศึกษาถูกต้อง",
                  "Spell it exactly as on the class list (no title such as Mr./Ms.) and check your student ID."
                )}
              </p>
              <RetryBtn onClick={backToForm} />
            </div>
          )}

          {/* ── Form (ready + submitting) ────────────────────────────────── */}
          {(state === "ready" || submitting) && (
            <div style={CARD}>
              {/* Manual mode badge */}
              {isManual && (
                <div style={{
                  display: "inline-flex", alignItems: "center", gap: 6,
                  backgroundColor: "#FAEEDA", border: "1px solid #EF9F27",
                  borderRadius: 20, padding: "4px 12px",
                  fontSize: 11, color: "#854F0B", fontWeight: 500, marginBottom: 18,
                }}>
                  ● Manual Check-In · {tr("กรอกรหัส OTP จากหน้าจอหน้าห้อง", "type the OTP shown in class")}
                </div>
              )}

              {/* GPS status — hidden entirely for an online (GPS off) session, and a
                  low-key, non-blocking note when location is only being recorded. */}
              {gpsMode === "record" ? (
                <SoftGpsNote status={gpsStatus} tr={tr} />
              ) : gpsMode === "enforce" ? (
                <GpsRow
                  status={gpsStatus}
                  accuracy={gpsAccuracy}
                  showHelp={showHelp}
                  onToggleHelp={() => setShowHelp((v) => !v)}
                  onRetry={requestGps}
                  tr={tr}
                />
              ) : null}

              <form onSubmit={handleSubmit}>
                {/* Student ID */}
                <div style={{ marginBottom: 16 }}>
                  <label style={LABEL}>Student ID</label>
                  <input
                    ref={inputRef}
                    type="tel"
                    inputMode="numeric"
                    maxLength={9}
                    value={studentId}
                    onChange={(e) => setStudentId(e.target.value.replace(/\D/g, "").slice(0, 9))}
                    placeholder={tr("กรอกรหัสนักศึกษา 9 หลัก", "9-digit student ID")}
                    className="_ci-input"
                    style={INPUT_BASE}
                    autoComplete="off"
                    disabled={submitting}
                  />
                  <p style={INPUT_SUB}>{studentId.length} / 9</p>

                  {/* Name confirmation — verify identity before submitting */}
                  {preview.status === "loading" && (
                    <p style={{ ...INPUT_SUB, marginTop: 8 }}>{tr("กำลังตรวจสอบรหัส...", "Checking ID...")}</p>
                  )}
                  {preview.status === "found" && (
                    <div style={{ marginTop: 10, padding: "10px 12px", borderRadius: 10, backgroundColor: "#EAF3DE", border: "1px solid #97C459", textAlign: "center", animation: "fadeInUp 0.2s ease" }}>
                      <p style={{ margin: 0, fontSize: 16, fontWeight: 600, color: "#3B6D11" }}>✓ {preview.name}</p>
                      {isCombined && preview.course && (
                        <p style={{ margin: "2px 0 0", fontSize: 12, fontWeight: 600, color: "#3B6D11" }}>{courseText(preview.course)}</p>
                      )}
                      <p style={{ margin: "3px 0 0", fontSize: 11, color: "#3B6D11" }}>
                        {tr("ตรวจสอบว่าเป็นชื่อของคุณ แล้วกดเช็คชื่อ", "Make sure this is you, then tap Check In")}
                      </p>
                    </div>
                  )}
                  {preview.status === "device_used" && <DeviceUsedNotice />}
                  {preview.status === "notfound" && (
                    <div style={{ marginTop: 10, padding: "10px 12px", borderRadius: 10, backgroundColor: "#FCEBEB", border: "1px solid #F09595", textAlign: "center", animation: "fadeInUp 0.2s ease" }}>
                      <p style={{ margin: 0, fontSize: 13, fontWeight: 600, color: "#A32D2D" }}>
                        {preview.open?.length
                          ? tr("ไม่พบรหัสนี้ในวิชาที่เปิดอยู่ตอนนี้", "This ID isn't in the class open right now")
                          : tr("ไม่พบรหัสนี้ในรายวิชา", "This ID isn't on the class list")}
                      </p>
                      {preview.open?.length ? (
                        <p style={{ margin: "3px 0 0", fontSize: 11, color: "#A32D2D" }}>
                          {tr("เปิดอยู่", "Open now")}: {preview.open.map(courseText).join(", ")}
                        </p>
                      ) : null}
                      <p style={{ margin: "3px 0 0", fontSize: 11, color: "#A32D2D" }}>
                        {preview.open?.length
                          ? tr("ตรวจรหัสอีกครั้ง หรือถ้าวิชาของคุณยังไม่ถึงเวลา ให้เปิดลิงก์อีกครั้งตอนเริ่มคาบ", "Check your ID — or if your class hasn't started yet, open the link again when it does.")
                          : tr("ตรวจสอบรหัสนักศึกษาอีกครั้ง", "Please check your student ID.")}
                      </p>
                    </div>
                  )}
                </div>

                {/* First + last name — no-OTP course link only; matched against the roster */}
                {showNameFields && (
                  <div style={{ marginBottom: 16 }}>
                    <label style={LABEL}>First Name</label>
                    <input
                      type="text"
                      value={firstname}
                      onChange={(e) => setFirstname(e.target.value)}
                      placeholder={tr("ชื่อ", "First name")}
                      className="_ci-input"
                      style={NAME_INPUT}
                      autoComplete="given-name"
                      disabled={submitting}
                    />
                    <label style={{ ...LABEL, marginTop: 12 }}>Last Name</label>
                    <input
                      type="text"
                      value={lastname}
                      onChange={(e) => setLastname(e.target.value)}
                      placeholder={tr("นามสกุล (ถ้ามี)", "Last name (if any)")}
                      className="_ci-input"
                      style={NAME_INPUT}
                      autoComplete="family-name"
                      disabled={submitting}
                    />
                    <p style={{ ...INPUT_SUB, marginTop: 6 }}>
                      {tr(
                        "กรอกให้ตรงกับรายชื่อในระบบ ไม่ต้องใส่คำนำหน้าชื่อ — เครื่องนี้จะจำไว้ให้ครั้งถัดไป",
                        "Type it exactly as on the class list, without a title — this device will remember it next time."
                      )}
                    </p>
                  </div>
                )}

                {/* OTP — typed in manual mode and on a course link whose session uses one */}
                {showOtpField && (
                  <div style={{ marginBottom: 16 }}>
                    <label style={LABEL}>OTP</label>
                    <input
                      type="tel"
                      inputMode="numeric"
                      maxLength={6}
                      value={manualOtp}
                      onChange={(e) => setManualOtp(e.target.value.replace(/\D/g, "").slice(0, 6))}
                      placeholder={isCourseLink
                        ? tr("รหัส 6 หลักจากอาจารย์", "6-digit code from instructor")
                        : tr("รหัส 6 หลักจากหน้าจอ", "6-digit code on screen")}
                      className="_ci-input"
                      style={{ ...INPUT_BASE, fontSize: 22, letterSpacing: 8, padding: "16px" }}
                      autoComplete="off"
                      disabled={submitting}
                    />
                    <p style={INPUT_SUB}>{manualOtp.length} / 6</p>
                  </div>
                )}

                <button
                  type="submit"
                  disabled={!canSubmit || submitting}
                  className="_ci-btn"
                  style={{ ...BTN, ...(!canSubmit || submitting ? BTN_DISABLED : {}) }}
                >
                  {submitting ? <><SpinEl size={18} white /> Checking...</> : "Check In"}
                </button>
              </form>
            </div>
          )}

          {/* ── Success: Checked In ──────────────────────────────────────── */}
          {state === "success_present" && (
            <div style={resultCard("green")}>
              <ResultIcon type="check" color="#3B6D11" />
              <p style={rTitle("#3B6D11")}>Checked In ✓</p>
              {result?.student && <p style={R_NAME}>{result.student.firstname} {result.student.lastname}</p>}
              {isCombined && myCourse && <p style={R_DIST}>{courseText(myCourse)}</p>}
              {result?.checked_at && <p style={R_TIME}>{fmt(result.checked_at)}</p>}
              {/* Record-only GPS never affects the result — don't surface it to the student. */}
              {result?.gps_mode !== "record" && result?.distance_m !== undefined && (
                <p style={R_DIST}>📍 {tr(`ห่างจากห้องเรียน ${result.distance_m} เมตร`, `${result.distance_m} m from the classroom`)}</p>
              )}
              {result?.flagged && result.gps_mode !== "record" && (
                <p style={{ ...R_SUB, fontSize: 12, color: "#854F0B", marginTop: 10 }}>
                  {tr(
                    "ระบบตรวจพบสัญญาณ GPS ที่ผิดปกติระหว่างเช็คชื่อ — กรุณาแจ้งอาจารย์ผู้สอนว่าระบบ GPS มีปัญหา",
                    "An unusual GPS signal was detected — please tell your instructor there was a GPS problem."
                  )}
                </p>
              )}
            </div>
          )}

          {/* ── Success: Late ────────────────────────────────────────────── */}
          {state === "success_late" && (
            <div style={resultCard("amber")}>
              <ResultIcon type="clock" color="#854F0B" />
              <p style={rTitle("#854F0B")}>Checked In — Late</p>
              {result?.student && <p style={R_NAME}>{result.student.firstname} {result.student.lastname}</p>}
              {isCombined && myCourse && <p style={R_DIST}>{courseText(myCourse)}</p>}
              {result?.checked_at && <p style={R_TIME}>{fmt(result.checked_at)}</p>}
              <p style={{ ...R_SUB, fontSize: 11, color: "#92400E", marginTop: 10 }}>
                {tr("เช็คชื่อหลังเวลาที่กำหนด — ระบบบันทึกสถานะเป็น \"สาย\"", "Checked in after the late cutoff — recorded as \"Late\".")}
              </p>
              {result?.flagged && result.gps_mode !== "record" && (
                <p style={{ ...R_SUB, fontSize: 12, color: "#854F0B", marginTop: 6 }}>
                  {tr(
                    "ระบบตรวจพบสัญญาณ GPS ที่ผิดปกติระหว่างเช็คชื่อ — กรุณาแจ้งอาจารย์ผู้สอนว่าระบบ GPS มีปัญหา",
                    "An unusual GPS signal was detected — please tell your instructor there was a GPS problem."
                  )}
                </p>
              )}
            </div>
          )}

          {/* ── GPS Fail ─────────────────────────────────────────────────── */}
          {state === "gps_fail" && (
            <div style={resultCard("amber")}>
              <ResultIcon type="location" color="#854F0B" />
              <p style={rTitle("#854F0B")}>GPS Not Verified</p>
              {result?.student && <p style={R_NAME}>{result.student.firstname} {result.student.lastname}</p>}
              <p style={{ ...R_SUB, color: "#92400E" }}>
                {tr("ระบบบันทึกการเช็คชื่อไว้แล้ว แต่ตำแหน่ง GPS ของคุณอยู่นอกรัศมีห้องเรียน", "Your check-in was recorded, but your GPS location is outside the classroom radius.")}
              </p>
              <p style={{ ...R_SUB, color: "#92400E" }}>
                {tr("กรุณาแจ้งอาจารย์ผู้สอนเพื่อยืนยันการเข้าเรียน", "Please ask your instructor to confirm your attendance.")}
              </p>
              {result?.distance_m !== undefined && (
                <p style={{ ...R_DIST, color: "#854F0B", fontWeight: 600, marginTop: 8 }}>
                  {tr(
                    `คุณอยู่ห่างจากห้องเรียน ${result.distance_m} เมตร — ลองเดินเข้าใกล้ห้องเรียนแล้วให้อาจารย์ตรวจสอบอีกครั้ง`,
                    `You are ${result.distance_m} m from the classroom — move closer and ask your instructor to check again.`
                  )}
                </p>
              )}
            </div>
          )}

          {/* ── Rate Limited ─────────────────────────────────────────────── */}
          {state === "rate_limited" && (
            <div style={resultCard("amber")}>
              <ResultIcon type="clock" color="#854F0B" />
              <p style={rTitle("#854F0B")}>{tr("กรุณารอสักครู่", "Please Wait a Moment")}</p>
              <p style={{ ...R_SUB, color: "#92400E" }}>
                {tr("ยังไม่ได้บันทึกการเช็คชื่อ — ระบบกำลังมีคนเช็คชื่อพร้อมกันจำนวนมาก รอประมาณ 20 วินาทีแล้วกดลองอีกครั้ง", "Not checked in yet — many people are checking in at once. Wait about 20 seconds and try again.")}
              </p>
              {/* Keep what was typed; before the session loaded, reload the page instead. */}
              <button onClick={() => (sessionLoadedRef.current ? backToForm() : window.location.reload())} className="_ci-btn" style={{ ...BTN, marginTop: 12 }}>
                {tr("ลองอีกครั้ง", "Try Again")}
              </button>
            </div>
          )}

          {/* ── Already Checked In ──────────────────────────────────────── */}
          {state === "already_present" && (
            <div style={resultCard("blue")}>
              <ResultIcon type="info" color="#185FA5" />
              <p style={rTitle("#185FA5")}>Already Checked In</p>
              {result?.student && <p style={R_NAME}>{result.student.firstname} {result.student.lastname}</p>}
              {result?.checked_at && (
                <p style={{ ...R_SUB, color: "#1e3a5f" }}>
                  {tr(`คุณเช็คชื่อคาบนี้ไปแล้วเมื่อ ${fmt(result.checked_at)}`, `You already checked in for this class at ${fmt(result.checked_at)}.`)}
                </p>
              )}
            </div>
          )}

          {/* ── Already Checked In — GPS Fail ───────────────────────────── */}
          {state === "already_gps_fail" && (
            <div style={resultCard("amber")}>
              <ResultIcon type="info" color="#854F0B" />
              <p style={rTitle("#854F0B")}>{tr("Already Checked In — รอตรวจสอบ", "Already Checked In — Pending Review")}</p>
              {result?.student && <p style={R_NAME}>{result.student.firstname} {result.student.lastname}</p>}
              <p style={{ ...R_SUB, color: "#92400E" }}>
                {tr("บันทึกไว้แล้ว — รออาจารย์ตรวจสอบกรณีตำแหน่ง GPS ไม่ผ่าน", "Recorded — waiting for your instructor to review the failed GPS check.")}
              </p>
            </div>
          )}

          {/* ── Not Found ────────────────────────────────────────────────── */}
          {state === "not_found" && (
            <div style={resultCard("red")}>
              <ResultIcon type="user" color="#A32D2D" />
              <p style={rTitle("#A32D2D")}>Student Not Found</p>
              <p style={{ ...R_SUB, color: "#7f1d1d" }}>
                {tr("รหัส", "ID")} <span style={{ fontFamily: "monospace" }}>{studentId}</span>{" "}
                {isCombined
                  ? tr("ไม่อยู่ในรายชื่อของวิชาที่กำลังเปิดเช็คชื่ออยู่ตอนนี้", "isn't on the list of any class open for check-in right now")
                  : tr("ไม่อยู่ในรายชื่อวิชานี้", "isn't on this class list")}
              </p>
              {isCombined && openCourses?.length ? (
                <p style={{ ...R_SUB, color: "#7f1d1d", marginTop: 4, fontWeight: 600 }}>
                  {tr("เปิดอยู่", "Open now")}: {openCourses.map(courseText).join(", ")}
                </p>
              ) : null}
              <p style={{ ...R_SUB, color: "#7f1d1d", marginTop: 4 }}>
                {isCombined
                  ? tr("ตรวจรหัสอีกครั้ง — ถ้าวิชาของคุณยังไม่ถึงเวลา ให้เปิดลิงก์อีกครั้งตอนเริ่มคาบ หรือติดต่ออาจารย์ผู้สอน",
                       "Check your ID — if your class hasn't started yet, open the link again when it does, or contact your instructor.")
                  : tr("ตรวจสอบรหัสอีกครั้ง หรือติดต่ออาจารย์ผู้สอน", "Check your ID again, or contact your instructor.")}
              </p>
              <RetryBtn onClick={reset} />
            </div>
          )}

          {/* ── Generic Error ────────────────────────────────────────────── */}
          {state === "error" && (
            <div style={resultCard("red")}>
              <ResultIcon type="x" color="#A32D2D" />
              <p style={rTitle("#A32D2D")}>Error</p>
              <p style={{ ...R_SUB, color: "#7f1d1d" }}>{tr("กรุณาลองใหม่อีกครั้ง", "Please try again.")}</p>
              <RetryBtn onClick={reset} />
            </div>
          )}

          {/* ── Footer ─────────────────────────────────────────────────── */}
          {(session || isManual) && (
            <p style={{ textAlign: "center", fontSize: 10, color: "#9ca3af", letterSpacing: "0.04em", margin: 0 }}>
              Attendance System{footerCourse ? ` · ${footerCourse}` : ""}
            </p>
          )}

        </div>
      </div>
    </>
  );
}

// ── Sub-components ────────────────────────────────────────────────────────────

/** Big, unmissable red notice: this browser already checked a different student into
 *  this class meeting. Thai first, English second — always both, since the teacher
 *  isn't watching a screen and the student has to understand it on the spot. */
function DeviceUsedNotice() {
  return (
    <div role="alert" style={{
      marginTop: 12, padding: "20px 18px", borderRadius: 14,
      backgroundColor: "#FCEBEB", border: "2px solid #E24B4B", textAlign: "center",
    }}>
      <div style={{ fontSize: 40, lineHeight: 1 }}>⛔</div>
      <p style={{ margin: "10px 0 0", fontSize: 20, fontWeight: 700, color: "#A32D2D", lineHeight: 1.4 }}>
        เครื่องนี้เช็คชื่อในคาบนี้ไปแล้ว
      </p>
      <p style={{ margin: "8px 0 0", fontSize: 15, color: "#7f1d1d", lineHeight: 1.6 }}>
        1 เครื่องเช็คชื่อได้ 1 คนต่อคาบ<br />ให้ใช้มือถือของตัวเองเช็คชื่อ ถ้าไม่มีเครื่อง ให้แจ้งอาจารย์
      </p>
      <div style={{ height: 1, backgroundColor: "#F5B5B5", margin: "14px 0 10px" }} />
      <p style={{ margin: 0, fontSize: 14, fontWeight: 600, color: "#A32D2D", lineHeight: 1.5 }}>
        This device has already been used to check in for this class.
      </p>
      <p style={{ margin: "4px 0 0", fontSize: 13, color: "#7f1d1d", lineHeight: 1.5 }}>
        One device can check in only one student per class. Use your own phone, or tell your instructor.
      </p>
    </div>
  );
}

/** Record-only GPS: location is collected if the phone gives it, but it never
 *  blocks or changes the check-in — so no permission walkthrough, no red error. */
function SoftGpsNote({ status, tr }: { status: GpsStatus; tr: Tr }) {
  const text =
    status === "loading" ? tr("กำลังขอตำแหน่ง (ไม่บังคับ)…", "Getting location (optional)…")
    : status === "ready" ? tr("📍 ได้ตำแหน่งแล้ว", "📍 Location received")
    : tr("ไม่ได้ตำแหน่ง — ไม่เป็นไร เช็คชื่อได้ตามปกติ", "No location — that's fine, you can still check in");
  return (
    <p style={{ fontSize: 11, color: "#9ca3af", margin: "0 0 16px", textAlign: "center" }}>
      {text}
    </p>
  );
}

function GpsRow({ status, accuracy, showHelp, onToggleHelp, onRetry, tr }: {
  status: GpsStatus;
  accuracy: number | null;
  showHelp: boolean;
  onToggleHelp: () => void;
  onRetry: () => void;
  tr: Tr;
}) {
  const cfg = {
    loading:     { dot: "#854F0B", bg: "#fffbeb", label: "Getting Location...", pulse: true,
                   sub: tr("รอสักครู่ ระบบกำลังระบุตำแหน่งของคุณ (ในอาคารอาจใช้เวลาถึง 10-15 วินาที)", "Please wait — finding your location (can take 10-15 seconds indoors)") },
    ready:       { dot: "#3B6D11", bg: "#f0fdf4", label: `Location Ready${accuracy ? `  \u00b1${Math.round(accuracy)} m` : ""}`, pulse: false,
                   sub: tr("พร้อมเช็คชื่อ", "Ready to check in") },
    denied:      { dot: "#A32D2D", bg: "#fff1f1", label: "Location Denied", pulse: false,
                   sub: tr("กรุณาอนุญาต Location ในการตั้งค่าเบราว์เซอร์", "Please allow Location in your browser settings") },
    unavailable: { dot: "#854F0B", bg: "#fffbeb", label: "Location Unavailable", pulse: false,
                   sub: tr("หาตำแหน่งไม่สำเร็จ — สัญญาณ GPS อ่อนหรือใช้เวลานานเกินไป ลองขยับไปใกล้หน้าต่างแล้วลองใหม่", "Couldn't get a location — weak GPS signal or it took too long. Move near a window and try again.") },
    unsupported: { dot: "#854F0B", bg: "#fffbeb", label: "Location Not Supported", pulse: false,
                   sub: tr("เบราว์เซอร์นี้ไม่รองรับการระบุตำแหน่ง — ลองเปิดลิงก์นี้ใน Chrome หรือ Safari แทน", "This browser can't provide a location — try opening this link in Chrome or Safari.") },
  }[status];

  return (
    <div style={{ marginBottom: 20 }}>
      <div style={{ display: "flex", alignItems: "flex-start", gap: 10, padding: "12px 14px", borderRadius: 10, backgroundColor: cfg.bg }}>
        <div style={{
          width: 8, height: 8, borderRadius: "50%",
          backgroundColor: cfg.dot, flexShrink: 0, marginTop: 5,
          animation: cfg.pulse ? "gpsPulse 1.2s ease-in-out infinite" : undefined,
        }} />
        <div style={{ flex: 1 }}>
          <p style={{ fontSize: 13, fontWeight: 600, color: cfg.dot, margin: 0 }}>{cfg.label}</p>
          <p style={{ fontSize: 11, color: "#6b7280", margin: "3px 0 0", lineHeight: 1.5 }}>{cfg.sub}</p>
          {status === "denied" && (
            <>
              <button
                onClick={onToggleHelp}
                style={{ fontSize: 11, color: "#185FA5", background: "none", border: "none", cursor: "pointer", padding: 0, marginTop: 6, display: "block" }}
              >
                {tr("วิธีเปิดสิทธิ์เข้าถึงตำแหน่ง →", "How to allow location access →")}
              </button>
              {showHelp && (tr("th", "en") === "en" ? (
                <div style={{ marginTop: 8, padding: "10px 12px", backgroundColor: "white", borderRadius: 8, border: "0.5px solid #e5e7eb", fontSize: 11, color: "#374151", lineHeight: 1.7 }}>
                  <strong>Tapped &quot;Allow&quot; but it still says Denied? (common on iPhone)</strong><br />
                  iPhone has two permission levels that must both be on:<br />
                  <strong>1. Whole device:</strong> Settings → Privacy &amp; Security → Location Services
                  → turn on the top switch, then find Safari (or your browser) → set to &quot;While Using the App&quot;<br />
                  <strong>2. This website:</strong> tap &quot;aA&quot; at the left of the address bar (with this page open)
                  → Website Settings → Location → Allow — this <strong>overrides step 1</strong> if you denied this site before<br />
                  <strong>3. Private browsing?</strong> Open the link in a normal tab instead<br />
                  After fixing it, <strong>reload this page</strong> (button below) — Try Again alone won&apos;t pick up the new permission.
                </div>
              ) : (
                <div style={{ marginTop: 8, padding: "10px 12px", backgroundColor: "white", borderRadius: 8, border: "0.5px solid #e5e7eb", fontSize: 11, color: "#374151", lineHeight: 1.7 }}>
                  <strong>ถ้ากด &quot;อนุญาต&quot; ไปแล้วแต่ยังขึ้น Denied (มักเจอใน iPhone):</strong><br />
                  บนไอโฟนมีสิทธิ์ 2 ชั้นที่ต้องเปิดพร้อมกัน — กด &quot;อนุญาต&quot; แค่ตอนเบราว์เซอร์ถามครั้งแรกอาจไม่พอ<br />
                  <strong>1. เช็คสิทธิ์รวมทั้งเครื่อง:</strong> ตั้งค่า → ความเป็นส่วนตัวและความปลอดภัย → บริการหาตำแหน่ง
                  → เปิดสวิตช์บนสุด แล้วเลื่อนหา Safari (หรือเบราว์เซอร์ที่ใช้) → ตั้งเป็น &quot;ขณะใช้แอป&quot;<br />
                  <strong>2. เช็คสิทธิ์เฉพาะเว็บนี้:</strong> กดไอคอน &quot;aA&quot; ที่มุมซ้ายแถบที่อยู่ (ตอนเปิดหน้านี้ค้างอยู่)
                  → การตั้งค่าเว็บไซต์ → ตำแหน่ง → อนุญาต — ขั้นตอนนี้จะ<strong>ทับค่าจากข้อ 1</strong> ถ้าเคยกดปฏิเสธเว็บนี้ไว้ก่อน<br />
                  <strong>3. ถ้าเปิดในโหมดส่วนตัว (Private)</strong> ให้ลองเปิดลิงก์นี้ในแท็บปกติแทน<br />
                  แก้เสร็จแล้วต้อง<strong>โหลดหน้านี้ใหม่</strong> (กดปุ่มด้านล่าง) ไม่ใช่แค่กด Try Again เฉยๆ ถึงจะอ่านสิทธิ์ใหม่
                </div>
              ))}
              <button
                onClick={() => window.location.reload()}
                style={{ fontSize: 11, color: "#374151", background: "white", border: "0.5px solid #d1d5db", borderRadius: 6, cursor: "pointer", padding: "5px 12px", marginTop: 8, display: "block" }}
              >
                {tr("โหลดหน้านี้ใหม่", "Reload this page")}
              </button>
            </>
          )}
          {status === "unavailable" && (
            <button
              onClick={onRetry}
              style={{ fontSize: 11, color: "#374151", background: "white", border: "0.5px solid #d1d5db", borderRadius: 6, cursor: "pointer", padding: "5px 12px", marginTop: 8, display: "block" }}
            >
              {tr("ลองใหม่", "Retry")}
            </button>
          )}
          {(status === "denied" || status === "unavailable" || status === "unsupported") && (
            <p style={{ fontSize: 11, color: "#9ca3af", marginTop: 8, lineHeight: 1.5 }}>
              {tr("กดเช็คชื่อต่อได้เลย — ระบบจะบันทึกไว้ให้อาจารย์ตรวจสอบภายหลังหากไม่มีพิกัด", "You can still check in — without a location, it's saved for your instructor to review.")}
            </p>
          )}
        </div>
      </div>
    </div>
  );
}

type IconType = "check" | "x" | "clock" | "location" | "info" | "user";
const ICON_PATHS: Record<IconType, string> = {
  check:    "M5 13l4 4L19 7",
  x:        "M6 18L18 6M6 6l12 12",
  clock:    "M12 8v4l3 3m6-3a9 9 0 11-18 0 9 9 0 0118 0z",
  location: "M17.657 16.657L13.414 20.9a1.998 1.998 0 01-2.827 0l-4.244-4.243a8 8 0 1111.314 0zM15 11a3 3 0 11-6 0 3 3 0 016 0z",
  info:     "M13 16h-1v-4h-1m1-4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z",
  user:     "M16 7a4 4 0 11-8 0 4 4 0 018 0zM12 14a7 7 0 00-7 7h14a7 7 0 00-7-7z",
};

function ResultIcon({ type, color }: { type: IconType; color: string }) {
  return (
    <div style={{ display: "flex", justifyContent: "center", marginBottom: 4 }}>
      <div style={{
        width: 56, height: 56, borderRadius: "50%",
        backgroundColor: `${color}18`, border: `2px solid ${color}35`,
        display: "flex", alignItems: "center", justifyContent: "center",
      }}>
        <svg width={28} height={28} fill="none" stroke={color} strokeWidth={type === "check" ? 2.5 : 2} viewBox="0 0 24 24">
          <path strokeLinecap="round" strokeLinejoin="round" d={ICON_PATHS[type]} />
        </svg>
      </div>
    </div>
  );
}

function SpinEl({ size = 28, white = false }: { size?: number; white?: boolean }) {
  return (
    <div style={{
      width: size, height: size,
      border: `${size > 20 ? 3 : 2}px solid ${white ? "rgba(255,255,255,0.3)" : "#e5e7eb"}`,
      borderTopColor: white ? "white" : "#185FA5",
      borderRadius: "50%",
      animation: "spin 0.8s linear infinite",
      flexShrink: 0,
    }} />
  );
}

function RetryBtn({ onClick }: { onClick: () => void }) {
  return (
    <button
      onClick={onClick}
      style={{
        display: "block", margin: "16px auto 0",
        padding: "10px 28px", borderRadius: 10,
        border: "0.5px solid rgba(0,0,0,0.15)",
        backgroundColor: "white", fontSize: 13, fontWeight: 500,
        color: "#374151", cursor: "pointer",
      }}
    >
      Try Again
    </button>
  );
}
