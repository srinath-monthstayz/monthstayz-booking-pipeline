/**
 * Asks the team which free unit is clean, applies their answer, and follows up
 * if nobody answers. The held unit stays blocked the whole time.
 */
import { listRecords, updateRecord, escapeFormulaString, type AirtableRecord } from "../lib/airtable";
import { TABLES, MASTER_TRIPS_FIELDS as T, PROPERTIES_FIELDS as P, ASSIGNMENT_LOG_FIELDS as L } from "../lib/schema";
import { findBookingEvents, insertAllDayEvent, deleteEvent } from "../lib/calendar";
import { unitIsFree, activeUnit, evaluateAssignment } from "../lib/unitAssignmentData";
import { bangkokDate } from "../lib/unitAssignment";
import { parseAnswer, chaseStep } from "../lib/unitAnswer";
import { sendUnitCheck, type Region } from "../lib/telegram";
import { findTrips, unitsOf, escapeHtml, span } from "./processChange";

const OPEN = ["Waiting", "Reminded", "Not confirmed"];
const OVER = ["Trip cancelled", "Dead"];

type Question = {
  logId: string;
  code: string;
  checkIn: string;
  checkOut: string;
  free: string[];
  status: string;
  askedAt: string;
  answeredBy: string;
};

function toQuestion(r: AirtableRecord): Question {
  const text = (id: string) => String(r.fields[id] ?? "");
  return {
    logId: r.id,
    code: text(L.confirmationCode),
    checkIn: text(L.checkIn),
    checkOut: text(L.checkOut),
    free: text(L.freeUnits).split(",").map((s) => s.trim()).filter(Boolean),
    status: text(L.questionStatus),
    askedAt: text(L.askedAt),
    answeredBy: text(L.answeredBy),
  };
}

async function post(region: Region, q: Pick<Question, "code" | "free">, lines: string[], withButtons = true) {
  const buttons = withButtons ? q.free.map((unit) => ({ text: unit, data: `unit:${q.code}:${unit}` })) : [];
  await sendUnitCheck(region, [...lines, "", `Unit check ref: ${q.code}`].join("\n"), buttons);
}

/**
 * The saved list goes stale, so it is checked again before any new buttons go
 * out: a villa booked since drops off, and one freed since comes back.
 */
async function freeNow(q: Question, held: string, stay: { checkIn: string; checkOut: string }, taken?: string) {
  const report = await evaluateAssignment({
    bookedCode: held,
    checkIn: stay.checkIn,
    checkOut: stay.checkOut,
    confirmationCode: q.code,
  });
  const free = report.free.filter((unit) => unit !== taken);
  await updateRecord(TABLES.assignmentLog, q.logId, { [L.freeUnits]: free.join(", ") });
  return free;
}

export async function askTeam(
  region: Region,
  input: { logId: string; code: string; checkIn: string; checkOut: string; held: string; free: string[]; leaving: string[] }
): Promise<void> {
  const today = bangkokDate(new Date());
  await post(region, input, [
    `🧹 <b>Which villa is clean and ready?</b>`,
    "",
    `📅 ${span(input)}${input.checkIn === today ? " (arrives today)" : ""}`,
    `🏠 Free: ${input.free.join(", ")}`,
    `⏳ Holding: <b>${input.held}</b>`,
    ...input.leaving.map((unit) => `🚪 ${unit}: guest leaves that day`),
    "",
    "Tap a villa, or reply to this message with it.",
  ]);
  await updateRecord(TABLES.assignmentLog, input.logId, {
    [L.questionStatus]: "Waiting",
    [L.askedAt]: new Date().toISOString(),
  });
}

