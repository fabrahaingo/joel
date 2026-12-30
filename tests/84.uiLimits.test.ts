import { beforeEach, describe, expect, it, vi } from "vitest";

const { logErrorSpy } = vi.hoisted(() => ({ logErrorSpy: vi.fn() }));
vi.mock("../utils/debugLogger.ts", () => ({
  logError: logErrorSpy,
  logWarning: vi.fn()
}));

import { isKeyboardLabel, KEYBOARD_KEYS } from "../entities/Keyboard.ts";
import {
  enforceKeyboardLimits,
  findKeyboardIssue,
  KEYBOARD_LIMITS,
  supportsTextLinks
} from "../utils/uiLimits.ts";
import { expectKeyboardsToFit } from "./keyboardChecks.ts";
import {
  markdown2plainText,
  markdown2SignalStyled,
  markdownLinks2Text,
  sanitizeUserInput,
  splitText
} from "../utils/text.utils.ts";
import { MessageApp } from "../types.ts";

const apps = Object.keys(KEYBOARD_LIMITS) as (keyof typeof KEYBOARD_LIMITS)[];
const labels = (n: number) =>
  Array.from({ length: n }, (_, i) => `b${String(i)}`);

beforeEach(() => {
  vi.clearAllMocks();
});

describe("findKeyboardIssue", () => {
  it.each(apps)("accepts the bounds and rejects one past them on %s", (app) => {
    const { minButtons, maxButtons, maxLabelLength } = KEYBOARD_LIMITS[app];
    const filler = labels(Math.max(minButtons - 1, 0));
    expect(findKeyboardIssue(app, labels(maxButtons))).toBeNull();
    expect(findKeyboardIssue(app, labels(maxButtons + 1))).toContain("maximum");
    expect(findKeyboardIssue(app, labels(minButtons - 1))).toContain("minimum");
    expect(
      findKeyboardIssue(app, [...filler, "x".repeat(maxLabelLength)])
    ).toBeNull();
    expect(
      findKeyboardIssue(app, [...filler, "x".repeat(maxLabelLength + 1)])
    ).toContain("characters");
  });

  it("rejects duplicate and empty labels", () => {
    expect(findKeyboardIssue("Signal", ["a", "a"])).toContain("duplicate");
    expect(findKeyboardIssue("Signal", ["a", " "])).toContain("empty");
  });
});

describe("enforceKeyboardLimits", () => {
  it("returns a keyboard that fits unchanged", async () => {
    const keyboard = [[KEYBOARD_KEYS.MAIN_MENU.key]];
    expect(await enforceKeyboardLimits("WhatsApp", keyboard)).toBe(keyboard);
    expect(logErrorSpy).not.toHaveBeenCalled();
  });

  it("logs and drops a keyboard that does not fit", async () => {
    const keyboard = [labels(4).map((text) => ({ text }))];
    expect(await enforceKeyboardLimits("WhatsApp", keyboard)).toBeUndefined();
    expect(logErrorSpy).toHaveBeenCalledTimes(1);
  });

  it.each(["WhatsApp", "Signal"] as MessageApp[])(
    "keeps an empty keyboard on %s",
    async (app) => {
      expect(await enforceKeyboardLimits(app, [])).toEqual([]);
      expect(logErrorSpy).not.toHaveBeenCalled();
    }
  );
});

describe("expectKeyboardsToFit", () => {
  const send = (...texts: string[]) => [
    "message",
    { keyboard: [texts.map((text) => ({ text }))] }
  ];

  it("fails on an oversized keyboard and on an unknown button", () => {
    const known = Object.values(KEYBOARD_KEYS).map((k) => k.key.text);
    expect(() => {
      expectKeyboardsToFit([send(...known.slice(0, 4))]);
    }).toThrow("WhatsApp");
    expect(() => {
      expectKeyboardsToFit([send("inconnu", known[0])]);
    }).toThrow("inconnu");
    expectKeyboardsToFit([send(...known.slice(0, 2)), ["no options"]]);
  });
});

