import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

vi.mock("../utils/debugLogger.ts", () => ({
  logError: vi.fn(() => Promise.resolve())
}));

import { Types } from "mongoose";
import {
  APP_SEND_INTERVAL_MS,
  chatThrottleKey,
  resetChatThrottle,
  waitForChatSlot
} from "../utils/chatThrottle.ts";
import {
  dispatchTasksToMessageApps,
  NotificationTask,
  withOwnDispatchLimits
} from "../notifications/notificationDispatch.ts";
import { settleWithin } from "../utils/settleWithin.ts";
import type { MessageApp } from "../types.ts";

const T0 = Date.UTC(2027, 0, 4, 8, 0, 0);

const makeTask = (
  chatId: string,
  messageApp: MessageApp
): NotificationTask<string> => ({
  userId: new Types.ObjectId(),
  userInfo: {
    messageApp,
    chatId,
    status: "active",
    hasAccount: true,
    waitingReengagement: false,
    lastEngagementAt: new Date()
  },
  updatedRecordsMap: new Map([[chatId, []]]),
  recordCount: 1
});

describe("app-wide send pacing", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(T0);
    resetChatThrottle();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const startTimes = async (app: MessageApp, chats: number) => {
    const started: number[] = [];
    const all = Promise.all(
      Array.from({ length: chats }, (_, i) =>
        waitForChatSlot(chatThrottleKey(app, `c${String(i)}`)).then(() => {
          started.push(Date.now() - T0);
        })
      )
    );
    await vi.runAllTimersAsync();
    await all;
    return started.sort((a, b) => a - b);
  };

  it.each(["Telegram", "WhatsApp", "Matrix", "Tchap"] as const)(
    "spaces %s send starts across chats by its interval",
    async (app) => {
      const interval = APP_SEND_INTERVAL_MS[app] ?? 0;
      const started = await startTimes(app, 5);
      expect(started).toEqual([0, 1, 2, 3, 4].map((i) => i * interval));
    }
  );

  it("caps Telegram at 30 sends per second", async () => {
    const started = await startTimes("Telegram", 31);
    expect(started[30]).toBeGreaterThanOrEqual(1000);
  });

  it("paces each app on its own", async () => {
    const tg = waitForChatSlot(chatThrottleKey("Telegram", "a"));
    const mx = waitForChatSlot(chatThrottleKey("Matrix", "a"));
    const mx2 = waitForChatSlot(chatThrottleKey("Matrix", "b"));
    const tg2 = waitForChatSlot(chatThrottleKey("Telegram", "b"));
    let tg2At = -1;
    void tg2.then(() => (tg2At = Date.now() - T0));
    await vi.runAllTimersAsync();
    await Promise.all([tg, mx, mx2, tg2]);
    expect(tg2At).toBe(APP_SEND_INTERVAL_MS.Telegram);
  });

  it("leaves Signal unpaced", async () => {
    expect(await startTimes("Signal", 3)).toEqual([0, 0, 0]);
  });
});

describe("dispatch limiters", () => {
  it("runs a dispatch with its own limits beside a saturated shared limiter", async () => {
    let releaseScheduled = (): void => undefined;
    const scheduledGate = new Promise<void>((resolve) => {
      releaseScheduled = resolve;
    });
    // Signal allows one task at a time: the scheduled run holds the slot.
    const scheduled = dispatchTasksToMessageApps(
      [makeTask("s1", "Signal"), makeTask("s2", "Signal")],
      () => scheduledGate
    );
    await new Promise((resolve) => setImmediate(resolve));

    const ran: string[] = [];
    await withOwnDispatchLimits(() =>
      dispatchTasksToMessageApps([makeTask("waiting-user", "Signal")], (t) => {
        ran.push(t.userInfo.chatId);
        return Promise.resolve();
      })
    );
    expect(ran).toEqual(["waiting-user"]);

    releaseScheduled();
    await scheduled;
  });

  it("queues an ordinary dispatch behind the shared limiter", async () => {
    let releaseScheduled = (): void => undefined;
    const scheduledGate = new Promise<void>((resolve) => {
      releaseScheduled = resolve;
    });
    const scheduled = dispatchTasksToMessageApps(
      [makeTask("q1", "Signal")],
      () => scheduledGate
    );
    await new Promise((resolve) => setImmediate(resolve));

    let ran = false;
    const other = dispatchTasksToMessageApps([makeTask("q2", "Signal")], () => {
      ran = true;
      return Promise.resolve();
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(ran).toBe(false);

    releaseScheduled();
    await Promise.all([scheduled, other]);
    expect(ran).toBe(true);
  });
});

describe("settleWithin", () => {
  it("resolves when the set drains, including promises added meanwhile", async () => {
    const pending = new Set<Promise<unknown>>();
    const track = (p: Promise<unknown>) => {
      pending.add(p);
      void p.finally(() => pending.delete(p));
    };
    let late = false;
    track(
      new Promise<void>((resolve) =>
        setTimeout(() => {
          track(
            new Promise<void>((r) =>
              setTimeout(() => {
                late = true;
                r();
              }, 10)
            )
          );
          resolve();
        }, 10)
      )
    );
    await settleWithin(pending, 1000);
    expect(late).toBe(true);
    expect(pending.size).toBe(0);
  });

  it("gives up after the timeout", async () => {
    const pending = new Set<Promise<unknown>>([new Promise(() => undefined)]);
    const started = Date.now();
    await settleWithin(pending, 30);
    expect(Date.now() - started).toBeLessThan(500);
  });
});
