import {
  listRecords,
  getRecord,
  createRecord,
  verifyRecordPersisted,
  escapeFormulaString,
  AirtableRecord,
} from "../lib/airtable";
import {
  TABLES,
  MASTER_TRIPS_FIELDS,
  MASTER_TRIPS_CHOICES,
  PROPERTIES_FIELDS,
  CRM_FIELDS,
  CRM_CHOICES,
  PROPERTIES_CHOICES,
} from "../lib/schema";
import {
  evaluateAssignment,
  findUnitGroup,
  summariseAssignment,
  assignmentLogFields,
  activeUnit,
  unitIsFree,
  type AssignmentReport,
  type UnitGroup,
} from "../lib/unitAssignmentData";
import { normalizePhone } from "../lib/phone";
import type { ParsedBooking } from "../lib/parseBooking";
import {
  findExistingBookingEvent,
  createAllDayBookingEvent,
  getEventById,
  listEventsBetween,
} from "../lib/calendar";
import { fetchGuestPhoneFromAirbnb } from "../lib/airbnbScraper";
import { sendBookingNotification, sendUnitCheck, unitCheckEnabled, type Region } from "../lib/telegram";
import { askTeam } from "./unitQuestion";

export type ProcessResult =
  | { outcome: "processed"; reason: string; detail?: Record<string, unknown> }
  | { outcome: "skipped"; reason: string; detail?: Record<string, unknown>; retryable: boolean };

function fmt(fieldId: string): string {
  return `{${fieldId}}`;
}

async function findExistingTripByConfirmationCode(code: string): Promise<AirtableRecord | null> {
  const matches = await listRecords(TABLES.masterTrips, {
    filterByFormula: `FIND("${escapeFormulaString(code)}", ${fmt(MASTER_TRIPS_FIELDS.comments)}) > 0`,
    fields: [
      MASTER_TRIPS_FIELDS.comments,
      MASTER_TRIPS_FIELDS.property,
      MASTER_TRIPS_FIELDS.arrivalDate,
      MASTER_TRIPS_FIELDS.checkoutDate,
      MASTER_TRIPS_FIELDS.inquiryStatus,
    ],
    maxRecords: 1,
  });
  return matches[0] ?? null;
}

async function resolveProperty(
  airbnbRoomId: string
): Promise<{ ok: true; property: AirtableRecord } | { ok: false; reason: string }> {
  const matches = await listRecords(TABLES.properties, {
    filterByFormula: `${fmt(PROPERTIES_FIELDS.airbnbId)} = "${escapeFormulaString(airbnbRoomId)}"`,
    fields: [
      PROPERTIES_FIELDS.airbnbId,
      PROPERTIES_FIELDS.airbnbListingTitle,
      PROPERTIES_FIELDS.internalListingName,
      PROPERTIES_FIELDS.googleCalendarId,
      PROPERTIES_FIELDS.city,
      PROPERTIES_FIELDS.code,
      PROPERTIES_FIELDS.status,
    ],
  });

  if (matches.length === 0) {
    return { ok: false, reason: `No property found with Airbnb ID ${airbnbRoomId}` };
  }
  // Closed units still carry old Airbnb IDs, so only active ones can take a booking.
  const active = matches.filter((m) => {
    const status = m.fields[PROPERTIES_FIELDS.status] as { name?: string } | string | undefined;
    return (typeof status === "string" ? status : status?.name) === PROPERTIES_CHOICES.status.active.name;
  });
  if (active.length === 0) {
    return { ok: false, reason: `Airbnb ID ${airbnbRoomId} belongs only to a closed unit` };
  }
  if (active.length > 1) {
    return { ok: false, reason: `Ambiguous: ${active.length} active properties share Airbnb ID ${airbnbRoomId}` };
  }
  return { ok: true, property: active[0] };
}

/**
 * Test mode for automatic unit assignment: works out which unit it would pick
 * and records it in "Assignment Log". It changes no booking, trip or calendar
 * and can never fail a booking. Runs only when
 * UNIT_ASSIGNMENT=test is set and the unit's group is set to "Test". Runs after
 * the booking is saved, ignoring the booking's own trip and calendar event.
 */
const UNIT_ASSIGNMENT_TIME_LIMIT_MS = 8_000;

