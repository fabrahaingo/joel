import emojiRegex from "emoji-regex";
import { MessageApp } from "../types.ts";
import { TELEGRAM_MESSAGE_CHAR_LIMIT } from "../entities/TelegramSession.ts";
import {
  WHATSAPP_MESSAGE_CHAR_LIMIT,
  WHATSAPP_MAX_LINES
} from "../entities/WhatsAppSession.ts";
import { SIGNAL_MESSAGE_BYTE_LIMIT } from "../entities/SignalSession.ts";
import { MATRIX_MESSAGE_CHAR_LIMIT } from "../entities/MatrixSession.ts";

const injectionCharacters = /[<>`{}[\]$]/g;
// Line feed (\u000A) is kept: multi-line answers carry one entry per line.
// eslint-disable-next-line no-control-regex
const controlCharacters = /[\u0000-\u0009\u000B-\u001F\u007F]+/g;
const markdownCharacters = /[*_]/g;

export function sanitizeUserInput(input: string): string {
  return input
    .replace(controlCharacters, "")
    .replace(injectionCharacters, "")
    .replace(markdownCharacters, "");
}

const graphemes = new Intl.Segmenter("fr", { granularity: "grapheme" });

/** `max` counts UTF-16 code units, or UTF-8 bytes when `unit` is "bytes". */
export function splitText(
  text: string,
  max: number,
  maxLines?: number,
  unit: "chars" | "bytes" = "chars"
): string[] {
  if (!Number.isFinite(max) || max <= 0) return [text];

  const chunks: string[] = [];
  const FORCE_SPLIT = "\\split";
  const segments: string[] = [];

  let start = 0;
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
  while (true) {
    const idx = text.indexOf(FORCE_SPLIT, start);
    if (idx === -1) {
      segments.push(text.slice(start));
      break;
    }

    segments.push(text.slice(start, idx));
    start = idx + FORCE_SPLIT.length;
  }

  for (const segment of segments) {
    appendSegment(segment);
    // Processing each segment independently automatically enforces the
    // explicit split markers—no extra state required here.
  }

  return chunks;

  // Fast-ish check for common space chars
  function isSpace(code: number): boolean {
    return code === 32 || code === 9 || code === 160 || code === 0x202f; // ' ', '\t', NBSP, NNBSP
  }
  function trimEdgeNewlines(s: string): string {
    let a = 0,
      b = s.length;
    while (a < b && (s.charCodeAt(a) === 10 || s.charCodeAt(a) === 13)) a++; // \n or \r
    while (b > a && (s.charCodeAt(b - 1) === 10 || s.charCodeAt(b - 1) === 13))
      b--;
    return s.slice(a, b);
  }

  // Count the number of lines in a string (minimum 1, even for empty strings)
  // A string with no newlines is considered to be 1 line
  function countLines(s: string): number {
    let count = 1;
    for (let i = 0; i < s.length; i++) {
      if (s[i] === "\n" || s[i] === "\r") {
        count++;
        // Handle \r\n as a single line break
        if (s[i] === "\r" && s[i + 1] === "\n") i++;
      }
    }
    return count;
  }

  // Find the position after the Nth newline in the text starting from startIndex
  function findNthNewlinePosition(
    text: string,
    startIndex: number,
    endIndex: number,
    lineLimit: number
  ): number {
    let linesFound = 0;
    for (let k = startIndex; k < endIndex; k++) {
      if (text[k] === "\n" || text[k] === "\r") {
        linesFound++;
        // Handle \r\n as a single line break
        const isCarriageReturn = text[k] === "\r" && text[k + 1] === "\n";
        if (linesFound >= lineLimit) {
          // Return position after the newline (or \r\n)
          return isCarriageReturn ? k + 2 : k + 1;
        }
        if (isCarriageReturn) k++;
      }
    }
    return -1; // Not found
  }

  // Furthest end (exclusive) of a chunk starting at i that respects `max`.
  function limitEnd(s: string, i: number): number {
    if (unit === "chars") return Math.min(i + max, s.length);
    let bytes = 0;
    let k = i;
    while (k < s.length) {
      const code = s.codePointAt(k) ?? 0;
      bytes += code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4;
      if (bytes > max) break;
      k += code < 0x10000 ? 1 : 2;
    }
    return k;
  }

  // Moves a cut that falls inside a visible character (emoji, accent built from
  // several code points) to the start of that character.
  function wholeCharacterCut(s: string, i: number, end: number): number {
    if (end === i) return (s.codePointAt(i) ?? 0) > 0xffff ? i + 2 : i + 1;
    const at = graphemes
      .segment(s.slice(i, end + 32))
      .containing(end - i)?.index;
    if (at !== undefined && at > 0) return i + at;
    // One visible character fills the whole chunk: keep code points whole.
    const splitsPair = (s.codePointAt(end - 1) ?? 0) > 0xffff;
    if (splitsPair) return end - 1 > i ? end - 1 : end + 1;
    return end;
  }

  function appendSegment(segmentText: string): void {
    const n = segmentText.length;
    let i = 0;

    while (i < n) {
      // Skip leading newlines
      while (i < n && (segmentText[i] === "\n" || segmentText[i] === "\r")) i++;
      if (i >= n) break;

      let end = limitEnd(segmentText, i);

      if (end < n) {
        // 1) Prefer a newline within [i, end)
        const nl = Math.max(
          segmentText.lastIndexOf("\n", end - 1),
          segmentText.lastIndexOf("\r", end - 1)
        );
        if (nl >= i) {
          end = nl;
        } else {
          // 2) Otherwise prefer last whitespace within [i, end)
          let j = end;
          while (j > i && !isSpace(segmentText.charCodeAt(j - 1))) j--;
          end = j > i ? j : wholeCharacterCut(segmentText, i, end);
        }
      }

      // 3) Check maxLines constraint if provided
      if (maxLines !== undefined && maxLines > 0) {
        const potentialChunk = segmentText.slice(i, end);
        const lineCount = countLines(potentialChunk);

        if (lineCount > maxLines) {
          const newEnd = findNthNewlinePosition(segmentText, i, end, maxLines);
          // If we found a valid position, use it; otherwise fall through to hard-cut
          if (newEnd > i) {
            end = newEnd;
          }
          // Note: if newEnd is -1 or invalid, we'll proceed to step 4 which does a hard-cut
        }
      }

      // 4) If we couldn't find a better break, hard-cut at max to ensure progress
      if (end === i)
        end = wholeCharacterCut(segmentText, i, limitEnd(segmentText, i));

      const chunk = trimEdgeNewlines(segmentText.slice(i, end));
      if (chunk.length) chunks.push(chunk);

      i = end;
    }
  }
}

export function containsNumber(value: string): boolean {
  return /\d/.test(value);
}

export function getSplitTextMessageSize(text: string, app: MessageApp): number {
  switch (app) {
    case "Matrix":
    case "Tchap":
      return splitText(text, MATRIX_MESSAGE_CHAR_LIMIT).length;

    case "Telegram":
      return splitText(text, TELEGRAM_MESSAGE_CHAR_LIMIT).length;

    case "WhatsApp":
      return splitText(text, WHATSAPP_MESSAGE_CHAR_LIMIT, WHATSAPP_MAX_LINES)
        .length;

    case "Signal":
      return splitText(text, SIGNAL_MESSAGE_BYTE_LIMIT, undefined, "bytes")
        .length;

    default:
      throw new Error("Unknown message app");
  }
}

export function parseIntAnswers(
  answer: string | undefined,
  maxAllowedValue: number
): number[] {
  if (answer === undefined) return [];

  return answer
    .split(/[ ,\-;:]/)
    .map((s) => parseInt(s))
    .filter((i) => i && !isNaN(i) && i <= maxAllowedValue)
    .reduce((acc: number[], i) => {
      if (!acc.includes(i)) acc.push(i);
      return acc;
    }, []);
}

export function escapeRegExp(text: string): string {
  // $& in the replacement expands to the whole match, so each metacharacter
  // is prefixed with a backslash.
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function removeSpecialCharacters(text: string): string {
  // $& in the replacement expands to the whole match, so each metacharacter
  // is prefixed with a backslash.
  return text.replace(/[.*+?^${}()|[\]\\]/g, "");
}

// Recursively strip Telegram Markdown formatting characters from all strings
// in a value (string, array, or plain object).
export function stripMarkdown<T>(value: T): T {
  if (typeof value === "string") {
    return value.replace(/[*_`[\]]/g, "") as T;
  }
  if (Array.isArray(value)) {
    return value.map(stripMarkdown) as unknown as T;
  }
  if (value !== null && typeof value === "object") {
    const result: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      result[k] = stripMarkdown(v);
    }
    return result as T;
  }
  return value;
}

