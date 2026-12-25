import { NextRequest, NextResponse } from "next/server";
import { evaluateAssignment } from "@/lib/unitAssignmentData";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

const DATE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * "What would it choose?" for any unit and dates. Read-only.
 * /api/unit-assignment/preview?unit=SNT-A1&checkIn=2027-03-10&checkOut=2027-03-15
 * Optional: code=<Airbnb confirmation code>, now=<ISO time> to try the last-minute route.
 */
export async function GET(req: NextRequest) {
  const secret = process.env.CRON_SECRET;
  if (!secret || req.headers.get("authorization") !== `Bearer ${secret}`) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const q = req.nextUrl.searchParams;
  const unit = q.get("unit") ?? "";
  const checkIn = q.get("checkIn") ?? "";
  const checkOut = q.get("checkOut") ?? "";
  const now = q.get("now") ? new Date(q.get("now")!) : undefined;
  if (!unit || !DATE.test(checkIn) || !DATE.test(checkOut) || checkOut <= checkIn || (now && isNaN(now.getTime()))) {
    return NextResponse.json({ error: "Need unit, checkIn and checkOut (YYYY-MM-DD)" }, { status: 400 });
  }

  try {
    return NextResponse.json(
      await evaluateAssignment({
        bookedCode: unit,
        checkIn,
        checkOut,
        confirmationCode: q.get("code") ?? undefined,
        now,
      })
    );
  } catch (err) {
    return NextResponse.json({ error: (err as Error).message }, { status: 500 });
  }
}
