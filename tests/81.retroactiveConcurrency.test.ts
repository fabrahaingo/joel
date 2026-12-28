import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import mongoose from "mongoose";

const h = vi.hoisted(() => ({
  sendMessageSpy: vi.fn(() => Promise.resolve(true)),
  callPeople: vi.fn(),
  callOrganisation: vi.fn(),
  healthy: { value: true }
}));

vi.mock("../entities/Session.ts", async (importActual) => {
  const actual = await importActual<typeof import("../entities/Session.ts")>();
  return { ...actual, sendMessage: h.sendMessageSpy };
});
vi.mock("../utils/umami.ts", () => ({
  default: { log: vi.fn(), logAsync: vi.fn(() => Promise.resolve()) }
}));
vi.mock("../utils/debugLogger.ts", () => ({
  logError: vi.fn(() => Promise.resolve()),
  logErrorForApps: vi.fn(() => Promise.resolve()),
  logWarningForApps: vi.fn(() => Promise.resolve())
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
import RetroactiveCheck from "../models/RetroactiveCheck.ts";
import {
  resetRetroactiveCheckWarnings,
  runRetroactiveCheck
} from "../notifications/retroactiveCheck.ts";
import type { ExternalMessageOptions } from "../entities/Session.ts";
import type { JORFSearchItem } from "../entities/JORFSearchResponse.ts";

const opts = {} as ExternalMessageOptions;
const NO_DAILY = new Set<string>();
const PREV = new Date("2026-05-01T12:00:00Z");

const record = (over: Partial<JORFSearchItem>): JORFSearchItem => ({
  nom: "Dupont",
  prenom: "Jean",
  source_id: "JORFTEXT_OLD",
  source_date: "2026-01-10",
  source_name: "JORF",
  type_ordre: "nomination",
  organisations: [],
  ...over
});

async function followed(noms: string[]) {
  const people = await People.create(
    noms.map((nom) => ({ nom, prenom: "Jean" }))
  );
  await User.create({
    chatId: "c-" + Math.random().toString(36).slice(2),
    messageApp: "Telegram",
    schemaVersion: USER_SCHEMA_VERSION,
    status: "active",
    lastEngagementAt: new Date(),
    followedPeople: people.map((p) => ({
      peopleId: p._id,
      lastUpdate: new Date("2026-12-01")
    }))
  });
  // Oldest-checked first: the lookups run in the order of `noms`.
  for (const [i, p] of people.entries()) {
    await RetroactiveCheck.create({
      kind: "people",
      ref: p._id.toString(),
      baselineAt: PREV,
      seen: [{ id: "JORFTEXT_SEEN", at: PREV }],
      checkedAt: { Telegram: new Date(PREV.getTime() + i * 1000) }
    });
  }
  return people;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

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
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("retroactive check lookups", () => {
  it("runs two lookups at a time, started in due order", async () => {
    await followed(["A", "B", "C", "D", "E"]);
    let inFlight = 0;
    let maxInFlight = 0;
    h.callPeople.mockImplementation(async () => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await sleep(10);
      inFlight--;
      return [];
    });

    const [summary] = await runRetroactiveCheck("Telegram", opts, NO_DAILY, {
      dailyShare: 1,
      maxPerRun: 100,
      maxDurationMs: 60_000
    });

    expect(summary.checked).toBe(5);
    expect(maxInFlight).toBe(2);
    expect(h.callPeople.mock.calls.map((c) => c[0] as string)).toEqual([
      "Jean A",
      "Jean B",
      "Jean C",
      "Jean D",
      "Jean E"
    ]);
  });

  it("starts no lookup once the duration budget is spent", async () => {
    const people = await followed(["A", "B", "C", "D"]);
    vi.useFakeTimers({ toFake: ["Date"] });
    h.callPeople.mockImplementation(async () => {
      await sleep(10);
      vi.setSystemTime(Date.now() + 1_100);
      return [];
    });

    const [summary] = await runRetroactiveCheck("Telegram", opts, NO_DAILY, {
      dailyShare: 1,
      maxPerRun: 100,
      maxDurationMs: 1_000
    });

    // Both lookups in flight when the budget ran out complete and count.
    expect(h.callPeople).toHaveBeenCalledTimes(2);
    expect(summary).toMatchObject({ checked: 2, outOfTime: true });
    const states = await RetroactiveCheck.find({ kind: "people" }).lean();
    const checkedAt = new Map(
      states.map((s) => [s.ref, s.checkedAt.Telegram?.getTime()])
    );
    expect(checkedAt.get(people[0]._id.toString())).toBeGreaterThan(
      PREV.getTime() + 10_000
    );
    expect(checkedAt.get(people[2]._id.toString())).toBe(PREV.getTime() + 2000);
    expect(checkedAt.get(people[3]._id.toString())).toBe(PREV.getTime() + 3000);
  });

  it("starts no lookup once JORFSearch is reported down", async () => {
    await followed(["A", "B", "C", "D"]);
    h.callPeople.mockImplementation(async () => {
      await sleep(10);
      h.healthy.value = false;
      return [];
    });

    const [summary] = await runRetroactiveCheck("Telegram", opts, NO_DAILY, {
      dailyShare: 1,
      maxPerRun: 100,
      maxDurationMs: 60_000
    });

    expect(h.callPeople).toHaveBeenCalledTimes(2);
    expect(summary).toMatchObject({ checked: 2, outOfTime: false });
  });

  it("loads the People names and check states in one query each", async () => {
    await followed(["A", "B", "C"]);
    const findById = vi.spyOn(People, "findById");
    const findOne = vi.spyOn(RetroactiveCheck, "findOne");

    const [summary] = await runRetroactiveCheck("Telegram", opts, NO_DAILY, {
      dailyShare: 1,
      maxPerRun: 100,
      maxDurationMs: 60_000
    });

    expect(summary.checked).toBe(3);
    expect(findById).not.toHaveBeenCalled();
    expect(findOne).not.toHaveBeenCalled();
  });

  it("delivers records in due order whatever order the lookups finish in", async () => {
    await followed(["A", "B"]);
    h.callPeople.mockImplementation(async (label: string) => {
      // The first lookup finishes last.
      await sleep(label === "Jean A" ? 30 : 5);
      return [
        record({
          nom: label.slice(5),
          source_id: `JORFTEXT_${label.slice(5)}`
        })
      ];
    });

    const [summary] = await runRetroactiveCheck("Telegram", opts, NO_DAILY, {
      dailyShare: 1,
      maxPerRun: 100,
      maxDurationMs: 60_000
    });

    expect(summary.records).toBe(2);
    expect(h.sendMessageSpy).toHaveBeenCalledTimes(1);
    const text = String(
      (h.sendMessageSpy.mock.calls as unknown as unknown[][])[0][1]
    );
    expect(text.indexOf("Jean A")).toBeGreaterThan(-1);
    expect(text.indexOf("Jean A")).toBeLessThan(text.indexOf("Jean B"));
    // Delivered: both states record the new source id.
    const states = await RetroactiveCheck.find({ kind: "people" }).lean();
    expect(states.flatMap((s) => s.seen.map((x) => x.id)).sort()).toEqual([
      "JORFTEXT_A",
      "JORFTEXT_B",
      "JORFTEXT_SEEN",
      "JORFTEXT_SEEN"
    ]);
  });
});
