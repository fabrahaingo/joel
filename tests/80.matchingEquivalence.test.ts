import { describe, it, expect, beforeEach, vi } from "vitest";
import mongoose from "mongoose";

const h = vi.hoisted(() => ({
  tasks: [] as {
    userId: { toString(): string };
    updatedRecordsMap: Map<unknown, unknown[]>;
  }[],
  runHandler: { value: false }
}));

vi.mock("../notifications/notificationDispatch.ts", async (importActual) => {
  const actual =
    await importActual<
      typeof import("../notifications/notificationDispatch.ts")
    >();
  return {
    ...actual,
    dispatchTasksToMessageApps: async (
      tasks: typeof h.tasks,
      fn: (t: unknown) => Promise<void>
    ) => {
      h.tasks.push(...tasks);
      if (h.runHandler.value) for (const t of tasks) await fn(t);
    }
  };
});
vi.mock("../entities/Session.ts", async (importActual) => {
  const actual = await importActual<typeof import("../entities/Session.ts")>();
  return { ...actual, sendMessage: vi.fn(() => Promise.resolve(true)) };
});
vi.mock("../utils/umami.ts", () => ({
  default: { log: vi.fn(), logAsync: vi.fn(() => Promise.resolve()) }
}));
vi.mock("../utils/debugLogger.ts", () => ({
  logError: vi.fn(() => Promise.resolve()),
  logErrorForApps: vi.fn(() => Promise.resolve()),
  logWarningForApps: vi.fn(() => Promise.resolve())
}));

import User, { USER_SCHEMA_VERSION } from "../models/User.ts";
import People from "../models/People.ts";
import Organisation from "../models/Organisation.ts";
import { notifyPeopleUpdates } from "../notifications/peopleNotifications.ts";
import { notifyOrganisationsUpdates } from "../notifications/organisationNotifications.ts";
import { notifyFunctionTagsUpdates } from "../notifications/functionTagNotifications.ts";
import { notifyNameMentionUpdates } from "../notifications/nameNotifications.ts";
import { cleanPeopleName } from "../utils/JORFSearch.utils.ts";
import { JORFtoDate } from "../utils/date.utils.ts";
import { FunctionTags } from "../entities/FunctionTags.ts";
import type { JORFSearchItem } from "../entities/JORFSearchResponse.ts";
import type { ExternalMessageOptions } from "../entities/Session.ts";
import type { IPeople, WikidataId } from "../types.ts";

const opts = {} as ExternalMessageOptions;
const COLLATION = { locale: "fr", strength: 2 };

// Deterministic PRNG so a failure reproduces.
function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

const NOMS = ["Dupont", "DUPONT", "Lefèvre", "Lefevre", "Martin", "N'Diaye"];
const PRENOMS = ["Jean", "jean", "Élodie", "Elodie", "Anne-Marie"];
const ORGS = ["Q1", "Q2", "Q3", "Q4"] as WikidataId[];
const TAGS = [
  FunctionTags.Ambassadeur,
  FunctionTags["Avocat aux conseils"],
  FunctionTags["Cabinet ministériel"]
];
const DATES = ["2026-06-01", "2026-06-10", "2026-06-20"];

function makeRecords(rand: () => number, n: number): JORFSearchItem[] {
  const pick = <T>(arr: T[]) => arr[Math.floor(rand() * arr.length)];
  return Array.from({ length: n }, (_, i) => {
    const orgs = [pick(ORGS), pick(ORGS)].map((wikidata_id) => ({
      nom: wikidata_id,
      wikidata_id
    }));
    const item: Record<string, unknown> = {
      nom: pick(NOMS),
      prenom: pick(PRENOMS),
      source_id: `JORFTEXT${String(i)}`,
      source_date: pick(DATES),
      source_name: "JORF",
      type_ordre: "nomination",
      organisations: orgs
    };
    if (rand() < 0.5) item[pick(TAGS)] = true;
    return item as unknown as JORFSearchItem;
  });
}

const lastUpdates = [
  new Date("2026-05-01"),
  new Date("2026-06-05"),
  new Date("2026-06-15")
];

type TaskMaps = Map<string, Map<string, JORFSearchItem[]>>;

const capturedTasks = (): TaskMaps =>
  new Map(
    h.tasks.map((t) => [
      t.userId.toString(),
      new Map(
        [...t.updatedRecordsMap.entries()].map(([k, v]) => [
          String(k),
          v as JORFSearchItem[]
        ])
      )
    ])
  );

const sourceIds = (m: TaskMaps) =>
  new Map(
    [...m.entries()].map(([u, inner]) => [
      u,
      new Map(
        [...inner.entries()].map(([k, v]) => [k, v.map((r) => r.source_id)])
      )
    ])
  );

