import { MessageApp } from "../types.ts";

/**
 * Per-chat send schedule shared by every send path of the process
 * (notifications, interactive replies, re-engagement templates).
 *
 * Platforms rate-limit messages to one chat: a send waits only until that
 * chat's `nextAllowedAt`, so a sender never sleeps after its last message and
 * the slot it holds (dispatch limiter, command queue) is released at delivery.
 * The next message to the same chat then waits for the remainder of the spacing.
 *
 * Waiters of one chat are served in call order. A waiter reserves the chat for
 * `reserveMs` when it gets its turn; a concurrent sender to the same chat goes
 * ahead once that reservation lapses, even if the first send has not called
 * `markSent` yet (a slow request, or a rate-limit backoff longer than the
 * reservation).
 *
 * Every send of an app also takes a start time from that app's pacer, which
 * spaces send starts by {@link APP_SEND_INTERVAL_MS}: the bound on the whole
 * bot's rate, whatever the number of sends in flight.
 */
interface ChatSlot {
  nextAllowedAt: number;
  // Settles when the last waiter queued on this chat has taken its turn.
  tail: Promise<void>;
  waiters: number;
}

const slots = new Map<string, ChatSlot>();

/**
 * Minimum gap between two send starts of one app, across all chats.
 * Telegram: 30 messages/s per bot for bulk sends. WhatsApp Cloud API: 80
 * messages/s per phone number by default. Matrix and Tchap: one message/s per
 * bot account, the rate the homeservers have been accepting from the bot.
 * Signal sends one message at a time (see SIGNAL_API_SENDING_CONCURRENCY).
 */
export const APP_SEND_INTERVAL_MS: Partial<Record<MessageApp, number>> = {
  Telegram: 34,
  WhatsApp: 13,
  Matrix: 1000,
  Tchap: 1000,
  Signal: 0
};

// Earliest start of the next send, per app.
const appNextStart = new Map<string, number>();

async function waitForAppPace(messageApp: string): Promise<void> {
  const intervalMs = APP_SEND_INTERVAL_MS[messageApp as MessageApp] ?? 0;
  if (intervalMs <= 0) return;
  const now = Date.now();
  const start = Math.max(now, appNextStart.get(messageApp) ?? 0);
  appNextStart.set(messageApp, start + intervalMs);
  if (start > now) {
    await new Promise((resolve) => setTimeout(resolve, start - now));
  }
}

// Expired entries are dropped at most this often, so the map only holds chats
// messaged within the longest spacing plus this interval.
const PRUNE_INTERVAL_MS = 60_000;
let lastPruneAt = 0;

export function chatThrottleKey(
  messageApp: MessageApp,
  chatId: string
): string {
  return `${messageApp}:${chatId}`;
}

function pruneExpired(now: number): void {
  if (now - lastPruneAt < PRUNE_INTERVAL_MS) return;
  lastPruneAt = now;
  for (const [key, slot] of slots) {
    if (slot.waiters === 0 && slot.nextAllowedAt <= now) slots.delete(key);
  }
}

function getSlot(key: string): ChatSlot {
  let slot = slots.get(key);
  if (slot == null) {
    slot = { nextAllowedAt: 0, tail: Promise.resolve(), waiters: 0 };
    slots.set(key, slot);
  }
  return slot;
}

/**
 * Resolves once the chat may receive its next message and the app's pacer
 * allows a send, then reserves the chat for `reserveMs`. Resolves at once when
 * the chat was not messaged recently and the app is not sending at its cap.
 */
export async function waitForChatSlot(
  key: string,
  reserveMs = 0
): Promise<void> {
  const slot = getSlot(key);
  const previous = slot.tail;
  let release = (): void => undefined;
  slot.tail = new Promise<void>((resolve) => {
    release = resolve;
  });
  slot.waiters++;
  try {
    await previous;
    const delayMs = slot.nextAllowedAt - Date.now();
    if (delayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
    await waitForAppPace(key.slice(0, key.indexOf(":")));
    slot.nextAllowedAt = Math.max(slot.nextAllowedAt, Date.now() + reserveMs);
  } finally {
    slot.waiters--;
    release();
  }
}

/**
 * Records a delivery: the chat's next message may not go out before
 * `spacingMs` from now. Never moves an existing deadline earlier.
 */
export function markSent(key: string, spacingMs: number): void {
  const now = Date.now();
  const slot = getSlot(key);
  slot.nextAllowedAt = Math.max(slot.nextAllowedAt, now + spacingMs);
  pruneExpired(now);
}

/** Number of chats currently tracked. */
export function chatThrottleSize(): number {
  return slots.size;
}

/** Forgets every schedule. For tests. */
export function resetChatThrottle(): void {
  slots.clear();
  appNextStart.clear();
  lastPruneAt = 0;
}
