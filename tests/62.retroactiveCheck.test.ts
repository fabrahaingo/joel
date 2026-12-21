import { describe, it, expect, beforeEach, vi } from "vitest";
import mongoose from "mongoose";

const h = vi.hoisted(() => ({
  sendMessageSpy: vi.fn(() => Promise.resolve(true)),
  logErrorSpy: vi.fn(() => Promise.resolve()),
  logWarningForAppsSpy: vi.fn(() => Promise.resolve()),
  umamiLogAsync: vi.fn(() => Promise.resolve()),
  callPeople: vi.fn(),
  callOrganisation: vi.fn(),
  healthy: { value: true }
}));

vi.mock("../entities/Session.ts", async (importActual) => {
  const actual = await importActual<typeof import("../entities/Session.ts")>();
  return { ...actual, sendMessage: h.sendMessageSpy };
});
vi.mock("../utils/umami.ts", () => ({
  default: { log: vi.fn(), logAsync: h.umamiLogAsync }
}));
vi.mock("../utils/debugLogger.ts", () => ({
  logError: h.logErrorSpy,
  logErrorForApps: vi.fn(() => Promise.resolve()),
  logWarningForApps: h.logWarningForAppsSpy
}));
vi.mock("../utils/JORFSearch.utils.ts", async (importActual) => {
  const actual =
    await importActual<typeof import("../utils/JORFSearch.utils.ts")>();
  return {
    ...actual,
    callJORFSearchPeople: h.callPeople,
    callJORFSearchOrganisation: h.callOrganisation
  };
});
vi.mock("../utils/jorfSearchHealth.ts", async (importActual) => {
  const actual =
    await importActual<typeof import("../utils/jorfSearchHealth.ts")>();
  return {
    ...actual,
    jorfSearchHealth: {
      ...actual.jorfSearchHealth,
      isHealthy: () => h.healthy.value
    }
  };
});

import User, { USER_SCHEMA_VERSION } from "../models/User.ts";
import People from "../models/People.ts";
import Organisation from "../models/Organisation.ts";
import RetroactiveCheck from "../models/RetroactiveCheck.ts";
import {
  readRetroactiveCheckSettings,
  resetRetroactiveCheckWarnings,
  retroactiveCheckBudget,
  runRetroactiveCheck,
  selectRetroactiveRecords
} from "../notifications/retroactiveCheck.ts";
import type { ExternalMessageOptions } from "../entities/Session.ts";
import type { JORFSearchItem } from "../entities/JORFSearchResponse.ts";
import type { MessageApp } from "../types.ts";

const opts = { whatsAppAPI: {} as unknown } as ExternalMessageOptions;
const ALL = { dailyShare: 1, maxPerRun: 100, maxDurationMs: 60_000 };
const NO_DAILY = new Set<string>();

// Previous check of every seeded state; records dated before it are eligible.
const PREV = new Date("2026-05-01T12:00:00Z");
const BEFORE = "2026-03-01";
const AFTER = "2026-06-01";

const record = (over: Partial<JORFSearchItem> = {}): JORFSearchItem => ({
  nom: "Dupont",
  prenom: "Jean",
  source_id: "JORFTEXT_OLD",
  source_date: "2026-01-10",
  source_name: "JORF",
  type_ordre: "nomination",
  organisations: [],
  ...over
});

const makeUser = (over: Record<string, unknown>) =>
  User.create({
    chatId: "r-" + Math.random().toString(36).slice(2),
    messageApp: "Telegram",
    schemaVersion: USER_SCHEMA_VERSION,
    status: "active",
    lastEngagementAt: new Date(),
    ...over
  });

const followPerson = (
  peopleId: mongoose.Types.ObjectId,
  over: Record<string, unknown> = {}
) =>
  makeUser({
    followedPeople: [{ peopleId, lastUpdate: new Date("2026-12-01") }],
    ...over
  });

const seed = (
  kind: "people" | "organisation",
  ref: string,
  seenIds: string[],
  checkedAt: Partial<Record<MessageApp, Date>> = { Telegram: PREV }
) =>
  RetroactiveCheck.create({
    kind,
    ref,
    baselineAt: PREV,
    seen: seenIds.map((id) => ({ id, at: PREV })),
    checkedAt
  });

