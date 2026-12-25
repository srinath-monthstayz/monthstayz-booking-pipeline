/**
 * Cancellations and date changes. Anything that isn't clear-cut is left
 * untouched and sent to the team instead.
 */
import { listRecords, getRecord, updateRecord, escapeFormulaString, type AirtableRecord } from "../lib/airtable";
import { TABLES, MASTER_TRIPS_FIELDS as T, PROPERTIES_FIELDS as P } from "../lib/schema";
import { findBookingEvents, deleteEvent, setEventDates, insertAllDayEvent } from "../lib/calendar";
import { unitIsFree, findUnitGroup, evaluateAssignment, activeUnit } from "../lib/unitAssignmentData";
import { bangkokDate } from "../lib/unitAssignment";
import { matchDateChange, type ChangeEmail, type ChangeRequest, type Stay } from "../lib/parseChange";
import { sendBookingNotification, type Region } from "../lib/telegram";

export type ChangeResult =
  | { outcome: "processed"; reason: string }
  | { outcome: "skipped"; reason: string };

const CONFIRMED = "Paid and confirmed";
const OVER = ["Trip cancelled", "Dead"];

const selectName = (v: unknown): string =>
  v && typeof v === "object" && "name" in v ? String((v as { name: unknown }).name) : typeof v === "string" ? v : "";
export const escapeHtml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const day = (iso: string) =>
  new Date(`${iso}T00:00:00Z`).toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" });
export const span = (s: Stay) => `${day(s.checkIn)} → ${day(s.checkOut)}`;

type Trip = {
  record: AirtableRecord;
  status: string;
  stay: Stay;
  comments: string;
  guestName: string;
  propertyIds: string[];
};

export async function findTrips(code: string): Promise<Trip[]> {
  const records = await listRecords(TABLES.masterTrips, {
    filterByFormula: `FIND("${escapeFormulaString(code)}", {${T.comments}}) > 0`,
    fields: [T.comments, T.property, T.arrivalDate, T.checkoutDate, T.inquiryStatus],
  });
  return records.map((record) => {
    const comments = String(record.fields[T.comments] ?? "");
    const links = (record.fields[T.property] as (string | { id: string })[] | undefined) ?? [];
    return {
      record,
      comments,
      status: selectName(record.fields[T.inquiryStatus]),
      stay: {
        checkIn: String(record.fields[T.arrivalDate] ?? ""),
        checkOut: String(record.fields[T.checkoutDate] ?? ""),
      },
      guestName: comments.split(" — ")[1] ?? "",
      propertyIds: links.map((l) => (typeof l === "string" ? l : l.id)),
    };
  });
}

type Unit = { id: string; code: string; calendarId?: string; region: Region | null };

export async function unitsOf(trip: Trip): Promise<Unit[]> {
  const units: Unit[] = [];
  for (const id of trip.propertyIds) {
    const record = await getRecord(TABLES.properties, id);
    if (!record) continue;
    const city = selectName(record.fields[P.city]);
    units.push({
      id,
      code: String(record.fields[P.code] ?? "unknown unit"),
      calendarId: record.fields[P.googleCalendarId] as string | undefined,
      region: city === "Pattaya" || city === "Phuket" ? city : null,
    });
  }
  return units;
}

/** A failed message never undoes or repeats the change itself. */
async function tell(region: Region | null, lines: string[]): Promise<void> {
  for (const r of region ? [region] : (["Pattaya", "Phuket"] as Region[])) {
    try {
      await sendBookingNotification(r, lines.join("\n"));
    } catch (err) {
      console.error(`change notification failed: ${(err as Error).message}`);
    }
  }
}

async function handOver(code: string, region: Region | null, what: string, why: string): Promise<ChangeResult> {
  await tell(region, [`⚠️ <b>${what}: please check</b>`, "", `🔖 ${code}`, `❌ Nothing was changed: ${why}`]);
  return { outcome: "skipped", reason: `${what}: ${why}` };
}

