import { QueryFilter } from "mongoose";
import { IPublication } from "../models/Publication.ts";
import {
  canonicalizePlural,
  normalizeFrenchText,
  normalizeFrenchTextWithStopwords
} from "./text.utils.ts";

// Articles, elisions and the commonest linking words, which take no part in
// the match
const LINK_WORDS = new Set(
  "le la les l un une des du de d au aux a et ou en".split(" ")
);

/**
 * What an alert expression looks for. A title matches when it contains every
 * word of the expression except link words, as whole words, in any order. The
 * search preview, its count and the daily notifications all follow this rule.
 */
export interface TextAlertQuery {
  // Distinct words found in `normalizedTitleWords`, plural-canonical
  keywords: string[];
  // Distinct words `normalizedTitleWords` leaves out: short numbers, month
  // names and the other stopwords ("sous-préfet", "médaille d'or", "S.N.C.F.")
  unindexedWords: string[];
  // Expression without stopwords, for approximate matching
  normalizedQuery: string;
}

/** Whether the expression has nothing to look for ("de la", "!!!"). */
export function isEmptyQuery(query: TextAlertQuery): boolean {
  return query.keywords.length === 0 && query.unindexedWords.length === 0;
}

export function parseTextAlertQuery(expression: string): TextAlertQuery {
  const normalizedQuery = normalizeFrenchTextWithStopwords(expression);
  const indexedWords = new Set(normalizedQuery.split(" "));
  return {
    keywords: [...titleKeywords(normalizedQuery)],
    unindexedWords: [
      ...new Set(
        normalizeFrenchText(expression)
          .split(" ")
          .filter(
            (word) =>
              word !== "" && !indexedWords.has(word) && !LINK_WORDS.has(word)
          )
      )
    ],
    normalizedQuery
  };
}

function titleKeywords(normalized: string): Set<string> {
  return new Set(normalized.split(" ").filter(Boolean).map(canonicalizePlural));
}

export interface AlertTitle {
  keywords: Set<string>;
  words: Set<string>;
}

export function prepareAlertTitle(title: string): AlertTitle {
  return {
    keywords: titleKeywords(normalizeFrenchTextWithStopwords(title)),
    words: new Set(normalizeFrenchText(title).split(" "))
  };
}

export function alertMatchesTitle(
  query: TextAlertQuery,
  title: AlertTitle
): boolean {
  return (
    !isEmptyQuery(query) &&
    query.keywords.every((word) => title.keywords.has(word)) &&
    query.unindexedWords.every((word) => title.words.has(word))
  );
}

// Every indexed word whose plural-canonical form is `keyword`
function keywordForms(keyword: string): string[] {
  return [keyword, `${keyword}s`, `${keyword}x`].filter(
    (form) => canonicalizePlural(form) === keyword
  );
}

const WORD_CHARACTER = "0-9A-Za-zÀ-ÖØ-öø-ÿŒœ";

const ACCENTED_LETTERS: Partial<Record<string, string>> = {
  a: "[aàâä]",
  c: "[cç]",
  e: "[eéèêë]",
  i: "[iîï]",
  o: "[oôö]",
  u: "[uùûü]"
};

// Whole normalized word (a-z, 0-9) in a raw title
function rawTitleWord(word: string): RegExp {
  const letters = word.replace(
    /[aceiou]/g,
    (letter) => ACCENTED_LETTERS[letter] ?? letter
  );
  return new RegExp(
    `(?:^|[^${WORD_CHARACTER}])${letters}(?:$|[^${WORD_CHARACTER}])`,
    "i"
  );
}

/** Same matches as `alertMatchesTitle`, on the stored publications. */
export function buildTextAlertFilter(
  query: TextAlertQuery,
  startDate: Date
): QueryFilter<IPublication> | null {
  if (isEmptyQuery(query)) return null;

  return {
    date_obj: { $gte: startDate },
    $and: [
      ...query.keywords.map((keyword) => ({
        normalizedTitleWords: { $in: keywordForms(keyword) }
      })),
      ...query.unindexedWords.map((word) => ({ title: rawTitleWord(word) }))
    ]
  };
}

/** Titles sharing at least one keyword, as candidates for a fuzzy match. */
export function buildNearMatchFilter(
  query: TextAlertQuery,
  startDate: Date
): QueryFilter<IPublication> {
  return {
    date_obj: { $gte: startDate },
    normalizedTitleWords: { $in: query.keywords.flatMap(keywordForms) }
  };
}
