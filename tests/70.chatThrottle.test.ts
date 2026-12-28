import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

vi.hoisted(() => {
  process.env.WHATSAPP_PHONE_ID = "TEST_PHONE_ID";
});

const { postSpy } = vi.hoisted(() => ({
  postSpy: vi.fn(() => Promise.resolve({ data: {} }))
}));

vi.mock("axios", async (orig) => {
  const actual = await orig<typeof import("axios")>();
  return {
    ...actual,
    default: { ...actual.default, post: postSpy },
    isAxiosError: actual.isAxiosError
  };
});
vi.mock("../utils/umami.ts", () => ({
  default: { log: vi.fn(), logAsync: vi.fn(() => Promise.resolve()) }
}));
vi.mock("../utils/debugLogger.ts", () => ({
  logError: vi.fn(() => Promise.resolve()),
  logWarning: vi.fn(() => Promise.resolve())
}));
vi.mock("../models/User.ts", () => ({
  default: {
    findOne: vi.fn(() => ({ lean: () => Promise.resolve(null) })),
    updateOne: vi.fn(() => Promise.resolve({}))
  }
}));

import {
  APP_SEND_INTERVAL_MS,
  chatThrottleKey,
  chatThrottleSize,
  markSent,
  resetChatThrottle,
  waitForChatSlot
} from "../utils/chatThrottle.ts";
import {
  sendTelegramMessage,
  TELEGRAM_MESSAGE_CHAR_LIMIT
} from "../entities/TelegramSession.ts";
import {
  sendWhatsAppMessage,
  sendWhatsAppTemplate
} from "../entities/WhatsAppSession.ts";
import {
  sendSignalAppMessage,
  SIGNAL_MESSAGE_CHAR_LIMIT
} from "../entities/SignalSession.ts";
import { sendMatrixMessage } from "../entities/MatrixSession.ts";
import type { ExtendedMiniUserInfo } from "../entities/Session.ts";
import type { WhatsAppAPI } from "whatsapp-api-js/middleware/express";
import type { SignalRestClient } from "../utils/signalRestClient.ts";
import type { MatrixClient } from "matrix-bot-sdk";

const T0 = new Date("2026-12-28T10:00:00Z").getTime();
const baseOpt = { useAsyncUmamiLog: true, hasAccount: true };

/** Runs a send to completion and returns when (fake clock) it resolved. */
async function settle<T>(promise: Promise<T>): Promise<{
  value: T;
  doneAt: number;
}> {
  let doneAt = -1;
  const tracked = promise.then((value) => {
    doneAt = Date.now();
    return value;
  });
  await vi.runAllTimersAsync();
  const value = await tracked;
  return { value, doneAt };
}

const sentAt: number[] = [];

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(T0);
  resetChatThrottle();
  sentAt.length = 0;
  postSpy.mockImplementation(() => {
    sentAt.push(Date.now());
    return Promise.resolve({ data: {} });
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
});

describe("chat throttle", () => {
  it("does not wait for a chat that was never messaged", async () => {
    const { doneAt } = await settle(waitForChatSlot("Telegram:1"));
    expect(doneAt).toBe(T0);
  });

  it("waits only for the remainder of the spacing", async () => {
    markSent("Telegram:1", 1000);
    vi.setSystemTime(T0 + 400);
    const { doneAt } = await settle(waitForChatSlot("Telegram:1"));
    expect(doneAt).toBe(T0 + 1000);
  });

  it("serves concurrent waiters of one chat in order, one spacing apart", async () => {
    const order: number[] = [];
    const waits = [0, 1, 2].map((n) =>
      waitForChatSlot("Telegram:1", 1000).then(() => {
        order.push(n);
        markSent("Telegram:1", 1000);
        return Date.now();
      })
    );
    await vi.runAllTimersAsync();
    expect(await Promise.all(waits)).toEqual([T0, T0 + 1000, T0 + 2000]);
    expect(order).toEqual([0, 1, 2]);
  });

  it("drops expired schedules", async () => {
    for (let i = 0; i < 50; i++) markSent(`Telegram:${String(i)}`, 1000);
    expect(chatThrottleSize()).toBe(50);
    await vi.advanceTimersByTimeAsync(61_000);
    markSent("Telegram:new", 1000);
    expect(chatThrottleSize()).toBe(1);
  });
});

describe("Telegram send schedule", () => {
  it("returns right after the last chunk", async () => {
    const { value, doneAt } = await settle(
      sendTelegramMessage("TOK", "101", "hello", baseOpt)
    );
    expect(value).toBe(true);
    expect(doneAt).toBe(T0);
  });

  it("spaces the chunks of one message by 1 s", async () => {
    const long = "a".repeat(TELEGRAM_MESSAGE_CHAR_LIMIT * 2 + 10);
    const { doneAt } = await settle(
      sendTelegramMessage("TOK", "102", long, baseOpt)
    );
    expect(sentAt).toEqual([T0, T0 + 1000, T0 + 2000]);
    expect(doneAt).toBe(T0 + 2000);
  });

  it("keeps 1 s between consecutive messages to one chat", async () => {
    await settle(sendTelegramMessage("TOK", "103", "one", baseOpt));
    vi.setSystemTime(T0 + 300);
    await settle(sendTelegramMessage("TOK", "103", "two", baseOpt));
    expect(sentAt).toEqual([T0, T0 + 1000]);
  });

  it("spaces a message to another chat by the app pacing only", async () => {
    await settle(sendTelegramMessage("TOK", "104", "one", baseOpt));
    await settle(sendTelegramMessage("TOK", "105", "two", baseOpt));
    expect(sentAt).toEqual([T0, T0 + (APP_SEND_INTERVAL_MS.Telegram ?? 0)]);
  });
});

