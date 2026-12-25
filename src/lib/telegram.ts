/**
 * Sends booking notifications to region-specific Telegram topics (Pattaya /
 * Phuket) via the Bot API. Uses a dedicated bot already added as a member of
 * both destination groups — each group is a "forum" (Topics-enabled)
 * supergroup, so routing needs both a chat ID and a topic/thread ID, not
 * just a chat ID.
 */

export type Region = "Pattaya" | "Phuket";

function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
}

function targetForRegion(region: Region): { chatId: string; threadId: string } {
  return region === "Pattaya"
    ? { chatId: requireEnv("TELEGRAM_PATTAYA_CHAT_ID"), threadId: requireEnv("TELEGRAM_PATTAYA_THREAD_ID") }
    : { chatId: requireEnv("TELEGRAM_PHUKET_CHAT_ID"), threadId: requireEnv("TELEGRAM_PHUKET_THREAD_ID") };
}

export async function sendBookingNotification(region: Region, text: string): Promise<void> {
  const token = requireEnv("TELEGRAM_BOT_TOKEN");
  const { chatId, threadId } = targetForRegion(region);

  const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      chat_id: Number(chatId),
      message_thread_id: Number(threadId),
      text,
      parse_mode: "HTML",
    }),
  });

  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`Telegram sendMessage failed: ${res.status} ${body}`);
  }
}

/** The topic where the team is asked which unit is clean, if one is set up for the region. */
function unitCheckThread(region: Region): string | undefined {
  return region === "Pattaya"
    ? process.env.TELEGRAM_PATTAYA_UNIT_CHECK_THREAD_ID
    : process.env.TELEGRAM_PHUKET_UNIT_CHECK_THREAD_ID;
}

/** The check-in topic can be in a different group from the booking messages. */
function unitCheckChat(region: Region): string {
  const own =
    region === "Pattaya"
      ? process.env.TELEGRAM_PATTAYA_UNIT_CHECK_CHAT_ID
      : process.env.TELEGRAM_PHUKET_UNIT_CHECK_CHAT_ID;
  return own || targetForRegion(region).chatId;
}

export function unitCheckEnabled(region: Region): boolean {
  return Boolean(unitCheckThread(region) && process.env.UNIT_ANSWER_SECRET);
}

export async function sendUnitCheck(
  region: Region,
  text: string,
  buttons: { text: string; data: string }[] = []
): Promise<void> {
  const rows = [];
  for (let i = 0; i < buttons.length; i += 3) {
    rows.push(buttons.slice(i, i + 3).map((b) => ({ text: b.text, callback_data: b.data })));
  }
  const res = await fetch(`https://api.telegram.org/bot${requireEnv("TELEGRAM_BOT_TOKEN")}/sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      chat_id: Number(unitCheckChat(region)),
      message_thread_id: Number(unitCheckThread(region)),
      text,
      parse_mode: "HTML",
      ...(rows.length ? { reply_markup: { inline_keyboard: rows } } : {}),
    }),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`Telegram sendMessage failed: ${res.status} ${body}`);
  }
}

/** True for the chats unit checks are posted to; answers from anywhere else are ignored. */
export function isTeamChat(chatId: string): boolean {
  return (["Pattaya", "Phuket"] as Region[]).some((region) => {
    try {
      return unitCheckChat(region) === chatId;
    } catch {
      return false; // that region has no chat set up
    }
  });
}
