import { describe, it, expect, beforeEach, vi } from "vitest";
import mongoose from "mongoose";

vi.mock("../utils/debugLogger.ts", () => ({
  logError: vi.fn(() => Promise.resolve())
}));
vi.mock("../utils/umami.ts", () => ({
  default: { log: vi.fn(), logAsync: vi.fn(() => Promise.resolve()) }
}));

import { Publication } from "../models/Publication.ts";
import { searchRecentPublicationsByKeywords } from "../commands/textAlert.ts";
import {
  buildTextAlertKeywordSearchPlan,
  buildTextAlertSearchFilter
} from "../utils/textAlertSearch.utils.ts";
import {
  fuzzyIncludesNormalized,
  normalizeFrenchTextWithStopwords
} from "../utils/text.utils.ts";

const SEARCH_LIMIT = 100;
const COLLECT_LIMIT = SEARCH_LIMIT + 1;
const FUZZY_CANDIDATE_LIMIT = 1000;
const DAY = 24 * 60 * 60 * 1000;

interface Preview {
  id: string;
  title: string;
  date: string;
  date_obj: Date;
  normalizedTitle: string;
  normalizedTitleWords: string[];
}

// Strict `$all` query, then broad `$in` candidates kept when they fuzzily
// match, collected until the cap and never older than the oldest result once
// the cap is reached.
async function referenceSearch(query: string, startDate: Date) {
  const plan = buildTextAlertKeywordSearchPlan(query);
  const filter = buildTextAlertSearchFilter(plan, startDate);
  if (filter == null) return { publications: [], hasMore: false };
  const projection = {
    title: 1,
    id: 1,
    date: 1,
    date_obj: 1,
    normalizedTitle: 1,
    normalizedTitleWords: 1,
    _id: 0
  };
  const strict = (await Publication.find(filter, projection)
    .sort({ date_obj: -1 })
    .limit(COLLECT_LIMIT)
    .lean()) as unknown as Preview[];
  const map = new Map<string, Preview>();
  for (const p of strict) map.set(p.id, p);
  const broad = (await Publication.find(
    {
      date_obj: { $gte: startDate },
      normalizedTitleWords: { $in: plan.keywords }
    },
    projection
  )
    .sort({ date_obj: -1 })
    .limit(FUZZY_CANDIDATE_LIMIT)
    .lean()) as unknown as Preview[];
  const limitReached = broad.length === FUZZY_CANDIDATE_LIMIT;
  for (const p of broad) {
    if (map.has(p.id)) continue;
    if (
      !fuzzyIncludesNormalized(
        p.normalizedTitle,
        plan.normalizedQuery,
        p.normalizedTitleWords,
        plan.keywords
      )
    )
      continue;
    if (map.size >= COLLECT_LIMIT) {
      const oldest = Math.min(
        ...Array.from(map.values(), (v) => v.date_obj.getTime())
      );
      if (p.date_obj.getTime() <= oldest) break;
    }
    map.set(p.id, p);
  }
  const collected = Array.from(map.values()).sort(
    (a, b) => b.date_obj.getTime() - a.date_obj.getTime()
  );
  const hasMoreFromCollected = collected.length > SEARCH_LIMIT;
  const hasMore =
    hasMoreFromCollected || (limitReached && collected.length === SEARCH_LIMIT);
  return { publications: collected.slice(0, SEARCH_LIMIT), hasMore };
}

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
  "le la les de"
];

beforeEach(async () => {
  if (!mongoose.connection.db) throw new Error("no db");
  await mongoose.connection.db.dropDatabase();
  await Publication.createIndexes();
  vi.restoreAllMocks();
});

describe("searchRecentPublicationsByKeywords", () => {
  it("returns the same results as the strict-then-broad reference search", async () => {
    await seed(mulberry32(75), 3000);
    const startDate = new Date(now - 90 * DAY);
    for (const query of QUERIES) {
      const expected = await referenceSearch(query, startDate);
      const actual = await searchRecentPublicationsByKeywords(
        "Telegram",
        query,
        startDate
      );
      if (actual == null) throw new Error(`search failed for ${query}`);
      expect(actual.hasMore, query).toBe(expected.hasMore);
      // Ties on date_obj may come back in either order from either query
      const ids = (r: { publications: { id: string }[] }) =>
        r.publications.map((p) => p.id).sort();
      expect(ids(actual), query).toEqual(ids(expected));
      expect(
        actual.publications.map((p) => p.date_obj.getTime()),
        query
      ).toEqual(expected.publications.map((p) => p.date_obj.getTime()));
    }
  });

  it("runs a single query for a one-keyword search", async () => {
    await seed(mulberry32(76), 300);
    const findSpy = vi.spyOn(Publication, "find");
    await searchRecentPublicationsByKeywords(
      "Telegram",
      "budget",
      new Date(now - 90 * DAY)
    );
    expect(findSpy).toHaveBeenCalledTimes(1);
    findSpy.mockClear();
    await searchRecentPublicationsByKeywords(
      "Telegram",
      "budget Nouméa",
      new Date(now - 90 * DAY)
    );
    expect(findSpy).toHaveBeenCalledTimes(2);
  });

  it("bounds the strict query on the word-first index", async () => {
    await seed(mulberry32(77), 2000);
    const plan = buildTextAlertKeywordSearchPlan("budget rare");
    const filter = buildTextAlertSearchFilter(plan, new Date(now - 90 * DAY));
    if (filter == null) throw new Error("no filter");
    const explain = (await Publication.find(filter)
      .sort({ date_obj: -1 })
      .limit(COLLECT_LIMIT)
      .explain("executionStats")) as unknown as {
      queryPlanner: { winningPlan: unknown };
      executionStats: { totalKeysExamined: number; nReturned: number };
    };
    const plan_ = JSON.stringify(explain.queryPlanner.winningPlan);
    expect(plan_).toContain('"indexName":"normalizedTitleWords_1_date_obj_-1"');
    expect(plan_).not.toContain("COLLSCAN");
    // Bounded on the rare keyword: only its few entries are scanned
    const rareCount = await Publication.countDocuments({
      normalizedTitleWords: "rare"
    });
    expect(explain.executionStats.totalKeysExamined).toBeLessThanOrEqual(
      rareCount
    );
  });
});