async function withTimeLimit<V>(work: () => Promise<V>): Promise<V> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeLimit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("took too long")), UNIT_ASSIGNMENT_TIME_LIMIT_MS);
  });
  try {
    return await Promise.race([work(), timeLimit]);
  } finally {
    clearTimeout(timer);
  }
}

async function saveAssignmentLog(booking: ParsedBooking, report: AssignmentReport): Promise<string | null> {
  try {
    return (await createRecord(TABLES.assignmentLog, assignmentLogFields(booking.confirmationCode, report))).id;
  } catch (err) {
    console.error(`unit assignment log not saved for ${booking.confirmationCode}: ${(err as Error).message}`);
    return null;
  }
}

function assignmentRequest(booking: ParsedBooking, bookedCode: string) {
  return {
    bookedCode,
    checkIn: toAirtableDateString(booking.checkIn),
    checkOut: toAirtableDateString(booking.checkoutExclusive),
    confirmationCode: booking.confirmationCode,
  };
}

type LivePlan = {
  /** The unit that gets the trip. */
  property: AirtableRecord;
  /** False when no unit is free: nothing goes on a calendar. */
  block: boolean;
  tripNote: string;
  messages: string[];
  /** Set when the team has to be asked, or told, which unit must be clean. */
  check?: { logId: string | null; report: AssignmentReport };
};

/**
 * Posts to the check-in topic and returns the line for the booking message.
 * Without a topic the booking message itself asks the team to confirm.
 */
async function checkWithTeam(
  region: Region,
  booking: ParsedBooking,
  chosen: string,
  check: NonNullable<LivePlan["check"]>
): Promise<string | null> {
  const { report, logId } = check;
  const request = assignmentRequest(booking, report.booked);
  const several = report.action === "ask-team";
  const fallback = several
    ? `🧹 <b>Cleaning not confirmed.</b> Free: ${report.free.join(", ")}. Holding ${chosen}: please confirm it is clean.`
    : null;
  if (!unitCheckEnabled(region)) return fallback;
  try {
    if (!several) {
      await sendUnitCheck(region, `🧹 Only <b>${chosen}</b> is free for ${request.checkIn}. It must be ready by 3 PM.`);
      return null;
    }
    if (!logId) return fallback;
    await askTeam(region, {
      logId,
      code: booking.confirmationCode,
      checkIn: request.checkIn,
      checkOut: request.checkOut,
      held: chosen,
      free: report.free,
      leaving: report.guestLeavesToday,
    });
    return `🧹 Holding ${chosen}. Asked in the check-in topic which villa is clean.`;
  } catch (err) {
    console.error(`unit check not sent for ${booking.confirmationCode}: ${(err as Error).message}`);
    return fallback;
  }
}

/**
 * Live mode: picks the unit before anything is written. Runs only when
 * UNIT_ASSIGNMENT=live and the unit's group is "Live"; otherwise returns null
 * and the booking stays on the booked unit. If the check itself fails, the
 * booked unit is kept and the team is told.
 */
