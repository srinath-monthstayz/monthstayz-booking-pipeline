/**
 * The pure rules behind the "which villa is clean?" question. No imports.
 */

/** The one free unit a typed reply names, or null if that isn't clear. */
export function parseAnswer(text: string, free: string[]): string | null {
  if (/\b(not|no|dirty|except|isn'?t)\b/i.test(text)) return null;
  const plain = (s: string) => s.toUpperCase().replace(/[^A-Z0-9/]/g, "").replace(/^0+(?=\d)/, "");
  const words = text.split(/[\s,;.!?]+/).map(plain).filter(Boolean);
  // "SNT-A4" can be written as "SNT-A4", "SNTA4" or just "A4".
  const named = free.filter((code) => {
    const short = plain(code.slice(code.indexOf("-") + 1));
    return words.includes(plain(code)) || words.includes(short);
  });
  return named.length === 1 ? named[0] : null;
}

export const REMIND_MINUTES = 15;
export const GIVE_UP_MINUTES = 30;
const HOUR = 3_600_000;

/**
 * When the waiting time starts. A question asked at night (22:00 to 8:00
 * Bangkok) waits for 8 AM, but never later than 3 hours before the 3 PM arrival.
 */
export function clockStart(askedAt: Date, checkIn: string): number {
  const bangkok = new Date(askedAt.getTime() + 7 * HOUR);
  const hour = bangkok.getUTCHours();
  if (hour >= 8 && hour < 22) return askedAt.getTime();
  const day = new Date(bangkok.getTime() + (hour >= 22 ? 24 * HOUR : 0)).toISOString().slice(0, 10);
  const morning = Date.parse(`${day}T08:00:00+07:00`);
  const latest = Date.parse(`${checkIn}T15:00:00+07:00`) - 3 * HOUR;
  return Math.max(askedAt.getTime(), Math.min(morning, latest));
}

export function chaseStep(askedAt: Date, now: Date, checkIn: string, reminded: boolean): "wait" | "remind" | "give-up" {
  const minutes = (now.getTime() - clockStart(askedAt, checkIn)) / 60_000;
  if (minutes >= GIVE_UP_MINUTES) return "give-up";
  return minutes >= REMIND_MINUTES && !reminded ? "remind" : "wait";
}