describe("button labels", () => {
  const texts = Object.entries(KEYBOARD_KEYS).map(([k, v]) => [k, v.key.text]);

  it.each(texts)("%s fits every app that shows it", (key, text) => {
    for (const app of apps) {
      // Shown on WhatsApp as a list row (24 characters), never as a button.
      const max =
        app === "WhatsApp" && key === "ENA_INSP_PROMO_SEARCH_LONG_NO_KEYBOARD"
          ? 24
          : KEYBOARD_LIMITS[app].maxLabelLength;
      expect(text.length).toBeLessThanOrEqual(max);
    }
  });

  it.each(texts)(
    "%s comes back unchanged from input cleaning",
    (_key, text) => {
      expect(sanitizeUserInput(text.normalize("NFKC"))).toBe(text);
      expect(isKeyboardLabel(text)).toBe(true);
    }
  );

  it("does not take a plain emoji for a button", () => {
    expect(isKeyboardLabel("👍")).toBe(false);
  });
});

describe("splitText cuts", () => {
  it.each([
    ["🎓", 2001],
    ["👨‍👩‍👧", 2001],
    ["e\u0301", 2001]
  ])("keeps %s whole in a run without spaces", (char, max) => {
    const text = "x" + char.repeat(2000);
    const chunks = splitText(text, max);
    expect(chunks.join("")).toBe(text);
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(max);
      expect(chunk.replace(/^x/, "").replaceAll(char, "")).toBe("");
    }
  });

  it("counts UTF-8 bytes when asked to", () => {
    const text = "é€🎓a ".repeat(500);
    const chunks = splitText(text, 2000, undefined, "bytes");
    expect(chunks.join("")).toBe(text);
    for (const chunk of chunks)
      expect(Buffer.byteLength(chunk)).toBeLessThanOrEqual(2000);
  });

  it("always progresses when one character exceeds the limit", () => {
    expect(splitText("🎓🎓", 1)).toEqual(["🎓", "🎓"]);
    expect(splitText("🎓🎓", 2, undefined, "bytes")).toEqual(["🎓", "🎓"]);
  });
});

describe("links in apps without link labels", () => {
  it("knows which apps show a link behind a label", () => {
    const apps: MessageApp[] = [
      "Telegram",
      "Matrix",
      "Tchap",
      "WhatsApp",
      "Signal"
    ];
    expect(apps.filter(supportsTextLinks)).toEqual([
      "Telegram",
      "Matrix",
      "Tchap"
    ]);
  });

  it("writes the label, then the untouched address", () => {
    expect(
      markdown2plainText(
        markdownLinks2Text(
          "de *Nathann Cohen* : [JORFSearch](https://a.fr/data/nominations_JORF/)\n_fin_"
        )
      )
    ).toBe(
      "de Nathann Cohen : JORFSearch\nhttps://a.fr/data/nominations_JORF/\nfin"
    );
  });

  it("converts emphasis for Signal and keeps emoji", () => {
    expect(markdown2SignalStyled("🔐 *Gras* et _italique_ : *a@b.fr*")).toBe(
      "🔐 **Gras** et *italique* : **a@b.fr**"
    );
    expect(
      markdown2SignalStyled("*A* - *B*\n[x](https://a.fr/b_c_d) _e_")
    ).toBe("**A** - **B**\nx\nhttps://a.fr/b_c_d *e*");
  });

  it("converts every link and leaves emphasis marks in addresses alone", () => {
    expect(
      markdown2SignalStyled(
        "[a](https://a.fr/_b_) [c](https://a.fr/~d|e) *x~y* _x|y_"
      )
    ).toBe("a\nhttps://a.fr/_b_ c\nhttps://a.fr/\\~d\\|e **x\\~y** *x\\|y*");
  });

  it("escapes characters Signal would read as formatting", () => {
    expect(markdown2SignalStyled("2 * 3 ~ `x` ||y|| nom_de_code")).toBe(
      "2 \\* 3 \\~ \\`x\\` \\|\\|y\\|\\| nom_de_code"
    );
  });

  it("keeps the underscores of a bare or labelled address", () => {
    expect(markdown2plainText("*Nom_x*\nhttps://a.fr/b_c?d_e=1 _f_")).toBe(
      "Nomx\nhttps://a.fr/b_c?d_e=1 f"
    );
    expect(markdown2plainText("*[x](https://a.fr/b_c)*")).toBe(
      "[x](https://a.fr/b_c)"
    );
  });
});
