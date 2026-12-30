import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { findKeyboardIssue } from "../utils/uiLimits.ts";
import { expectKeyboardsToFit } from "./keyboardChecks.ts";
import mongoose from "mongoose";

const { logErrorSpy } = vi.hoisted(() => ({
  logErrorSpy: vi.fn(() => Promise.resolve())
}));
vi.mock("../utils/debugLogger.ts", () => ({ logError: logErrorSpy }));
vi.mock("../utils/umami.ts", () => ({
  default: { log: vi.fn(), logAsync: vi.fn(() => Promise.resolve()) }
}));

import User, { USER_SCHEMA_VERSION } from "../models/User.ts";
import { Publication } from "../models/Publication.ts";
import { textAlertCommand } from "../commands/textAlert.ts";
import { processMessage } from "../commands/Commands.ts";
import { handleFollowUpMessage } from "../entities/FollowUpManager.ts";
import type { ISession, IUser } from "../types.ts";

const sent: unknown[][] = [];
const recordSend = (...args: unknown[]) => {
  sent.push(args);
  return Promise.resolve(true);
};
const sendSpy = vi.fn(recordSend);
afterEach(() => {
  expectKeyboardsToFit(sent.splice(0), [
    "Telegram",
    "Matrix",
    "Tchap",
    "Signal"
  ]);
});
const makeSession = (
  user: IUser | null,
  app: ISession["messageApp"] = "Telegram"
): ISession => ({
  messageApp: app,
  chatId: "ta-" + Math.random().toString(36).slice(2),
  language_code: "fr",
  user,
  isReply: false,
  lastEngagementAt: new Date(),
  loadUser: () => Promise.resolve(user),
  createUser: () => Promise.resolve(),
  sendMessage: sendSpy,
  sendTypingAction: vi.fn(),
  log: vi.fn(),
  extractMessageAppsOptions: () => ({})
});

const makeUserDoc = () =>
  User.create({
    chatId: "tau-" + Math.random().toString(36).slice(2),
    messageApp: "Telegram",
    schemaVersion: USER_SCHEMA_VERSION,
    status: "active"
  });

const seedPublications = (n: number, word = "budget") =>
  Publication.insertMany(
    Array.from({ length: n }, (_, i) => ({
      id: `JORFTEXT${String(i).padStart(4, "0")}`,
      source_id: `JORFTEXT${String(i).padStart(4, "0")}`,
      date: "2026-06-20",
      // One publication a day, going back from today
      date_obj: new Date(Date.now() - i * 24 * 60 * 60 * 1000),
      title: `Decret ${word} numero ${String(i)}`,
      tags: {},
      normalizedTitle: `decret ${word} numero ${String(i)}`,
      normalizedTitleWords: ["decret", word, "numero", String(i)]
    }))
  );

// Run the command then answer the search prompt, returning the assembled
// result text sent back to the user.
const runQuery = async (session: ISession, query: string) => {
  await textAlertCommand(session);
  sendSpy.mockClear();
  await handleFollowUpMessage(session, query);
};

beforeEach(async () => {
  if (!mongoose.connection.db) throw new Error("no db");
  await mongoose.connection.db.dropDatabase();
  await Publication.createIndexes();
  vi.clearAllMocks();
  sendSpy.mockImplementation(recordSend);
});
afterEach(() => {
  delete process.env.TEXT_SEARCH_YEARS_BACK;
});

describe("textAlertCommand", () => {
  it("asks for the search text", async () => {
    await textAlertCommand(makeSession(null));
    expect(String(sendSpy.mock.calls.at(-1)?.[0])).toContain("rechercher");
  });

  it("logs on error", async () => {
    sendSpy.mockRejectedValueOnce(new Error("x"));
    await textAlertCommand(makeSession(null));
    expect(logErrorSpy).toHaveBeenCalled();
  });
});

const allText = () => sendSpy.mock.calls.map((c) => String(c[0])).join("\n");