const sentTexts = () =>
  (h.sendMessageSpy.mock.calls as unknown as unknown[][]).map((c) =>
    String(c[1])
  );

beforeEach(async () => {
  if (!mongoose.connection.db) throw new Error("no db");
  await mongoose.connection.db.dropDatabase();
  await RetroactiveCheck.syncIndexes();
  vi.clearAllMocks();
  resetRetroactiveCheckWarnings();
  h.sendMessageSpy.mockResolvedValue(true);
  h.callPeople.mockResolvedValue([]);
  h.callOrganisation.mockResolvedValue([]);
  h.healthy.value = true;
});

describe("readRetroactiveCheckSettings", () => {
  it("defaults to 1% a run, at most 200 lookups and 3 minutes", () => {
    expect(readRetroactiveCheckSettings({})).toEqual({
      dailyShare: 0.01,
      maxPerRun: 200,
      maxDurationMs: 180_000
    });
  });

  it("reads valid values, 0 included", () => {
    expect(
      readRetroactiveCheckSettings({
        RETROACTIVE_CHECK_DAILY_SHARE: "0",
        RETROACTIVE_CHECK_MAX_PER_RUN: "5",
        RETROACTIVE_CHECK_MAX_DURATION_MS: "60000"
      })
    ).toEqual({ dailyShare: 0, maxPerRun: 5, maxDurationMs: 60_000 });
  });

  it.each([
    ["-0.1", "-1", "0"],
    ["1.5", "2.5", "1.5"],
    ["abc", "x", "y"],
    [" ", "", ""]
  ])("falls back to the defaults on %j / %j / %j", (share, max, duration) => {
    expect(
      readRetroactiveCheckSettings({
        RETROACTIVE_CHECK_DAILY_SHARE: share,
        RETROACTIVE_CHECK_MAX_PER_RUN: max,
        RETROACTIVE_CHECK_MAX_DURATION_MS: duration
      })
    ).toEqual({ dailyShare: 0.01, maxPerRun: 200, maxDurationMs: 180_000 });
  });
});

describe("retroactiveCheckBudget", () => {
  const settings = { dailyShare: 0.01, maxPerRun: 20, maxDurationMs: 60_000 };

  it("is 0 with nothing followed or the check disabled", () => {
    expect(retroactiveCheckBudget(0, settings).budget).toBe(0);
    expect(
      retroactiveCheckBudget(500, {
        dailyShare: 0,
        maxPerRun: 20,
        maxDurationMs: 60_000
      }).budget
    ).toBe(0);
  });

  it("rounds up so a small follow list still rotates", () => {
    expect(retroactiveCheckBudget(1, settings)).toEqual({
      budget: 1,
      wanted: 1,
      capped: false
    });
    expect(retroactiveCheckBudget(150, settings).budget).toBe(2);
  });

  it("caps at maxPerRun and says so", () => {
    expect(retroactiveCheckBudget(5000, settings)).toEqual({
      budget: 20,
      wanted: 50,
      capped: true
    });
  });
});

