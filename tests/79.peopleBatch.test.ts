import { describe, it, expect, beforeEach, vi } from "vitest";
import mongoose from "mongoose";

const { umamiLog } = vi.hoisted(() => ({ umamiLog: vi.fn() }));
vi.mock("../utils/umami.ts", () => ({
  default: { log: umamiLog, logAsync: vi.fn(() => Promise.resolve()) }
}));

import People, { PEOPLE_NAME_COLLATION } from "../models/People.ts";

beforeEach(async () => {
  if (!mongoose.connection.db) throw new Error("no db");
  await mongoose.connection.db.dropDatabase();
  await People.syncIndexes();
  vi.clearAllMocks();
});

const personAddedCount = () =>
  umamiLog.mock.calls.filter(
    (c) => (c as unknown as [{ event: string }])[0].event === "/person-added"
  ).length;

describe("People.findOrCreateMany", () => {
  it("returns an empty list for an empty input without querying", async () => {
    expect(await People.findOrCreateMany([])).toEqual([]);
    expect(await People.countDocuments()).toBe(0);
  });

  it("creates every missing person, aligned with the input order", async () => {
    const input = [
      { nom: "Dupont", prenom: "Jean" },
      { nom: "Martin", prenom: "Alice" }
    ];
    const result = await People.findOrCreateMany(input);
    expect(result.map((p) => [p.nom, p.prenom])).toEqual([
      ["Dupont", "Jean"],
      ["Martin", "Alice"]
    ]);
    expect(await People.countDocuments()).toBe(2);
    expect(personAddedCount()).toBe(2);
  });

  it("reuses existing people and creates only the missing ones", async () => {
    const existing = await People.create({ nom: "Dupont", prenom: "Jean" });
    const result = await People.findOrCreateMany([
      { nom: "Martin", prenom: "Alice" },
      { nom: "DUPONT", prenom: "jean" }
    ]);
    expect(result[1]._id.toString()).toBe(existing._id.toString());
    expect(result[0].nom).toBe("Martin");
    expect(await People.countDocuments()).toBe(2);
    expect(personAddedCount()).toBe(1);
  });

  it("matches case-insensitively but keeps accent variants apart, like findOrCreate", async () => {
    const result = await People.findOrCreateMany([
      { nom: "Lefèvre", prenom: "Élodie" },
      { nom: "LEFÈVRE", prenom: "élodie" },
      { nom: "Lefevre", prenom: "Elodie" }
    ]);
    expect(result[0]._id.toString()).toBe(result[1]._id.toString());
    expect(result[2]._id.toString()).not.toBe(result[0]._id.toString());
    expect(await People.countDocuments()).toBe(2);

    const single = await People.findOrCreate({
      nom: "lefevre",
      prenom: "ELODIE"
    });
    expect(single._id.toString()).toBe(result[2]._id.toString());
  });

  it("creates a person once when the input repeats it", async () => {
    const result = await People.findOrCreateMany([
      { nom: "Dupont", prenom: "Jean" },
      { nom: "Martin", prenom: "Alice" },
      { nom: "dupont", prenom: "JEAN" },
      { nom: "Dupont", prenom: "Jean" }
    ]);
    expect(result).toHaveLength(4);
    const ids = result.map((p) => p._id.toString());
    expect(ids[2]).toBe(ids[0]);
    expect(ids[3]).toBe(ids[0]);
    expect(ids[1]).not.toBe(ids[0]);
    expect(await People.countDocuments()).toBe(2);
    expect(personAddedCount()).toBe(2);
    // The first spelling met is the one stored.
    expect(result[2].nom).toBe("Dupont");
  });

  it("resolves the same documents as findOrCreate called one by one", async () => {
    await People.create([
      { nom: "Durand", prenom: "Paul" },
      { nom: "Bernard", prenom: "Zoé" }
    ]);
    const input = [
      { nom: "durand", prenom: "paul" },
      { nom: "Bernard", prenom: "ZOÉ" },
      { nom: "Petit", prenom: "Luc" }
    ];
    const batch = await People.findOrCreateMany(input);
    for (const [i, info] of input.entries()) {
      const one = await People.findOrCreate(info);
      expect(one._id.toString()).toBe(batch[i]._id.toString());
    }
    expect(await People.countDocuments()).toBe(3);
  });
});

describe("People name index", () => {
  const winningStages = (plan: unknown): string[] => {
    const stages: string[] = [];
    const walk = (node: unknown) => {
      if (node == null || typeof node !== "object") return;
      const n = node as Record<string, unknown>;
      if (typeof n.stage === "string") stages.push(n.stage);
      walk(n.inputStage);
      if (Array.isArray(n.inputStages)) n.inputStages.forEach(walk);
    };
    walk(plan);
    return stages;
  };

  const explainWinning = async (
    filter: Record<string, unknown>
  ): Promise<string[]> => {
    const explain = (await People.find(filter)
      .collation(PEOPLE_NAME_COLLATION)
      .explain("queryPlanner")) as unknown as {
      queryPlanner: { winningPlan: unknown };
    };
    const wp = explain.queryPlanner.winningPlan as Record<string, unknown>;
    return winningStages(wp.queryPlan ?? wp);
  };

  it("serves the collated single-name lookup from the index", async () => {
    await People.create({ nom: "Dupont", prenom: "Jean" });
    const stages = await explainWinning({ nom: "dupont", prenom: "JEAN" });
    expect(stages).toContain("IXSCAN");
    expect(stages).not.toContain("COLLSCAN");
  });

  it("serves the daily $or grouped by first name from the index", async () => {
    await People.create([
      { nom: "Dupont", prenom: "Jean" },
      { nom: "Martin", prenom: "Alice" }
    ]);
    const stages = await explainWinning({
      $or: [
        { prenom: "Jean", nom: { $in: ["Dupont", "Durand"] } },
        { prenom: "alice", nom: { $in: ["martin"] } }
      ]
    });
    expect(stages).toContain("IXSCAN");
    expect(stages).not.toContain("COLLSCAN");
  });
});
