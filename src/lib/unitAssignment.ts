/**
 * Which unit should an Airbnb booking go to? Pure logic: no network, no writes.
 * Follows the 24 December 2026 build brief "Airbnb bookings: assign the right
 * unit automatically". Keep this file free of imports so `npm test` can run it.
 */

/** Same limit as the website's AI search (booking-engine calendar-fit). */
export const MAX_GAP_NIGHTS = 7;
/** At or under this many hours before 3 PM Bangkok on arrival day = last-minute. */
export const LAST_MINUTE_HOURS = 24;

/** Nights from `start` up to, not including, `end`. `end` is the checkout date. */
export type Block = { start: string; end: string; label: string };

export type Unit = {
  code: string;
  /** Everything on the unit's calendar, owner stays included. null = calendar could not be read. */
  blocks: Block[] | null;
  /** Confirmed trips in Airtable, used only to cross-check the calendar. */
  trips: Block[];
};

export type AssignmentInput = {
  bookedCode: string;
  /** Every unit of the booked unit's group, the booked one included. */
  units: Unit[];
  /** false when the booked unit belongs to no group. */
  grouped: boolean;
  checkIn: string;
  checkOut: string;
  now: Date;
};

export type Gaps = { code: string; before: number; after: number | null; fits: boolean };

export type Decision = {
  route: "advance" | "last-minute" | "not-grouped";
  action: "keep-booked" | "move" | "only-one-free" | "ask-team" | "no-unit";
  /** The unit to block. For "ask-team", the unit held while waiting for the answer. */
  chosen: string | null;
  reason: string;
  hoursToCheckIn: number;
  free: string[];
  unavailable: { code: string; why: string }[];
  /** Units skipped because Airtable and the calendar disagree. Report these. */
  disagreements: string[];
  /** Free units whose current guest checks out on the arrival date. */
  guestLeavesToday: string[];
  /** Free units, best calendar fit first. */
  ranking: Gaps[];
};

function dayNumber(date: string): number {
  return Math.round(Date.parse(`${date}T00:00:00Z`) / 86_400_000);
}

export function bangkokDate(at: Date): string {
  return new Date(at.getTime() + 7 * 3_600_000).toISOString().slice(0, 10);
}

export function hoursUntilCheckIn(checkIn: string, now: Date): number {
  return (Date.parse(`${checkIn}T15:00:00+07:00`) - now.getTime()) / 3_600_000;
}

export function overlaps(block: Block, checkIn: string, checkOut: string): boolean {
  return dayNumber(block.start) < dayNumber(checkOut) && dayNumber(checkIn) < dayNumber(block.end);
}

/**
 * Empty nights on each side of a free stay, counted the way the website does:
 * `before` starts at the previous checkout or today, whichever is later;
 * `after` is null when nothing is booked later (no gap to fill).
 */
export function gapsFor(blocks: Block[], checkIn: string, checkOut: string, today: string): Omit<Gaps, "code"> {
  const start = dayNumber(checkIn);
  const end = dayNumber(checkOut);
  let previousEnd = dayNumber(today);
  let nextStart = Infinity;
  for (const block of blocks) {
    if (dayNumber(block.end) <= start) previousEnd = Math.max(previousEnd, dayNumber(block.end));
    if (dayNumber(block.start) >= end) nextStart = Math.min(nextStart, dayNumber(block.start));
  }
  const before = Math.max(0, start - previousEnd);
  const after = nextStart === Infinity ? null : nextStart - end;
  return { before, after, fits: before <= MAX_GAP_NIGHTS && (after === null || after <= MAX_GAP_NIGHTS) };
}

export function assignUnit(input: AssignmentInput): Decision {
  const { bookedCode, units, grouped, checkIn, checkOut, now } = input;
  const hoursToCheckIn = hoursUntilCheckIn(checkIn, now);
  const today = bangkokDate(now);

  const unavailable: Decision["unavailable"] = [];
  const disagreements: string[] = [];
  const guestLeavesToday: string[] = [];
  const ranking: Gaps[] = [];

  for (const unit of units) {
    if (unit.blocks === null) {
      unavailable.push({ code: unit.code, why: "calendar could not be read" });
      continue;
    }
    const taken = unit.blocks.find((b) => overlaps(b, checkIn, checkOut));
    if (taken) {
      unavailable.push({ code: unit.code, why: `${taken.label} (${taken.start} to ${taken.end})` });
      continue;
    }
    const trip = unit.trips.find((t) => overlaps(t, checkIn, checkOut));
    if (trip) {
      const why = `calendar is free but Airtable has ${trip.label} (${trip.start} to ${trip.end})`;
      unavailable.push({ code: unit.code, why });
      disagreements.push(`${unit.code}: ${why}`);
      continue;
    }
    if (unit.blocks.some((b) => b.end === checkIn)) guestLeavesToday.push(unit.code);
    ranking.push({ code: unit.code, ...gapsFor(unit.blocks, checkIn, checkOut, today) });
  }

  ranking.sort(
    (a, b) =>
      Number(b.fits) - Number(a.fits) ||
      a.before + (a.after ?? 0) - (b.before + (b.after ?? 0)) ||
      Number(b.code === bookedCode) - Number(a.code === bookedCode) ||
      a.code.localeCompare(b.code)
  );

  const free = ranking.map((r) => r.code).sort();
  const booked = ranking.find((r) => r.code === bookedCode);
  const lastMinute = hoursToCheckIn <= LAST_MINUTE_HOURS;
  const route: Decision["route"] = !grouped ? "not-grouped" : lastMinute ? "last-minute" : "advance";

  const decide = (action: Decision["action"], chosen: string | null, reason: string): Decision => ({
    route,
    action,
    chosen,
    reason,
    hoursToCheckIn: Math.round(hoursToCheckIn * 10) / 10,
    free,
    unavailable,
    disagreements,
    guestLeavesToday,
    ranking,
  });

  if (!grouped) {
    return booked
      ? decide("keep-booked", bookedCode, "Unit has no group and is free.")
      : decide("no-unit", null, "Unit has no group and is not free. Alert the team.");
  }
  if (ranking.length === 0) {
    return decide("no-unit", null, "No unit of this type is free. Block nothing and alert the team.");
  }

  const best = ranking[0];
  if (lastMinute) {
    if (ranking.length === 1) return decide("only-one-free", best.code, "Only one unit of this type is free.");
    const held = booked ? bookedCode : best.code;
    return decide("ask-team", held, `${ranking.length} units are free. Ask which one is clean; hold ${held} meanwhile.`);
  }

  if (booked?.fits) {
    return decide("keep-booked", bookedCode, "Booked unit is free with 7 or fewer empty nights on each side.");
  }
  const gaps = `${best.before} empty nights before, ${best.after === null ? "nothing booked after" : `${best.after} after`}`;
  return best.code === bookedCode
    ? decide("keep-booked", bookedCode, `Booked unit is still the best calendar fit (${gaps}).`)
    : decide("move", best.code, `Best calendar fit: ${gaps}.`);
}