describe("selectRetroactiveRecords", () => {
  const now = new Date("2026-12-12T10:00:00Z");
  const state = (
    seen: { id: string; at: Date }[],
    checkedAt: Partial<Record<MessageApp, Date>> = { Telegram: PREV }
  ) => ({ baselineAt: PREV, seen, checkedAt });

  it("ignores records already seen before the previous check", () => {
    const res = selectRetroactiveRecords(
      [record({ source_id: "A", source_date: BEFORE })],
      state([{ id: "A", at: PREV }]),
      "Telegram",
      now,
      NO_DAILY
    );
    expect(res).toEqual({ records: [], newIds: [] });
  });

  it("selects a new record dated before the previous check", () => {
    const item = record({ source_id: "B", source_date: BEFORE });
    const res = selectRetroactiveRecords(
      [item],
      state([]),
      "Telegram",
      now,
      NO_DAILY
    );
    expect(res).toEqual({ records: [item], newIds: ["B"] });
  });

  it("records but leaves to the daily run a new record dated after it", () => {
    const res = selectRetroactiveRecords(
      [record({ source_id: "C", source_date: AFTER })],
      state([]),
      "Telegram",
      now,
      NO_DAILY
    );
    expect(res).toEqual({ records: [], newIds: ["C"] });
  });

  it("skips records the daily run delivers this run", () => {
    const res = selectRetroactiveRecords(
      [record({ source_id: "D", source_date: BEFORE })],
      state([]),
      "Telegram",
      now,
      new Set(["D"])
    );
    expect(res).toEqual({ records: [], newIds: ["D"] });
  });

  it("selects a record another app found since this app's check", () => {
    const item = record({ source_id: "E", source_date: BEFORE });
    const res = selectRetroactiveRecords(
      [item],
      state([{ id: "E", at: new Date("2026-08-01") }]),
      "Telegram",
      now,
      NO_DAILY
    );
    expect(res).toEqual({ records: [item], newIds: [] });
  });

  it("measures an app that never checked from the baseline", () => {
    const item = record({ source_id: "F", source_date: BEFORE });
    const seenLater = state([{ id: "F", at: new Date("2026-08-01") }]);
    expect(
      selectRetroactiveRecords([item], seenLater, "Matrix", now, NO_DAILY)
        .records
    ).toEqual([item]);
    const seenAtBaseline = state([{ id: "F", at: PREV }]);
    expect(
      selectRetroactiveRecords([item], seenAtBaseline, "Matrix", now, NO_DAILY)
        .records
    ).toEqual([]);
  });

  it("keeps the earliest sighting of an id recorded twice", () => {
    const res = selectRetroactiveRecords(
      [record({ source_id: "G", source_date: BEFORE })],
      state([
        { id: "G", at: new Date("2026-08-01") },
        { id: "G", at: new Date("2026-01-01") }
      ]),
      "Telegram",
      now,
      NO_DAILY
    );
    expect(res.records).toEqual([]);
  });

  it("lists a new id once even when it backs several records", () => {
    const items = [
      record({ source_id: "H", source_date: BEFORE, type_ordre: "nomination" }),
      record({ source_id: "H", source_date: BEFORE, type_ordre: "cessation" })
    ];
    const res = selectRetroactiveRecords(
      items,
      state([]),
      "Telegram",
      now,
      NO_DAILY
    );
    expect(res).toEqual({ records: items, newIds: ["H"] });
  });
});