async function planLiveAssignment(booking: ParsedBooking, booked: AirtableRecord): Promise<LivePlan | null> {
  if (process.env.UNIT_ASSIGNMENT !== "live") return null;
  const bookedCode = booked.fields[PROPERTIES_FIELDS.code] as string | undefined;
  if (!bookedCode) return null;

  const keep = (message: string): LivePlan => ({ property: booked, block: true, tripNote: "", messages: [message] });
  let group: UnitGroup | null = null;
  try {
    return await withTimeLimit(async () => {
      group = await findUnitGroup(bookedCode);
      if (group?.mode !== "Live") return null;

      const report = await evaluateAssignment(assignmentRequest(booking, bookedCode), group);
      console.log(JSON.stringify({ unitAssignment: { confirmationCode: booking.confirmationCode, ...summariseAssignment(report) } }));
      const logId = await saveAssignmentLog(booking, report);

      if (report.action === "no-unit" || !report.chosen) {
        const unread = report.unavailable.filter((u) => u.why === "calendar could not be read").map((u) => u.code);
        // Not knowing is not the same as taken.
        if (unread.includes(bookedCode)) {
          return keep(`⚠️ The calendar for ${bookedCode} could not be read, so it was kept. Please check it is free.`);
        }
        return {
          property: booked,
          block: false,
          tripNote: " — NEEDS A UNIT",
          messages: [
            `🚨 <b>No unit of this type is free.</b> Nothing was blocked. Hari, please assign one.`,
            ...(unread.length ? [`⚠️ Could not check: ${unread.join(", ")}`] : []),
          ],
        };
      }

      const chosen = report.chosen;
      const property = chosen === bookedCode ? booked : await activeUnit(chosen);
      if (!property) return keep(`⚠️ ${chosen} could not be loaded, so ${bookedCode} was kept. Please check it is free.`);

      const messages: string[] = [];
      const check = report.action === "ask-team" || report.action === "only-one-free" ? { logId, report } : undefined;
      if (report.action === "only-one-free") messages.push(`🧹 ${chosen} is the only free unit. It must be ready by 3 PM.`);
      if (report.guestLeavesToday.includes(chosen)) messages.push(`🚪 A guest leaves ${chosen} on the arrival day.`);
      if (chosen === bookedCode) return { property, block: true, tripNote: "", messages, check };

      const first = booking.guestName.split(" ")[0];
      messages.push(
        `🔀 <b>Moved from ${bookedCode} to ${chosen}</b>`,
        `👉 Block ${chosen} on Airbnb now: calendars take up to 3 hours.`,
        `✉️ For the guest, send it yourself: "Hi ${first}, your stay from ${formatDateLong(booking.checkIn)} to ` +
          `${formatDateLong(booking.checkoutExclusive)} will be in unit ${chosen}, the same type as the one you booked."`
      );
      return { property, block: true, tripNote: ` — assigned ${chosen} (booked ${bookedCode})`, messages, check };
    });
  } catch (err) {
    console.error(`unit assignment failed for ${booking.confirmationCode}: ${(err as Error).message}`);
    // Say nothing for groups that aren't live.
    return (group as UnitGroup | null)?.mode === "Live"
      ? keep(`⚠️ Could not check the other units, so ${bookedCode} was kept. Please check it is free.`)
      : null;
  }
}

/** Records what would be chosen; changes nothing. */
async function previewUnitAssignment(booking: ParsedBooking, property: AirtableRecord) {
  if (process.env.UNIT_ASSIGNMENT !== "test" && process.env.UNIT_ASSIGNMENT !== "live") return null;
  const work = async () => {
    const bookedCode = property.fields[PROPERTIES_FIELDS.code] as string | undefined;
    if (!bookedCode) return null;
    const group = await findUnitGroup(bookedCode);
    if (group?.mode !== "Test") return null;

    const report = await evaluateAssignment(assignmentRequest(booking, bookedCode), group);
    const summary = summariseAssignment(report);
    console.log(JSON.stringify({ unitAssignmentTest: { confirmationCode: booking.confirmationCode, ...summary } }));
    await saveAssignmentLog(booking, report);
    return summary;
  };
  try {
    return await withTimeLimit(work);
  } catch (err) {
    console.error(`unit assignment test failed for ${booking.confirmationCode}: ${(err as Error).message}`);
    return null;
  }
}

/**
 * A run can save the trip and then fail to write the calendar. The retry finds
 * the trip, so add the missing block here. It goes on the trip's own unit, since
 * guests get moved. Returns null when there is nothing to repair.
 */
