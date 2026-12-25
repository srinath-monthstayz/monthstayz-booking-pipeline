/**
 * The links behind the villa buttons. Each one is signed for one booking and
 * one unit, so it can't be edited to reach anything else. No other imports.
 */
import { createHmac, timingSafeEqual } from "node:crypto";

const PAGE = "https://monthstayz-booking-pipeline.vercel.app/unit-check";

const sign = (code: string, unit: string, key: string) =>
  createHmac("sha256", key).update(`${code}|${unit}`).digest("base64url").slice(0, 22);

export function unitLink(code: string, unit: string, key: string): string {
  return `${PAGE}?${new URLSearchParams({ code, unit, sig: sign(code, unit, key) })}`;
}

export function validLink(code: string, unit: string, sig: string, key: string): boolean {
  const expected = Buffer.from(sign(code, unit, key));
  const given = Buffer.from(sig);
  return given.length === expected.length && timingSafeEqual(given, expected);
}
