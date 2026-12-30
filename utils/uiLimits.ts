import { Keyboard } from "../entities/Keyboard.ts";
import { MessageApp } from "../types.ts";
import { logError } from "./debugLogger.ts";

export interface KeyboardLimits {
  minButtons: number;
  maxButtons: number;
  /** In UTF-16 code units: an emoji counts for two or more. */
  maxLabelLength: number;
}

/**
 * What each app can render for one keyboard. WhatsApp (reply buttons) and
 * Signal (poll options, checked by signal-cli) reject anything beyond these.
 * Telegram reply keyboards and Matrix reactions have no documented bound: their
 * values are JOEL's own readability caps. 20 is also the most answers a Matrix
 * poll may carry (MSC3381).
 */
export const KEYBOARD_LIMITS: Record<
  Exclude<MessageApp, "debug">,
  KeyboardLimits
> = {
  WhatsApp: { minButtons: 1, maxButtons: 3, maxLabelLength: 20 },
  Signal: { minButtons: 2, maxButtons: 10, maxLabelLength: 100 },
  Telegram: { minButtons: 1, maxButtons: 20, maxLabelLength: 64 },
  Matrix: { minButtons: 1, maxButtons: 20, maxLabelLength: 64 },
  Tchap: { minButtons: 1, maxButtons: 20, maxLabelLength: 64 }
};

/** Describes the first limit `labels` breaks on `app`, or null when it fits. */
export function findKeyboardIssue(
  app: MessageApp,
  labels: string[]
): string | null {
  if (app === "debug") return null;
  const { minButtons, maxButtons, maxLabelLength } = KEYBOARD_LIMITS[app];

  if (labels.length < minButtons)
    return `${String(labels.length)} buttons, minimum is ${String(minButtons)}`;
  if (labels.length > maxButtons)
    return `${String(labels.length)} buttons, maximum is ${String(maxButtons)}`;
  for (const label of labels) {
    if (label.trim() === "") return "empty button label";
    if (label.length > maxLabelLength)
      return `label "${label}" has ${String(label.length)} characters, maximum is ${String(maxLabelLength)}`;
  }
  if (new Set(labels).size !== labels.length) return "duplicate button labels";
  return null;
}

/**
 * Gate every app passes its keyboards through before sending. Returns the
 * keyboard when the app can render it (an empty one means "no buttons" and is
 * kept), otherwise logs the problem and returns undefined. A caller sending a
 * message then uses its main menu, so that the message still reaches the user.
 */
export async function enforceKeyboardLimits(
  app: MessageApp,
  keyboard: Keyboard
): Promise<Keyboard | undefined> {
  const labels = keyboard.flat().map((k) => k.text);
  if (labels.length === 0) return keyboard;
  const issue = findKeyboardIssue(app, labels);
  if (issue == null) return keyboard;
  await logError(
    app,
    `Keyboard not sent, ${app} cannot render it: ${issue} (${labels.join(", ")})`
  );
  return undefined;
}

/** Whether the app can show a link behind a label. Others show bare addresses. */
export const supportsTextLinks = (messageApp: MessageApp): boolean =>
  messageApp !== "WhatsApp" && messageApp !== "Signal";