async function repairMissingCalendarBlock(
  booking: ParsedBooking,
  trip: AirtableRecord
): Promise<ProcessResult | null> {
  const status = trip.fields[MASTER_TRIPS_FIELDS.inquiryStatus] as { name?: string } | string | undefined;
  const statusName = typeof status === "string" ? status : status?.name;
  if (statusName !== "Paid and confirmed" && statusName !== "Checked-In") return null;
  const comments = String(trip.fields[MASTER_TRIPS_FIELDS.comments] ?? "");
  if (comments.includes("NEEDS A UNIT")) return null;
  const moved = comments.match(/assigned (\S+) \(booked (\S+?)\)/);

  const checkIn = toAirtableDateString(booking.checkIn);
  const checkOut = toAirtableDateString(booking.checkoutExclusive);
  if (trip.fields[MASTER_TRIPS_FIELDS.arrivalDate] !== checkIn) return null;
  if (trip.fields[MASTER_TRIPS_FIELDS.checkoutDate] !== checkOut) return null;

  const links = (trip.fields[MASTER_TRIPS_FIELDS.property] as (string | { id: string })[] | undefined) ?? [];
  if (links.length !== 1) return null;
  const property = await getRecord(TABLES.properties, typeof links[0] === "string" ? links[0] : links[0].id);
  const calendarId = property?.fields[PROPERTIES_FIELDS.googleCalendarId] as string | undefined;
  if (!property || !calendarId) return null;
  if (await findExistingBookingEvent(calendarId, booking.confirmationCode)) return null;

  const region = extractCityRegion(property.fields[PROPERTIES_FIELDS.city]);
  const giveUp = async (reason: string): Promise<ProcessResult> => {
    await notifySkippedBooking(booking, reason, region);
    return { outcome: "skipped", reason, retryable: true, detail: { tripRecordId: trip.id } };
  };

  const others = await listEventsBetween(calendarId, checkIn, checkOut);
  if (others.some((e) => e.status !== "cancelled")) {
    return giveUp("The trip is saved but has no calendar block of its own, and those nights already have an entry. Please check the calendar.");
  }

  let eventId: string;
  try {
    const guestNoun = booking.numberOfGuests === 1 ? "guest" : "guests";
    const created = await createAllDayBookingEvent({
      calendarId,
      summary: `${booking.guestName} | Airbnb | ${booking.confirmationCode} (${booking.numberOfGuests} ${guestNoun})`,
      checkIn: booking.checkIn,
      checkoutExclusive: booking.checkoutExclusive,
    });
    eventId = created.id!;
  } catch (err) {
    return giveUp(`The trip is saved but the calendar could not be blocked. Please block it by hand. (${(err as Error).message})`);
  }

  // The first run stopped before its notification, so send it now.
  let notificationNote = "not sent";
  if (region) {
    try {
      const title = (property.fields[PROPERTIES_FIELDS.airbnbListingTitle] as string) || booking.airbnbRoomId;
      const code = extractPropertyCode(property.fields[PROPERTIES_FIELDS.internalListingName]);
      await sendBookingNotification(
        region,
        buildNotificationText(
          booking,
          title,
          code,
          { blocked: true, note: "" },
          null,
          "calendar block added on a retry",
          moved ? [`🔀 <b>Moved from ${moved[2]} to ${moved[1]}</b>`, `👉 Block ${moved[1]} on Airbnb now.`] : []
        )
      );
      notificationNote = `sent to ${region} Telegram group`;
    } catch (err) {
      notificationNote = `failed: ${(err as Error).message}`;
    }
  }
  return {
    outcome: "processed",
    reason: `Trip already existed; missing calendar block added; Telegram notification ${notificationNote}`,
    detail: { tripRecordId: trip.id, eventId, calendarId },
  };
}

/** Digit-suffix comparison key: tolerant of country-code / trunk-prefix differences across stored formats. */
function phoneComparisonKey(e164: string): string {
  return e164.replace(/\D/g, "").slice(-9);
}

async function findCrmContactByPhone(normalizedPhone: string): Promise<AirtableRecord | null> {
  const key = phoneComparisonKey(normalizedPhone);
  const candidates = await listRecords(TABLES.crm, {
    filterByFormula: `NOT({${CRM_FIELDS.phoneNumber}} = "")`,
    fields: [CRM_FIELDS.phoneNumber, CRM_FIELDS.firstName, CRM_FIELDS.lastName],
  });

  for (const record of candidates) {
    const raw = record.fields[CRM_FIELDS.phoneNumber];
    if (typeof raw !== "string") continue;
    const normalized = normalizePhone(raw);
    if (normalized && phoneComparisonKey(normalized) === key) return record;
  }
  return null;
}

function splitGuestName(fullName: string): { firstName: string; lastName: string } {
  const parts = fullName.trim().split(/\s+/);
  if (parts.length === 1) return { firstName: parts[0], lastName: "" };
  return { firstName: parts.slice(0, -1).join(" "), lastName: parts[parts.length - 1] };
}

/**
 * Exact, case-insensitive First+Last Name match. Used only when the Airbnb
 * phone lookup couldn't produce a number — a coarser signal than phone, so a
 * name collision (>1 match) is treated as genuinely ambiguous and skipped
 * rather than guessed.
 */