describe("runRetroactiveCheck: people", () => {
  it("records a baseline on the first check and notifies nothing", async () => {
    const person = await People.create({ nom: "Dupont", prenom: "Jean" });
    await followPerson(person._id);
    h.callPeople.mockResolvedValue([
      record({ source_id: "A", source_date: BEFORE }),
      record({ source_id: "B", source_date: BEFORE })
    ]);

    const [summary] = await runRetroactiveCheck(
      "Telegram",
      opts,
      NO_DAILY,
      ALL
    );

    expect(h.callPeople).toHaveBeenCalledWith("Jean Dupont", "Telegram");
    expect(summary).toMatchObject({ checked: 1, records: 0 });
    expect(h.sendMessageSpy).not.toHaveBeenCalled();
    const state = await RetroactiveCheck.findOne({
      kind: "people",
      ref: person._id.toString()
    }).lean();
    expect(state?.seen.map((s) => s.id).sort()).toEqual(["A", "B"]);
    expect(state?.checkedAt.Telegram).toBeInstanceOf(Date);
  });

  it("notifies a record added before the previous check, once", async () => {
    const person = await People.create({ nom: "Dupont", prenom: "Jean" });
    const lastUpdate = new Date("2026-12-01");
    const user = await followPerson(person._id);
    await seed("people", person._id.toString(), ["A"]);
    h.callPeople.mockResolvedValue([
      record({ source_id: "A", source_date: BEFORE }),
      record({ source_id: "NEW", source_date: BEFORE }),
      record({ source_id: "RECENT", source_date: AFTER })
    ]);

    const [summary] = await runRetroactiveCheck(
      "Telegram",
      opts,
      NO_DAILY,
      ALL
    );

    expect(summary).toMatchObject({ checked: 1, records: 1 });
    expect(h.sendMessageSpy).toHaveBeenCalledTimes(1);
    expect(sentTexts()[0]).toContain("a posteriori");
    const refreshedUser = await User.findById(user._id).lean();
    expect(refreshedUser?.followedPeople[0].lastUpdate.getTime()).toBe(
      lastUpdate.getTime()
    );
    const state = await RetroactiveCheck.findOne({ kind: "people" }).lean();
    expect(state?.seen.map((s) => s.id).sort()).toEqual(["A", "NEW", "RECENT"]);
    expect(state?.checkedAt.Telegram?.getTime()).toBeGreaterThan(
      PREV.getTime()
    );

    h.sendMessageSpy.mockClear();
    await runRetroactiveCheck("Telegram", opts, NO_DAILY, ALL);
    expect(h.sendMessageSpy).not.toHaveBeenCalled();
  });

  it("keeps an entity due when delivering its records fails", async () => {
    const person = await People.create({ nom: "Dupont", prenom: "Jean" });
    await followPerson(person._id);
    await seed("people", person._id.toString(), ["A"]);
    h.callPeople.mockResolvedValue([
      record({ source_id: "NEW", source_date: BEFORE })
    ]);
    const find = vi.spyOn(User, "find").mockImplementationOnce(() => {
      throw new Error("db down");
    });

    await expect(
      runRetroactiveCheck("Telegram", opts, NO_DAILY, ALL)
    ).rejects.toThrow("db down");
    find.mockRestore();

    const state = await RetroactiveCheck.findOne({ kind: "people" }).lean();
    expect(state?.checkedAt.Telegram?.getTime()).toBe(PREV.getTime());
    expect(state?.seen.map((s) => s.id)).toEqual(["A"]);

    await runRetroactiveCheck("Telegram", opts, NO_DAILY, ALL);
    expect(h.sendMessageSpy).toHaveBeenCalledTimes(1);
    expect(sentTexts()[0]).toContain("a posteriori");
  });

  it("stops looking up once the duration budget is spent", async () => {
    const people = await People.create([
      { nom: "A", prenom: "Jean" },
      { nom: "B", prenom: "Jean" }
    ]);
    await makeUser({
      followedPeople: people.map((p) => ({
        peopleId: p._id,
        lastUpdate: new Date()
      }))
    });
    vi.useFakeTimers({ toFake: ["Date"] });
    h.callPeople.mockImplementation(() => {
      vi.setSystemTime(Date.now() + 2_000);
      return Promise.resolve([]);
    });

    try {
      const [people_, organisations] = await runRetroactiveCheck(
        "Telegram",
        opts,
        NO_DAILY,
        { dailyShare: 1, maxPerRun: 100, maxDurationMs: 1_000 }
      );
      expect(people_).toMatchObject({ checked: 1, outOfTime: true });
      expect(organisations.checked).toBe(0);
    } finally {
      vi.useRealTimers();
    }
    expect(h.callPeople).toHaveBeenCalledTimes(1);
    const payloads = h.umamiLogAsync.mock.calls.map(
      (c) =>
        ((c as unknown[])[0] as { payload: Record<string, unknown> }).payload
    );
    expect(payloads[0]).toMatchObject({ kind: "people", out_of_time: true });
  });

  it("routes a WhatsApp user near the end of their window to pending", async () => {
    const person = await People.create({ nom: "Dupont", prenom: "Jean" });
    const whatsApp = (lastEngagementAt: Date) =>
      followPerson(person._id, {
        messageApp: "WhatsApp",
        lastEngagementAt,
        waitingReengagement: true
      });
    const closing = await whatsApp(
      new Date(Date.now() - 24 * 3600_000 + 5 * 60_000)
    );
    const open = await whatsApp(new Date(Date.now() - 3600_000));
    await seed("people", person._id.toString(), ["A"], { WhatsApp: PREV });
    h.callPeople.mockResolvedValue([
      record({ source_id: "NEW", source_date: BEFORE })
    ]);

    await runRetroactiveCheck("WhatsApp", opts, NO_DAILY, ALL);

    expect(h.sendMessageSpy).toHaveBeenCalledTimes(1);
    expect((h.sendMessageSpy.mock.calls[0] as unknown[])[0]).toMatchObject({
      chatId: open.chatId
    });
    const pending = await User.findById(closing._id).lean();
    expect(pending?.pendingNotifications).toHaveLength(1);
    const sent = await User.findById(open._id).lean();
    expect(sent?.pendingNotifications ?? []).toHaveLength(0);
  });

  it("lets every app deliver a record found by another app's check", async () => {
    const person = await People.create({ nom: "Dupont", prenom: "Jean" });
    await followPerson(person._id);
    await followPerson(person._id, { messageApp: "Matrix" });
    await seed("people", person._id.toString(), ["A"], {
      Telegram: PREV,
      Matrix: PREV
    });
    h.callPeople.mockResolvedValue([
      record({ source_id: "A", source_date: BEFORE }),
      record({ source_id: "NEW", source_date: BEFORE })
    ]);

    await runRetroactiveCheck("Telegram", opts, NO_DAILY, ALL);
    await runRetroactiveCheck("Matrix", opts, NO_DAILY, ALL);

    const apps = (h.sendMessageSpy.mock.calls as unknown as unknown[][]).map(
      (c) => (c[0] as { messageApp: MessageApp }).messageApp
    );
    expect(apps).toEqual(["Telegram", "Matrix"]);
    const state = await RetroactiveCheck.findOne({ kind: "people" }).lean();
    expect(state?.seen.filter((s) => s.id === "NEW")).toHaveLength(1);
  });

  it("does not deliver records the daily run already covers", async () => {
    const person = await People.create({ nom: "Dupont", prenom: "Jean" });
    await followPerson(person._id);
    await seed("people", person._id.toString(), []);
    h.callPeople.mockResolvedValue([
      record({ source_id: "TODAY", source_date: BEFORE })
    ]);

    await runRetroactiveCheck("Telegram", opts, new Set(["TODAY"]), ALL);

    expect(h.sendMessageSpy).not.toHaveBeenCalled();
  });

  it("checks the never-checked and oldest-checked first, within budget", async () => {
    const [a, b, c] = await People.create([
      { nom: "A", prenom: "Jean" },
      { nom: "B", prenom: "Jean" },
      { nom: "C", prenom: "Jean" }
    ]);
    await makeUser({
      followedPeople: [a, b, c].map((p) => ({
        peopleId: p._id,
        lastUpdate: new Date()
      }))
    });
    await seed("people", a._id.toString(), [], {
      Telegram: new Date("2026-04-01")
    });
    await seed("people", b._id.toString(), [], {
      Telegram: new Date("2026-02-01")
    });
    const settings = {
      dailyShare: 1 / 3,
      maxPerRun: 100,
      maxDurationMs: 60_000
    };

    await runRetroactiveCheck("Telegram", opts, NO_DAILY, settings);
    await runRetroactiveCheck("Telegram", opts, NO_DAILY, settings);
    await runRetroactiveCheck("Telegram", opts, NO_DAILY, settings);

    expect(h.callPeople.mock.calls.map((call) => call[0] as string)).toEqual([
      "Jean C",
      "Jean B",
      "Jean A"
    ]);
  });

  it("only counts active follows on the app being checked", async () => {
    const [a, b, c] = await People.create([
      { nom: "A", prenom: "Jean" },
      { nom: "B", prenom: "Jean" },
      { nom: "C", prenom: "Jean" }
    ]);
    await followPerson(a._id);
    await followPerson(b._id, { status: "blocked" });
    await followPerson(c._id, { messageApp: "Matrix" });

    const [summary] = await runRetroactiveCheck(
      "Telegram",
      opts,
      NO_DAILY,
      ALL
    );

    expect(summary.followed).toBe(1);
    expect(h.callPeople).toHaveBeenCalledTimes(1);
    expect(h.callPeople).toHaveBeenCalledWith("Jean A", "Telegram");
  });

  it("leaves an entity due when its lookup fails", async () => {
    const person = await People.create({ nom: "Dupont", prenom: "Jean" });
    await followPerson(person._id);
    await seed("people", person._id.toString(), ["A"]);
    h.callPeople.mockResolvedValue(null);

    const [summary] = await runRetroactiveCheck(
      "Telegram",
      opts,
      NO_DAILY,
      ALL
    );

    expect(summary.checked).toBe(0);
    const state = await RetroactiveCheck.findOne({ kind: "people" }).lean();
    expect(state?.checkedAt.Telegram?.getTime()).toBe(PREV.getTime());
    expect(h.umamiLogAsync).not.toHaveBeenCalled();
  });

  it("skips a followed person missing from the People collection", async () => {
    await followPerson(new mongoose.Types.ObjectId());
    const [summary] = await runRetroactiveCheck(
      "Telegram",
      opts,
      NO_DAILY,
      ALL
    );
    expect(summary.checked).toBe(0);
    expect(h.callPeople).not.toHaveBeenCalled();
  });

  it("stops looking up while JORFSearch is down", async () => {
    const person = await People.create({ nom: "Dupont", prenom: "Jean" });
    await followPerson(person._id);
    h.healthy.value = false;

    const [summary] = await runRetroactiveCheck(
      "Telegram",
      opts,
      NO_DAILY,
      ALL
    );

    expect(summary.checked).toBe(0);
    expect(h.callPeople).not.toHaveBeenCalled();
  });

  it("warns about a followed person JORFSearch no longer knows", async () => {
    const person = await People.create({ nom: "Dupnt", prenom: "Jean" });
    await followPerson(person._id);
    await seed("people", person._id.toString(), ["A"]);
    h.callPeople.mockResolvedValue([]);

    const [summary] = await runRetroactiveCheck(
      "Telegram",
      opts,
      NO_DAILY,
      ALL
    );

    expect(summary.vanished).toEqual(["Jean Dupnt"]);
    expect(h.logWarningForAppsSpy).toHaveBeenCalledWith(
      ["Telegram"],
      expect.stringContaining("Jean Dupnt")
    );
  });

  it("does not warn about a person JORFSearch never knew", async () => {
    const person = await People.create({ nom: "Dupont", prenom: "Jean" });
    await followPerson(person._id);
    await seed("people", person._id.toString(), []);

    await runRetroactiveCheck("Telegram", opts, NO_DAILY, ALL);

    expect(h.logWarningForAppsSpy).not.toHaveBeenCalled();
  });

  it("warns when maxPerRun slows the rotation down", async () => {
    const people = await People.create([
      { nom: "A", prenom: "Jean" },
      { nom: "B", prenom: "Jean" }
    ]);
    await makeUser({
      followedPeople: people.map((p) => ({
        peopleId: p._id,
        lastUpdate: new Date()
      }))
    });

    await runRetroactiveCheck("Telegram", opts, NO_DAILY, {
      dailyShare: 1,
      maxPerRun: 1,
      maxDurationMs: 60_000
    });

    expect(h.callPeople).toHaveBeenCalledTimes(1);
    expect(h.logWarningForAppsSpy).toHaveBeenCalledWith(
      ["Telegram"],
      expect.stringContaining("a full rotation takes 2 runs")
    );
  });

  it("repeats the capped-rotation warning only when it changes or a week passes", async () => {
    const people = await People.create([
      { nom: "A", prenom: "Jean" },
      { nom: "B", prenom: "Jean" },
      { nom: "C", prenom: "Jean" }
    ]);
    const follow = (ids: mongoose.Types.ObjectId[]) =>
      makeUser({
        followedPeople: ids.map((peopleId) => ({
          peopleId,
          lastUpdate: new Date()
        }))
      });
    await follow([people[0]._id, people[1]._id]);
    const capped = { dailyShare: 1, maxPerRun: 1, maxDurationMs: 60_000 };
    const capWarnings = () =>
      h.logWarningForAppsSpy.mock.calls.filter((c) =>
        String((c as unknown[])[1]).includes("a full rotation takes")
      );

    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date("2026-12-21T08:00:00Z"));
      await runRetroactiveCheck("Telegram", opts, NO_DAILY, capped);
      await runRetroactiveCheck("Telegram", opts, NO_DAILY, capped);
      expect(capWarnings()).toHaveLength(1);

      // Another app has its own warning.
      await runRetroactiveCheck("WhatsApp", opts, NO_DAILY, capped);

      await follow([people[2]._id]);
      await runRetroactiveCheck("Telegram", opts, NO_DAILY, capped);
      expect(capWarnings()).toHaveLength(2);
      expect(String((capWarnings()[1] as unknown[])[1])).toContain(
        "a full rotation takes 3 runs"
      );

      vi.setSystemTime(new Date("2026-12-27T08:00:00Z"));
      await runRetroactiveCheck("Telegram", opts, NO_DAILY, capped);
      expect(capWarnings()).toHaveLength(2);

      vi.setSystemTime(new Date("2026-12-28T08:00:01Z"));
      await runRetroactiveCheck("Telegram", opts, NO_DAILY, capped);
      expect(capWarnings()).toHaveLength(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does nothing when disabled", async () => {
    const person = await People.create({ nom: "Dupont", prenom: "Jean" });
    await followPerson(person._id);

    await runRetroactiveCheck("Telegram", opts, NO_DAILY, {
      dailyShare: 0,
      maxPerRun: 20,
      maxDurationMs: 60_000
    });

    expect(h.callPeople).not.toHaveBeenCalled();
    expect(await RetroactiveCheck.countDocuments()).toBe(0);
  });

  it("reports each checked kind to umami", async () => {
    const person = await People.create({ nom: "Dupont", prenom: "Jean" });
    await followPerson(person._id);
    await seed("people", person._id.toString(), []);
    h.callPeople.mockResolvedValue([
      record({ source_id: "NEW", source_date: BEFORE })
    ]);

    await runRetroactiveCheck("Telegram", opts, NO_DAILY, ALL);

    expect(h.umamiLogAsync).toHaveBeenCalledWith({
      event: "/retroactive-check",
      messageApp: "Telegram",
      payload: {
        kind: "people",
        followed_nb: 1,
        checked_nb: 1,
        records_nb: 1,
        vanished_nb: 0,
        out_of_time: false
      }
    });
  });
});

