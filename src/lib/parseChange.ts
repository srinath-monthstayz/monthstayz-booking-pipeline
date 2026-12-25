/**
 * Reads Airbnb's cancellation and change emails. Pure functions, no imports.
 *
 * A date change arrives as two emails: "<name> wants to change their
 * reservation" has the old and new dates but no confirmation code, and
 * "Reservation updated" has the code but no dates. They are paired here.
 */

export type ChangeEmail =
  | { kind: "cancelled"; code: string }
  /** byHost: the host asked for the change and the guest accepted it. */
  | { kind: "updated"; code: string; byHost: boolean };

export type Stay = { checkIn: string; checkOut: string };

export type ChangeRequest = {
  guestFirstName: string;
  receivedAt: string;
  dates: { from: Stay; to: Stay } | null;
  /** True only when the request is plainly about the number of guests alone. */
  guestsOnly: boolean;
};

export type DateChange =
  | { status: "apply"; to: Stay }
  | { status: "already-applied" }
  | { status: "no-date-change" }
  | { status: "unknown" };

/** A request older than this can't be the one that was just accepted. */
const REQUEST_WINDOW_MS = 3 * 86_400_000;

export function parseChangeEmail(email: { subject: string; text: string }): ChangeEmail | null {
  const cancelled = email.subject.match(
    /^(?:Canceled: Reservation (HM[A-Z0-9]{6,10})\b|Reservation (HM[A-Z0-9]{6,10}) has been canceled)/i
  );
  if (cancelled) return { kind: "cancelled", code: (cancelled[1] ?? cancelled[2]).toUpperCase() };

  const byHost = /reservation change was accepted/i.test(email.subject);
  if (!byHost && !/^Reservation updated\b/i.test(email.subject)) return null;
  const code = email.text.match(/reservations\/details\/(HM[A-Z0-9]{6,10})/);
  return code ? { kind: "updated", code: code[1], byHost } : null;
}

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

function isoDate(month: string, day: string, year: string): string | null {
  const index = MONTHS.indexOf(month.slice(0, 3).toLowerCase());
  if (index < 0) return null;
  return `${year}-${String(index + 1).padStart(2, "0")}-${day.padStart(2, "0")}`;
}

const DATE = "([A-Za-z]{3,9}) (\\d{1,2}), (\\d{4})";
const RANGE = `${DATE}\\s*[-–—]\\s*${DATE}`;

export function parseChangeRequest(email: { subject: string; text: string; receivedAt: string }): ChangeRequest | null {
  const who = email.subject.match(/^(.+?) wants to change their reservation/i);
  if (!who) return null;

  const text = email.text.replace(/\r\n/g, "\n").replace(/[  ]/g, " ");
  const match = text.match(new RegExp(`ORIGINAL DATES\\s+${RANGE}\\s+REQUESTED DATES\\s+${RANGE}`, "i"));
  let dates: ChangeRequest["dates"] = null;
  if (match) {
    const at = (i: number) => isoDate(match[i], match[i + 1], match[i + 2]);
    const [a, b, c, d] = [at(1), at(4), at(7), at(10)];
    if (a && b && c && d) dates = { from: { checkIn: a, checkOut: b }, to: { checkIn: c, checkOut: d } };
  }
  const guestsOnly = /REQUESTED GUESTS/i.test(text) && !/(ORIGINAL|REQUESTED) (DATES|LISTING)/i.test(text);
  return { guestFirstName: who[1].trim(), receivedAt: email.receivedAt, dates, guestsOnly };
}

const same = (a: Stay, b: Stay) => a.checkIn === b.checkIn && a.checkOut === b.checkOut;

/**
 * What the accepted change did to a trip. Only the guest's latest request
 * counts, so an earlier declined one is never applied.
 */
export function matchDateChange(
  requests: ChangeRequest[],
  trip: Stay & { guestName: string },
  updatedAt: string
): DateChange {
  const accepted = Date.parse(updatedAt);
  const name = trip.guestName.trim().toLocaleLowerCase();
  const latest = requests
    .filter((r) => {
      const first = r.guestFirstName.toLocaleLowerCase();
      const age = accepted - Date.parse(r.receivedAt);
      return (name === first || name.startsWith(`${first} `)) && age >= 0 && age <= REQUEST_WINDOW_MS;
    })
    .sort((a, b) => Date.parse(b.receivedAt) - Date.parse(a.receivedAt))[0];

  if (!latest) return { status: "unknown" };
  if (!latest.dates) return { status: latest.guestsOnly ? "no-date-change" : "unknown" };
  if (same(latest.dates.to, trip)) return { status: "already-applied" };
  if (same(latest.dates.from, trip)) return { status: "apply", to: latest.dates.to };
  return { status: "unknown" };
}