// Common French stopwords to exclude from search indexing
const FRENCH_STOPWORDS = new Set([
  "le",
  "la",
  "les",
  "un",
  "une",
  "des",
  "du",
  "de",
  "d",
  "au",
  "aux",
  "à",
  "a",
  "et",
  "ou",
  "mais",
  "donc",
  "or",
  "ni",
  "car",
  "ce",
  "cet",
  "cette",
  "ces",
  "dans",
  "par",
  "pour",
  "sur",
  "sous",
  "avec",
  "sans",
  "en",
  "y",
  "il",
  "elle",
  "on",
  "nous",
  "vous",
  "ils",
  "elles",
  "se",
  "sa",
  "son",
  "ses",
  "qui",
  "que",
  "quoi",
  "dont",
  "où",
  "l",
  "s",
  "n",
  "t",
  "m",
  "c",
  "j"
]);

// French month names (used to detect dates in titles)
const FRENCH_MONTHS = new Set([
  "janvier",
  "fevrier",
  "février",
  "mars",
  "avril",
  "mai",
  "juin",
  "juillet",
  "aout",
  "août",
  "septembre",
  "octobre",
  "novembre",
  "decembre",
  "décembre"
]);

export function normalizeFrenchText(text: string): string {
  return text
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/œ/gi, "oe")
    .replace(/æ/gi, "ae")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .replace(/\s+/g, " ");
}

