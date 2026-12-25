import { NextRequest, NextResponse } from "next/server";
import { answerUnit, openQuestion } from "@/pipeline/unitQuestion";
import { validLink } from "@/lib/unitLink";
import { escapeHtml, span } from "@/pipeline/processChange";

export const dynamic = "force-dynamic";
export const maxDuration = 30;

const NAME_COOKIE = "unit_check_name";

/**
 * The page a villa button opens. Opening it changes nothing, so a preview or a
 * stray tap is harmless; only Confirm moves a booking.
 */
export async function GET(req: NextRequest) {
  const link = readLink(req.nextUrl.searchParams);
  if (!link) return page("This link isn't valid.", "", 404);

  try {
    const question = await openQuestion(link.code);
    if ("closed" in question) return page(question.closed);

    const { stay, held } = question;
    const title = link.unit === held ? `Is ${link.unit} clean and ready?` : `Move this booking to ${link.unit}?`;
    const name = req.cookies.get(NAME_COOKIE)?.value ?? "";
    const hidden = Object.entries(link)
      .map(([k, v]) => `<input type="hidden" name="${k}" value="${escapeHtml(v)}">`)
      .join("");
    return page(
      title,
      `<p>${span(stay)}, now on <b>${escapeHtml(held)}</b></p>
<form method="post" onsubmit="this.querySelector('button').disabled=true">
${hidden}
<label for="by">Your name</label>
<input id="by" name="by" required maxlength="40" autocomplete="name" value="${escapeHtml(name).replace(/"/g, "&quot;")}">
<button>Confirm</button>
</form>`
    );
  } catch (err) {
    console.error(`unit check page failed for ${link.code}: ${(err as Error).message}`);
    return page("That didn't work. Please open the link again.", "", 500);
  }
}

export async function POST(req: NextRequest) {
  const form = await req.formData().catch(() => null);
  const link = form && readLink(form);
  if (!form || !link) return page("This link isn't valid.", "", 404);
  const by = String(form.get("by") ?? "").trim().slice(0, 40);
  if (!by) return page("Please go back and enter your name.", "", 400);
  if (process.env.UNIT_ASSIGNMENT !== "live") return page("Unit assignment is switched off.");

  try {
    const { toast } = await answerUnit({ code: link.code, unit: link.unit, by });
    const response = page(toast, "<p>You can close this page.</p>");
    response.cookies.set(NAME_COOKIE, by, { maxAge: 31_536_000, httpOnly: true, sameSite: "lax", secure: true });
    return response;
  } catch (err) {
    console.error(`unit answer failed for ${link.code}: ${(err as Error).message}`);
    return page("That didn't work. Please go back and try again.", "", 500);
  }
}

/** The booking and unit a link is for, or null if the link was not made by us. */
function readLink(from: { get(name: string): unknown }): { code: string; unit: string; sig: string } | null {
  const [code, unit, sig] = ["code", "unit", "sig"].map((name) => String(from.get(name) ?? ""));
  const key = process.env.UNIT_LINK_SECRET;
  return key && validLink(code, unit, sig, key) ? { code, unit, sig } : null;
}

function page(title: string, body = "", status = 200): NextResponse {
  const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>Villa check</title>
<style>
body{margin:0;font:17px/1.5 system-ui,sans-serif;background:#f6f4f1;color:#1d1d1f}
main{max-width:420px;margin:0 auto;padding:40px 20px}
h1{font-size:24px;line-height:1.25;margin:0 0 12px}
label{display:block;margin:24px 0 6px;font-weight:600}
input,button{box-sizing:border-box;width:100%;font:inherit;border-radius:12px;padding:14px}
input{border:1px solid #c9c4be;background:#fff}
button{margin-top:16px;border:0;background:#E77125;color:#fff;font-weight:700}
button:disabled{opacity:.6}
</style></head>
<body><main><h1>${escapeHtml(title)}</h1>${body}</main></body></html>`;
  return new NextResponse(html, {
    status,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer",
    },
  });
}