describe("search-prompt answers", () => {
  it("re-asks on an empty answer", async () => {
    const session = makeSession(await makeUserDoc());
    await runQuery(session, "   ");
    expect(String(sendSpy.mock.calls[0][0])).toContain("n'a pas été reconnu");
  });

  it("defers a slash answer", async () => {
    const session = makeSession(await makeUserDoc());
    await textAlertCommand(session);
    expect(await handleFollowUpMessage(session, "/start")).toBe(false);
  });

  it("reports no results", async () => {
    const session = makeSession(await makeUserDoc());
    await runQuery(session, "introuvable");
    const text = sendSpy.mock.calls.map((c) => String(c[0])).join("\n");
    expect(text).toContain("Aucun texte");
  });

  it("lists a small result set (<=10)", async () => {
    await seedPublications(3);
    const session = makeSession(await makeUserDoc());
    await runQuery(session, "budget");
    const text = sendSpy.mock.calls.map((c) => String(c[0])).join("\n");
    expect(text).toContain("3 textes correspondent à *« budget »*");
    expect(text).toContain("soit moins d'un par mois.");
    expect(text.match(/Cliquer ici/g)).toHaveLength(3);
  });

  it("uses the singular for one result", async () => {
    await seedPublications(1);
    const session = makeSession(await makeUserDoc());
    await runQuery(session, "budget");
    expect(allText()).toContain("1 texte correspond à *« budget »*");
  });

  it("summarises a medium result set (>10)", async () => {
    await seedPublications(15);
    const session = makeSession(await makeUserDoc());
    await runQuery(session, "budget");
    const text = sendSpy.mock.calls.map((c) => String(c[0])).join("\n");
    expect(text).toContain("textes correspondent");
  });

  it("shows the exact count and pace of a large result set (>100)", async () => {
    await seedPublications(125);
    const session = makeSession(await makeUserDoc());
    await runQuery(session, "budget");
    const text = allText();
    expect(text).toContain("125 textes correspondent");
    expect(text).toContain("soit environ 5 par mois.");
    expect(text).toContain("Voici les 10 textes les plus récents");
    expect(text.match(/Cliquer ici/g)).toHaveLength(10);
    expect(text).not.toContain("très fréquente");
  });

  it("falls back to a minimum when the count times out", async () => {
    await seedPublications(105);
    const spy = vi.spyOn(Publication, "countDocuments").mockReturnValueOnce({
      maxTimeMS: () =>
        Promise.reject(
          new mongoose.mongo.MongoServerError({
            message: "operation exceeded time limit",
            code: 50
          })
        )
    } as never);
    const session = makeSession(await makeUserDoc());
    await runQuery(session, "budget");
    spy.mockRestore();
    const text = allText();
    expect(text).toContain("Plus de 100 textes correspondent");
    // Pace of the latest matches, one a day
    expect(text).toContain("au rythme récent d'environ 31 par mois.");
    expect(text).toContain("très fréquente");
    expect(text.match(/Cliquer ici/g)).toHaveLength(10);
    expect(logErrorSpy).not.toHaveBeenCalled();
  });

  it("falls back when listing and counting in one pass times out", async () => {
    await seedPublications(105);
    const spy = vi.spyOn(Publication, "aggregate").mockReturnValueOnce({
      option: () =>
        Promise.reject(
          new mongoose.mongo.MongoServerError({
            message: "operation exceeded time limit",
            code: 50
          })
        )
    } as never);
    const countSpy = vi.spyOn(Publication, "countDocuments");
    const session = makeSession(await makeUserDoc());
    await runQuery(session, "decret budget");
    expect(countSpy).not.toHaveBeenCalled();
    spy.mockRestore();
    countSpy.mockRestore();
    expect(allText()).toContain("Plus de 100 textes correspondent");
    expect(allText().match(/Cliquer ici/g)).toHaveLength(10);
    expect(logErrorSpy).not.toHaveBeenCalled();
  });

  it("logs a count that fails for another reason, and still answers", async () => {
    await seedPublications(105);
    const spy = vi.spyOn(Publication, "countDocuments").mockReturnValueOnce({
      maxTimeMS: () => Promise.reject(new Error("db down"))
    } as never);
    const session = makeSession(await makeUserDoc());
    await runQuery(session, "budget");
    spy.mockRestore();
    expect(allText()).toContain("Plus de 100 textes correspondent");
    expect(logErrorSpy).toHaveBeenCalledTimes(1);
  });

  it("advises narrowing an expression above 30 texts a month", async () => {
    process.env.TEXT_SEARCH_YEARS_BACK = "1";
    await Publication.collection.insertMany(
      Array.from({ length: 372 }, (_, i) => ({
        id: `F${String(i)}`,
        date: "2026-06-20",
        date_obj: new Date(),
        title: "Budget",
        tags: {},
        normalizedTitleWords: ["budget"]
      }))
    );
    const session = makeSession(await makeUserDoc());
    await runQuery(session, "budget");
    expect(allText()).toContain("environ 31 par mois");
    expect(allText()).toContain("très fréquente");
    await runQuery(session, "budget\nclimat");
    expect(allText()).toContain(
      "1. *budget* : 372 textes, environ 31 par mois (⚠️ très fréquent)"
    );
  });

  it("starts a new search from the confirmation button", async () => {
    await seedPublications(2);
    const session = makeSession(await makeUserDoc());
    await processMessage(session, "/textAlert");
    await processMessage(session, "climat");
    expect(allText()).toContain("Confirmez-vous");
    sendSpy.mockClear();
    await processMessage(session, "📰 Autre recherche");
    await processMessage(session, "budget");
    expect(allText()).toContain("2 textes correspondent");
  });

  it("keeps the confirmation within 3 buttons on WhatsApp", async () => {
    for (const app of ["WhatsApp", "Telegram"] as const) {
      const session = makeSession(await makeUserDoc(), app);
      await runQuery(session, "budget");
      const options = sendSpy.mock.lastCall?.[1] as {
        keyboard: { text: string }[][];
      };
      const buttons = options.keyboard.flat().map((key) => key.text);
      expect(buttons).toContain("📰 Autre recherche");
      expect(buttons).toHaveLength(app === "WhatsApp" ? 3 : 4);
      expect(findKeyboardIssue(app, buttons)).toBeNull();
    }
  });

  it("uses plain links for WhatsApp", async () => {
    await seedPublications(2);
    const session = makeSession(await makeUserDoc(), "WhatsApp");
    await runQuery(session, "budget");
    const text = sendSpy.mock.calls.map((c) => String(c[0])).join("\n");
    expect(text).toContain("https://");
  });

  it("notes an already-followed expression", async () => {
    await seedPublications(2);
    const user = await makeUserDoc();
    await user.addFollowedAlertString("budget");
    const session = makeSession(await User.findById(user._id));
    await runQuery(session, "budget");
    const text = sendSpy.mock.calls.map((c) => String(c[0])).join("\n");
    expect(text).toContain("suivez déjà");
  });

  it("notes a close already-followed expression", async () => {
    await seedPublications(2);
    const user = await makeUserDoc();
    await user.addFollowedAlertString("budgets"); // close to "budget"
    const session = makeSession(await User.findById(user._id));
    await runQuery(session, "budget");
    const text = sendSpy.mock.calls.map((c) => String(c[0])).join("\n");
    expect(text).toContain("expression proche");
  });

  it("reports a search error", async () => {
    const spy = vi.spyOn(Publication, "find").mockImplementationOnce(() => {
      throw new Error("db down");
    });
    const session = makeSession(await makeUserDoc());
    await runQuery(session, "budget");
    const text = sendSpy.mock.calls.map((c) => String(c[0])).join("\n");
    expect(text).toContain("erreur est survenue");
    spy.mockRestore();
  });

  it.each(["le la les de", "!!!"])(
    "refuses %s, which has no usable word, and asks again",
    async (query) => {
      const session = makeSession(await makeUserDoc());
      await runQuery(session, query);
      expect(allText()).toContain("aucun mot utilisable");
      expect(allText()).not.toContain("Confirmez-vous");
      await seedPublications(2);
      sendSpy.mockClear();
      await handleFollowUpMessage(session, "budget");
      expect(allText()).toContain("2 textes correspondent");
    }
  );

  it("logs when the confirmation prompt cannot be sent", async () => {
    await seedPublications(2);
    const session = makeSession(await makeUserDoc());
    sendSpy.mockResolvedValue(false);
    await runQuery(session, "budget");
    expect(logErrorSpy).toHaveBeenCalledWith(
      "Telegram",
      expect.stringContaining("textAlert")
    );
  });

  it("lists near matches apart when nothing matches exactly", async () => {
    await seedPublications(2, "budget social");
    await Publication.updateMany(
      {},
      { $set: { normalizedTitleWords: ["decret", "budget", "social"] } }
    );
    const session = makeSession(await makeUserDoc());
    await runQuery(session, "budget sociale");
    expect(allText()).toContain("Aucun texte ne correspond");
    expect(allText()).toContain("Textes proches");
    expect(allText().match(/Cliquer ici/g)).toHaveLength(2);

    sendSpy.mockClear();
    await runQuery(session, "budget agriculture");
    expect(allText()).toContain("Aucun texte ne correspond");
    expect(allText()).not.toContain("Textes proches");
  });

  it("still answers when the near-match search fails", async () => {
    const spy = vi.spyOn(Publication, "find").mockImplementationOnce(() => {
      throw new Error("db down");
    });
    const session = makeSession(await makeUserDoc());
    await runQuery(session, "budget social");
    spy.mockRestore();
    expect(allText()).toContain("Aucun texte ne correspond");
    expect(allText()).toContain("Confirmez-vous");
    expect(logErrorSpy).toHaveBeenCalled();
  });

  it("computes the preview and handles a title with no descriptive part", async () => {
    // Raw insert without normalizedTitle. A bare type-only title yields no cleaned title.
    await Publication.collection.insertOne({
      id: "RAW1",
      source_id: "RAW1",
      date: "2026-06-20",
      date_obj: new Date(),
      title: "Arrêté",
      tags: {},
      normalizedTitleWords: ["arrete", "budget"]
    });
    const session = makeSession(await makeUserDoc());
    await runQuery(session, "budget");
    const text = sendSpy.mock.calls.map((c) => String(c[0])).join("\n");
    expect(text).toContain("1 texte correspond");
  });
});