/**
 * Normalize French text and remove stopwords
 * Used for indexing publication titles for search
 */
export function normalizeFrenchTextWithStopwords(text: string): string {
  const normalized = normalizeFrenchText(text);
  const words = normalized.split(" ").filter(Boolean);

  // Filter out stopwords and date-related words (numbers and months)
  const filtered = words.filter((word) => {
    // Keep significant numbers (4+ digits, likely years or identifiers like decree numbers)
    if (/^\d{4,}$/.test(word)) return true;

    // Remove short numbers (likely day/month in dates like "15" or "06")
    if (/^\d+$/.test(word)) return false;

    // Remove months
    if (FRENCH_MONTHS.has(word)) return false;

    // Remove stopwords
    return !FRENCH_STOPWORDS.has(word);
  });

  return filtered.join(" ");
}

/**
 * Parse publication title to extract type and cleaned content
 * Example: "Arrêté du 6 janvier 2026 fixant le taux..."
 * Returns: { type: "Arrêté", cleanedTitle: "fixant le taux..." }
 */
export function parsePublicationTitle(title: string): {
  type: string;
  cleanedTitle: string;
} {
  // Extract the first word as the publication type
  const firstSpaceIndex = title.indexOf(" ");
  if (firstSpaceIndex === -1) {
    return { type: title, cleanedTitle: "" };
  }

  const type = title.substring(0, firstSpaceIndex);
  let remainingTitle = title.substring(firstSpaceIndex + 1).trim();

  // Try to remove the date pattern: "du XX month YYYY" or "du XX/XX/XXXX" or similar
  // Pattern: "du" followed by date-like content
  const datePatterns = [
    /^du?\s+\d{1,2}\s+[a-zéèêû]+\s+\d{4}\s*/i, // "du 6 janvier 2026 " (month is lowercase letters with accents)
    /^du?\s+\d{1,2}\/\d{1,2}\/\d{4}\s*/i, // "du 06/01/2026 "
    /^du?\s+\d{1,2}-\d{1,2}-\d{4}\s*/i, // "du 06-01-2026 "
    /^en\s+date\s+du?\s+\d{1,2}\s+[a-zéèêû]+\s+\d{4}\s*/i // "en date du 6 janvier 2026 "
  ];

  for (const pattern of datePatterns) {
    remainingTitle = remainingTitle.replace(pattern, "");
  }

  return {
    type,
    cleanedTitle: remainingTitle.trim()
  };
}

