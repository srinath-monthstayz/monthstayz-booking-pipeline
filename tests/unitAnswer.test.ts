import { test } from "node:test";
import assert from "node:assert/strict";
import { chaseStep, clockStart } from "../src/lib/unitAnswer.ts";
import { unitLink, validLink } from "../src/lib/unitLink.ts";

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

test("a button link only works for its own booking and unit", () => {
  const url = new URL(unitLink("HMABC12345", "SNT-A2", "key"));
  const sig = url.searchParams.get("sig")!;
  assert.equal(url.pathname, "/unit-check");
  assert.ok(validLink("HMABC12345", "SNT-A2", sig, "key"));
  assert.ok(!validLink("HMABC12345", "SNT-A3", sig, "key"));
  assert.ok(!validLink("HMABC12346", "SNT-A2", sig, "key"));
  assert.ok(!validLink("HMABC12345", "SNT-A2", sig, "other key"));
  assert.ok(!validLink("HMABC12345", "SNT-A2", "", "key"));
});
