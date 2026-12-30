import { expect } from "vitest";
import { isKeyboardLabel, Keyboard } from "../entities/Keyboard.ts";
import { MessageApp } from "../types.ts";
import { findKeyboardIssue, KEYBOARD_LIMITS } from "../utils/uiLimits.ts";

/**
 * Asserts that every keyboard passed to a session's sendMessage spy fits `apps`
 * and only holds buttons that isKeyboardLabel recognises when clicked on Matrix.
 */
export function expectKeyboardsToFit(
  calls: unknown[][],
  apps: MessageApp[] = Object.keys(KEYBOARD_LIMITS) as MessageApp[]
): void {
  for (const [, options] of calls) {
    const keyboard = (options as { keyboard?: Keyboard } | undefined)?.keyboard;
    const labels = keyboard?.flat().map((k) => k.text) ?? [];
    if (labels.length === 0) continue;
    expect(labels.filter((label) => !isKeyboardLabel(label))).toEqual([]);
    for (const app of apps) {
      // The Signal session pairs a lone button with a second one.
      if (app === "Signal" && labels.length === 1) continue;
      expect(
        findKeyboardIssue(app, labels),
        `${app}: ${labels.join(", ")}`
      ).toBeNull();
    }
  }
}