export function levenshteinDistance(
  a: string,
  b: string,
  maxDistance?: number
): number {
  // Early exit if strings are identical
  if (a === b) return 0;

  // Early exit if one string is empty
  if (a.length === 0) return b.length;
  if (b.length === 0) return a.length;

  // Early exit if length difference exceeds maxDistance
  if (maxDistance !== undefined) {
    const lengthDiff = Math.abs(a.length - b.length);
    if (lengthDiff > maxDistance) return maxDistance + 1;
  }

  const rows = a.length + 1;
  const cols = b.length + 1;

  // Use a single array to save memory (we only need previous row)
  let prevRow = Array.from({ length: cols }, (_, i) => i);
  let currRow = new Array<number>(cols);

  for (let i = 1; i < rows; i++) {
    currRow[0] = i;
    let minInRow = currRow[0];

    for (let j = 1; j < cols; j++) {
      if (a[i - 1] === b[j - 1]) {
        currRow[j] = prevRow[j - 1];
      } else {
        currRow[j] =
          1 +
          Math.min(
            prevRow[j], // deletion
            currRow[j - 1], // insertion
            prevRow[j - 1] // substitution
          );
      }
      minInRow = Math.min(minInRow, currRow[j]);
    }

    // Early termination: if minimum in current row exceeds maxDistance, we can stop
    if (maxDistance !== undefined && minInRow > maxDistance) {
      return maxDistance + 1;
    }

    // Swap rows
    [prevRow, currRow] = [currRow, prevRow];
  }

  return prevRow[cols - 1];
}

/**
 * A normalized text with the derived structures fuzzy matching needs. Build it
 * once with `prepareFuzzyMatchText` when the same text is matched many times.
 */
export interface FuzzyMatchText {
  normalized: string;
  words: string[];
  // words[i] with a trailing plural "s"/"x" removed (words over 3 characters)
  canonicalWords: string[];
  canonicalWordSet: Set<string>;
  // wordLengthPrefix[i] is the total length of words[0..i-1]
  wordLengthPrefix: number[];
}

export function canonicalizePlural(word: string): string {
  return word.length > 3 && (word.endsWith("s") || word.endsWith("x"))
    ? word.slice(0, -1)
    : word;
}

export function prepareFuzzyMatchText(
  normalized: string,
  words: string[] = normalized.split(" ").filter(Boolean)
): FuzzyMatchText {
  const canonicalWords = words.map(canonicalizePlural);
  const wordLengthPrefix = new Array<number>(words.length + 1);
  wordLengthPrefix[0] = 0;
  for (let i = 0; i < words.length; i++) {
    wordLengthPrefix[i + 1] = wordLengthPrefix[i] + words[i].length;
  }
  return {
    normalized,
    words,
    canonicalWords,
    canonicalWordSet: new Set(canonicalWords),
    wordLengthPrefix
  };
}

export function fuzzyIncludesNormalized(
  normalizedHaystack: string,
  normalizedNeedle: string,
  haystackWords?: string[],
  needleWords?: string[]
): boolean {
  if (normalizedNeedle.length === 0) return false;
  if (normalizedHaystack.length === 0) return false;
  if (normalizedHaystack.includes(normalizedNeedle)) return true;

  return fuzzyIncludesWords(
    prepareFuzzyMatchText(normalizedHaystack, haystackWords),
    prepareFuzzyMatchText(normalizedNeedle, needleWords)
  );
}

/**
 * Same result as `fuzzyIncludesNormalized` on the same normalized texts and
 * word lists.
 */