beforeEach(async () => {
  if (!mongoose.connection.db) throw new Error("no db");
  await mongoose.connection.db.dropDatabase();
  await People.syncIndexes();
  h.tasks.length = 0;
  h.runHandler.value = false;
});

describe("people matching", () => {
  // The record-to-person matching of notifyPeopleUpdates as a linear search.
  async function reference(records: JORFSearchItem[]): Promise<TaskMaps> {
    const byPrenom = new Map<string, Set<string>>();
    for (const r of records) {
      const set = byPrenom.get(r.prenom) ?? new Set<string>();
      set.add(r.nom);
      byPrenom.set(r.prenom, set);
    }
    const people: IPeople[] = await People.find({
      $or: [...byPrenom.entries()].map(([prenom, noms]) => ({
        prenom,
        nom: { $in: [...noms] }
      }))
    })
      .collation(COLLATION)
      .lean();
    // Every People doc with the record's cleaned name gets the record.
    const nameKey = (p: { nom: string; prenom: string }) =>
      `${cleanPeopleName(p.nom)}|${cleanPeopleName(p.prenom)}`;
    const byId = new Map<string, JORFSearchItem[]>();
    for (const item of records) {
      for (const p of people.filter((p) => nameKey(p) === nameKey(item))) {
        const id = p._id.toString();
        byId.set(id, [...(byId.get(id) ?? []), item]);
      }
    }
    const keyById = new Map(people.map((p) => [p._id.toString(), nameKey(p)]));
    const users = await User.find({ status: "active" }).lean();
    const out: TaskMaps = new Map();
    for (const u of users) {
      const m = new Map<string, JORFSearchItem[]>();
      // A user following two copies of one person gets the records once,
      // through the first of those follows.
      const seenKeys = new Set<string>();
      for (const f of u.followedPeople) {
        const key = keyById.get(f.peopleId.toString());
        if (key !== undefined) {
          if (seenKeys.has(key)) continue;
          seenKeys.add(key);
        }
        const recs = (byId.get(f.peopleId.toString()) ?? []).filter(
          (r) => JORFtoDate(r.source_date).getTime() > f.lastUpdate.getTime()
        );
        if (recs.length > 0) m.set(f.peopleId.toString(), recs);
      }
      if (m.size > 0) out.set(u._id.toString(), m);
    }
    return out;
  }

  it("builds the same tasks as a linear search over the People list, duplicate People docs included", async () => {
    const rand = rng(7);
    const docs = await People.create(
      NOMS.flatMap((nom) => PRENOMS.map((prenom) => ({ nom, prenom })))
    );
    for (let i = 0; i < 25; i++) {
      await User.create({
        chatId: `p${String(i)}`,
        messageApp: "Telegram",
        schemaVersion: USER_SCHEMA_VERSION,
        status: "active",
        lastEngagementAt: new Date(),
        followedPeople: docs
          .filter(() => rand() < 0.3)
          .map((d) => ({
            peopleId: d._id,
            lastUpdate: lastUpdates[Math.floor(rand() * 3)]
          }))
      });
    }
    const records = makeRecords(rand, 300);

    await notifyPeopleUpdates(records, ["Telegram"], opts, new Date());

    expect(h.tasks.length).toBeGreaterThan(0);
    expect(sourceIds(capturedTasks())).toEqual(
      sourceIds(await reference(records))
    );
  });
});