async function cancel(code: string): Promise<ChangeResult> {
  const what = "Airbnb cancellation";
  const trips = await findTrips(code);
  if (!trips.length) return handOver(code, null, what, "there is no trip with this confirmation code.");

  const today = bangkokDate(new Date());
  const open = trips.filter((t) => !OVER.includes(t.status));
  // Arrival day counts as started: the guest may already be in.
  const blocked = open.find((t) => t.status !== CONFIRMED || t.stay.checkIn <= today);
  if (open.length > 1 && !blocked) {
    return handOver(code, null, what, "more than one trip carries this code.");
  }
  if (blocked) {
    const [unit] = await unitsOf(blocked);
    return handOver(
      code,
      unit?.region ?? null,
      what,
      `the trip for ${unit?.code ?? "this unit"} (${span(blocked.stay)}) is "${blocked.status}" and may have started.`
    );
  }

  const freed: string[] = [];
  const codes: string[] = [];
  let region: Region | null = null;
  for (const trip of trips) {
    for (const unit of await unitsOf(trip)) {
      region = region ?? unit.region;
      codes.push(unit.code);
      if (!unit.calendarId) continue;
      // Only entries named with this code, and never ones already in the past.
      for (const event of await findBookingEvents(unit.calendarId, code)) {
        if ((event.end?.date ?? "") <= today) continue;
        await deleteEvent(unit.calendarId, event.id!);
        freed.push(unit.code);
      }
    }
  }
  for (const trip of open) {
    await updateRecord(TABLES.masterTrips, trip.record.id, {
      [T.inquiryStatus]: "Trip cancelled",
      [T.comments]: `${trip.comments} — cancelled on Airbnb, seen ${today}`,
    });
  }
  if (!open.length && !freed.length) return { outcome: "processed", reason: "Cancellation was already handled" };

  const unitList = [...new Set(codes)].join(", ");
  await tell(region, [
    `❌ <b>Airbnb booking cancelled</b>`,
    "",
    `👤 ${escapeHtml(trips[0].guestName || "Guest")}`,
    `🏠 <b>${unitList}</b>`,
    `📅 ${span(trips[0].stay)}`,
    `🔖 ${code}`,
    "",
    "✅ Trip marked cancelled",
    freed.length ? `✅ Calendar freed (${[...new Set(freed)].join(", ")})` : "⚠️ No calendar entry with this code was found. Please check the calendar.",
    "👉 If you blocked a different unit on Airbnb by hand, unblock it.",
  ]);
  return { outcome: "processed", reason: `Cancelled; ${freed.length} calendar entries removed` };
}