export function fuzzyIncludesPrepared(
  haystack: FuzzyMatchText,
  needle: FuzzyMatchText
): boolean {
  if (needle.normalized.length === 0) return false;
  if (haystack.normalized.length === 0) return false;
  if (haystack.normalized.includes(needle.normalized)) return true;

  return fuzzyIncludesWords(haystack, needle);
}

// Word-level matching, once the exact substring fast path has failed. Two
// words are equal when their plural-canonical forms are.
function fuzzyIncludesWords(
  haystack: FuzzyMatchText,
  needle: FuzzyMatchText
): boolean {
  if (needle.words.length === 0) return false;

  // Too many extra needle words for even a fuzzy match
  if (needle.words.length > haystack.words.length + 2) return false;

  // Quick check: do all needle words exist in haystack (ignoring order)?
  let allWordsExist = true;
  for (const needleWord of needle.canonicalWords) {
    if (!haystack.canonicalWordSet.has(needleWord)) {
      allWordsExist = false;
      break;
    }
  }

  // If not all words exist, skip expensive ordered matching but still try
  // fuzzy match for typos
  if (!allWordsExist) return tryFuzzyMatch(haystack, needle);

  // Check if all the normalized needle words appear in order in the haystack,
  // allowing other words in between (e.g. "ingénieurs armement" should match
  // "corps des ingénieurs de l'armement").
  let lastIndex = -1;
  for (const word of needle.canonicalWords) {
    const nextIndex = haystack.canonicalWords.indexOf(word, lastIndex + 1);
    if (nextIndex === -1) return tryFuzzyMatch(haystack, needle);
    lastIndex = nextIndex;
  }
  return true;
}

/**
 * Levenshtein match of the needle against each window of as many consecutive
 * haystack words.
 */
function tryFuzzyMatch(
  haystack: FuzzyMatchText,
  needle: FuzzyMatchText
): boolean {
  const normalizedNeedle = needle.normalized;
  const haystackWords = haystack.words;
  const windowSize = Math.max(1, needle.words.length);
  const allowedDistance = Math.max(
    1,
    Math.round(normalizedNeedle.length * 0.15)
  );

  // Early exit: if the allowed distance is very small and we have many words,
  // the fuzzy match is unlikely to help
  if (allowedDistance < 2 && needle.words.length > 3) {
    return false;
  }

  // Optimization: limit how many windows we check
  const maxWindowsToCheck = Math.min(
    haystackWords.length - windowSize + 1,
    50 // Don't check more than 50 windows
  );

  const prefix = haystack.wordLengthPrefix;
  for (let i = 0; i < maxWindowsToCheck; i++) {
    // Length of the window joined with single spaces, checked before building
    // it and running the expensive Levenshtein calculation
    const windowLength = prefix[i + windowSize] - prefix[i] + windowSize - 1;
    const lengthDiff = Math.abs(windowLength - normalizedNeedle.length);
    if (lengthDiff > allowedDistance * 2) continue;

    const currentWindow = haystackWords.slice(i, i + windowSize).join(" ");
    // Pass maxDistance for early termination in Levenshtein calculation
    if (
      levenshteinDistance(currentWindow, normalizedNeedle, allowedDistance) <=
      allowedDistance
    ) {
      return true;
    }
  }

  return false;
}

export function fuzzyIncludes(haystack: string, needle: string): boolean {
  const normalizedNeedle = normalizeFrenchText(needle);
  const normalizedHaystack = normalizeFrenchText(haystack);

  return fuzzyIncludesNormalized(normalizedHaystack, normalizedNeedle);
}

// Function to convert an array to CSV
export function convertToCSV(array: never[]) {
  if (array.length < 1) {
    return null;
  }
  // Extract the keys from the first element
  const headers = Object.keys(array[0]).join(",");

  // Convert each element to a CSV row
  const rows = array
    .map((element: never) => Object.values(element).join(","))
    .join("\n");

  // Combine headers and rows
  return `${headers}\n${rows}`;
}

