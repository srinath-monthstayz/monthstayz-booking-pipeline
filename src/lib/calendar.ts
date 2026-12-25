import { google, calendar_v3 } from "googleapis";
import { getGoogleOAuthClient } from "./googleAuth";

const TIME_ZONE = "Asia/Bangkok";

/**
 * Authenticates as the same Google account used for Gmail (OAuth, not a
 * service account) — it already has write access to every property calendar
 * it manages day-to-day, so no separate per-calendar sharing step is needed.
 */
function getClient(): calendar_v3.Calendar {
  return google.calendar({ version: "v3", auth: getGoogleOAuthClient() });
}

/** Formats a Date as YYYY-MM-DD for an all-day Calendar event boundary. */
function toDateOnly(date: Date): string {
  return date.toISOString().slice(0, 10);
}

/**
 * Searches a property's calendar for an existing booking event carrying the
 * given confirmation code in its summary, so re-runs never double-book.
 */
export async function findExistingBookingEvent(
  calendarId: string,
  confirmationCode: string
): Promise<calendar_v3.Schema$Event | null> {
  const calendar = getClient();
  const { data } = await calendar.events.list({
    calendarId,
    q: confirmationCode,
    showDeleted: false,
    singleEvents: true,
  });
  const match = (data.items ?? []).find((e) => e.summary?.includes(confirmationCode));
  return match ?? null;
}

export async function createAllDayBookingEvent(params: {
  calendarId: string;
  summary: string;
  checkIn: Date;
  checkoutExclusive: Date;
}): Promise<calendar_v3.Schema$Event> {
  const calendar = getClient();
  const { data } = await calendar.events.insert({
    calendarId: params.calendarId,
    requestBody: {
      summary: params.summary,
      start: { date: toDateOnly(params.checkIn), timeZone: TIME_ZONE },
      end: { date: toDateOnly(params.checkoutExclusive), timeZone: TIME_ZONE },
    },
  });
  return data;
}

/** Every event touching the period, recurring ones expanded. */
export async function listEventsBetween(
  calendarId: string,
  from: string,
  to: string
): Promise<calendar_v3.Schema$Event[]> {
  const calendar = getClient();
  const events: calendar_v3.Schema$Event[] = [];
  let pageToken: string | undefined;
  do {
    const { data } = await calendar.events.list({
      calendarId,
      timeMin: `${from}T00:00:00+07:00`,
      timeMax: `${to}T00:00:00+07:00`,
      singleEvents: true,
      showDeleted: false,
      maxResults: 2500,
      pageToken,
    });
    events.push(...(data.items ?? []));
    pageToken = data.nextPageToken ?? undefined;
  } while (pageToken);
  return events;
}

export async function getEventById(
  calendarId: string,
  eventId: string
): Promise<calendar_v3.Schema$Event> {
  const calendar = getClient();
  const { data } = await calendar.events.get({ calendarId, eventId });
  return data;
}

/** All entries named with this confirmation code (a code in the notes doesn't count). */
export async function findBookingEvents(
  calendarId: string,
  confirmationCode: string
): Promise<calendar_v3.Schema$Event[]> {
  const calendar = getClient();
  const { data } = await calendar.events.list({
    calendarId,
    q: confirmationCode,
    showDeleted: false,
    singleEvents: true,
    maxResults: 100,
  });
  return (data.items ?? []).filter((e) => e.summary?.includes(confirmationCode));
}

export async function insertAllDayEvent(
  calendarId: string,
  summary: string,
  checkIn: string,
  checkOut: string
): Promise<calendar_v3.Schema$Event> {
  return createAllDayBookingEvent({
    calendarId,
    summary,
    checkIn: new Date(`${checkIn}T00:00:00Z`),
    checkoutExclusive: new Date(`${checkOut}T00:00:00Z`),
  });
}

export async function setEventDates(calendarId: string, eventId: string, checkIn: string, checkOut: string): Promise<void> {
  const calendar = getClient();
  await calendar.events.patch({
    calendarId,
    eventId,
    requestBody: {
      start: { date: checkIn, timeZone: TIME_ZONE },
      end: { date: checkOut, timeZone: TIME_ZONE },
    },
  });
}

export async function deleteEvent(calendarId: string, eventId: string): Promise<void> {
  const calendar = getClient();
  await calendar.events.delete({ calendarId, eventId });
}
