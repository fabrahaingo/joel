import { describe, it, expect, beforeEach, vi } from "vitest";
import mongoose from "mongoose";

const { getSpy, logErrorForAppsSpy } = vi.hoisted(() => ({
  getSpy: vi.fn(),
  logErrorForAppsSpy: vi.fn(() => Promise.resolve())
}));

// Keep the real `isAxiosError` so shouldRetry keeps working.
vi.mock("axios", async (importActual) => {
  const actual = await importActual<typeof import("axios")>();
  return {
    ...actual,
    default: {
      ...(actual.default as object),
      create: () => ({ get: getSpy, post: vi.fn() })
    },
    isAxiosError: actual.isAxiosError
  };
});
vi.mock("../utils/umami.ts", () => ({
  default: { log: vi.fn(), logAsync: vi.fn(() => Promise.resolve()) }
}));
vi.mock("../utils/debugLogger.ts", () => ({
  logError: vi.fn(() => Promise.resolve()),
  logWarning: vi.fn(() => Promise.resolve()),
  logErrorForApps: logErrorForAppsSpy,
  logWarningForApps: vi.fn(() => Promise.resolve())
}));

import {
  callJORFSearchPeople,
  keepTypingWhileRetrying,
  resetJORFSearchPeopleCache,
  searchOrganisationWikidataId
} from "../utils/JORFSearch.utils.ts";
import {
  jorfSearchHealth,
  resetJORFSearchHealth
} from "../utils/jorfSearchHealth.ts";
import {
  INTERACTIVE_REQUEST_TIMEOUT_MS,
  INTERACTIVE_RETRY_MAX,
  REQUEST_TIMEOUT_MS,
  RETRY_MAX
} from "../utils/httpRetry.utils.ts";
import { followCommand, searchPersonHistory } from "../commands/search.ts";
import { handleFollowUpMessage } from "../entities/FollowUpManager.ts";
import { KEYBOARD_KEYS } from "../entities/Keyboard.ts";
import User, { USER_SCHEMA_VERSION } from "../models/User.ts";
import People from "../models/People.ts";
import type { ISession, IUser } from "../types.ts";

const networkError = () =>
  Object.assign(new Error("connect ECONNREFUSED 95.216.0.254:443"), {
    isAxiosError: true,
    code: "ECONNREFUSED",
    toJSON: () => ({})
  });

const httpError = (status: number) =>
  Object.assign(
    new Error(`Request failed with status code ${String(status)}`),
    { isAxiosError: true, response: { status }, toJSON: () => ({}) }
  );

const rawRecord = (prenom = "Jean", nom = "Dupont") => ({
  nom,
  prenom,
  source_id: "JORFTEXT000000000001",
  source_date: "2026-06-20",
  source_name: "JORF",
  type_ordre: "nomination",
  organisations: []
});

const peopleResponse = (prenom = "Jean", nom = "Dupont") => ({
  data: [rawRecord(prenom, nom)],
  request: {}
});

async function withFakeTimers<T>(run: () => Promise<T>): Promise<T> {
  vi.useFakeTimers();
  try {
    const pending = run();
    await vi.runAllTimersAsync();
    return await pending;
  } finally {
    vi.useRealTimers();
  }
}

const cached = { cache: true } as const;

beforeEach(() => {
  vi.clearAllMocks();
  getSpy.mockReset();
  resetJORFSearchHealth();
  resetJORFSearchPeopleCache();
});

