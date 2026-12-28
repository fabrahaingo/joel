import { describe, it, expect } from "vitest";
import {
  fuzzyIncludesNormalized,
  fuzzyIncludesPrepared,
  levenshteinDistance,
  normalizeFrenchText,
  prepareFuzzyMatchText
} from "../utils/text.utils.ts";

// Straightforward word-list implementation of the fuzzy matching rules, used
// as the oracle the optimised functions must agree with on every input.
function referenceFuzzyIncludes(
  normalizedHaystack: string,
  normalizedNeedle: string,
  haystackWords?: string[],
  needleWords?: string[]
): boolean {
  if (normalizedNeedle.length === 0) return false;
  if (normalizedHaystack.length === 0) return false;
  if (normalizedHaystack.includes(normalizedNeedle)) return true;

  const hWords = haystackWords ?? normalizedHaystack.split(" ").filter(Boolean);
  const nWords = needleWords ?? normalizedNeedle.split(" ").filter(Boolean);
  if (nWords.length === 0) return false;
  if (nWords.length > hWords.length + 2) return false;

  const canonicalizePlural = (word: string) =>
    word.length > 3 && /[sx]$/.test(word) ? word.slice(0, -1) : word;
  const wordsEqual = (a: string, b: string) =>
    a === b || canonicalizePlural(a) === canonicalizePlural(b);

  const fuzzy = () => {
    const windowSize = Math.max(1, nWords.length);
    const allowedDistance = Math.max(
      1,
      Math.round(normalizedNeedle.length * 0.15)
    );
    if (allowedDistance < 2 && nWords.length > 3) return false;
    const maxWindows = Math.min(hWords.length - windowSize + 1, 50);
    for (let i = 0; i < maxWindows; i++) {
      const window = hWords.slice(i, i + windowSize).join(" ");
      if (
        Math.abs(window.length - normalizedNeedle.length) >
        allowedDistance * 2
      )
        continue;
      if (
        levenshteinDistance(window, normalizedNeedle, allowedDistance) <=
        allowedDistance
      )
        return true;
    }
    return false;
  };

  const allWordsExist = nWords.every((n) =>
    hWords.some((h) => wordsEqual(h, n))
  );
  if (!allWordsExist) return fuzzy();

  let lastIndex = -1;
  for (const word of nWords) {
    let nextIndex = -1;
    for (let i = lastIndex + 1; i < hWords.length; i++) {
      if (wordsEqual(hWords[i], word)) {
        nextIndex = i;
        break;
      }
    }
    if (nextIndex === -1) return fuzzy();
    lastIndex = nextIndex;
  }
  return true;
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

const VOCABULARY = [
  "decret",
  "decrets",
  "arrete",
  "arretes",
  "portant",
  "nomination",
  "nominations",
  "concours",
  "externe",
  "interne",
  "attache",
  "attaches",
  "ingenieur",
  "ingenieurs",
  "armement",
  "budget",
  "budgets",
  "noumea",
  "travaux",
  "travail",
  "prix",
  "bas",
  "x",
  "s",
  "a1",
  "2026",
  "corps",
  "de",
  "l",
  "des"
];

const typo = (r: () => number, word: string) => {
  if (word.length < 2) return word;
  const i = Math.floor(r() * word.length);
  const roll = r();
  if (roll < 0.33) return word.slice(0, i) + word.slice(i + 1);
  if (roll < 0.66) return word.slice(0, i) + "e" + word.slice(i);
  return word.slice(0, i) + "z" + word.slice(i + 1);
};

const randomText = (r: () => number, maxWords: number) =>
  Array.from(
    { length: Math.floor(r() * (maxWords + 1)) },
    () => VOCABULARY[Math.floor(r() * VOCABULARY.length)]
  ).join(" ");

// Needles drawn from the haystack (substrings, reordered, pluralised or
// misspelled words) as well as random ones, so every branch is reached.
const deriveNeedle = (r: () => number, haystack: string) => {
  const words = haystack.split(" ").filter(Boolean);
  const roll = r();
  if (roll < 0.2 || words.length === 0) return randomText(r, 5);
  const start = Math.floor(r() * words.length);
  const picked = words.slice(start, start + 1 + Math.floor(r() * 4));
  if (roll < 0.4) return picked.join(" ");
  if (roll < 0.55) return [...picked].reverse().join(" ");
  if (roll < 0.7)
    return picked
      .map((w) => (r() < 0.5 ? w + "s" : w.replace(/[sx]$/, "")))
      .join(" ");
  if (roll < 0.9)
    return picked.map((w) => (r() < 0.5 ? typo(r, w) : w)).join(" ");
  return [...picked, VOCABULARY[Math.floor(r() * VOCABULARY.length)]].join(" ");
};

describe("fuzzy matching on prepared texts", () => {
  it("gives the reference result on many synthetic pairs", () => {
    const r = mulberry32(73);
    let matches = 0;
    const PAIRS = 30_000;
    for (let i = 0; i < PAIRS; i++) {
      const haystack = randomText(r, 25);
      const needle = deriveNeedle(r, haystack);
      const expected = referenceFuzzyIncludes(haystack, needle);
      if (expected) matches++;

      expect(
        fuzzyIncludesNormalized(haystack, needle),
        `${needle} in ${haystack}`
      ).toBe(expected);
      expect(
        fuzzyIncludesPrepared(
          prepareFuzzyMatchText(haystack),
          prepareFuzzyMatchText(needle)
        ),
        `${needle} in ${haystack}`
      ).toBe(expected);

      // Explicit word lists, as the text alert preview passes them
      const hWords = haystack.split(" ").filter(Boolean);
      const nWords = [...new Set(needle.split(" ").filter(Boolean))];
      const expectedWithWords = referenceFuzzyIncludes(
        haystack,
        needle,
        hWords,
        nWords
      );
      expect(fuzzyIncludesNormalized(haystack, needle, hWords, nWords)).toBe(
        expectedWithWords
      );
      expect(
        fuzzyIncludesPrepared(
          prepareFuzzyMatchText(haystack, hWords),
          prepareFuzzyMatchText(needle, nWords)
        )
      ).toBe(expectedWithWords);
    }
    // Both outcomes are well represented
    expect(matches).toBeGreaterThan(PAIRS * 0.2);
    expect(matches).toBeLessThan(PAIRS * 0.8);
  });

  it("agrees on real-looking titles and alerts", () => {
    const titles = [
      "Décret du 12 mars 2026 portant nomination au corps des ingénieurs de l'armement",
      "Arrêté du 3 avril 2026 relatif au concours externe d'attachés d'administration",
      "Arrêté portant ouverture des travaux à Nouméa",
      ""
    ].map(normalizeFrenchText);
    const alerts = [
      "ingénieurs armement",
      "ingenieur armements",
      "concours attaché",
      "Nouméa",
      "Noumea travaux",
      "ingénieurs de l'armemnt",
      "budget",
      ""
    ].map(normalizeFrenchText);
    const preparedTitles = titles.map((t) => prepareFuzzyMatchText(t));
    for (const alert of alerts) {
      const preparedAlert = prepareFuzzyMatchText(alert);
      titles.forEach((title, i) => {
        const expected = referenceFuzzyIncludes(title, alert);
        expect(fuzzyIncludesNormalized(title, alert)).toBe(expected);
        expect(fuzzyIncludesPrepared(preparedTitles[i], preparedAlert)).toBe(
          expected
        );
      });
    }
  });
});
