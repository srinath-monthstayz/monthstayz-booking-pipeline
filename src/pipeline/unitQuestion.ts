/**
 * Asks the team which free unit is clean, applies their answer, and follows up
 * once if nobody answers. The held unit stays blocked the whole time.
 */
import { listRecords, updateRecord, escapeFormulaString, type AirtableRecord } from "../lib/airtable";
import { TABLES, MASTER_TRIPS_FIELDS as T, PROPERTIES_FIELDS as P, ASSIGNMENT_LOG_FIELDS as L } from "../lib/schema";
import { findBookingEvents, insertAllDayEvent, deleteEvent } from "../lib/calendar";
import { unitIsFree, activeUnit } from "../lib/unitAssignmentData";
import { bangkokDate } from "../lib/unitAssignment";
import { chaseStep } from "../lib/unitAnswer";
import { unitLink } from "../lib/unitLink";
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
  const key = process.env.UNIT_LINK_SECRET ?? "";
  const buttons = withButtons ? q.free.map((unit) => ({ text: unit, url: unitLink(q.code, unit, key) })) : [];
  await sendUnitCheck(region, [...lines, "", `Unit check ref: ${q.code}`].join("\n"), buttons);
}

/** The one message the team gets, both when first asked and as the reminder. */
const question = (stay: { checkIn: string; checkOut: string }, held: string) =>
  `⏰ Reminder: which villa is clean for ${span(stay)}? Holding <b>${held}</b>.`;

export async function askTeam(
  region: Region,
  input: { logId: string; code: string; checkIn: string; checkOut: string; held: string; free: string[] }
): Promise<void> {
  await post(region, input, [question(input, input.held)]);
  await updateRecord(TABLES.assignmentLog, input.logId, {
    [L.questionStatus]: "Waiting",
    [L.askedAt]: new Date().toISOString(),
  });
}

/** The booking's question and where it stands, or why it can no longer be answered. */
async function findQuestion(code: string): Promise<Question | { closed: string }> {
  const rows = await listRecords(TABLES.assignmentLog, {
    filterByFormula: `AND({${L.confirmationCode}} = "${escapeFormulaString(code)}", {${L.questionStatus}} != "")`,
  });
  const q = rows.length ? toQuestion(rows[rows.length - 1]) : null;
  if (q?.status === "Answered") return { closed: `Already answered by ${q.answeredBy}.` };
  return q && OPEN.includes(q.status) ? q : { closed: "This question is no longer open." };
}

const CHANGED = "This booking has changed. Please check it by hand.";

/** What the page behind a button shows before anyone confirms. Changes nothing. */
export async function openQuestion(
  code: string
): Promise<{ stay: { checkIn: string; checkOut: string }; held: string } | { closed: string }> {
  const q = await findQuestion(code);
  if ("closed" in q) return q;
  const open = (await findTrips(code)).filter((t) => !OVER.includes(t.status));
  const [held] = open.length === 1 ? await unitsOf(open[0]) : [];
  return held ? { stay: open[0].stay, held: held.code } : { closed: CHANGED };
}

/** `toast` is the short note shown to the person who confirmed. */
export async function answerUnit(input: { code: string; unit: string; by: string }): Promise<{ toast: string }> {
  const { code, by } = input;
  const q = await findQuestion(code);
  if ("closed" in q) return { toast: q.closed };

  const setStatus = (status: string, extra: Record<string, unknown> = {}) =>
    updateRecord(TABLES.assignmentLog, q.logId, { [L.questionStatus]: status, ...extra });

  const open = (await findTrips(code)).filter((t) => !OVER.includes(t.status));
  const trip = open.length === 1 ? open[0] : null;
  const [current] = trip ? await unitsOf(trip) : [];
  if (!trip || !current || !current.region || !current.calendarId) {
    await setStatus("Closed");
    return { toast: CHANGED };
  }
  const region = current.region;

  const picked = input.unit;
  if (!q.free.includes(picked)) {
    await post(region, q, [`⚠️ ${picked} isn't on the list any more. Please tap one:`]);
    return { toast: `${picked} isn't available. Please tap another in Telegram.` };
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
    const free = q.free.filter((unit) => unit !== picked);
    await updateRecord(TABLES.assignmentLog, q.logId, { [L.freeUnits]: free.join(", ") });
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

/** Run by the cron job: reminds after 15 minutes, stops after 30 without another message. */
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
    if (step === "remind") {
      await post(held.region, q, [question(q, held.code)]);
      await updateRecord(TABLES.assignmentLog, q.logId, { [L.questionStatus]: "Reminded" });
    } else {
      await updateRecord(TABLES.assignmentLog, q.logId, { [L.questionStatus]: "Not confirmed" });
    }
    done.push(`${q.code}: ${step}`);
  }
  return done;
}
