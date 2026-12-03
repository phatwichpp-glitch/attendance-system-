import { NextRequest, NextResponse } from "next/server";
import { getThaiPublicHolidays } from "@/lib/thai-holidays";

// Accepts ?years=2026,2027 (comma-separated) so callers spanning a whole semester
// (which can cross a calendar year boundary) get full coverage instead of a
// rolling window from "now". Defaults to the current year when omitted.
// Same list the scheduler skips (lib/thai-holidays.ts), substitution days included.
export async function GET(req: NextRequest) {
  try {
    const yearsParam = req.nextUrl.searchParams.get("years");
    const years = yearsParam
      ? yearsParam.split(",").map((y) => parseInt(y.trim(), 10)).filter((y) => !Number.isNaN(y))
      : [new Date().getFullYear()];

    const result = years.flatMap((year) => getThaiPublicHolidays(year));
    return NextResponse.json({ holidays: result });
  } catch (err) {
    console.error("[holidays]", err);
    return NextResponse.json({ holidays: [] });
  }
}