describe("organisation and function tag grouping", () => {
  it("groups organisation records per follow like the reference implementation", async () => {
    const rand = rng(11);
    await Organisation.create(ORGS.map((id) => ({ nom: id, wikidataId: id })));
    for (let i = 0; i < 10; i++) {
      await User.create({
        chatId: `o${String(i)}`,
        messageApp: "Telegram",
        schemaVersion: USER_SCHEMA_VERSION,
        status: "active",
        lastEngagementAt: new Date(),
        followedOrganisations: ORGS.filter(() => rand() < 0.6).map((id) => ({
          wikidataId: id,
          lastUpdate: lastUpdates[Math.floor(rand() * 3)]
        }))
      });
    }
    const records = makeRecords(rand, 100);

    await notifyOrganisationsUpdates(records, ["Telegram"], opts, new Date());

    const expected: TaskMaps = new Map();
    for (const u of await User.find({}).lean()) {
      const m = new Map<string, JORFSearchItem[]>();
      for (const f of u.followedOrganisations) {
        // One entry per mention: a record naming the organisation twice is
        // listed twice.
        const recs = records
          .flatMap((r) =>
            r.organisations
              .filter((o) => o.wikidata_id === f.wikidataId)
              .map(() => r)
          )
          .filter(
            (r) => JORFtoDate(r.source_date).getTime() > f.lastUpdate.getTime()
          );
        if (recs.length > 0) m.set(f.wikidataId, recs);
      }
      if (m.size > 0) expected.set(u._id.toString(), m);
    }
    expect(h.tasks.length).toBeGreaterThan(0);
    expect(sourceIds(capturedTasks())).toEqual(sourceIds(expected));
  });

  it("groups function tag records per follow like the reference implementation", async () => {
    const rand = rng(13);
    for (let i = 0; i < 10; i++) {
      await User.create({
        chatId: `f${String(i)}`,
        messageApp: "Telegram",
        schemaVersion: USER_SCHEMA_VERSION,
        status: "active",
        lastEngagementAt: new Date(),
        followedFunctions: TAGS.filter(() => rand() < 0.6).map((tag) => ({
          functionTag: tag,
          lastUpdate: lastUpdates[Math.floor(rand() * 3)]
        }))
      });
    }
    const records = makeRecords(rand, 100);

    await notifyFunctionTagsUpdates(records, ["Telegram"], opts, new Date());

    const expected: TaskMaps = new Map();
    for (const u of await User.find({}).lean()) {
      const m = new Map<string, JORFSearchItem[]>();
      for (const f of u.followedFunctions) {
        const recs = records.filter(
          (r) =>
            f.functionTag in r &&
            JORFtoDate(r.source_date).getTime() > f.lastUpdate.getTime()
        );
        if (recs.length > 0) m.set(f.functionTag, recs);
      }
      if (m.size > 0) expected.set(u._id.toString(), m);
    }
    expect(h.tasks.length).toBeGreaterThan(0);
    expect(sourceIds(capturedTasks())).toEqual(sourceIds(expected));
  });
});

describe("name mention matching", () => {
  const FOLLOWED = [
    "Jean Dupont",
    "Dupont Jean",
    "jean dupont",
    "Elodie Lefevre",
    "Élodie Lefèvre",
    "Anne-Marie Martin",
    "Personne Inconnue"
  ];

  it("builds the same tasks and converts each name to the same person", async () => {
    const rand = rng(17);
    const preexisting = await People.create({ nom: "Dupont", prenom: "Jean" });
    const users = [];
    for (let i = 0; i < 20; i++) {
      users.push(
        await User.create({
          chatId: `n${String(i)}`,
          messageApp: "Telegram",
          schemaVersion: USER_SCHEMA_VERSION,
          status: i % 7 === 6 ? "blocked" : "active",
          lastEngagementAt: new Date(),
          followedNames: FOLLOWED.filter(() => rand() < 0.4)
        })
      );
    }
    const records = makeRecords(rand, 150);

    // The per-user, per-name matching of notifyNameMentionUpdates.
    const byClean = new Map<string, JORFSearchItem[]>();
    const byCleanReversed = new Map<string, JORFSearchItem[]>();
    for (const r of records) {
      const pn = cleanPeopleName(`${r.prenom} ${r.nom}`);
      const np = cleanPeopleName(`${r.nom} ${r.prenom}`);
      byClean.set(pn, [...(byClean.get(pn) ?? []), r]);
      byCleanReversed.set(np, [...(byCleanReversed.get(np) ?? []), r]);
    }
    const expected: TaskMaps = new Map();
    for (const u of users.filter((u) => u.status === "active")) {
      const m = new Map<string, JORFSearchItem[]>();
      for (const name of u.followedNames) {
        const c = cleanPeopleName(name);
        const mentions = byClean.get(c) ?? byCleanReversed.get(c);
        if (mentions !== undefined && mentions.length > 0)
          m.set(name, mentions);
      }
      if (m.size > 0) expected.set(u._id.toString(), m);
    }

    h.runHandler.value = true;
    await notifyNameMentionUpdates(records, ["Telegram"], opts, new Date());

    expect(h.tasks.length).toBeGreaterThan(0);
    expect(sourceIds(capturedTasks())).toEqual(sourceIds(expected));

    // Every converted name points at the person its first mention names.
    for (const [userId, m] of expected) {
      const user = await User.findById(userId).lean();
      const followed = new Set(
        user?.followedPeople.map((f) => f.peopleId.toString())
      );
      for (const [name, mentions] of m) {
        expect(user?.followedNames).not.toContain(name);
        const person = await People.findOne({
          nom: mentions[0].nom,
          prenom: mentions[0].prenom
        })
          .collation(COLLATION)
          .lean();
        expect(followed.has(String(person?._id))).toBe(true);
      }
    }
    expect(
      await People.countDocuments({
        nom: "Dupont",
        prenom: "Jean"
      }).collation(COLLATION)
    ).toBe(1);
    expect(
      (
        await People.findOne({ nom: "dupont", prenom: "jean" })
          .collation(COLLATION)
          .lean()
      )?._id.toString()
    ).toBe(preexisting._id.toString());
  });
});
