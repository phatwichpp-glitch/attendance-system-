import { NextResponse } from "next/server";
import { auth } from "@/auth";
import { getLineUserId } from "@/lib/token-registry";
import { sendLineMessage, isLineConfigured } from "@/lib/line-notify";

// Lets an admin verify their linked LINE account actually receives pushes from the
// Notifications page, instead of only finding out at the next real auto-open.
export async function POST() {
  const session = await auth();
  if (!session?.user?.email) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  if (!isLineConfigured()) {
    return NextResponse.json({ error: "ระบบยังไม่ได้ตั้งค่า LINE Official Account" }, { status: 400 });
  }

  const lineUserId = await getLineUserId(session.user.email);
  if (!lineUserId) {
    return NextResponse.json({ error: "ยังไม่ได้เชื่อมบัญชี LINE" }, { status: 400 });
  }

  try {
    await sendLineMessage(
      lineUserId,
      "ทดสอบการแจ้งเตือน — ระบบเช็คชื่อ\nถ้าคุณได้รับข้อความนี้ แปลว่าเชื่อมต่อ LINE สำเร็จแล้ว 🎉"
    );
    return NextResponse.json({ success: true });
  } catch (err) {
    console.error("[test-line]", err);
    const detail = err instanceof Error ? err.message : "";
    return NextResponse.json({ error: `ส่งไม่สำเร็จ: ${detail || "unknown error"}` }, { status: 500 });
  }
}
