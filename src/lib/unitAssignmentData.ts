/**
 * Reads what the unit-assignment logic needs (groups, active units, calendars,
 * confirmed trips). Read-only: nothing here writes to any system.
 */
import { listRecords, escapeFormulaString, type AirtableRecord } from "./airtable";
import { listEventsBetween } from "./calendar";
import {
  TABLES,
  MASTER_TRIPS_FIELDS,
  PROPERTIES_FIELDS,
  PROPERTIES_CHOICES,
  UNIT_GROUPS_FIELDS,
  ASSIGNMENT_LOG_FIELDS,
} from "./schema";
import { assignUnit, bangkokDate, overlaps, type Block, type Decision, type Unit } from "./unitAssignment";

export type UnitGroup = { name: string; codes: string[]; mode: "Off" | "Test" | "Live" };

/** How far past checkout to look for the next booking. */
const LOOKAHEAD_DAYS = 365;

function selectName(value: unknown): string {
  if (value && typeof value === "object" && "name" in value) return String((value as { name: unknown }).name);
  return typeof value === "string" ? value : "";
}

const toMode = (name: string): UnitGroup["mode"] => (name === "Test" || name === "Live" ? name : "Off");

/** The group listing this unit code, or null. Hari edits these in the "Unit Groups" table. */
export async function findUnitGroup(code: string): Promise<UnitGroup | null> {
  const records = await listRecords(TABLES.unitGroups);
  for (const record of records) {
    const codes = String(record.fields[UNIT_GROUPS_FIELDS.units] ?? "")
      .split(/[,\n]/)
      .map((c) => c.trim())
      .filter(Boolean);
    if (!codes.includes(code)) continue;
    return {
      name: String(record.fields[UNIT_GROUPS_FIELDS.group] ?? ""),
      codes,
      mode: toMode(selectName(record.fields[UNIT_GROUPS_FIELDS.mode])),
    };
  }
  return null;
}

async function activeProperties(codes: string[]): Promise<AirtableRecord[]> {
  const anyCode = codes
    .map((c) => `{${PROPERTIES_FIELDS.code}} = "${escapeFormulaString(c)}"`)
    .join(", ");
  return listRecords(TABLES.properties, {
    filterByFormula: `AND({${PROPERTIES_FIELDS.status}} = "${PROPERTIES_CHOICES.status.active.name}", OR(${anyCode}))`,
    fields: [PROPERTIES_FIELDS.code, PROPERTIES_FIELDS.googleCalendarId],
  });
}

/** Confirmed trips overlapping the stay, keyed by property record ID. */
async function confirmedTrips(
  checkIn: string,
  checkOut: string,
  ignoreCode: string | undefined
): Promise<Map<string, Block[]>> {
  const status = `{${MASTER_TRIPS_FIELDS.inquiryStatus}}`;
  const records = await listRecords(TABLES.masterTrips, {
    filterByFormula:
      `AND(OR(${status} = "Paid and confirmed", ${status} = "Checked-In"), ` +
      `IS_BEFORE({${MASTER_TRIPS_FIELDS.arrivalDate}}, "${checkOut}"), ` +
      `IS_AFTER({${MASTER_TRIPS_FIELDS.checkoutDate}}, "${checkIn}"))`,
    fields: [
      MASTER_TRIPS_FIELDS.property,
      MASTER_TRIPS_FIELDS.arrivalDate,
      MASTER_TRIPS_FIELDS.checkoutDate,
      MASTER_TRIPS_FIELDS.comments,
    ],
  });

  const byProperty = new Map<string, Block[]>();
  for (const record of records) {
    const comments = String(record.fields[MASTER_TRIPS_FIELDS.comments] ?? "");
    if (ignoreCode && comments.includes(ignoreCode)) continue;
    const block: Block = {
      start: String(record.fields[MASTER_TRIPS_FIELDS.arrivalDate]),
      end: String(record.fields[MASTER_TRIPS_FIELDS.checkoutDate]),
      label: `trip ${record.id}`,
    };
    const links = (record.fields[MASTER_TRIPS_FIELDS.property] as (string | { id: string })[] | undefined) ?? [];
    for (const link of links) {
      const propertyId = typeof link === "string" ? link : link.id;
      byProperty.set(propertyId, [...(byProperty.get(propertyId) ?? []), block]);
    }
  }
  return byProperty;
}

/**
 * Every event on the calendar counts as booked, whether Google shows it as
 * "Busy" or "Free". All-day events end on the checkout date.
 */
async function calendarBlocks(
  calendarId: string,
  from: string,
  to: string,
  ignoreCode: string | undefined
): Promise<Block[]> {
  const blocks: Block[] = [];
  for (const event of await listEventsBetween(calendarId, from, to)) {
    if (event.status === "cancelled") continue;
    if (ignoreCode && event.summary?.includes(ignoreCode)) continue;
    const holdExpires = event.extendedProperties?.private?.holdExpiresAt;
    if (holdExpires && Date.parse(holdExpires) <= Date.now()) continue;
    const start = event.start?.date ?? (event.start?.dateTime && bangkokDate(new Date(event.start.dateTime)));
    let end = event.end?.date ?? (event.end?.dateTime && bangkokDate(new Date(event.end.dateTime)));
    if (!start || !end) continue;
    // A same-day timed entry still takes that night.
    if (end <= start) end = new Date(Date.parse(start) + 86_400_000).toISOString().slice(0, 10);
    // The title is deliberately not kept: it holds guest names and payment notes.
    blocks.push({ start, end, label: "calendar booking" });
  }
  return blocks;
}

