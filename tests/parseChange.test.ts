import { test } from "node:test";
import assert from "node:assert/strict";
import { parseChangeEmail, parseChangeRequest, matchDateChange } from "../src/lib/parseChange.ts";

const request = (body: string, receivedAt = "2026-12-17T08:39:29Z", name = "Aaron") =>
  parseChangeRequest({ subject: `${name} wants to change their reservation`, text: body, receivedAt })!;
const shorter = request("ORIGINAL DATES\r\n\r\nDec 16, 2026 - Dec 27, 2026\r\n\r\nREQUESTED DATES\r\n\r\nDec 16, 2026 - Dec 22, 2026\r\n");
const trip = { checkIn: "2026-12-16", checkOut: "2026-12-27", guestName: "Aaron Wilkinson" };
const updatedAt = "2026-12-17T08:40:51Z";

test("cancellation subjects give the code", () => {
  const code = (subject: string) => parseChangeEmail({ subject, text: "" });
  assert.deepEqual(code("Canceled: Reservation HMHCDDTMEF for Apr 30 – May 5"), { kind: "cancelled", code: "HMHCDDTMEF" });
  assert.deepEqual(code("Reservation HMT8ARPBPT has been canceled"), { kind: "cancelled", code: "HMT8ARPBPT" });
  assert.equal(code("Reservation canceled: Nov 25, 2026 – Jan 14, 2027"), null);
  assert.equal(code("Reservation confirmed - A B arrives Dec 16"), null);
});

test("updated emails take the code from the itinerary link", () => {
  const text = "https://www.airbnb.co.in/hosting/reservations/details/HMA44Y84HN?c=.pi80 Aaron";
  assert.deepEqual(parseChangeEmail({ subject: "Reservation updated", text }), { kind: "updated", code: "HMA44Y84HN", byHost: false });
  assert.deepEqual(parseChangeEmail({ subject: "Your reservation change was accepted", text }), {
    kind: "updated",
    code: "HMA44Y84HN",
    byHost: true,
  });
  assert.equal(parseChangeEmail({ subject: "Reservation updated", text: "no link" }), null);
});

test("an accepted date request changes the trip", () => {
  assert.deepEqual(matchDateChange([shorter], trip, updatedAt), {
    status: "apply",
    to: { checkIn: "2026-12-16", checkOut: "2026-12-22" },
  });
  assert.equal(matchDateChange([shorter], { ...trip, checkOut: "2026-12-22" }, updatedAt).status, "already-applied");
});

test("only the guest's latest recent request counts", () => {
  const guests = request("ORIGINAL GUESTS\n\n1 guest\n\nREQUESTED GUESTS\n\n2 guests\n", "2026-12-17T08:40:00Z");
  assert.equal(matchDateChange([shorter, guests], trip, updatedAt).status, "no-date-change");
  assert.equal(matchDateChange([shorter], trip, "2026-12-25T00:00:00Z").status, "unknown");
  assert.equal(matchDateChange([shorter], { ...trip, guestName: "Aaronson Lee" }, updatedAt).status, "unknown");
  assert.equal(matchDateChange([shorter], { ...trip, checkOut: "2026-12-30" }, updatedAt).status, "unknown");
});

test("a request that can't be read is never treated as harmless", () => {
  const odd = request("REQUESTED DATES\n\n16 December to 22 December\n");
  assert.equal(matchDateChange([odd], trip, updatedAt).status, "unknown");
});
