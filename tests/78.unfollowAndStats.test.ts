import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import mongoose from "mongoose";

const { logErrorSpy } = vi.hoisted(() => ({
  logErrorSpy: vi.fn(() => Promise.resolve())
}));

vi.mock("../utils/debugLogger.ts", () => ({ logError: logErrorSpy }));
vi.mock("../utils/umami.ts", () => ({
  default: { log: vi.fn(), logAsync: vi.fn(() => Promise.resolve()) }
}));

import User, {
  removeUserFollows,
  USER_SCHEMA_VERSION
} from "../models/User.ts";
import People from "../models/People.ts";
import Organisation from "../models/Organisation.ts";
import { FunctionTags } from "../entities/FunctionTags.ts";
import { unfollowFromStr } from "../commands/list.ts";
import { deleteEntitiesWithNoFollowers } from "../utils/userDeletion.utils.ts";
import { getCachedStats, resetStatsCache } from "../commands/stats.ts";
import type { ISession, IUser } from "../types.ts";

const sendSpy = vi.fn(() => Promise.resolve(true));
const makeSession = (user: IUser | null): ISession => ({
  messageApp: "Telegram",
  chatId: "uf-" + Math.random().toString(36).slice(2),
  language_code: "fr",
  user,
  isReply: false,
  lastEngagementAt: new Date(),
  loadUser: () => Promise.resolve(user),
  createUser: () => Promise.resolve(),
  sendMessage: sendSpy,
  sendTypingAction: vi.fn(),
  log: vi.fn(),
  extractMessageAppsOptions: () => ({})
});

const makeUser = async (
  chatId: string,
  over: Partial<IUser> = {},
  messageApp: IUser["messageApp"] = "Telegram"
): Promise<IUser> =>
  await User.create({
    chatId,
    messageApp,
    schemaVersion: USER_SCHEMA_VERSION,
    status: "active",
    ...over
  });