describe("runRetroactiveCheck: organisations", () => {
  const WID = "Q1";
  const OTHER = "Q2";

  it("notifies the checked organisation's followers only", async () => {
    await Organisation.create([
      { nom: "Conseil", wikidataId: WID },
      { nom: "Autre", wikidataId: OTHER }
    ]);
    const follow = (wikidataId: string) =>
      makeUser({
        followedOrganisations: [
          { wikidataId, lastUpdate: new Date("2026-12-01") }
        ]
      });
    await follow(WID);
    await follow(OTHER);
    await seed("organisation", WID, ["A"]);
    // OTHER is already checked: only WID is due with a budget of 1.
    await seed("organisation", OTHER, [], { Telegram: new Date() });
    const shared = record({
      source_id: "NEW",
      source_date: BEFORE,
      organisations: [
        { nom: "Conseil", wikidata_id: WID },
        { nom: "Autre", wikidata_id: OTHER }
      ]
    });
    h.callOrganisation.mockResolvedValue([shared]);

    const summaries = await runRetroactiveCheck("Telegram", opts, NO_DAILY, {
      dailyShare: 0.5,
      maxPerRun: 100,
      maxDurationMs: 60_000
    });

    expect(h.callOrganisation).toHaveBeenCalledTimes(1);
    expect(h.callOrganisation).toHaveBeenCalledWith(WID, "Telegram");
    expect(summaries[1]).toMatchObject({
      kind: "organisation",
      checked: 1,
      records: 1
    });
    expect(h.sendMessageSpy).toHaveBeenCalledTimes(1);
    expect(sentTexts()[0]).toContain("Conseil");
    expect(sentTexts()[0]).toContain("a posteriori");
  });

  it("never reports an organisation as vanished", async () => {
    await Organisation.create({ nom: "Conseil", wikidataId: WID });
    await makeUser({
      followedOrganisations: [{ wikidataId: WID, lastUpdate: new Date() }]
    });
    await seed("organisation", WID, ["A"]);

    const summaries = await runRetroactiveCheck(
      "Telegram",
      opts,
      NO_DAILY,
      ALL
    );

    expect(summaries[1].vanished).toEqual([]);
    expect(h.logWarningForAppsSpy).not.toHaveBeenCalled();
  });
});
