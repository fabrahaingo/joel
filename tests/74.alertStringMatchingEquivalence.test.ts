import { describe, it, expect, beforeEach, vi } from "vitest";
import mongoose, { Types } from "mongoose";

const { dispatchSpy } = vi.hoisted(() => ({
  dispatchSpy: vi.fn<(tasks: unknown[], fn: unknown) => Promise<void>>(() =>
    Promise.resolve()
  )
}));

vi.mock("../notifications/notificationDispatch.ts", () => ({
  dispatchTasksToMessageApps: dispatchSpy
}));
vi.mock("../utils/umami.ts", () => ({
  default: { log: vi.fn(), logAsync: vi.fn(() => Promise.resolve()) }
}));
vi.mock("../utils/debugLogger.ts", () => ({
  logError: vi.fn(() => Promise.resolve())
}));

import User, { USER_SCHEMA_VERSION } from "../models/User.ts";
import { notifyAlertStringUpdates } from "../notifications/alertStringNotifications.ts";
import { normalizeFrenchText } from "../utils/text.utils.ts";
import type { ExternalMessageOptions } from "../entities/Session.ts";
import type { JORFSearchPublication } from "../entities/JORFSearchResponseMeta.ts";
import type { NotificationTask } from "../notifications/notificationDispatch.ts";
import type { IUser } from "../types.ts";

type Task = NotificationTask<string, JORFSearchPublication>;

const opts = {} as ExternalMessageOptions;