describe("confirmation answers", () => {
  const reachConfirmation = async (session: ISession) => {
    await seedPublications(2);
    await runQuery(session, "budget");
    sendSpy.mockClear();
  };

  it("saves the alert on Oui", async () => {
    const user = await makeUserDoc();
    const session = makeSession(await User.findById(user._id));
    await reachConfirmation(session);
    await handleFollowUpMessage(session, "✅ Oui");
    expect(String(sendSpy.mock.calls.at(-1)?.[0])).toContain(
      "Alerte enregistrée"
    );
    const refreshed = await User.findById(user._id);
    expect(refreshed?.followedMeta.length).toBe(1);
  });

  it("reports an already-followed alert on Oui", async () => {
    const user = await makeUserDoc();
    const session = makeSession(await User.findById(user._id));
    await reachConfirmation(session);
    // Follow the alert after the search (so the answer handler didn't catch it):
    // the confirmation's add then reports it as already-followed.
    await session.user?.addFollowedAlertString("budget");
    await handleFollowUpMessage(session, "Oui");
    expect(String(sendSpy.mock.calls.at(-1)?.[0])).toContain("suivez déjà");
  });

  it("creates an account and saves the alert on Oui", async () => {
    const session = makeSession(null);
    await reachConfirmation(session);
    await handleFollowUpMessage(session, "Oui");
    expect(String(sendSpy.mock.calls.at(-1)?.[0])).toContain(
      "Alerte enregistrée"
    );
  });

  it.each(["Louis", "canon", "nonante", "non-titulaire"])(
    "does not take %s for an answer",
    async (answer) => {
      const user = await makeUserDoc();
      const session = makeSession(await User.findById(user._id));
      await reachConfirmation(session);
      await handleFollowUpMessage(session, answer);
      expect(String(sendSpy.mock.calls[0][0])).toContain(
        "n'a pas été reconnue"
      );
      expect((await User.findById(user._id))?.followedMeta).toHaveLength(0);
    }
  );

  it("accepts a polite Oui", async () => {
    const user = await makeUserDoc();
    const session = makeSession(await User.findById(user._id));
    await reachConfirmation(session);
    await handleFollowUpMessage(session, "oui, merci");
    expect((await User.findById(user._id))?.followedMeta).toHaveLength(1);
  });

  it("cancels on Non", async () => {
    const session = makeSession(await makeUserDoc());
    await reachConfirmation(session);
    await handleFollowUpMessage(session, "❌ Non");
    expect(String(sendSpy.mock.calls.at(-1)?.[0])).toContain("aucune alerte");
  });

  it("re-asks on an empty confirmation", async () => {
    const session = makeSession(await makeUserDoc());
    await reachConfirmation(session);
    await handleFollowUpMessage(session, "   ");
    expect(String(sendSpy.mock.calls[0][0])).toContain("n'a pas été reconnue");
  });

  it("defers a slash confirmation", async () => {
    const session = makeSession(await makeUserDoc());
    await reachConfirmation(session);
    expect(await handleFollowUpMessage(session, "/start")).toBe(false);
  });

  it("re-asks on an unrecognised confirmation", async () => {
    const session = makeSession(await makeUserDoc());
    await reachConfirmation(session);
    await handleFollowUpMessage(session, "peut-etre");
    expect(String(sendSpy.mock.calls[0][0])).toContain("n'a pas été reconnue");
  });
});