const waUser = (chatId: string): ExtendedMiniUserInfo => ({
  messageApp: "WhatsApp",
  chatId,
  status: "active",
  hasAccount: true,
  waitingReengagement: false,
  lastEngagementAt: new Date(T0 - 60 * 60 * 1000)
});

const fakeWhatsApp = () => {
  const sendMessage = vi.fn(() => {
    sentAt.push(Date.now());
    return Promise.resolve({});
  });
  return { api: { sendMessage } as unknown as WhatsAppAPI, sendMessage };
};

describe("WhatsApp send schedule", () => {
  it("returns right after the last send and charges the burst cooldown to the chat", async () => {
    const { api } = fakeWhatsApp();
    const { value, doneAt } = await settle(
      sendWhatsAppMessage(api, waUser("wa-1"), "hello", {
        ...baseOpt,
        forceNoKeyboard: true
      })
    );
    expect(value).toBe(true);
    expect(doneAt).toBe(T0);

    // One message: 0.5 s burst spacing + 5.5 s borrowed = 6 s per message.
    await settle(
      sendWhatsAppMessage(api, waUser("wa-1"), "again", {
        ...baseOpt,
        forceNoKeyboard: true
      })
    );
    expect(sentAt).toEqual([T0, T0 + 6000]);
  });

  it("sends a burst 0.5 s apart and charges every borrowed cooldown", async () => {
    const { api } = fakeWhatsApp();
    const { doneAt } = await settle(
      sendWhatsAppMessage(api, waUser("wa-2"), "hello", {
        ...baseOpt,
        separateMenuMessage: true
      })
    );
    // Text then the separate menu message.
    expect(sentAt).toEqual([T0, T0 + 500]);
    expect(doneAt).toBe(T0 + 500);

    await settle(
      sendWhatsAppMessage(api, waUser("wa-2"), "again", {
        ...baseOpt,
        forceNoKeyboard: true
      })
    );
    // 0.5 s spacing + 2 messages x 5.5 s borrowed after the menu.
    expect(sentAt[2]).toBe(T0 + 500 + 500 + 2 * 5500);
  });

  it("spaces another chat by the app pacing only", async () => {
    const { api } = fakeWhatsApp();
    await settle(
      sendWhatsAppMessage(api, waUser("wa-3"), "one", {
        ...baseOpt,
        forceNoKeyboard: true
      })
    );
    await settle(
      sendWhatsAppMessage(api, waUser("wa-4"), "two", {
        ...baseOpt,
        forceNoKeyboard: true
      })
    );
    expect(sentAt).toEqual([T0, T0 + (APP_SEND_INTERVAL_MS.WhatsApp ?? 0)]);
  });

  it("spaces a template from the next message by 6 s without sleeping after it", async () => {
    const { api } = fakeWhatsApp();
    const expired: ExtendedMiniUserInfo = {
      ...waUser("wa-5"),
      lastEngagementAt: new Date(T0 - 30 * 60 * 60 * 1000)
    };
    const { value, doneAt } = await settle(
      sendWhatsAppTemplate(api, expired, "people", baseOpt)
    );
    expect(value).toBe(true);
    expect(doneAt).toBe(T0);
    await settle(sendWhatsAppTemplate(api, expired, "people", baseOpt));
    expect(sentAt).toEqual([T0, T0 + 6000]);
  });
});

describe("Signal send schedule", () => {
  const fakeSignal = () =>
    ({
      sendMessage: vi.fn(() => {
        sentAt.push(Date.now());
        return Promise.resolve();
      })
    }) as unknown as SignalRestClient;

  it("spaces chunks by 2 s and leaves no spacing after the last one", async () => {
    const cli = fakeSignal();
    const long = "a".repeat(SIGNAL_MESSAGE_CHAR_LIMIT + 10);
    const { doneAt } = await settle(
      sendSignalAppMessage(cli, "33600000000", long, baseOpt)
    );
    expect(sentAt).toEqual([T0, T0 + 2000]);
    expect(doneAt).toBe(T0 + 2000);

    await settle(sendSignalAppMessage(cli, "33600000000", "next", baseOpt));
    expect(sentAt[2]).toBe(T0 + 2000);
  });
});

describe("Matrix send schedule", () => {
  it("returns right after the message and spaces the next one by 1 s", async () => {
    const matrix = {
      sendMessage: vi.fn(() => {
        sentAt.push(Date.now());
        return Promise.resolve("$event");
      }),
      sendEvent: vi.fn(() => Promise.resolve("$reaction"))
    } as unknown as MatrixClient;
    const client = { matrix, messageApp: "Matrix" as const };
    const user = {
      messageApp: "Matrix" as const,
      chatId: "@u:example.org",
      roomId: "!room:example.org"
    };

    const { doneAt } = await settle(
      sendMatrixMessage(client, { ...user }, "hello", baseOpt)
    );
    expect(doneAt).toBe(T0);
    await settle(sendMatrixMessage(client, { ...user }, "again", baseOpt));
    expect(sentAt).toEqual([T0, T0 + 1000]);
    expect(chatThrottleKey("Matrix", user.chatId)).toBe(
      "Matrix:@u:example.org"
    );
  });
});
