import { test } from "node:test";
import assert from "node:assert/strict";
import { assignUnit, hoursUntilCheckIn, type Block, type Unit } from "../src/lib/unitAssignment.ts";

const block = (start: string, end: string, label = "Guest"): Block => ({ start, end, label });
const unit = (code: string, blocks: Block[] | null = [], trips: Block[] = []): Unit => ({ code, blocks, trips });

const early = new Date("2027-03-01T09:00:00+07:00");
const run = (units: Unit[], over: Partial<Parameters<typeof assignUnit>[0]> = {}) =>
  assignUnit({ bookedCode: "A1", grouped: true, checkIn: "2027-03-10", checkOut: "2027-03-15", now: early, units, ...over });

test("the brief's example: the tighter fit wins", () => {
  const d = run(
    [
      unit("A1", [block("2027-03-05", "2027-03-20")]),
      unit("X", [block("2027-03-01", "2027-03-09"), block("2027-03-16", "2027-03-20")]),
      unit("Y", [block("2027-03-01", "2027-03-05"), block("2027-03-25", "2027-03-30")]),
    ],
  );
  assert.equal(d.action, "move");
  assert.equal(d.chosen, "X");
});

test("booked unit with 7 or fewer empty nights each side is kept, even if another is tighter", () => {
  const d = run([
    unit("A1", [block("2027-03-01", "2027-03-05"), block("2027-03-20", "2027-03-25")]),
    unit("A2", [block("2027-03-01", "2027-03-10"), block("2027-03-15", "2027-03-25")]),
  ]);
  assert.equal(d.action, "keep-booked");
  assert.equal(d.chosen, "A1");
});

test("a tie keeps the booked unit", () => {
  const same = [block("2027-02-01", "2027-02-10"), block("2027-03-30", "2027-04-10")];
  const d = run([unit("A0", same), unit("A1", same)]);
  assert.equal(d.chosen, "A1");
});

test("checkout day is free for the new arrival", () => {
  const d = run([unit("A1", [block("2027-03-01", "2027-03-10"), block("2027-03-15", "2027-03-20")])]);
  assert.deepEqual(d.free, ["A1"]);
  assert.deepEqual(d.guestLeavesToday, ["A1"]);
});

test("unreadable calendars and Airtable disagreements are skipped and reported", () => {
  const d = run([
    unit("A1", [], [block("2027-03-12", "2027-03-20", "Trip in Airtable")]),
    unit("A2", null),
    unit("A3"),
  ]);
  assert.deepEqual(d.free, ["A3"]);
  assert.equal(d.disagreements.length, 1);
  assert.equal(d.chosen, "A3");
});

test("24 hours is counted to 3 PM Bangkok on arrival day", () => {
  assert.equal(hoursUntilCheckIn("2027-03-10", new Date("2027-03-09T15:00:00+07:00")), 24);
  const units = [unit("A1"), unit("A2")];
  assert.equal(run(units, { now: new Date("2027-03-09T14:59:00+07:00") }).route, "advance");
  assert.equal(run(units, { now: new Date("2027-03-09T15:00:00+07:00") }).route, "last-minute");
  assert.equal(run(units, { now: new Date("2027-03-10T18:00:00+07:00") }).route, "last-minute");
});

test("last-minute: several free asks the team and holds the booked unit", () => {
  const d = run([unit("A2"), unit("A1")], { now: new Date("2027-03-10T10:00:00+07:00") });
  assert.equal(d.action, "ask-team");
  assert.equal(d.chosen, "A1");
});

test("last-minute: one free is assigned, none free alerts", () => {
  const now = new Date("2027-03-10T10:00:00+07:00");
  const busy = [block("2027-03-09", "2027-03-20")];
  const one = run([unit("A1", busy), unit("A2")], { now });
  assert.equal(one.action, "only-one-free");
  assert.equal(one.chosen, "A2");
  const none = run([unit("A1", busy), unit("A2", busy)], { now });
  assert.equal(none.action, "no-unit");
  assert.equal(none.chosen, null);
});

test("a unit with no group keeps its own unit only if free", () => {
  assert.equal(run([unit("A1")], { grouped: false }).action, "keep-booked");
  assert.equal(run([unit("A1", [block("2027-03-09", "2027-03-20")])], { grouped: false }).action, "no-unit");
});