describe("TEXT_SEARCH_YEARS_BACK env", () => {
  it("honours a valid override", async () => {
    process.env.TEXT_SEARCH_YEARS_BACK = "5";
    const session = makeSession(await makeUserDoc());
    await runQuery(session, "introuvable"); // no results -> "depuis N ans" shown
    const text = sendSpy.mock.calls.map((c) => String(c[0])).join("\n");
    expect(text).toContain("5 ans");
  });

  it("falls back on an invalid override", async () => {
    process.env.TEXT_SEARCH_YEARS_BACK = "not-a-number";
    const session = makeSession(await makeUserDoc());
    await runQuery(session, "introuvable");
    const text = sendSpy.mock.calls.map((c) => String(c[0])).join("\n");
    expect(text).toContain("2 ans");
  });
});

describe("batch text alerts (one per line)", () => {
  const allSent = () => sendSpy.mock.calls.map((c) => String(c[0])).join("\n");

  it("lists each new expression with its match count", async () => {
    await seedPublications(3, "budget");
    const session = makeSession(await makeUserDoc());
    await runQuery(session, "budget\nintrouvable");
    const text = allSent();
    expect(text).toContain("1. *budget* : 3 textes");
    expect(text).toContain("2. *introuvable* : ⚠️ aucun texte");
    expect(text).toContain("Répondez *Oui*");
  });

  it("leaves out expressions without a searchable word", async () => {
    const session = makeSession(await makeUserDoc());
    await runQuery(session, "budget\nde la");
    expect(allSent()).toContain("Sans mot utilisable (ignorées) :\n- *de la*");
    expect(allSent()).not.toContain("2. ");
  });

  it("adds every expression on Oui", async () => {
    const user = await makeUserDoc();
    const session = makeSession(await User.findById(user._id));
    await runQuery(session, "budget\nclimat\nsanté");
    sendSpy.mockClear();
    await handleFollowUpMessage(session, "Oui");
    const saved = await User.findById(user._id);
    expect(saved?.followedMeta.map((m) => m.alertString)).toEqual([
      "budget",
      "climat",
      "santé"
    ]);
    expect(allSent()).toContain("3 alertes enregistrées");
  });

  it("adds only the selected numbers", async () => {
    const user = await makeUserDoc();
    const session = makeSession(await User.findById(user._id));
    await runQuery(session, "budget\nclimat\nsanté");
    await handleFollowUpMessage(session, "3 1");
    const saved = await User.findById(user._id);
    expect(saved?.followedMeta.map((m) => m.alertString)).toEqual([
      "budget",
      "santé"
    ]);
  });

  it("adds nothing on Non", async () => {
    const user = await makeUserDoc();
    const session = makeSession(await User.findById(user._id));
    await runQuery(session, "budget\nclimat");
    await handleFollowUpMessage(session, "Non");
    const saved = await User.findById(user._id);
    expect(saved?.followedMeta).toHaveLength(0);
  });

  it("re-asks on an unrecognised answer", async () => {
    const session = makeSession(await makeUserDoc());
    await runQuery(session, "budget\nclimat");
    sendSpy.mockClear();
    await handleFollowUpMessage(session, "peut-etre");
    expect(String(sendSpy.mock.calls[0][0])).toContain("n'a pas été reconnue");
  });

  it("skips already-followed expressions and numbers only the new ones", async () => {
    const user = await makeUserDoc();
    await user.addFollowedAlertString("budget");
    const session = makeSession(await User.findById(user._id));
    await runQuery(session, "Budget\nclimat");
    const text = allSent();
    expect(text).toContain("Déjà suivies (ignorées) :\n- *budget* ✅");
    expect(text).toContain("1. *climat*");
  });

  it("stops without a question when every expression is already followed", async () => {
    const user = await makeUserDoc();
    await user.addFollowedAlertString("budget");
    await user.addFollowedAlertString("climat");
    const session = makeSession(await User.findById(user._id));
    await runQuery(session, "budget\nclimat");
    expect(allSent()).not.toContain("Répondez *Oui*");
  });

  it("reports expressions past the per-message cap", async () => {
    const session = makeSession(await makeUserDoc());
    const lines = Array.from({ length: 22 }, (_, i) => `mot${String(i)}`);
    await runQuery(session, lines.join("\n"));
    const text = allSent();
    expect(text).toContain("20. *mot19*");
    expect(text).toContain("- *mot21*");
    expect(text).toContain("Renvoyez-les");
  });

  it("creates the user on confirmation when there is none", async () => {
    const session = makeSession(null);
    session.createUser = () => Promise.resolve();
    await runQuery(session, "budget\nclimat");
    await handleFollowUpMessage(session, "Oui");
    expect(session.user?.followedMeta).toHaveLength(2);
  });
});