/** `toast` is the short note Telegram shows to the person who tapped. */
export async function answerUnit(input: {
  code: string;
  unit?: string;
  text?: string;
  by: string;
}): Promise<{ toast: string }> {
  const { code, by } = input;
  const rows = await listRecords(TABLES.assignmentLog, {
    filterByFormula: `AND({${L.confirmationCode}} = "${escapeFormulaString(code)}", {${L.questionStatus}} != "")`,
  });
  const q = rows.length ? toQuestion(rows[rows.length - 1]) : null;
  if (!q) return { toast: "This question is no longer open." };
  if (q.status === "Answered") return { toast: `Already answered by ${q.answeredBy}.` };
  if (!OPEN.includes(q.status)) return { toast: "This question is no longer open." };

  const setStatus = (status: string, extra: Record<string, unknown> = {}) =>
    updateRecord(TABLES.assignmentLog, q.logId, { [L.questionStatus]: status, ...extra });

  const open = (await findTrips(code)).filter((t) => !OVER.includes(t.status));
  const trip = open.length === 1 ? open[0] : null;
  const [current] = trip ? await unitsOf(trip) : [];
  if (!trip || !current || !current.region || !current.calendarId) {
    await setStatus("Closed");
    return { toast: "This booking has changed. Please check it by hand." };
  }
  const region = current.region;

  const picked = input.unit ?? parseAnswer(input.text ?? "", q.free);
  if (!picked || !q.free.includes(picked)) {
    const free = await freeNow(q, current.code, trip.stay);
    const why = input.unit ? `⚠️ ${input.unit} isn't free for these dates.` : "🤔 I couldn't tell which villa you mean.";
    await post(region, { code, free }, [`${why} Please tap one:`]);
    return { toast: "Please tap a villa." };
  }

  const stay = trip.stay;
  if (trip.status !== "Paid and confirmed" || stay.checkIn < bangkokDate(new Date())) {
    await setStatus("Closed");
    await post(region, q, [`ℹ️ The stay has started, so nothing was moved. It stays on ${current.code}.`], false);
    return { toast: "The stay has started. Nothing was moved." };
  }

  const answered = { [L.answeredBy]: by, [L.answeredAt]: new Date().toISOString() };
  if (picked === current.code) {
    await setStatus("Answered", answered);
    await post(region, q, [`✅ <b>${picked}</b> confirmed clean by ${escapeHtml(by)}.`], false);
    return { toast: `${picked} confirmed.` };
  }

  const next = await activeUnit(picked);
  const nextCalendar = next?.fields[P.googleCalendarId] as string | undefined;
  if (!next || !nextCalendar || !(await unitIsFree(next.id, nextCalendar, stay.checkIn, stay.checkOut, code))) {
    const free = await freeNow(q, current.code, stay, picked);
    await post(region, { code, free }, [`⚠️ ${picked} has just been taken. Which of these is clean?`]);
    return { toast: `${picked} has just been taken.` };
  }

  const events = await findBookingEvents(current.calendarId, code);
  if (events.length !== 1) {
    await post(region, q, [`⚠️ Nothing was moved: the calendar entry on ${current.code} isn't as expected. Please check.`], false);
    return { toast: "Please check the calendar by hand." };
  }

  // Claim it first, so a second tap can't move the booking again.
  await setStatus("Answered", answered);
  try {
    if (!(await findBookingEvents(nextCalendar, code)).length) {
      await insertAllDayEvent(nextCalendar, events[0].summary ?? code, stay.checkIn, stay.checkOut);
    }
    await deleteEvent(current.calendarId, events[0].id!);
    await updateRecord(TABLES.masterTrips, trip.record.id, {
      [T.property]: [next.id],
      [T.comments]: `${trip.comments} — moved to ${picked}, confirmed clean by ${by}`,
    });
  } catch (err) {
    await setStatus(q.status);
    throw err;
  }

  const first = trip.guestName.split(" ")[0] || "there";
  await post(
    region,
    q,
    [
      `🔀 <b>Moved from ${current.code} to ${picked}</b> (${escapeHtml(by)})`,
      "✅ Trip and calendar updated",
      `👉 Block ${picked} on Airbnb now, and free ${current.code} there if you blocked it.`,
      `✉️ For the guest, send it yourself: "Hi ${escapeHtml(first)}, your stay from ${span(stay)} will be in unit ${picked}, the same type as the one you booked."`,
    ],
    false
  );
  return { toast: `Moved to ${picked}.` };
}

/** Run by the cron job: reminds after 15 minutes, gives up after 30. */
export async function chaseQuestions(now = new Date()): Promise<string[]> {
  const rows = await listRecords(TABLES.assignmentLog, {
    filterByFormula: `OR({${L.questionStatus}} = "Waiting", {${L.questionStatus}} = "Reminded")`,
  });
  const done: string[] = [];
  for (const q of rows.map(toQuestion)) {
    const open = (await findTrips(q.code)).filter((t) => !OVER.includes(t.status));
    const [held] = open.length === 1 ? await unitsOf(open[0]) : [];
    if (!held?.region) {
      await updateRecord(TABLES.assignmentLog, q.logId, { [L.questionStatus]: "Closed" });
      continue;
    }
    const step = chaseStep(new Date(q.askedAt), now, q.checkIn, q.status === "Reminded");
    if (step === "wait") continue;
    const free = await freeNow(q, held.code, open[0].stay);
    const current = { code: q.code, free };
    if (step === "remind") {
      await post(held.region, current, [
        `⏰ Reminder: which villa is clean for ${span(q)}? Holding <b>${held.code}</b>.`,
        `🏠 Free now: ${free.join(", ") || "none, please check the calendars"}`,
      ]);
      await updateRecord(TABLES.assignmentLog, q.logId, { [L.questionStatus]: "Reminded" });
    } else {
      await post(held.region, current, [
        `⚠️ <b>Cleaning not confirmed</b> for ${held.code}, ${span(q)}.`,
        `The booking stays on ${held.code}. Hari, please check. You can still tap a villa.`,
      ]);
      await updateRecord(TABLES.assignmentLog, q.logId, { [L.questionStatus]: "Not confirmed" });
    }
    done.push(`${q.code}: ${step}`);
  }
  return done;
}
