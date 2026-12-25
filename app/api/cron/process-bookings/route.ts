import { NextRequest, NextResponse } from "next/server";
import {
  listNewBookingEmailIds,
  getBookingEmail,
  markBookingEmailProcessed,
  markBookingEmailNeedsAttention,
  listNewChangeEmailIds,
  listChangeRequestEmails,
} from "@/lib/gmail";
import { parseChangeEmail, parseChangeRequest, type ChangeRequest } from "@/lib/parseChange";
import { processChange } from "@/pipeline/processChange";
import { chaseQuestions } from "@/pipeline/unitQuestion";
import { parseBookingEmail } from "@/lib/parseBooking";
import { processBooking, notifyUnparsedBookingEmail } from "@/pipeline/processBooking";
import { RunLogger } from "@/lib/logger";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

function isAuthorized(req: NextRequest): boolean {
  const secret = process.env.CRON_SECRET;
  if (!secret) return false;
  return req.headers.get("authorization") === `Bearer ${secret}`;
}

export async function GET(req: NextRequest) {
  if (!isAuthorized(req)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const requestStarted = Date.now();
  const runId = `run_${requestStarted}`;
  const logger = new RunLogger(runId);

  let messageIds: string[];
  try {
    messageIds = await listNewBookingEmailIds();
  } catch (err) {
    logger.record({
      outcome: "errored",
      gmailMessageId: "n/a",
      reason: `Failed to list Gmail messages: ${(err as Error).message}`,
    });
    return NextResponse.json(logger.summary(), { status: 500 });
  }

  for (const messageId of messageIds) {
    try {
      const email = await getBookingEmail(messageId);
      const parsed = parseBookingEmail(email);

      if (!parsed.ok) {
        logger.record({ outcome: "skipped", gmailMessageId: messageId, reason: parsed.failure.reason });
        await notifyUnparsedBookingEmail(email.subject, parsed.failure.reason);
        await markBookingEmailNeedsAttention(messageId);
        continue;
      }

      const result = await processBooking(parsed.booking);

      if (result.outcome === "processed") {
        logger.record({ outcome: "processed", gmailMessageId: messageId, reason: result.reason, detail: result.detail });
        await markBookingEmailProcessed(messageId);
      } else {
        logger.record({ outcome: "skipped", gmailMessageId: messageId, reason: result.reason, detail: result.detail });
        if (result.retryable) {
          await markBookingEmailNeedsAttention(messageId);
        }
      }
    } catch (err) {
      // Left unlabeled so a transient failure (Airtable/Calendar API hiccup) retries next run.
      logger.record({
        outcome: "errored",
        gmailMessageId: messageId,
        reason: (err as Error).message,
      });
    }
  }

  // Skipped after a long booking run, so a change is never cut off halfway.
  if (process.env.BOOKING_CHANGES === "on" && Date.now() - requestStarted < 30_000) await processChanges(logger);

  if (process.env.UNIT_ASSIGNMENT === "live") {
    try {
      const chased = await chaseQuestions();
      if (chased.length) console.log(JSON.stringify({ unitQuestions: chased }));
    } catch (err) {
      console.error(`unit question follow-up failed: ${(err as Error).message}`);
    }
  }

  const summary = logger.summary();
  console.log(JSON.stringify({ runSummary: summary }));
  return NextResponse.json(summary);
}

/** Cancellations and date changes. Runs after new bookings, and can't affect them. */
async function processChanges(logger: RunLogger) {
  const started = Date.now();
  let requests: ChangeRequest[] | null = null;
  const loadRequests = async () =>
    (requests ??= (await listChangeRequestEmails()).map(parseChangeRequest).filter((r): r is ChangeRequest => r !== null));

  let messageIds: string[];
  try {
    messageIds = await listNewChangeEmailIds();
  } catch (err) {
    logger.record({ outcome: "errored", gmailMessageId: "n/a", reason: `Failed to list change emails: ${(err as Error).message}` });
    return;
  }

  for (const messageId of messageIds) {
    if (Date.now() - started > 20_000) break; // the rest wait for the next run
    try {
      const email = await getBookingEmail(messageId);
      const change = parseChangeEmail(email);
      if (!change) {
        const reason = "Not a cancellation or change we can read";
        logger.record({ outcome: "skipped", gmailMessageId: messageId, reason });
        await notifyUnparsedBookingEmail(email.subject, reason);
        await markBookingEmailNeedsAttention(messageId);
        continue;
      }
      const result = await processChange(change, email.receivedAt, loadRequests);
      logger.record({ outcome: result.outcome, gmailMessageId: messageId, reason: result.reason });
      if (result.outcome === "processed") await markBookingEmailProcessed(messageId);
      else await markBookingEmailNeedsAttention(messageId);
    } catch (err) {
      // Left unlabeled so it is retried next run.
      logger.record({ outcome: "errored", gmailMessageId: messageId, reason: (err as Error).message });
    }
  }
}