describe("people lookup cache", () => {
  it("serves a repeated cached lookup from memory", async () => {
    getSpy.mockResolvedValue(peopleResponse());

    const first = await callJORFSearchPeople("Jean Dupont", "Telegram", cached);
    const second = await callJORFSearchPeople("jean  dupont", "Telegram", {
      cache: true
    });

    expect(getSpy).toHaveBeenCalledTimes(1);
    expect(second).toEqual(first);
    expect(second).not.toBe(first);
  });

  it("always fetches when the caller does not opt in", async () => {
    getSpy.mockResolvedValue(peopleResponse());

    await callJORFSearchPeople("Jean Dupont", "Telegram", cached);
    await callJORFSearchPeople("Jean Dupont", "Telegram");
    await callJORFSearchPeople("Jean Dupont", "Telegram");

    expect(getSpy).toHaveBeenCalledTimes(3);
  });

  it("shares one request between concurrent lookups of a name", async () => {
    let answer: (value: unknown) => void = () => undefined;
    getSpy.mockReturnValue(
      new Promise((resolve) => {
        answer = resolve;
      })
    );

    const lookups = Promise.all([
      callJORFSearchPeople("Jean Dupont", "Telegram", cached),
      callJORFSearchPeople("Jean Dupont", "Telegram", cached)
    ]);
    answer(peopleResponse());
    const [a, b] = await lookups;

    expect(getSpy).toHaveBeenCalledTimes(1);
    expect(a).toHaveLength(1);
    expect(b).toEqual(a);
  });

  it("does not store a failed lookup", async () => {
    getSpy.mockRejectedValueOnce(httpError(404));
    getSpy.mockResolvedValue(peopleResponse());

    expect(
      await callJORFSearchPeople("Jean Dupont", "Telegram", cached)
    ).toBeNull();
    expect(
      await callJORFSearchPeople("Jean Dupont", "Telegram", cached)
    ).toHaveLength(1);
    expect(getSpy).toHaveBeenCalledTimes(2);
  });

  it("fetches and stores invisible whitespace as a plain space", async () => {
    getSpy.mockResolvedValue({ data: [], request: {} });

    await callJORFSearchPeople("Jean \uFEFFDupont", "Telegram", cached);
    await callJORFSearchPeople("Jean\u2028Dupont", "Telegram", cached);

    expect(getSpy).toHaveBeenCalledTimes(1);
    const url = (getSpy.mock.calls[0] as unknown[])[0] as string;
    expect(new URL(url).pathname.toLowerCase()).toBe("/name/jean%20dupont");
  });

  it("stores an empty answer", async () => {
    getSpy.mockResolvedValue({ data: [], request: {} });

    await callJORFSearchPeople("Jean Inconnu", "Telegram", cached);
    await callJORFSearchPeople("Jean Inconnu", "Telegram", cached);

    expect(getSpy).toHaveBeenCalledTimes(1);
  });

  it("expires entries after five minutes", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      getSpy.mockResolvedValue(peopleResponse());
      await callJORFSearchPeople("Jean Dupont", "Telegram", cached);
      vi.setSystemTime(Date.now() + 4 * 60 * 1000);
      await callJORFSearchPeople("Jean Dupont", "Telegram", cached);
      expect(getSpy).toHaveBeenCalledTimes(1);

      vi.setSystemTime(Date.now() + 5 * 60 * 1000);
      await callJORFSearchPeople("Jean Dupont", "Telegram", cached);
      expect(getSpy).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("evicts the least recently used entry past 500 names", async () => {
    getSpy.mockResolvedValue(peopleResponse());

    await callJORFSearchPeople("Nom Zero", "Telegram", cached);
    await callJORFSearchPeople("Nom Un", "Telegram", cached);
    for (let i = 0; i < 499; i++)
      await callJORFSearchPeople(`Nom N${String(i)}`, "Telegram", cached);
    // "Nom Zero" was read last, so "Nom Un" is the oldest entry left.
    getSpy.mockClear();
    await callJORFSearchPeople("Nom Zero", "Telegram", cached);
    expect(getSpy).toHaveBeenCalledTimes(1);

    getSpy.mockClear();
    await callJORFSearchPeople("Nom N498", "Telegram", cached);
    await callJORFSearchPeople("Nom Un", "Telegram", cached);
    expect(getSpy).toHaveBeenCalledTimes(1);
  });

  it("stores a redirected answer under the canonical spelling too", async () => {
    getSpy.mockImplementation((url: string) =>
      Promise.resolve(
        url.includes("Dupont%20Jean")
          ? {
              data: "<html>",
              request: {
                res: {
                  responseUrl:
                    "https://jorfsearch.steinertriples.ch/name/Jean%20Dupont"
                }
              }
            }
          : peopleResponse()
      )
    );

    await callJORFSearchPeople("Dupont Jean", "Telegram", cached);
    expect(getSpy).toHaveBeenCalledTimes(2);
    await callJORFSearchPeople("Jean Dupont", "Telegram", cached);
    expect(getSpy).toHaveBeenCalledTimes(2);
  });
});

describe("interactive retry budget", () => {
  it("gives an interactive lookup two attempts", async () => {
    getSpy.mockRejectedValue(networkError());
    const session = { sendTypingAction: vi.fn() };

    const result = await withFakeTimers(() =>
      callJORFSearchPeople(
        "Jean Dupont",
        "Telegram",
        keepTypingWhileRetrying(session)
      )
    );

    expect(result).toBeNull();
    expect(getSpy).toHaveBeenCalledTimes(INTERACTIVE_RETRY_MAX + 1);
    expect(getSpy).toHaveBeenCalledWith(expect.any(String), {
      timeout: INTERACTIVE_REQUEST_TIMEOUT_MS
    });
    expect(session.sendTypingAction).toHaveBeenCalledTimes(
      INTERACTIVE_RETRY_MAX
    );
  });

  it("keeps the full budget for calls without a user waiting", async () => {
    getSpy.mockRejectedValue(networkError());

    await withFakeTimers(() => callJORFSearchPeople("Jean Dupont", "Telegram"));

    expect(getSpy).toHaveBeenCalledTimes(RETRY_MAX + 1);
    expect(getSpy).toHaveBeenCalledWith(expect.any(String), {
      timeout: REQUEST_TIMEOUT_MS
    });
  });

  it("reports an exhausted interactive lookup as an outage", async () => {
    getSpy.mockRejectedValue(networkError());

    await withFakeTimers(() =>
      callJORFSearchPeople("Jean Dupont", "Telegram", { interactive: true })
    );

    expect(jorfSearchHealth.isHealthy()).toBe(false);
    expect(logErrorForAppsSpy).toHaveBeenCalledTimes(1);
    expect(
      String((logErrorForAppsSpy.mock.calls[0] as unknown[])[1])
    ).toContain(
      `people request failed after ${String(INTERACTIVE_RETRY_MAX + 1)} attempts`
    );
  });
});

describe("search then follow", () => {
  const sendSpy = vi.fn<(msg: string) => Promise<boolean>>(() =>
    Promise.resolve(true)
  );
  const makeSession = (user: IUser | null): ISession => ({
    messageApp: "Telegram",
    chatId: "jsi-" + Math.random().toString(36).slice(2),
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

  beforeEach(async () => {
    if (!mongoose.connection.db) throw new Error("no db");
    await mongoose.connection.db.dropDatabase();
    getSpy.mockResolvedValue(peopleResponse());
  });

  it("makes one JORFSearch call for search, Suivre and Historique complet", async () => {
    const user = await User.create({
      chatId: "jsi-user",
      messageApp: "Telegram",
      schemaVersion: USER_SCHEMA_VERSION,
      status: "active",
      followedNames: ["Autre Personne"]
    });
    const session = makeSession(user);

    await searchPersonHistory(session, "Historique jean dupont", "latest");
    await handleFollowUpMessage(
      session,
      KEYBOARD_KEYS.FOLLOW_UP_HISTORY.key.text
    );
    await followCommand(session, "Suivre Jean Dupont");

    expect(getSpy).toHaveBeenCalledTimes(1);
    const people = await People.findOne({ nom: "Dupont", prenom: "Jean" });
    expect(people).not.toBeNull();
    const stored = await User.findById(user._id);
    expect(stored?.followedPeople.map((f) => f.peopleId.toString())).toEqual([
      people?._id.toString()
    ]);
  });

  it("matches the stored person case-insensitively", async () => {
    const people = await People.create({ nom: "DUPONT", prenom: "JEAN" });
    const user = await User.create({
      chatId: "jsi-case",
      messageApp: "Telegram",
      schemaVersion: USER_SCHEMA_VERSION,
      status: "active",
      followedPeople: [{ peopleId: people._id, lastUpdate: new Date() }]
    });
    const session = makeSession(user);

    await searchPersonHistory(session, "Historique Jean Dupont", "latest");

    const text = String(sendSpy.mock.calls.at(-1)?.[0]);
    expect(text).toContain("Vous suivez *Jean Dupont*");
    expect(text).toContain("(1 abonné)");
  });
});

describe("organisation search", () => {
  it("finds an organisation by its Wikidata id", async () => {
    getSpy.mockResolvedValueOnce({
      data: {
        success: 1,
        search: [
          { id: "Q643290", match: { type: "entityId", text: "Q643290" } }
        ]
      },
      request: {}
    });
    getSpy.mockResolvedValueOnce({
      data: [{ name: "RATP", id: "Q643290" }],
      request: {}
    });

    expect(await searchOrganisationWikidataId("Q643290", "Telegram")).toEqual([
      { nom: "RATP", wikidataId: "Q643290" }
    ]);
  });

  it("sends the query as one encoded parameter and strips markup from names", async () => {
    getSpy.mockResolvedValueOnce({
      data: {
        success: 1,
        search: [{ id: "Q42", match: { language: "fr", text: "x" } }]
      },
      request: {}
    });
    getSpy.mockResolvedValueOnce({
      data: [{ name: "Agence [clic](https://exemple.fr) *X*", id: "Q42" }],
      request: {}
    });

    const result = await searchOrganisationWikidataId(
      "Sport & Co#limit=1",
      "Telegram"
    );

    const wikidataUrl = new URL(
      (getSpy.mock.calls[0] as unknown[])[0] as string
    );
    expect(wikidataUrl.searchParams.get("search")).toBe("Sport & Co#limit=1");
    expect(wikidataUrl.searchParams.get("limit")).toBe("50");
    const jorfUrl = new URL((getSpy.mock.calls[1] as unknown[])[0] as string);
    expect(jorfUrl.searchParams.getAll("ids[]")).toEqual(["Q42"]);
    expect(result).toEqual([
      { nom: "Agence clic(https://exemple.fr) X", wikidataId: "Q42" }
    ]);
  });
});
