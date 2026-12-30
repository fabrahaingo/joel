#!/usr/bin/env tsx
/**
 * Compares, for every text alert followed by an active user, the recent
 * publications matched by the fuzzy rule (substring, typos, ordered words)
 * with those matched by the whole-word rule of `alertMatchesTitle`.
 * Read-only. The output holds the alert expressions, free text that can name a
 * person: keep it out of public issues and pull requests.
 *
 * Run with: tsx scripts/compareAlertMatching.ts [days]   (default: 30)
 * or, in the production image: node dist/scripts/compareAlertMatching.js [days]
 */

import "dotenv/config";
import mongoose from "mongoose";
import { mongodbConnect, mongodbDisconnect } from "../db.ts";
import { Publication } from "../models/Publication.ts";
import User from "../models/User.ts";
import {
  fuzzyIncludesPrepared,
  normalizeFrenchText,
  prepareFuzzyMatchText
} from "../utils/text.utils.ts";
import {
  alertMatchesTitle,
  isEmptyQuery,
  parseTextAlertQuery,
  prepareAlertTitle
} from "../utils/textAlertSearch.utils.ts";

// Without this, model initialisation would create the missing indexes.
mongoose.set("autoIndex", false);
mongoose.set("autoCreate", false);

const SAMPLE_TITLES = 3;

async function compareAlertMatching(days: number): Promise<void> {
  await mongodbConnect();

  const users = await User.find(
    { "followedMeta.0": { $exists: true }, status: "active" },
    { "followedMeta.alertString": 1 }
  ).lean();
  const followers = new Map<string, number>();
  for (const { followedMeta } of users) {
    for (const { alertString } of followedMeta) {
      if (alertString)
        followers.set(alertString, (followers.get(alertString) ?? 0) + 1);
    }
  }

  const publications = await Publication.find(
    { date_obj: { $gte: new Date(Date.now() - days * 24 * 60 * 60 * 1000) } },
    { title: 1, _id: 0 }
  ).lean();
  const titles = publications.map(({ title }) => ({
    title,
    fuzzy: prepareFuzzyMatchText(normalizeFrenchText(title)),
    words: prepareAlertTitle(title)
  }));

  const rows = [...followers].map(([alertString, followerCount]) => {
    const fuzzyAlert = prepareFuzzyMatchText(normalizeFrenchText(alertString));
    const query = parseTextAlertQuery(alertString);
    const lost: string[] = [];
    const gained: string[] = [];
    let fuzzyCount = 0;
    let wordCount = 0;
    for (const { title, fuzzy, words } of titles) {
      const byFuzzy = fuzzyIncludesPrepared(fuzzy, fuzzyAlert);
      const byWords = alertMatchesTitle(query, words);
      if (byFuzzy) fuzzyCount++;
      if (byWords) wordCount++;
      if (byFuzzy && !byWords) lost.push(title);
      if (byWords && !byFuzzy) gained.push(title);
    }
    return { alertString, followerCount, fuzzyCount, wordCount, lost, gained };
  });

  const changed = rows
    .filter(({ lost, gained }) => lost.length + gained.length > 0)
    .sort(
      (a, b) =>
        b.lost.length + b.gained.length - a.lost.length - a.gained.length
    );
  console.log(
    `${String(rows.length)} alerts, ${String(titles.length)} publications over ${String(days)} days: ` +
      `${String(changed.length)} alerts change, ` +
      `${String(rows.filter((r) => r.fuzzyCount > 0 && r.wordCount === 0).length)} would match nothing`
  );
  const unusable = [...followers].filter(([alertString]) =>
    isEmptyQuery(parseTextAlertQuery(alertString))
  );
  console.log(
    `${String(unusable.length)} alerts have no usable word and can never match`
  );
  for (const [alertString, followerCount] of unusable)
    console.log(`  "${alertString}" (${String(followerCount)} followers)`);
  for (const row of changed) {
    console.log(
      `\n"${row.alertString}" (${String(row.followerCount)} followers): ` +
        `fuzzy ${String(row.fuzzyCount)}, whole words ${String(row.wordCount)}, ` +
        `lost ${String(row.lost.length)}, gained ${String(row.gained.length)}`
    );
    for (const title of row.lost.slice(0, SAMPLE_TITLES))
      console.log(`  - ${title}`);
    for (const title of row.gained.slice(0, SAMPLE_TITLES))
      console.log(`  + ${title}`);
  }

  await mongodbDisconnect();
}

const days = Number(process.argv[2] ?? 30);
if (!Number.isInteger(days) || days < 1) {
  console.error("Usage: tsx scripts/compareAlertMatching.ts [days]");
  process.exit(1);
}
compareAlertMatching(days).catch((error: unknown) => {
  console.error("Alert comparison failed:", error);
  process.exit(1);
});