async function findCrmContactsByName(
  firstName: string,
  lastName: string
): Promise<AirtableRecord[]> {
  const formula =
    `AND(LOWER({${CRM_FIELDS.firstName}}) = "${escapeFormulaString(firstName.toLowerCase())}", ` +
    `LOWER({${CRM_FIELDS.lastName}}) = "${escapeFormulaString(lastName.toLowerCase())}")`;
  return listRecords(TABLES.crm, {
    filterByFormula: formula,
    fields: [CRM_FIELDS.firstName, CRM_FIELDS.lastName, CRM_FIELDS.phoneNumber],
  });
}

type CrmResolution =
  | {
      ok: true;
      crmContactId: string;
      isRepeat: boolean;
      matchedBy: "phone" | "name-new" | "name-existing";
      phone: string | null;
      /** Why the Airbnb phone lookup didn't produce a number, when it didn't. Surfaced in logs/notifications so this never requires guesswork. */
      phoneLookupFailureReason: string | null;
    }
  | { ok: false; reason: string };

async function resolveCrmContact(booking: ParsedBooking): Promise<CrmResolution> {
  const phoneLookup = await fetchGuestPhoneFromAirbnb(booking.confirmationCode);
  const normalizedPhone = phoneLookup.ok ? normalizePhone(phoneLookup.phone) : null;
  const phoneLookupFailureReason = phoneLookup.ok
    ? normalizedPhone
      ? null
      : `Airbnb returned a phone number that failed to normalize: "${phoneLookup.phone}"`
    : phoneLookup.reason;

  if (normalizedPhone) {
    const existing = await findCrmContactByPhone(normalizedPhone);
    if (existing) {
      return {
        ok: true,
        crmContactId: existing.id,
        isRepeat: true,
        matchedBy: "phone",
        phone: normalizedPhone,
        phoneLookupFailureReason: null,
      };
    }
    const { firstName, lastName } = splitGuestName(booking.guestName);
    const created = await createRecord(TABLES.crm, {
      [CRM_FIELDS.firstName]: firstName,
      [CRM_FIELDS.lastName]: lastName,
      [CRM_FIELDS.phoneNumber]: normalizedPhone,
      [CRM_FIELDS.initialContactPoint]: CRM_CHOICES.initialContactPoint.airbnb.name,
    });
    await verifyRecordPersisted(TABLES.crm, created.id, {
      [CRM_FIELDS.firstName]: firstName,
      [CRM_FIELDS.phoneNumber]: normalizedPhone,
    });
    return {
      ok: true,
      crmContactId: created.id,
      isRepeat: false,
      matchedBy: "phone",
      phone: normalizedPhone,
      phoneLookupFailureReason: null,
    };
  }

  // Phone unavailable (scraper not configured, session expired, or no match found) — fall back to name.
  const { firstName, lastName } = splitGuestName(booking.guestName);
  const nameMatches = await findCrmContactsByName(firstName, lastName);

  if (nameMatches.length > 1) {
    return {
      ok: false,
      reason:
        `Phone unavailable (${phoneLookupFailureReason}) and ` +
        `${nameMatches.length} CRM contacts share the name "${booking.guestName}" — ambiguous, cannot link safely`,
    };
  }

  if (nameMatches.length === 1) {
    const existingPhone = nameMatches[0].fields[CRM_FIELDS.phoneNumber];
    return {
      ok: true,
      crmContactId: nameMatches[0].id,
      isRepeat: true,
      matchedBy: "name-existing",
      phone: typeof existingPhone === "string" ? existingPhone : null,
      phoneLookupFailureReason,
    };
  }

  const created = await createRecord(TABLES.crm, {
    [CRM_FIELDS.firstName]: firstName,
    [CRM_FIELDS.lastName]: lastName,
    [CRM_FIELDS.initialContactPoint]: CRM_CHOICES.initialContactPoint.airbnb.name,
  });
  await verifyRecordPersisted(TABLES.crm, created.id, {
    [CRM_FIELDS.firstName]: firstName,
    [CRM_FIELDS.lastName]: lastName,
  });
  return {
    ok: true,
    crmContactId: created.id,
    isRepeat: false,
    matchedBy: "name-new",
    phone: null,
    phoneLookupFailureReason,
  };
}

function toAirtableDateString(date: Date): string {
  return date.toISOString().slice(0, 10);
}

