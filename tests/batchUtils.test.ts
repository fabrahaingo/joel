import { describe, expect, it } from "vitest";
import {
  mapWithConcurrency,
  parseBatchDecision,
  parseBatchLines
} from "../utils/batch.utils.ts";

describe("parseBatchLines", () => {
  it("splits on line breaks and semicolons", () => {
    expect(parseBatchLines("marchés publics\nnumérique; santé").items).toEqual([
      "marchés publics",
      "numérique",
      "santé"
    ]);
  });

  it("strips bullet and numbering markers", () => {
    expect(
      parseBatchLines("- marchés publics\n• numérique\n1. santé\n2) climat")
        .items
    ).toEqual(["marchés publics", "numérique", "santé", "climat"]);
  });

  it("keeps a leading number that is not a list marker", () => {
    expect(parseBatchLines("2027 budget\nclimat").items).toEqual([
      "2027 budget",
      "climat"
    ]);
  });

  it("drops empty entries and accent or case duplicates", () => {
    expect(
      parseBatchLines("Numérique\n\n ; numerique\nNUMÉRIQUE\n-\nsanté").items
    ).toEqual(["Numérique", "santé"]);
  });

  it("returns entries past the cap as overflow", () => {
    const answer = Array.from({ length: 5 }, (_, i) => `mot ${String(i)}`).join(
      "\n"
    );
    expect(parseBatchLines(answer, 3)).toEqual({
      items: ["mot 0", "mot 1", "mot 2"],
      overflow: ["mot 3", "mot 4"]
    });
  });
});

describe("parseBatchDecision", () => {
  it.each([
    ["Oui", { kind: "all" }],
    ["✅ Tout ajouter", { kind: "all" }],
    ["non", { kind: "none" }],
    ["❌ Annuler", { kind: "none" }],
    ["/start", { kind: "command" }],
    ["peut-être", { kind: "unrecognised" }],
    ["9", { kind: "unrecognised" }],
    ["3 1, 3", { kind: "some", indexes: [2, 0] }]
  ])("reads %s", (answer, expected) => {
    expect(parseBatchDecision(answer, 3)).toEqual(expected);
  });
});

describe("mapWithConcurrency", () => {
  it("keeps result order and never exceeds the limit", async () => {
    let running = 0;
    let peak = 0;
    const results = await mapWithConcurrency(
      [30, 10, 20, 5, 1],
      2,
      async (delay, i) => {
        running++;
        peak = Math.max(peak, running);
        await new Promise((resolve) => setTimeout(resolve, delay));
        running--;
        return i;
      }
    );
    expect(results).toEqual([0, 1, 2, 3, 4]);
    expect(peak).toBe(2);
  });
});
