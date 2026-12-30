import { describe, it, expect, beforeEach, vi } from "vitest";
import mongoose from "mongoose";

vi.mock("../utils/debugLogger.ts", () => ({
  logError: vi.fn(() => Promise.resolve())
}));
vi.mock("../utils/umami.ts", () => ({
  default: { log: vi.fn(), logAsync: vi.fn(() => Promise.resolve()) }
}));

import { Publication } from "../models/Publication.ts";
import {
  searchNearPublications,
  searchRecentPublications
} from "../commands/textAlert.ts";
import {
  alertMatchesTitle,
  buildTextAlertFilter,
  parseTextAlertQuery,
  prepareAlertTitle
} from "../utils/textAlertSearch.utils.ts";
import { normalizeFrenchTextWithStopwords } from "../utils/text.utils.ts";

const DISPLAY_LIMIT = 10;
const DAY = 24 * 60 * 60 * 1000;

function mulberry32(seed: number) {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const WORDS = [
  "Décret",
  "Arrêté",
  "portant",
  "nomination",
  "nominations",
  "concours",
  "externe",
  "attachés",
  "attaché",
  "budget",
  "Nouméa",
  "Noumea",
  "travaux",
  "préfet",
  "armement",
  "ingénieurs",
  "sous-préfet",
  "décembre",
  "AOÛT",
  "49",
  "490",
  "clas",
  "class",
  "sans",
  "maïs",
  "M. Dupont",
  "budgétaire",
  "12345",
  "123456",
  "rare"
];

const now = Date.now();

async function seed(r: () => number, n: number) {
  const docs = Array.from({ length: n }, (_, i) => {
    const title = Array.from(
      { length: 2 + Math.floor(r() * 8) },
      () => WORDS[Math.floor(r() * (WORDS.length - (r() < 0.98 ? 1 : 0)))]
    ).join(" ");
    const normalizedTitle = normalizeFrenchTextWithStopwords(title);
    // Few distinct days, so many publications share a date_obj
    const dayOffset = Math.floor(r() * 120);
    return {
      id: `JORFTEXT${String(i).padStart(6, "0")}`,
      date: new Date(now - dayOffset * DAY).toISOString().slice(0, 10),
      date_obj: new Date(now - dayOffset * DAY),
      title,
      tags: {},
      normalizedTitle,
      normalizedTitleWords: normalizedTitle.split(" ").filter(Boolean)
    };
  });
  await Publication.collection.insertMany(docs);
}

const QUERIES = [
  "budget",
  "Budgets",
  "rare",
  "absent",
  "nomination",
  "Nouméa travaux",
  "travaux Nouméa",
  "concours externe attachés",
  "ingénieurs armement",
  "Décret portant nomination préfet",
  "rare budget",
  "attache concours",
  "sous-préfet",
  "sous-préfets concours",
  "budget 49",
  "nomination décembre",
  "nomination aout",
  "travaux sans budget",
  "clas",
  "class",
  "49",
  "12345",
  "budgétaires",
  "concour",
  "décembre",
  "sans",
  "maïs",
  "M. Dupont",
  "le la les de"
];

beforeEach(async () => {
  if (!mongoose.connection.db) throw new Error("no db");
  await mongoose.connection.db.dropDatabase();
  await Publication.createIndexes();
  vi.restoreAllMocks();
});

describe("searchRecentPublications", () => {
  it("counts and lists what the alert would match", async () => {
    await seed(mulberry32(75), 3000);
    const startDate = new Date(now - 90 * DAY);
    const recent = await Publication.find({
      date_obj: { $gte: startDate }
    }).lean();
    const totals: number[] = [];
    for (const expression of QUERIES) {
      const query = parseTextAlertQuery(expression);
      const expected = recent
        .filter(({ title }) =>
          alertMatchesTitle(query, prepareAlertTitle(title))
        )
        .sort((a, b) => b.date_obj.getTime() - a.date_obj.getTime());
      const actual = await searchRecentPublications(
        "Telegram",
        query,
        startDate
      );
      if (actual == null) throw new Error(`search failed for ${expression}`);
      expect(actual.total, expression).toBe(expected.length);
      expect(actual.hasMore, expression).toBe(false);
      // Ties on the date may come back in either order
      expect(
        actual.publications.map((p) => p.date),
        expression
      ).toEqual(expected.slice(0, DISPLAY_LIMIT).map((p) => p.date));
      const expectedIds = new Set(expected.map((p) => p.id));
      expect(actual.publications.every((p) => expectedIds.has(p.id))).toBe(
        true
      );
      totals.push(actual.total);
    }
    // Both the short path and the separate count are exercised
    expect(totals.some((total) => total > 100)).toBe(true);
    expect(totals.some((total) => total > 0 && total <= 100)).toBe(true);
  });

  it("counts separately only above 100 matches", async () => {
    await seed(mulberry32(76), 3000);
    const countSpy = vi.spyOn(Publication, "countDocuments");
    const startDate = new Date(now - 90 * DAY);
    await searchRecentPublications(
      "Telegram",
      parseTextAlertQuery("rare"),
      startDate
    );
    expect(countSpy).not.toHaveBeenCalled();
    await searchRecentPublications(
      "Telegram",
      parseTextAlertQuery("budget"),
      startDate
    );
    expect(countSpy).toHaveBeenCalledTimes(1);
  });

  it("lists and counts in one pass unless there is a single keyword", async () => {
    await seed(mulberry32(76), 3000);
    const findSpy = vi.spyOn(Publication, "find");
    const aggregateSpy = vi.spyOn(Publication, "aggregate");
    const startDate = new Date(now - 90 * DAY);
    for (const expression of ["budget nomination", "budget 49", "49"])
      await searchRecentPublications(
        "Telegram",
        parseTextAlertQuery(expression),
        startDate
      );
    expect(aggregateSpy).toHaveBeenCalledTimes(3);
    expect(findSpy).not.toHaveBeenCalled();
    await searchRecentPublications(
      "Telegram",
      parseTextAlertQuery("budget"),
      startDate
    );
    expect(aggregateSpy).toHaveBeenCalledTimes(3);
    expect(findSpy).toHaveBeenCalledTimes(1);
  });

  it("bounds the query on the word-first index", async () => {
    await seed(mulberry32(77), 2000);
    const filter = buildTextAlertFilter(
      parseTextAlertQuery("budget rare"),
      new Date(now - 90 * DAY)
    );
    if (filter == null) throw new Error("no filter");
    const explain = (await Publication.find(filter)
      .sort({ date_obj: -1 })
      .limit(101)
      .explain("executionStats")) as unknown as {
      queryPlanner: { winningPlan: unknown };
      executionStats: { totalKeysExamined: number };
    };
    const winningPlan = JSON.stringify(explain.queryPlanner.winningPlan);
    expect(winningPlan).toContain(
      '"indexName":"normalizedTitleWords_1_date_obj_-1"'
    );
    expect(winningPlan).not.toContain("COLLSCAN");
    // Bounded on the rare keyword: its few entries, plus a seek per word form
    const rareCount = await Publication.countDocuments({
      normalizedTitleWords: "rare"
    });
    expect(explain.executionStats.totalKeysExamined).toBeLessThanOrEqual(
      rareCount + 3
    );
  });
});

describe("searchNearPublications", () => {
  it("finds titles with a typo in the query, and none for a single word", async () => {
    await seed(mulberry32(78), 500);
    const startDate = new Date(now - 90 * DAY);
    const near = await searchNearPublications(
      "Telegram",
      parseTextAlertQuery("concours externne"),
      startDate
    );
    expect(near.length).toBeGreaterThan(0);
    expect(near.length).toBeLessThanOrEqual(DISPLAY_LIMIT);
    expect(
      await searchNearPublications(
        "Telegram",
        parseTextAlertQuery("externne"),
        startDate
      )
    ).toEqual([]);
  });
});
