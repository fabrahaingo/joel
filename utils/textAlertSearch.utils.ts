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

// Shorter words are matched whole: "air" is also the start of "aire", "airain"
const PREFIX_MIN_LENGTH = 5;

/** Matches a title word equal to it, plurals aside, or starting with `prefix`. */
interface AlertKeyword {
  // Plural-canonical form
  singular: string;
  // The word as typed, when long enough to match longer words
  // ("environnement" in "environnementale"). The plural is kept: without it,
  // "Nantes" would match "Nanterre".
  prefix: string | null;
}

/**
 * What an alert expression looks for. A title matches when it contains every
 * word of the expression except link words, in any order. The search preview,
 * its count and the daily notifications all follow this rule.
 */
export interface TextAlertQuery {
  // Distinct words found in `normalizedTitleWords`
  keywords: AlertKeyword[];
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
    keywords: parseKeywords(normalizedQuery),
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

function parseKeywords(normalizedQuery: string): AlertKeyword[] {
  const bySingular = new Map<string, AlertKeyword>();
  for (const word of normalizedQuery.split(" ").filter(Boolean)) {
    const singular = canonicalizePlural(word);
    if (bySingular.has(singular)) continue;
    const isLongWord = word.length >= PREFIX_MIN_LENGTH && !/\d/.test(word);
    bySingular.set(singular, { singular, prefix: isLongWord ? word : null });
  }
  return [...bySingular.values()];
}

export interface AlertTitle {
  indexedWords: string[];
  singularWords: Set<string>;
  words: Set<string>;
}

export function prepareAlertTitle(title: string): AlertTitle {
  const normalized = normalizeFrenchTextWithStopwords(title);
  return {
    indexedWords: normalized.split(" "),
    singularWords: new Set(
      normalized.split(" ").filter(Boolean).map(canonicalizePlural)
    ),
    words: new Set(normalizeFrenchText(title).split(" "))
  };
}

export function alertMatchesTitle(
  query: TextAlertQuery,
  title: AlertTitle
): boolean {
  return (
    !isEmptyQuery(query) &&
    query.keywords.every(
      ({ singular, prefix }) =>
        title.singularWords.has(singular) ||
        (prefix != null &&
          title.indexedWords.some((word) => word.startsWith(prefix)))
    ) &&
    query.unindexedWords.every((word) => title.words.has(word))
  );
}

// `$in` operands for the indexed words that match the keyword
function keywordForms({ singular, prefix }: AlertKeyword): (string | RegExp)[] {
  const forms: (string | RegExp)[] = [
    singular,
    `${singular}s`,
    `${singular}x`
  ].filter((form) => canonicalizePlural(form) === singular);
  // Anchored and case-sensitive, so MongoDB turns it into an index range
  if (prefix != null) forms.push(new RegExp(`^${prefix}`));
  return forms;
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
