import { ISession } from "../types.ts";
import { askFollowUpQuestion } from "../entities/FollowUpManager.ts";
import { Keyboard, KEYBOARD_KEYS } from "../entities/Keyboard.ts";
import { normalizeFrenchText, parseIntAnswers } from "./text.utils.ts";

export const BATCH_MAX_ITEMS = 20;

// Bullet or numbering prefix of a pasted list item: "- ", "• ", "1. ", "2) ".
const LIST_MARKER = /^(?:[-•·]|\d{1,3}[.)])\s+/;

export interface BatchLines {
  items: string[];
  overflow: string[];
}

/**
 * Split a multi-entry answer on line breaks and semicolons, dropping list
 * markers, empty entries and duplicates (compared accent- and
 * case-insensitively). Entries past `max` are returned in `overflow`.
 */
export function parseBatchLines(
  answer: string,
  max = BATCH_MAX_ITEMS
): BatchLines {
  const seen = new Set<string>();
  const unique: string[] = [];
  for (const raw of answer.split(/[\n;]/)) {
    const item = raw.trim().replace(LIST_MARKER, "").trim();
    const key = normalizeFrenchText(item);
    if (key.length === 0 || seen.has(key)) continue;
    seen.add(key);
    unique.push(item);
  }
  return { items: unique.slice(0, max), overflow: unique.slice(max) };
}

export async function mapWithConcurrency<T, R>(
  items: T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await fn(items[index], index);
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, worker)
  );
  return results;
}

export const BATCH_CONFIRM_ALL = KEYBOARD_KEYS.BATCH_ADD_ALL.key.text;
export const BATCH_CANCEL = KEYBOARD_KEYS.BATCH_CANCEL.key.text;

const BATCH_CONFIRM_KEYBOARD: Keyboard = [
  [KEYBOARD_KEYS.BATCH_ADD_ALL.key, KEYBOARD_KEYS.BATCH_CANCEL.key],
  [KEYBOARD_KEYS.MAIN_MENU.key]
];

export const BATCH_INSTRUCTIONS =
  "Répondez *Oui* pour tout ajouter, *Non* pour annuler, ou les numéros à garder (ex: 1 3 4).";

export type BatchDecision =
  | { kind: "all" }
  | { kind: "none" }
  | { kind: "some"; indexes: number[] }
  | { kind: "command" }
  | { kind: "unrecognised" };

/** `indexes` are 0-based positions in the numbered list. */
export function parseBatchDecision(
  answer: string,
  itemCount: number
): BatchDecision {
  const trimmed = answer.trim();
  if (trimmed.startsWith("/")) return { kind: "command" };
  if (/\d/.test(trimmed)) {
    const indexes = parseIntAnswers(trimmed, itemCount).map((i) => i - 1);
    return indexes.length > 0
      ? { kind: "some", indexes }
      : { kind: "unrecognised" };
  }
  if (/^(oui|tout ajouter)$/i.test(trimmed.replace(/^✅\s*/, "")))
    return { kind: "all" };
  if (/^(non|annuler)$/i.test(trimmed.replace(/^❌\s*/, "")))
    return { kind: "none" };
  return { kind: "unrecognised" };
}

/**
 * Send the numbered batch summary and wait for Oui / Non / a list of numbers.
 * `onConfirm` receives the selected 0-based indexes, in list order.
 */
export async function askBatchConfirmation(
  session: ISession,
  question: string,
  itemCount: number,
  onConfirm: (session: ISession, indexes: number[]) => Promise<void>
): Promise<boolean> {
  const handler = async (s: ISession, answer: string): Promise<boolean> => {
    const decision = parseBatchDecision(answer, itemCount);
    switch (decision.kind) {
      case "command":
        return false;
      case "none":
        await s.sendMessage("Ok, aucun suivi n'a été ajouté. 👌", {
          keyboard: [[KEYBOARD_KEYS.MAIN_MENU.key]]
        });
        return true;
      case "all":
        await onConfirm(
          s,
          Array.from({ length: itemCount }, (_, i) => i)
        );
        return true;
      case "some":
        await onConfirm(
          s,
          [...decision.indexes].sort((a, b) => a - b)
        );
        return true;
      case "unrecognised":
        await askFollowUpQuestion(
          s,
          `Votre réponse n'a pas été reconnue. ${BATCH_INSTRUCTIONS}`,
          handler,
          { messageOptions: { keyboard: BATCH_CONFIRM_KEYBOARD } }
        );
        return true;
    }
  };

  return await askFollowUpQuestion(session, question, handler, {
    messageOptions: { keyboard: BATCH_CONFIRM_KEYBOARD }
  });
}

export function plural(count: number, singular: string, pluralForm: string) {
  return `${String(count)} ${count > 1 ? pluralForm : singular}`;
}