export type AssignmentRequest = {
  bookedCode: string;
  checkIn: string;
  checkOut: string;
  /** Airbnb confirmation code, so a booking never counts against itself. */
  confirmationCode?: string;
  now?: Date;
};

export type AssignmentReport = Decision & {
  booked: string;
  group: string | null;
  checkIn: string;
  checkOut: string;
  evaluatedAt: string;
};

export async function evaluateAssignment(
  request: AssignmentRequest,
  knownGroup?: UnitGroup | null
): Promise<AssignmentReport> {
  const { bookedCode, checkIn, checkOut, confirmationCode } = request;
  const now = request.now ?? new Date();
  const group = knownGroup !== undefined ? knownGroup : await findUnitGroup(bookedCode);
  const codes = group?.codes ?? [bookedCode];

  const properties = await activeProperties(codes);
  const trips = await confirmedTrips(checkIn, checkOut, confirmationCode);

  // Google leaves out events that end at the very start of the period, so begin a
  // day early to still see a guest who checks out on the arrival date.
  const earliest = bangkokDate(now) < checkIn ? bangkokDate(now) : checkIn;
  const from = new Date(Date.parse(earliest) - 86_400_000).toISOString().slice(0, 10);
  const to = new Date(Date.parse(checkOut) + LOOKAHEAD_DAYS * 86_400_000).toISOString().slice(0, 10);

  const units: Unit[] = await Promise.all(
    properties.map(async (property): Promise<Unit> => {
      const code = String(property.fields[PROPERTIES_FIELDS.code]);
      const calendarId = property.fields[PROPERTIES_FIELDS.googleCalendarId] as string | undefined;
      let blocks: Block[] | null = null;
      if (calendarId) {
        try {
          blocks = await calendarBlocks(calendarId, from, to, confirmationCode);
        } catch (err) {
          console.error(`unit assignment: calendar read failed for ${code}: ${(err as Error).message}`);
        }
      }
      return { code, blocks, trips: trips.get(property.id) ?? [] };
    })
  );

  const decision = assignUnit({
    bookedCode,
    units,
    grouped: Boolean(group),
    checkIn,
    checkOut,
    now,
  });

  // A code in the group that isn't an active unit is a typo or a closed unit.
  for (const code of codes) {
    if (!units.some((u) => u.code === code)) {
      decision.unavailable.push({ code, why: "not an active unit in Airtable" });
    }
  }

  return {
    ...decision,
    booked: bookedCode,
    group: group?.name ?? null,
    checkIn,
    checkOut,
    evaluatedAt: now.toISOString(),
  };
}

/** What may go into logs and the run summary: unit codes and the decision only. */
export function summariseAssignment(report: AssignmentReport) {
  const { group, booked, checkIn, checkOut, route, action, chosen, free, guestLeavesToday, evaluatedAt } = report;
  const disagreeing = report.disagreements.map((d) => d.split(":")[0]);
  return { group, booked, checkIn, checkOut, route, action, chosen, free, disagreeing, guestLeavesToday, evaluatedAt };
}

/** One row for the "Assignment Log" table. Reasons name units and dates, never guests. */
export function assignmentLogFields(confirmationCode: string, report: AssignmentReport): Record<string, unknown> {
  const F = ASSIGNMENT_LOG_FIELDS;
  const notFree = report.unavailable.map((u) => `${u.code}: ${u.why}`);
  const summary = summariseAssignment(report);
  return {
    [F.confirmationCode]: confirmationCode,
    [F.group]: report.group ?? "",
    [F.bookedUnit]: report.booked,
    [F.checkIn]: report.checkIn,
    [F.checkOut]: report.checkOut,
    [F.route]: report.route,
    [F.action]: report.action,
    [F.wouldChoose]: report.chosen ?? "",
    [F.freeUnits]: report.free.join(", "),
    [F.why]: [report.reason, ...(notFree.length ? ["Not free:", ...notFree] : [])].join("\n"),
    [F.disagreements]: summary.disagreeing.join(", "),
    [F.guestLeavesToday]: report.guestLeavesToday.join(", "),
    [F.checkedAt]: report.evaluatedAt,
  };
}

/** The active property with this unit code, with everything a booking needs. */
export async function activeUnit(code: string): Promise<AirtableRecord | null> {
  const matches = await listRecords(TABLES.properties, {
    filterByFormula:
      `AND({${PROPERTIES_FIELDS.status}} = "${PROPERTIES_CHOICES.status.active.name}", ` +
      `{${PROPERTIES_FIELDS.code}} = "${escapeFormulaString(code)}")`,
  });
  return matches.length === 1 ? matches[0] : null;
}

/** Free on the calendar and no confirmed trip, ignoring this booking itself. */
export async function unitIsFree(
  propertyId: string,
  calendarId: string,
  checkIn: string,
  checkOut: string,
  confirmationCode: string
): Promise<boolean> {
  const taken = (b: Block) => overlaps(b, checkIn, checkOut);
  if ((await calendarBlocks(calendarId, checkIn, checkOut, confirmationCode)).some(taken)) return false;
  const trips = await confirmedTrips(checkIn, checkOut, confirmationCode);
  return !(trips.get(propertyId) ?? []).some(taken);
}