async function update(
  change: Extract<ChangeEmail, { kind: "updated" }>,
  receivedAt: string,
  loadRequests: () => Promise<ChangeRequest[]>
): Promise<ChangeResult> {
  const { code } = change;
  const what = "Airbnb reservation changed";
  const trips = await findTrips(code);
  const open = trips.filter((t) => !OVER.includes(t.status));
  if (!trips.length) return handOver(code, null, what, "there is no trip with this confirmation code.");
  if (!open.length) return { outcome: "processed", reason: "Change to a cancelled trip; nothing to do" };

  const trip = open[0];
  const [unit] = await unitsOf(trip);
  const region = unit?.region ?? null;
  const review = (why: string) => handOver(code, region, what, `${why} Trip now: ${unit?.code ?? "?"}, ${span(trip.stay)}.`);

  if (open.length > 1 || trip.propertyIds.length !== 1 || !unit) return review("there is more than one trip or unit for this code.");
  if (change.byHost) return review("you changed it on Airbnb, and the email doesn't say what changed.");

  const match = matchDateChange(await loadRequests(), { ...trip.stay, guestName: trip.guestName }, receivedAt);
  if (match.status === "already-applied") return { outcome: "processed", reason: "Dates already up to date" };
  if (match.status === "no-date-change") return { outcome: "processed", reason: "Change did not affect the dates" };
  if (match.status === "unknown") return review("the new dates couldn't be worked out from the emails.");
  const to = match.to;

  if (trip.status !== CONFIRMED && trip.status !== "Checked-In") return review(`the trip is "${trip.status}".`);
  if (!unit.calendarId) return review("the unit has no calendar.");
  const events = await findBookingEvents(unit.calendarId, code);
  const [event] = events;
  // The new dates are accepted too, so a half-finished earlier run can complete.
  const shows = (s: Stay) => event.start?.date === s.checkIn && event.end?.date === s.checkOut;
  if (events.length !== 1 || !(shows(trip.stay) || shows(to))) {
    return review(`the calendar entry doesn't match the trip. New dates on Airbnb: ${span(to)}.`);
  }

  const today = bangkokDate(new Date());
  const started = trip.status === "Checked-In" || trip.stay.checkIn <= today;
  if (started && to.checkIn !== trip.stay.checkIn) return review(`the check-in date changed after the stay began. New dates: ${span(to)}.`);

  const note = `${trip.comments} — dates changed on Airbnb from ${trip.stay.checkIn}–${trip.stay.checkOut} to ${to.checkIn}–${to.checkOut}`;
  const fields: Record<string, unknown> = { [T.arrivalDate]: to.checkIn, [T.checkoutDate]: to.checkOut, [T.comments]: note };
  const lines = [
    `📅 <b>Airbnb dates changed</b>`,
    "",
    `👤 ${escapeHtml(trip.guestName)}`,
    `🔖 ${code}`,
    `📅 ${span(trip.stay)}  ➜  <b>${span(to)}</b>`,
  ];

  if (await unitIsFree(unit.id, unit.calendarId, to.checkIn, to.checkOut, code)) {
    await setEventDates(unit.calendarId, event.id!, to.checkIn, to.checkOut);
    lines.push(`🏠 <b>${unit.code}</b> (same unit)`, "", "✅ Trip and calendar updated");
  } else {
    // A new unit only for a guest who hasn't arrived, and only where the group is live.
    const group = process.env.UNIT_ASSIGNMENT === "live" ? await findUnitGroup(unit.code) : null;
    if (started || group?.mode !== "Live") {
      return review(`${unit.code} is not free for the new dates (${span(to)}).`);
    }
    const report = await evaluateAssignment({ bookedCode: unit.code, ...to, confirmationCode: code }, group);
    const next = report.chosen && report.chosen !== unit.code ? await activeUnit(report.chosen) : null;
    const nextCalendar = next?.fields[P.googleCalendarId] as string | undefined;
    if (!next || !nextCalendar) return review(`no other unit is free for the new dates (${span(to)}).`);

    if (!(await findBookingEvents(nextCalendar, code)).length) {
      await insertAllDayEvent(nextCalendar, event.summary ?? code, to.checkIn, to.checkOut);
    }
    await deleteEvent(unit.calendarId, event.id!);
    fields[T.property] = [next.id];
    lines.push(
      `🔀 <b>${unit.code} → ${report.chosen}</b> (${unit.code} is not free for the new dates)`,
      "",
      "✅ Trip and calendar updated",
      `👉 Block ${report.chosen} on Airbnb now. Tell the guest about the new unit.`
    );
  }

  await updateRecord(TABLES.masterTrips, trip.record.id, fields);
  lines.push("💰 The email has no price. Please check the amount on the trip.");
  await tell(region, lines);
  return { outcome: "processed", reason: "Dates updated" };
}

export async function processChange(
  change: ChangeEmail,
  receivedAt: string,
  loadRequests: () => Promise<ChangeRequest[]>
): Promise<ChangeResult> {
  return change.kind === "cancelled" ? cancel(change.code) : update(change, receivedAt, loadRequests);
}