/** "SND 1906 | 1BR | 55SQ | 19F | SV | PT" -> "SND-1906" */
function extractPropertyCode(internalListingName: unknown): string | null {
  if (typeof internalListingName !== "string" || !internalListingName.trim()) return null;
  const firstSegment = internalListingName.split("|")[0].trim();
  return firstSegment.replace(/\s+/, "-") || null;
}

function formatDateLong(date: Date): string {
  return date.toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" });
}

function nightsBetween(checkIn: Date, checkoutExclusive: Date): number {
  return Math.round((checkoutExclusive.getTime() - checkIn.getTime()) / 86_400_000);
}

/**
 * Airtable's API always returns a singleSelect as {id, name, color} here
 * (this base is queried with returnFieldsByFieldId, which doesn't change
 * that) — never the bare "Pattaya"/"Phuket" string. Comparing the raw field
 * value against those strings directly silently matches nothing.
 */
function extractCityRegion(value: unknown): Region | null {
  const name = value && typeof value === "object" && "name" in (value as any) ? (value as any).name : value;
  return name === "Pattaya" || name === "Phuket" ? (name as Region) : null;
}

/** Best-effort fan-out; a notification failure never affects processing or labeling. */
async function broadcastToRegions(region: Region | null, text: string): Promise<void> {
  const regions: Region[] = region ? [region] : ["Pattaya", "Phuket"];
  for (const r of regions) {
    try {
      await sendBookingNotification(r, text);
    } catch {
      // swallowed — see function comment
    }
  }
}

function buildSkippedNotificationText(booking: ParsedBooking, reason: string): string {
  const guestNoun = booking.numberOfGuests === 1 ? "guest" : "guests";
  const nights = nightsBetween(booking.checkIn, booking.checkoutExclusive);
  const shortReason = reason.length > 300 ? `${reason.slice(0, 300)}…` : reason;
  return [
    `⚠️ <b>Booking Needs Attention</b>`,
    "",
    `👤 ${booking.guestName}`,
    `📅 ${formatDateLong(booking.checkIn)} → ${formatDateLong(booking.checkoutExclusive)} · ${nights} nights`,
    `👥 ${booking.numberOfGuests} ${guestNoun}`,
    `🔖 ${booking.confirmationCode}`,
    `🔗 Airbnb room ID: ${booking.airbnbRoomId}`,
    "",
    `❌ Not processed: ${shortReason}`,
  ].join("\n");
}

async function notifySkippedBooking(booking: ParsedBooking, reason: string, region: Region | null): Promise<void> {
  await broadcastToRegions(region, buildSkippedNotificationText(booking, reason));
}

/** For emails that failed to parse at all — no ParsedBooking exists yet, so this only has the subject line and the parse failure reason. */
export async function notifyUnparsedBookingEmail(subject: string, reason: string): Promise<void> {
  const text = [
    `⚠️ <b>Booking Needs Attention</b>`,
    "",
    `✉️ ${subject}`,
    "",
    `❌ Could not parse this email: ${reason}`,
  ].join("\n");
  await broadcastToRegions(null, text);
}