function mulberry32(seed: number) {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const TITLE_WORDS = [
  "Décret",
  "Arrêté",
  "portant",
  "nomination",
  "nominations",
  "au",
  "corps",
  "des",
  "ingénieurs",
  "de",
  "l'armement",
  "concours",
  "externe",
  "attachés",
  "budget",
  "Nouméa",
  "travaux",
  "préfet",
  "préfète",
  "Œuvre"
];
const ALERT_POOL = [
  "budget",
  "Budgét",
  "ingénieurs armement",
  "ingenieur armements",
  "concours attaché",
  "Nouméa",
  "préfet nomination",
  "decret portant nominations",
  "ingénieurs de l'armemnt",
  "oeuvre",
  "zzz absent"
];

const pick = <T>(r: () => number, items: T[]) =>
  items[Math.floor(r() * items.length)];

const makeRecords = (r: () => number, n: number): JORFSearchPublication[] =>
  Array.from({ length: n }, (_, i) => {
    const roll = r();
    const date =
      roll < 0.1
        ? undefined
        : roll < 0.15
          ? "not a date"
          : `2026-06-${String(1 + Math.floor(r() * 28)).padStart(2, "0")}`;
    return {
      id: `JORFTEXT${String(i).padStart(6, "0")}`,
      date,
      title: Array.from({ length: 3 + Math.floor(r() * 12) }, () =>
        pick(r, TITLE_WORDS)
      ).join(" "),
      tags: {}
    } as JORFSearchPublication;
  });

const STOPWORDS = ["de", "des", "l", "au"];
const meaningfulWords = (text: string) =>
  normalizeFrenchText(text)
    .split(" ")
    .filter((word) => !STOPWORDS.includes(word));
const singular = (word: string) =>
  word.length > 3 ? word.replace(/[sx]$/, "") : word;
const containsAllWords = (title: string, alertString: string) => {
  const titleWords = meaningfulWords(title);
  const alertWords = meaningfulWords(alertString);
  return (
    alertWords.length > 0 &&
    alertWords.every((word) =>
      titleWords.some(
        (titleWord) =>
          singular(titleWord) === singular(word) ||
          (word.length >= 5 && titleWord.startsWith(word))
      )
    )
  );
};

// Per user, per follow: every record containing all the alert words and that is
// either undated or published after the follow's lastUpdate.
function expectedTasks(
  users: IUser[],
  records: JORFSearchPublication[]
): Task[] {
  const tasks: Task[] = [];
  for (const user of users) {
    const map = new Map<string, JORFSearchPublication[]>();
    for (const follow of user.followedMeta) {
      if (!follow.alertString) continue;
      const matched = records.filter((record) => {
        if (!containsAllWords(record.title, follow.alertString)) return false;
        const publicationDate = record.date ? new Date(record.date) : null;
        return publicationDate
          ? publicationDate.getTime() > follow.lastUpdate.getTime()
          : true;
      });
      if (matched.length > 0) map.set(follow.alertString, matched);
    }
    let count = 0;
    map.forEach((items) => (count += items.length));
    if (count > 0) {
      tasks.push({
        userId: user._id,
        userInfo: {
          messageApp: user.messageApp,
          chatId: user.chatId,
          roomId: user.roomId,
          status: user.status,
          waitingReengagement: user.waitingReengagement,
          hasAccount: true,
          lastEngagementAt: user.lastEngagementAt
        },
        updatedRecordsMap: map,
        recordCount: count
      });
    }
  }
  return tasks;
}

const serializeTasks = (tasks: Task[]) =>
  tasks.map((task) => ({
    ...task,
    userId: task.userId.toString(),
    updatedRecordsMap: [...task.updatedRecordsMap.entries()]
  }));

const seedUsers = async (
  r: () => number,
  n: number,
  alertPool: string[]
): Promise<IUser[]> => {
  const docs = Array.from({ length: n }, (_, i) => ({
    _id: new Types.ObjectId(),
    chatId: `eq-${String(i)}`,
    messageApp: "Telegram",
    schemaVersion: USER_SCHEMA_VERSION,
    status: "active",
    lastEngagementAt: new Date("2026-06-15T00:00:00Z"),
    followedMeta: Array.from({ length: Math.floor(r() * 4) }, () => ({
      alertString: pick(r, alertPool),
      lastUpdate: new Date(
        `2026-06-${String(1 + Math.floor(r() * 28)).padStart(2, "0")}T12:00:00Z`
      )
    }))
  }));
  await User.collection.insertMany(docs);
  return (await User.find(
    { "followedMeta.0": { $exists: true } },
    {
      _id: 1,
      messageApp: 1,
      chatId: 1,
      roomId: 1,
      status: 1,
      followedMeta: 1,
      waitingReengagement: 1,
      lastEngagementAt: 1
    }
  ).lean()) as unknown as IUser[];
};

beforeEach(async () => {
  if (!mongoose.connection.db) throw new Error("no db");
  await mongoose.connection.db.dropDatabase();
  vi.clearAllMocks();
});

describe("notifyAlertStringUpdates matching", () => {
  it("builds the same tasks as matching every follow against every record", async () => {
    const r = mulberry32(74);
    const records = makeRecords(r, 300);
    const users = await seedUsers(r, 400, ALERT_POOL);

    await notifyAlertStringUpdates(records, ["Telegram"], opts, new Date());

    const expected = expectedTasks(users, records);
    expect(expected.length).toBeGreaterThan(100);
    expect(dispatchSpy).toHaveBeenCalledTimes(1);
    const tasks = dispatchSpy.mock.calls[0][0] as Task[];
    expect(serializeTasks(tasks)).toEqual(serializeTasks(expected));
  });

  it("lets other callbacks run while matching many alerts and users", async () => {
    const r = mulberry32(75);
    const records = makeRecords(r, 50);
    const alertPool = Array.from({ length: 700 }, () =>
      [1, 2, 3].map(() => pick(r, TITLE_WORDS)).join(" ")
    );
    const users = await seedUsers(r, 1200, alertPool);

    const matchedRecordIds = new Set(
      expectedTasks(users, records).flatMap((task) =>
        [...task.updatedRecordsMap.values()].flat().map((record) => record.id)
      )
    );
    expect(matchedRecordIds.size).toBeGreaterThan(0);

    const setImmediateSpy = vi.spyOn(globalThis, "setImmediate");
    let yieldsBeforeDispatch = -1;
    dispatchSpy.mockImplementationOnce(() => {
      yieldsBeforeDispatch = setImmediateSpy.mock.calls.length;
      return Promise.resolve();
    });
    try {
      await notifyAlertStringUpdates(records, ["Telegram"], opts, new Date());
    } finally {
      setImmediateSpy.mockRestore();
    }

    // One yield per 200 distinct alerts and per 500 users with follows
    const distinctAlerts = new Set(
      users.flatMap((user) => user.followedMeta.map((f) => f.alertString))
    ).size;
    const expectedYields =
      Math.floor(distinctAlerts / 200) + Math.floor(users.length / 500);
    expect(expectedYields).toBeGreaterThanOrEqual(3);
    expect(yieldsBeforeDispatch).toBeGreaterThanOrEqual(expectedYields);
  });
});
