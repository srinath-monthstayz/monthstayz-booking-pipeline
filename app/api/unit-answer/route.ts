import { NextRequest, NextResponse } from "next/server";
import { answerUnit } from "@/pipeline/unitQuestion";
import { isTeamChat } from "@/lib/telegram";

export const dynamic = "force-dynamic";
export const maxDuration = 30;

/**
 * The staff app receives the bot's button taps and replies, and passes the ones
 * about unit checks on to here.
 */
export async function POST(req: NextRequest) {
  const secret = process.env.UNIT_ANSWER_SECRET;
  if (!secret || req.headers.get("authorization") !== `Bearer ${secret}`) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const body = (await req.json().catch(() => null)) as {
    code?: unknown;
    unit?: unknown;
    text?: unknown;
    by?: unknown;
    chatId?: unknown;
  } | null;
  if (!body || typeof body.code !== "string" || !/^HM[A-Z0-9]{6,10}$/.test(body.code)) {
    return NextResponse.json({ error: "Bad request" }, { status: 400 });
  }
  if (!isTeamChat(String(body.chatId))) return NextResponse.json({ toast: "Not the team group." });
  if (process.env.UNIT_ASSIGNMENT !== "live") return NextResponse.json({ toast: "Unit assignment is switched off." });

  try {
    return NextResponse.json(
      await answerUnit({
        code: body.code,
        unit: typeof body.unit === "string" ? body.unit : undefined,
        text: typeof body.text === "string" ? body.text : undefined,
        by: typeof body.by === "string" && body.by ? body.by.slice(0, 60) : "the team",
      })
    );
  } catch (err) {
    console.error(`unit answer failed for ${body.code}: ${(err as Error).message}`);
    return NextResponse.json({ toast: "That didn't work. Please try again." });
  }
}