export function trimStrings<T>(value: T): T {
  // Base cases
  if (typeof value === "string") {
    // value is a primitive string → trim it
    return value.trim() as T;
  }

  if (Array.isArray(value)) {
    // value is an array → process each element
    return value.map(trimStrings) as unknown as T;
  }

  if (value !== null && typeof value === "object") {
    // value is a plain object → iterate over its keys
    const result: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      result[k] = trimStrings(v);
    }
    return result as T;
  }

  // Any other primitive (number, boolean, null, undefined, symbol, bigint) – return as-is
  return value;
}

// Strip emoji and light Markdown emphasis, keeping accents/diacritics intact.
export function markdown2plainText(msg: string): string {
  // signal-cli-rest-api and Matrix handle UTF-8, so deburring is unnecessary
  // and only mangled French output.
  const emoteFreeText = msg.replace(emojiRegex(), "");

  // Web addresses are matched first so that their underscores are kept.
  return emoteFreeText.replace(
    /(https?:\/\/[^\s*)]+)|[_*]/gu,
    (_m, url: string | undefined) => url ?? ""
  );
}

/** [label](url) as the label followed by the bare address on its own line. */
export function markdownLinks2Text(input: string): string {
  return input.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, "$1\n$2");
}

const escapeSignalStyle = (text: string): string =>
  text.replace(/[*~`|]/g, "\\$&");

/**
 * Converts JOEL's *bold*, _italic_ and [label](url) to the "styled" text mode
 * of signal-cli-rest-api: **bold**, *italic*, and other style characters
 * escaped with a backslash. Web addresses never start or end an emphasis.
 */
export function markdown2SignalStyled(input: string): string {
  return markdownLinks2Text(input).replace(
    /https?:\/\/[^\s*)]+|\*([^*\s](?:[^*\n]*[^*\s])?)\*|(?<![\p{L}\p{N}_])_([^_\s](?:[^_\n]*[^_\s])?)_(?![\p{L}\p{N}_])|[*~`|]/gu,
    (match, bold: string | undefined, italic: string | undefined) => {
      if (bold != null) return `**${escapeSignalStyle(bold)}**`;
      if (italic != null) return `*${escapeSignalStyle(italic)}*`;
      return escapeSignalStyle(match);
    }
  );
}

export function markdown2WHMarkdown(input: string): string {
  return input.replace(/\[(.*?)]\((.*?)\)/g, "*$1*\n$2");
}

const escapeHtml = (s: string): string =>
  s.replace(
    /[&<>"']/g,
    (ch) =>
      ({
        "&": "&amp;",
        "<": "&lt;",
        ">": "&gt;",
        '"': "&quot;",
        "'": "&#39;"
      })[ch] ?? ch
  );

export function markdown2html(input: string): string {
  // Minimal markdown → HTML: [text](url), *bold*, _italic_. The text is
  // escaped first, so the tags inserted below are the only HTML in the output.
  const escaped = escapeHtml(input);

  // Extract links first and replace with null-byte-delimited placeholders so
  // that underscores inside URLs are not mistakenly treated as italic markers
  // when the bold/italic regexes run.
  const links: string[] = [];
  let out = escaped.replace(
    /\[([^\]]+)\]\(([^)\s]+)\)/g,
    (_m, text: string, url: string) => {
      const idx = links.length;
      links.push(
        /^https?:\/\//i.test(url)
          ? `<a href="${url}" rel="noopener noreferrer">${text}</a>`
          : text
      );
      return `\x00${String(idx)}\x00`;
    }
  );

  // Bold: *text*
  out = out.replace(
    /\*([^*\s][^*]*?)\*/g,
    (_m, t: string) => `<strong>${t}</strong>`
  );
  // Italic: _text_
  out = out.replace(/_([^_\s][^_]*?)_/g, (_m, t: string) => `<em>${t}</em>`);

  // Restore links
  // eslint-disable-next-line no-control-regex
  out = out.replace(/\x00(\d+)\x00/g, (_m, i: string) => links[parseInt(i)]);

  out = out.replace(/\n/g, `<br />`);

  return out;
}
