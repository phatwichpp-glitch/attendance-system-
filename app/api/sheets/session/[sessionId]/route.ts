import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/auth";
import { initializeSpreadsheet, getSessionView } from "@/lib/sheets";
import { isSheetsQuotaError, QUOTA_RETRY_AFTER_S } from "@/lib/sheets-quota";
import { registerSession } from "@/lib/session-store";
import { buildDeviceConflicts } from "@/lib/conflict-detection";

export async function GET(
  _req: NextRequest,
  { params }: { params: Promise<{ sessionId: string }> }
) {
  const session = await auth();
  if (!session?.access_token) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  try {
    const { sessionId } = await params;
    const spreadsheetId = await initializeSpreadsheet(session.access_token);
    // One Sheets read for the whole page (this route is polled every few seconds by
    // the session page and the projector — see lib/visible-poll.ts).
    const view = await getSessionView(session.access_token, spreadsheetId, sessionId);
    const sessionData = view.session;
    if (!sessionData) {
      return NextResponse.json({ error: "Session not found" }, { status: 404 });
    }

    // Only register in session-store if the session is active (opened but not closed)
    if (sessionData.opened_at && !sessionData.closed_at) {
      await registerSession(sessionId, spreadsheetId, session.access_token, sessionData.otp);
    }

    const linked_session = view.linkedSession;
    const { students, attendance } = view;

    const attMap = new Map(attendance.map((a) => [a.student_id, a]));
    const studentList = students
      .sort((a, b) => a.order_num - b.order_num)
      .map((s) => ({ ...s, attendance: attMap.get(s.student_id) ?? null }));

    // Build device conflict groups (confirmed: same fingerprint/GPU hash; possible: same IP + close time/GPS)
    const device_conflicts = buildDeviceConflicts(attendance);

    // For Part 2 sessions: Part 1 attendance for the comparison panel
    const part1_attendance = view.part1Attendance;

    return NextResponse.json({
      session: sessionData,
      students: studentList,
      spreadsheetId,
      device_conflicts,
      linked_session,
      part1_attendance,
    });
  } catch (err) {
    console.error("[session GET]", err);
    if (isSheetsQuotaError(err)) {
      // Google's per-user read quota — the page backs off (lib/visible-poll.ts) so the
      // students' check-ins, which share this quota, get it first.
      return NextResponse.json(
        { error: "sheets_busy" },
        { status: 429, headers: { "Retry-After": String(QUOTA_RETRY_AFTER_S) } }
      );
    }
    return NextResponse.json(
      { error: "Failed to fetch session" },
      { status: 500 }
    );
  }
}