export async function processBooking(booking: ParsedBooking): Promise<ProcessResult> {
  const existingTrip = await findExistingTripByConfirmationCode(booking.confirmationCode);
  if (existingTrip) {
    const repaired = await repairMissingCalendarBlock(booking, existingTrip);
    if (repaired) return repaired;
    return {
      outcome: "processed",
      reason: "Booking already exists in Master Trips (confirmation-code dedup match)",
      detail: { tripRecordId: existingTrip.id },
    };
  }

  const propertyResult = await resolveProperty(booking.airbnbRoomId);
  if (!propertyResult.ok) {
    await notifySkippedBooking(booking, propertyResult.reason, null);
    return { outcome: "skipped", reason: propertyResult.reason, retryable: true };
  }
  const bookedProperty = propertyResult.property;

  const crmResolution = await resolveCrmContact(booking);
  if (!crmResolution.ok) {
    const region = extractCityRegion(bookedProperty.fields[PROPERTIES_FIELDS.city]);
    await notifySkippedBooking(booking, crmResolution.reason, region);
    return { outcome: "skipped", reason: crmResolution.reason, retryable: true };
  }
  const crmContactId = crmResolution.crmContactId;
  const inquiryType = crmResolution.isRepeat
    ? MASTER_TRIPS_CHOICES.inquiryType.repeat.name
    : MASTER_TRIPS_CHOICES.inquiryType.fresh.name;

  const plan = await planLiveAssignment(booking, bookedProperty);
  const property = plan?.property ?? bookedProperty;

  // The title of the listing the guest booked, even if they are given another unit.
  const listingTitle = (bookedProperty.fields[PROPERTIES_FIELDS.airbnbListingTitle] as string) || booking.airbnbRoomId;
  const comments =
    `Airbnb booking ${booking.confirmationCode} — ${booking.guestName} — ${listingTitle} — ` +
    `${toAirtableDateString(booking.checkIn)} to ${toAirtableDateString(booking.checkoutExclusive)}` +
    (plan?.tripNote ?? "");

  const tripFields: Record<string, unknown> = {
    [MASTER_TRIPS_FIELDS.property]: [property.id],
    [MASTER_TRIPS_FIELDS.bookingChannel]: MASTER_TRIPS_CHOICES.bookingChannel.airbnb.name,
    [MASTER_TRIPS_FIELDS.arrivalDate]: toAirtableDateString(booking.checkIn),
    [MASTER_TRIPS_FIELDS.checkoutDate]: toAirtableDateString(booking.checkoutExclusive),
    [MASTER_TRIPS_FIELDS.paymentStatus]: MASTER_TRIPS_CHOICES.paymentStatus.fullyPaid.name,
    [MASTER_TRIPS_FIELDS.numberOfGuests]: booking.numberOfGuests,
    // MASTER_TRIPS_FIELDS.guestContact ("Guest Contact") was deleted from the
    // base sometime after initial setup — see README "2026-08-03 incident".
    // Guest name is folded into Comments below until a replacement field is chosen.
    [MASTER_TRIPS_FIELDS.comments]: comments,
    [MASTER_TRIPS_FIELDS.agreedCost]: booking.totalPaidThb,
    [MASTER_TRIPS_FIELDS.actualAmountPaid]: booking.totalPaidThb,
    [MASTER_TRIPS_FIELDS.inquiryStatus]: MASTER_TRIPS_CHOICES.inquiryStatus.paidAndConfirmed.name,
    [MASTER_TRIPS_FIELDS.inquiryFrom]: MASTER_TRIPS_CHOICES.inquiryFrom.customer.name,
    [MASTER_TRIPS_FIELDS.inquiryType]: inquiryType,
    [MASTER_TRIPS_FIELDS.crmContact]: [crmContactId],
  };

  const createdTrip = await createRecord(TABLES.masterTrips, tripFields);
  await verifyRecordPersisted(TABLES.masterTrips, createdTrip.id, {
    [MASTER_TRIPS_FIELDS.property]: [property.id],
    [MASTER_TRIPS_FIELDS.comments]: comments,
    [MASTER_TRIPS_FIELDS.crmContact]: [crmContactId],
  });

  const calendarId = property.fields[PROPERTIES_FIELDS.googleCalendarId] as string | undefined;
  let calendarOutcome: { blocked: boolean; eventId?: string; note: string };

  const stillFree =
    !plan?.block ||
    !calendarId ||
    property.id === bookedProperty.id ||
    (await unitIsFree(
      property.id,
      calendarId,
      toAirtableDateString(booking.checkIn),
      toAirtableDateString(booking.checkoutExclusive),
      booking.confirmationCode
    ));

  if (plan && !plan.block) {
    calendarOutcome = { blocked: false, note: "calendar not blocked — no unit is free" };
  } else if (!stillFree) {
    calendarOutcome = { blocked: false, note: "calendar not blocked — the chosen unit was just taken" };
    plan!.messages.push("🚨 The chosen unit was taken a moment ago. Nothing was blocked. Please assign one by hand.");
  } else if (!calendarId) {
    calendarOutcome = { blocked: false, note: "calendar block skipped — property has no Google Calendar ID on file" };
  } else {
    const existingEvent = await findExistingBookingEvent(calendarId, booking.confirmationCode);
    if (existingEvent) {
      calendarOutcome = { blocked: true, eventId: existingEvent.id!, note: "calendar event already existed (dedup match)" };
    } else {
      const guestNoun = booking.numberOfGuests === 1 ? "guest" : "guests";
      const summary = `${booking.guestName} | Airbnb | ${booking.confirmationCode} (${booking.numberOfGuests} ${guestNoun})`;
      const createdEvent = await createAllDayBookingEvent({
        calendarId,
        summary,
        checkIn: booking.checkIn,
        checkoutExclusive: booking.checkoutExclusive,
      });

      const verifiedEvent = await getEventById(calendarId, createdEvent.id!);
      if (verifiedEvent.status !== "confirmed") {
        throw new Error(
          `Calendar event ${createdEvent.id} for trip ${createdTrip.id} did not verify as confirmed (status: ${verifiedEvent.status})`
        );
      }
      calendarOutcome = { blocked: true, eventId: createdEvent.id!, note: "calendar block created and verified" };
    }
  }

  const region = extractCityRegion(property.fields[PROPERTIES_FIELDS.city]);
  if (plan?.check && region && calendarOutcome.blocked) {
    const chosen = String(property.fields[PROPERTIES_FIELDS.code]);
    const line = await checkWithTeam(region, booking, chosen, plan.check);
    if (line) plan.messages.unshift(line);
  }
  let notificationNote = "not sent — property has no City set";
  if (region) {
    try {
      const propertyCode = extractPropertyCode(property.fields[PROPERTIES_FIELDS.internalListingName]);
      await sendBookingNotification(
        region,
        buildNotificationText(
          booking,
          listingTitle,
          propertyCode,
          calendarOutcome,
          crmResolution.phone,
          crmResolution.phoneLookupFailureReason,
          plan?.messages
        )
      );
      notificationNote = `sent to ${region} Telegram group`;
    } catch (err) {
      // Notification failures never undo a successful trip/calendar creation — just log it.
      notificationNote = `failed: ${(err as Error).message}`;
    }
  }

  // Last, so a slow calendar read can never leave a booking half saved.
  const unitAssignmentTest = plan ? null : await previewUnitAssignment(booking, bookedProperty);

  return {
    outcome: "processed",
    reason: `Master Trips record created; ${calendarOutcome.note}; Telegram notification ${notificationNote}`,
    detail: {
      tripRecordId: createdTrip.id,
      eventId: calendarOutcome.eventId,
      calendarId,
      crmMatchedBy: crmResolution.matchedBy,
      phoneLookupFailureReason: crmResolution.phoneLookupFailureReason,
      region,
      notificationNote,
      ...(unitAssignmentTest ? { unitAssignmentTest } : {}),
    },
  };
}

