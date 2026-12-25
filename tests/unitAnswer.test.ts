import { test } from "node:test";
import assert from "node:assert/strict";
import { parseAnswer, chaseStep, clockStart } from "../src/lib/unitAnswer.ts";

const free = ["SNT-A4", "SNT-A5", "SNT-A6"];

test("a reply can name the unit in the usual ways", () => {
  for (const text of ["SNT-A4", "snta4", "A4", "a4 is ready", "SNT A4 clean"]) assert.equal(parseAnswer(text, free), "SNT-A4", text);
  assert.equal(parseAnswer("9 ready", ["BBT-09", "BBT-11"]), "BBT-09");
  assert.equal(parseAnswer("48/4", ["MNO-48/4", "MNO-48/9"]), "MNO-48/4");
});

test("an unclear reply is not guessed", () => {
  for (const text of ["yes", "A4 or A5", "not A4", "A4 is dirty", "A1", ""]) assert.equal(parseAnswer(text, free), null, text);
});

const at = (time: string) => new Date(`2027-03-10T${time}:00+07:00`);

test("reminder at 15 minutes, give up at 30", () => {
  assert.equal(chaseStep(at("10:00"), at("10:10"), "2027-03-10", false), "wait");
  assert.equal(chaseStep(at("10:00"), at("10:15"), "2027-03-10", false), "remind");
  assert.equal(chaseStep(at("10:00"), at("10:20"), "2027-03-10", true), "wait");
  assert.equal(chaseStep(at("10:00"), at("10:30"), "2027-03-10", true), "give-up");
});

test("night questions wait for 8 AM, unless the guest arrives sooner", () => {
  assert.equal(clockStart(at("23:00"), "2027-03-11"), Date.parse("2027-03-11T08:00:00+07:00"));
  assert.equal(clockStart(at("02:00"), "2027-03-10"), Date.parse("2027-03-10T08:00:00+07:00"));
  assert.equal(chaseStep(at("02:00"), at("07:00"), "2027-03-10", false), "wait");
  // Arrival is 3 PM, so there is never less than 3 hours to wait for.
  assert.equal(clockStart(at("23:00"), "2027-03-10"), at("23:00").getTime());
});