beforeEach(async () => {
  if (!mongoose.connection.db) throw new Error("no db");
  await mongoose.connection.db.dropDatabase();
  vi.clearAllMocks();
  sendSpy.mockResolvedValue(true);
  resetStatsCache();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("unfollow", () => {
  async function seed() {
    const shared = await People.create({ nom: "Martin", prenom: "Anne" });
    const own = await People.create({ nom: "Durand", prenom: "Paul" });
    const org = await Organisation.create({
      nom: "Conseil d'Etat",
      wikidataId: "Q769657"
    });
    const now = new Date();
    await makeUser("other", {
      followedPeople: [{ peopleId: shared._id, lastUpdate: now }]
    });
    const user = await makeUser("me", {
      followedFunctions: [
        { functionTag: FunctionTags.Ambassadeur, lastUpdate: now }
      ],
      followedOrganisations: [{ wikidataId: org.wikidataId, lastUpdate: now }],
      followedPeople: [
        { peopleId: shared._id, lastUpdate: now },
        { peopleId: own._id, lastUpdate: now }
      ],
      followedNames: ["Bernard Luc"],
      followedMeta: [
        { alertString: "Budget", lastUpdate: now },
        { alertString: "nouméa", lastUpdate: now }
      ]
    });
    return { shared, own, org, user };
  }

  it("keeps in memory a legacy follow the update did not remove", async () => {
    const user = await makeUser("legacy-name", {
      followedNames: ["Jérôme Dupont", "Anne Martin"]
    });
    const doc = await User.findById(user._id);
    if (doc == null) throw new Error("user not stored");
    // The stored legacy name keeps its accents; the removal matches the
    // cleaned (accent-free) form only.
    await removeUserFollows(doc, { names: ["Jérôme Dupont", "Anne Martin"] });

    const stored = await User.findById(user._id).lean();
    expect(stored?.followedNames).toEqual(["Jérôme Dupont"]);
    expect(doc.followedNames).toEqual(stored?.followedNames);
  });

  it("removes every selected follow in one update", async () => {
    const { shared, own, org, user } = await seed();
    const session = makeSession(await User.findById(user._id));
    const updateSpy = vi.spyOn(User, "findOneAndUpdate");

    // 1 function, 2 org, 3 Bernard Luc, 4 Durand Paul, 5 Martin Anne,
    // 6 Budget, 7 nouméa
    expect(await unfollowFromStr(session, "Retirer 1 2 3 4 6")).toBe(true);

    expect(updateSpy).toHaveBeenCalledTimes(1);
    const stored = await User.findById(user._id).lean();
    expect(stored?.followedFunctions).toEqual([]);
    expect(stored?.followedOrganisations).toEqual([]);
    expect(stored?.followedNames).toEqual([]);
    expect(stored?.followedPeople.map((f) => f.peopleId.toString())).toEqual([
      shared._id.toString()
    ]);
    expect(stored?.followedMeta.map((m) => m.alertString)).toEqual(["nouméa"]);

    // The in-memory user mirrors the database.
    expect(session.user?.followedPeople).toHaveLength(1);
    expect(session.user?.followedMeta).toHaveLength(1);
    expect(session.user?.followedNames).toHaveLength(0);

    // Orphans are gone, the person still followed elsewhere stays.
    expect(await People.exists({ _id: own._id })).toBeNull();
    expect(await People.exists({ _id: shared._id })).not.toBeNull();
    expect(
      await Organisation.exists({ wikidataId: org.wikidataId })
    ).toBeNull();
  });

  it("answers before cleaning up orphans", async () => {
    const { user } = await seed();
    const session = makeSession(await User.findById(user._id));
    const deleteSpy = vi.spyOn(People, "deleteMany");

    await unfollowFromStr(session, "Retirer 4");

    expect(deleteSpy).toHaveBeenCalledTimes(1);
    expect(sendSpy.mock.invocationCallOrder[0]).toBeLessThan(
      deleteSpy.mock.invocationCallOrder[0]
    );
  });

  it("keeps the unfollow when the orphan cleanup fails", async () => {
    const { user } = await seed();
    const session = makeSession(await User.findById(user._id));
    vi.spyOn(People, "deleteMany").mockRejectedValueOnce(new Error("db down"));

    expect(await unfollowFromStr(session, "Retirer 4")).toBe(true);
    expect(logErrorSpy).toHaveBeenCalledTimes(1);
    expect((await User.findById(user._id).lean())?.followedPeople).toHaveLength(
      1
    );
  });

  it("deletes a user left following nothing", async () => {
    const own = await People.create({ nom: "Durand", prenom: "Paul" });
    const user = await makeUser("alone", {
      followedPeople: [{ peopleId: own._id, lastUpdate: new Date() }]
    });

    await unfollowFromStr(
      makeSession(await User.findById(user._id)),
      "Retirer 1"
    );

    expect(await User.exists({ _id: user._id })).toBeNull();
    expect(await People.exists({ _id: own._id })).toBeNull();
  });

  it("matches names and alert strings case-insensitively", async () => {
    const user = await makeUser("case", {
      followedNames: ["Bernard Luc"],
      followedMeta: [{ alertString: "Budget", lastUpdate: new Date() }]
    });

    await removeUserFollows(user, {
      names: ["bernard luc"],
      alertStrings: [" BUDGET "]
    });

    const stored = await User.findById(user._id).lean();
    expect(stored?.followedNames).toEqual([]);
    expect(stored?.followedMeta).toEqual([]);
    expect(user.followsNothing()).toBe(true);
  });
});

describe("deleteEntitiesWithNoFollowers", () => {
  it("checks every candidate with one query per kind", async () => {
    const people = await People.insertMany(
      ["A", "B", "C"].map((nom) => ({ nom, prenom: "X" }))
    );
    await Organisation.create([
      { nom: "O1", wikidataId: "Q1" },
      { nom: "O2", wikidataId: "Q2" }
    ]);
    await makeUser("keeper", {
      followedPeople: [{ peopleId: people[1]._id, lastUpdate: new Date() }],
      followedOrganisations: [{ wikidataId: "Q2", lastUpdate: new Date() }]
    });
    const aggregateSpy = vi.spyOn(User, "aggregate");
    const distinctSpy = vi.spyOn(User, "distinct");
    const existsSpy = vi.spyOn(User, "exists");

    await deleteEntitiesWithNoFollowers(
      people.map((p) => p._id),
      ["Q1", "Q2"]
    );

    expect(aggregateSpy).toHaveBeenCalledTimes(1);
    expect(distinctSpy).toHaveBeenCalledTimes(1);
    expect(existsSpy).not.toHaveBeenCalled();
    expect((await People.find().lean()).map((p) => p.nom)).toEqual(["B"]);
    expect((await Organisation.find().lean()).map((o) => o.wikidataId)).toEqual(
      ["Q2"]
    );
  });

  it("does nothing without candidates", async () => {
    const aggregateSpy = vi.spyOn(User, "aggregate");
    await deleteEntitiesWithNoFollowers([], []);
    expect(aggregateSpy).not.toHaveBeenCalled();
  });
});

describe("getCachedStats", () => {
  it("counts users, names and text alerts per app", async () => {
    await People.create({ nom: "A", prenom: "X" });
    await Organisation.create({ nom: "O1", wikidataId: "Q1" });
    const now = new Date();
    await makeUser("s1", { followedNames: ["A B", "C D"] });
    await makeUser("s2", {
      followedMeta: [{ alertString: "budget", lastUpdate: now }]
    });
    await makeUser(
      "s3",
      {
        followedNames: ["E F"],
        followedMeta: [{ alertString: "nouméa", lastUpdate: now }]
      },
      "WhatsApp"
    );

    const stats = await getCachedStats();

    expect(stats).toEqual({
      organisations: 1,
      people: 1,
      names: 3,
      texts: 2,
      users: { total: 3, apps: { Telegram: 2, WhatsApp: 1 } }
    });
  });

  it("shares one recount between concurrent callers", async () => {
    await makeUser("s1", { followedNames: ["A B"] });
    const aggregateSpy = vi.spyOn(User, "aggregate");

    const [a, b, c] = await Promise.all([
      getCachedStats(),
      getCachedStats(),
      getCachedStats()
    ]);

    expect(aggregateSpy).toHaveBeenCalledTimes(1);
    expect(b).toBe(a);
    expect(c).toBe(a);

    await getCachedStats();
    expect(aggregateSpy).toHaveBeenCalledTimes(1);
  });

  it("lets the next caller retry after a failed recount", async () => {
    const aggregateSpy = vi
      .spyOn(User, "aggregate")
      .mockRejectedValueOnce(new Error("db down"));

    await expect(getCachedStats()).rejects.toThrow("db down");
    aggregateSpy.mockRestore();
    expect((await getCachedStats()).users.total).toBe(0);
  });
});
