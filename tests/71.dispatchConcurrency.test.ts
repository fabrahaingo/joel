import { describe, it, expect, vi, beforeEach } from "vitest";

const h = vi.hoisted(() => ({
  logErrorForAppsSpy: vi.fn(() => Promise.resolve()),
  notifyFn: vi.fn(() => Promise.resolve()),
  notifyOrg: vi.fn(() => Promise.resolve()),
  notifyPeople: vi.fn(() => Promise.resolve()),
  notifyName: vi.fn(() => Promise.resolve()),
  notifyAlert: vi.fn(() => Promise.resolve())
}));

vi.mock("../utils/debugLogger.ts", () => ({
  logError: vi.fn(() => Promise.resolve()),
  logErrorForApps: h.logErrorForAppsSpy,
  logWarningForApps: vi.fn(() => Promise.resolve())
}));
vi.mock("../notifications/functionTagNotifications.ts", () => ({
  notifyFunctionTagsUpdates: h.notifyFn
}));
vi.mock("../notifications/organisationNotifications.ts", () => ({
  notifyOrganisationsUpdates: h.notifyOrg
}));
vi.mock("../notifications/peopleNotifications.ts", () => ({
  notifyPeopleUpdates: h.notifyPeople
}));
vi.mock("../notifications/nameNotifications.ts", () => ({
  notifyNameMentionUpdates: h.notifyName
}));
vi.mock("../notifications/alertStringNotifications.ts", () => ({
  notifyAlertStringUpdates: h.notifyAlert
}));

import { Types } from "mongoose";
import {
  dispatchQueuedChats,
  dispatchTasksToMessageApps,
  NotificationTask
} from "../notifications/notificationDispatch.ts";
import { notifyAllFollows } from "../notifications/runNotificationProcess.ts";
import { MATRIX_API_SENDING_CONCURRENCY } from "../entities/MatrixSession.ts";
import type { JORFSearchItem } from "../entities/JORFSearchResponse.ts";
import type { JORFSearchPublication } from "../entities/JORFSearchResponseMeta.ts";
import type { MessageApp } from "../types.ts";

const makeTask = (
  chatId: string,
  messageApp: MessageApp,
  label: string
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
  updatedRecordsMap: new Map([[label, []]]),
  recordCount: 1
});

const labelOf = (task: NotificationTask<string>) =>
  [...task.updatedRecordsMap.keys()][0];

const tick = () => new Promise((resolve) => setImmediate(resolve));

interface Gate {
  release: () => void;
  wait: Promise<void>;
}
const gate = (): Gate => {
  let release = (): void => undefined;
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { release, wait };
};

describe("dispatch per-chat lock", () => {
  it("never runs two tasks of one chat at once, and keeps submission order", async () => {
    const running = new Map<string, number>();
    let overlap = false;
    const started: string[] = [];
    const gates = new Map<string, Gate>();

    const taskFunction = async (task: NotificationTask<string>) => {
      const chat = task.userInfo.chatId;
      const count = (running.get(chat) ?? 0) + 1;
      running.set(chat, count);
      if (count > 1) overlap = true;
      started.push(labelOf(task));
      const g = gate();
      gates.set(labelOf(task), g);
      await g.wait;
      running.set(chat, (running.get(chat) ?? 1) - 1);
    };

    // Two handlers dispatching at the same time, both with a task for "shared".
    const first = dispatchTasksToMessageApps(
      [
        makeTask("shared", "Telegram", "h1-shared"),
        makeTask("solo", "Telegram", "h1-solo")
      ],
      taskFunction
    );
    const second = dispatchTasksToMessageApps(
      [makeTask("shared", "Telegram", "h2-shared")],
      taskFunction
    );
    await tick();

    // The second handler's task for "shared" waits for the first one.
    expect(started.sort()).toEqual(["h1-shared", "h1-solo"]);
    gates.get("h1-solo")?.release();
    await tick();
    expect(started).not.toContain("h2-shared");

    gates.get("h1-shared")?.release();
    await tick();
    expect(started).toContain("h2-shared");
    gates.get("h2-shared")?.release();

    await Promise.all([first, second]);
    expect(overlap).toBe(false);
    expect(dispatchQueuedChats()).toBe(0);
  });

  it("runs the next task of a chat after the previous one threw", async () => {
    const seen: string[] = [];
    await Promise.all([
      dispatchTasksToMessageApps(
        [makeTask("chat-err", "Telegram", "boom")],
        () => Promise.reject(new Error("boom"))
      ),
      dispatchTasksToMessageApps(
        [makeTask("chat-err", "Telegram", "after")],
        (task) => {
          seen.push(labelOf(task));
          return Promise.resolve();
        }
      )
    ]);
    expect(seen).toEqual(["after"]);
  });
});