function buildNotificationText(
  booking: ParsedBooking,
  listingTitle: string,
  propertyCode: string | null,
  calendarOutcome: { blocked: boolean; note: string },
  phone: string | null,
  phoneLookupFailureReason: string | null,
  assignmentMessages: string[] = []
): string {
  const guestNoun = booking.numberOfGuests === 1 ? "guest" : "guests";
  const nights = nightsBetween(booking.checkIn, booking.checkoutExclusive);
  const propertyLine = propertyCode ? `🏠 <b>${propertyCode}</b> — ${listingTitle}` : `🏠 ${listingTitle}`;
  // Safety net: whatever produced this reason should already be short (see
  // airbnbScraper.ts summarizeGraphQlError), but never let a notification
  // balloon into a wall of text regardless of where the reason came from.
  const reason = phoneLookupFailureReason ?? "unknown reason";
  const shortReason = reason.length > 200 ? `${reason.slice(0, 200)}…` : reason;
  const phoneLine = phone ? `📞 Phone: ${phone}` : `📞 Phone: not available (${shortReason})`;

  return [
    `🏝️ <b>New Airbnb Booking</b>`,
    "",
    `👤 ${booking.guestName}`,
    propertyLine,
    `📅 ${formatDateLong(booking.checkIn)} → ${formatDateLong(booking.checkoutExclusive)} · ${nights} nights`,
    `👥 ${booking.numberOfGuests} ${guestNoun}`,
    `🔖 ${booking.confirmationCode}`,
    "",
    "✅ Trip created",
    calendarOutcome.blocked ? "✅ Calendar blocked" : "⚠️ Calendar NOT blocked",
    ...assignmentMessages,
    phoneLine,
    "👥 Create group with guest",
  ].join("\n");
}