describe("dispatch shared app limiter", () => {
  it("caps an app's concurrency across concurrent dispatch calls", async () => {
    let active = 0;
    let peak = 0;
    const taskFunction = async () => {
      active++;
      peak = Math.max(peak, active);
      await tick();
      await tick();
      active--;
    };
    const batch = (prefix: string) =>
      Array.from({ length: 6 }, (_, i) =>
        makeTask(`${prefix}-${String(i)}`, "Matrix", prefix)
      );

    await Promise.all([
      dispatchTasksToMessageApps(batch("a"), taskFunction),
      dispatchTasksToMessageApps(batch("b"), taskFunction),
      dispatchTasksToMessageApps(batch("c"), taskFunction)
    ]);
    expect(peak).toBe(MATRIX_API_SENDING_CONCURRENCY);
  });

  it("keeps Signal sends one at a time across dispatch calls", async () => {
    let active = 0;
    let peak = 0;
    const taskFunction = async () => {
      active++;
      peak = Math.max(peak, active);
      await tick();
      active--;
    };
    await Promise.all([
      dispatchTasksToMessageApps(
        [makeTask("s1", "Signal", "x"), makeTask("s2", "Signal", "x")],
        taskFunction
      ),
      dispatchTasksToMessageApps(
        [makeTask("s3", "Signal", "y"), makeTask("s4", "Signal", "y")],
        taskFunction
      )
    ]);
    expect(peak).toBe(1);
  });
});

describe("notifyAllFollows runs the handlers concurrently", () => {
  const records = [{ source_id: "JORFTEXT1" }] as unknown as JORFSearchItem[];
  const meta = [{ id: "JORFTEXT2" }] as unknown as JORFSearchPublication[];

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("starts every handler before any finishes", async () => {
    const gates = [gate(), gate(), gate(), gate(), gate()];
    const spies = [
      h.notifyFn,
      h.notifyOrg,
      h.notifyPeople,
      h.notifyName,
      h.notifyAlert
    ];
    spies.forEach((spy, idx) =>
      spy.mockImplementationOnce(() => gates[idx].wait)
    );

    const run = notifyAllFollows(records, meta, ["Telegram"], {}, new Date());
    await tick();
    for (const spy of spies) expect(spy).toHaveBeenCalledTimes(1);

    gates.forEach((g) => {
      g.release();
    });
    expect(await run).toEqual([]);
  });

  it("isolates a failing handler and reports failures in handler order", async () => {
    const peopleDone = gate();
    h.notifyName.mockImplementationOnce(() =>
      Promise.reject(new Error("name boom"))
    );
    h.notifyFn.mockImplementationOnce(async () => {
      await peopleDone.wait;
      throw new Error("tags boom");
    });
    let peopleFinished = false;
    h.notifyPeople.mockImplementationOnce(async () => {
      await tick();
      peopleFinished = true;
      peopleDone.release();
    });

    const failed = await notifyAllFollows(
      records,
      meta,
      ["Telegram"],
      {},
      new Date()
    );

    expect(failed).toEqual(["function tags", "name mentions"]);
    expect(peopleFinished).toBe(true);
    expect(h.notifyOrg).toHaveBeenCalledTimes(1);
    expect(h.notifyAlert).toHaveBeenCalledTimes(1);
    expect(h.logErrorForAppsSpy).toHaveBeenCalledTimes(2);
  });
});
