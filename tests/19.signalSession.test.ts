import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const { logErrorSpy } = vi.hoisted(() => ({ logErrorSpy: vi.fn() }));

vi.mock("../utils/umami.ts", () => ({
  default: { log: vi.fn(), logAsync: vi.fn() }
}));
vi.mock("../utils/debugLogger.ts", () => ({
  logError: logErrorSpy
}));
const { findOrCreateSpy } = vi.hoisted(() => ({
  findOrCreateSpy: vi.fn(() => Promise.resolve({ _id: "u1" }))
}));
vi.mock("../models/User.ts", () => ({
  default: {
    find: vi.fn(() =>
      Object.assign(Promise.resolve([]), { lean: () => Promise.resolve([]) })
    ),
    findOne: vi.fn(() => ({ lean: () => Promise.resolve(null) })),
    updateOne: vi.fn(() => Promise.resolve({})),
    findOrCreate: findOrCreateSpy
  }
}));

import {
  SignalSession,
  extractSignalAppSession,
  sendSignalAppMessage
} from "../entities/SignalSession.ts";
import type { ISession } from "../types.ts";
import {
  SignalApiError,
  type SignalRestClient
} from "../utils/signalRestClient.ts";

const makeSignalCli = () => {
  const sendMessage = vi.fn(() => Promise.resolve());
  const createPoll = vi.fn(() => Promise.resolve("1"));
  const sendTyping = vi.fn(() => Promise.resolve());
  return {
    cli: { sendMessage, createPoll, sendTyping } as unknown as SignalRestClient,
    sendMessage,
    createPoll,
    sendTyping
  };
};

const makeSession = (over: Partial<ISession> = {}): ISession =>
  ({
    messageApp: "Signal",
    chatId: "33600000000",
    language_code: "fr",
    user: null,
    isReply: false,
    lastEngagementAt: new Date(),
    loadUser: () => Promise.resolve(null),
    createUser: () => Promise.resolve(),
    sendMessage: () => Promise.resolve(true),
    sendTypingAction: () => undefined,
    log: () => undefined,
    extractMessageAppsOptions: () => ({}),
    ...over
  }) as unknown as ISession;

beforeEach(() => {
  vi.stubGlobal("setTimeout", (fn: () => void) => {
    fn();
    return 0 as unknown as ReturnType<typeof setTimeout>;
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("extractSignalAppSession", () => {
  it("returns the session when it is a SignalSession", async () => {
    const { cli } = makeSignalCli();
    const session = new SignalSession(
      cli,
      "BOT",
      "33600000000",
      "fr",
      new Date()
    );
    expect(await extractSignalAppSession(session)).toBe(session);
  });

  it("returns undefined and logs when messageApp is not Signal", async () => {
    const session = makeSession({ messageApp: "Telegram" });
    expect(await extractSignalAppSession(session)).toBeUndefined();
    expect(logErrorSpy).toHaveBeenCalled();
  });

  it("sends the user-facing unavailable message when userFacingError is set", async () => {
    const sendMessage = vi.fn(() => Promise.resolve(true));
    const session = makeSession({ messageApp: "Telegram", sendMessage });
    await extractSignalAppSession(session, true);
    expect(sendMessage).toHaveBeenCalledTimes(1);
    expect(String(sendMessage.mock.calls[0][0])).toContain("Telegram");
  });

  it("returns undefined when messageApp is Signal but not a SignalSession instance", async () => {
    const session = makeSession({ messageApp: "Signal" });
    expect(await extractSignalAppSession(session)).toBeUndefined();
    expect(logErrorSpy).toHaveBeenCalled();
  });
});

describe("sendSignalAppMessage — phone normalisation", () => {
  it("prefixes a bare phone number with +", async () => {
    const { cli, sendMessage } = makeSignalCli();
    const res = await sendSignalAppMessage(cli, "33600000000", "hi", {
      useAsyncUmamiLog: false,
      hasAccount: true
    });
    expect(res).toBe(true);
    expect(sendMessage.mock.calls[0][0]).toBe("+33600000000");
  });

  it("leaves an already-prefixed number untouched", async () => {
    const { cli, sendMessage } = makeSignalCli();
    await sendSignalAppMessage(cli, "+33600000000", "hi", {
      useAsyncUmamiLog: false,
      hasAccount: true
    });
    expect(sendMessage.mock.calls[0][0]).toBe("+33600000000");
  });
});

describe("sendSignalAppMessage links", () => {
  it("sends a readable, intact address", async () => {
    const { cli, sendMessage } = makeSignalCli();
    await sendSignalAppMessage(
      cli,
      "+336",
      "🔗 *Voir* [JORF](https://a.fr/b_c)",
      {
        forceNoKeyboard: true
      }
    );
    expect(sendMessage).toHaveBeenCalledWith(
      "+336",
      "🔗 **Voir** JORF\nhttps://a.fr/b_c"
    );
  });
});

describe("recipients addressed by account id", () => {
  const uuid = "11111111-1111-4111-8111-111111111111";

  it("sends to the account id as is", async () => {
    const { cli, sendMessage, createPoll } = makeSignalCli();
    const session = new SignalSession(cli, "BOT", uuid, "fr", new Date());
    await session.sendMessage("bonjour");
    expect(sendMessage).toHaveBeenCalledWith(uuid, "bonjour");
    expect(createPoll.mock.calls[0][0]).toBe(uuid);
  });
});

describe("SignalSession typing for a bare number", () => {
  it("restores the + of the recipient", () => {
    const { cli, sendTyping } = makeSignalCli();
    new SignalSession(cli, "BOT", "336", "fr", new Date()).sendTypingAction();
    expect(sendTyping).toHaveBeenCalledWith("+336");
  });
});

describe("sendSignalAppMessage failures", () => {
  const send = async (error: Error) => {
    const { cli, sendMessage, createPoll } = makeSignalCli();
    sendMessage.mockRejectedValue(error);
    const session = new SignalSession(cli, "BOT", "+336", "fr", new Date());
    expect(await session.sendMessage("bonjour")).toBe(false);
    expect(createPoll).not.toHaveBeenCalled();
    return sendMessage.mock.calls.length;
  };

  it("does not retry a rate limit or a timeout", async () => {
    expect(await send(new SignalApiError("rate limited", 429))).toBe(1);
    expect(await send(new DOMException("timed out", "TimeoutError"))).toBe(1);
  });

  it("retries other failures", async () => {
    expect(await send(new SignalApiError("network failure", 400))).toBe(4);
  });
});

describe("SignalSession.sendMessage wrapper", () => {
  it("delegates to sendSignalAppMessage and reports hasAccount=false when no user", async () => {
    const { cli, sendMessage } = makeSignalCli();
    const session = new SignalSession(
      cli,
      "BOT",
      "33611111111",
      "fr",
      new Date()
    );
    const res = await session.sendMessage("hello");
    expect(res).toBe(true);
    expect(sendMessage.mock.calls[0][0]).toBe("+33611111111");
  });

  it("renders an explicit keyboard as a native poll (flattened labels)", async () => {
    const { cli, createPoll } = makeSignalCli();
    const session = new SignalSession(
      cli,
      "BOT",
      "+33600000000",
      "fr",
      new Date()
    );
    await session.sendMessage("Choisir :", {
      keyboard: [[{ text: "📋 A" }], [{ text: "💼 B" }, { text: "❓ C" }]]
    });
    expect(createPoll).toHaveBeenCalledTimes(1);
    expect(createPoll.mock.calls[0][0]).toBe("+33600000000");
    expect(createPoll.mock.calls[0][2]).toEqual(["📋 A", "💼 B", "❓ C"]);
  });

  it("pairs a lone button with the help, as a poll needs two options", async () => {
    const { cli, createPoll } = makeSignalCli();
    const session = new SignalSession(
      cli,
      "BOT",
      "+33600000000",
      "fr",
      new Date()
    );
    await session.sendMessage("Choisir :", {
      keyboard: [[{ text: "🔎 Suivre" }]]
    });
    expect(createPoll).toHaveBeenCalledTimes(1);
    expect(createPoll.mock.calls[0][2]).toEqual([
      "🔎 Suivre",
      "❓ Aide & Stats"
    ]);
  });

  it("shows the main menu and logs when a keyboard exceeds the poll limits", async () => {
    const { cli, createPoll, sendMessage } = makeSignalCli();
    const session = new SignalSession(
      cli,
      "BOT",
      "+33600000000",
      "fr",
      new Date()
    );
    await session.sendMessage("Choisir :", {
      keyboard: [Array.from({ length: 11 }, (_, i) => ({ text: String(i) }))]
    });
    expect(sendMessage).toHaveBeenCalledTimes(1);
    expect(logErrorSpy).toHaveBeenCalledTimes(1);
    expect(createPoll.mock.calls[0][2]).toContain("📋 Mes suivis");
  });

  it("splits a long text by bytes, not characters", async () => {
    const { cli, sendMessage } = makeSignalCli();
    const session = new SignalSession(
      cli,
      "BOT",
      "+33600000000",
      "fr",
      new Date()
    );
    await session.sendMessage("é".repeat(1500), { forceNoKeyboard: true });
    const texts = sendMessage.mock.calls.map((c) => String(c[1]));
    expect(texts).toHaveLength(2);
    expect(texts.join("")).toBe("é".repeat(1500));
    for (const t of texts)
      expect(Buffer.byteLength(t)).toBeLessThanOrEqual(2000);
  });

  it("sends no poll for an empty keyboard", async () => {
    const { cli, createPoll } = makeSignalCli();
    const session = new SignalSession(
      cli,
      "BOT",
      "+33600000000",
      "fr",
      new Date()
    );
    await session.sendMessage("rien", { keyboard: [] });
    expect(createPoll).not.toHaveBeenCalled();
  });

  it("shows the main menu poll when separateMenuMessage is set", async () => {
    const { cli, createPoll } = makeSignalCli();
    const session = new SignalSession(
      cli,
      "BOT",
      "+33600000000",
      "fr",
      new Date()
    );
    await session.sendMessage("Aide", { separateMenuMessage: true });
    expect(createPoll).toHaveBeenCalledTimes(1);
    expect((createPoll.mock.calls[0][2] as string[]).length).toBeGreaterThan(0);
  });

  it("shows the main menu poll by default (parity with other apps)", async () => {
    const { cli, createPoll } = makeSignalCli();
    const session = new SignalSession(
      cli,
      "BOT",
      "+33600000000",
      "fr",
      new Date()
    );
    await session.sendMessage("bonjour");
    expect(createPoll).toHaveBeenCalledTimes(1);
    expect((createPoll.mock.calls[0][2] as string[]).length).toBeGreaterThan(0);
  });

  it("sends no poll when forceNoKeyboard is set", async () => {
    const { cli, createPoll } = makeSignalCli();
    const session = new SignalSession(
      cli,
      "BOT",
      "+33600000000",
      "fr",
      new Date()
    );
    await session.sendMessage("étape intermédiaire", { forceNoKeyboard: true });
    expect(createPoll).not.toHaveBeenCalled();
  });

  it("extractMessageAppsOptions returns the signalCli", () => {
    const { cli } = makeSignalCli();
    const session = new SignalSession(cli, "BOT", "1", "fr", new Date());
    expect(session.extractMessageAppsOptions()).toEqual({ signalCli: cli });
  });

  it("loadUser delegates to the shared loader (null when none found)", async () => {
    const { cli } = makeSignalCli();
    const session = new SignalSession(cli, "BOT", "1", "fr", new Date());
    expect(await session.loadUser()).toBeNull();
    expect(session.user).toBeNull();
  });

  it("createUser sets the user from findOrCreate", async () => {
    const { cli } = makeSignalCli();
    const session = new SignalSession(cli, "BOT", "1", "fr", new Date());
    await session.createUser();
    expect(findOrCreateSpy).toHaveBeenCalledWith(session);
  });

  it("sendTypingAction sends a typing indicator to the chat", () => {
    const { cli, sendTyping } = makeSignalCli();
    const session = new SignalSession(
      cli,
      "BOT",
      "+33600000000",
      "fr",
      new Date()
    );
    session.sendTypingAction();
    expect(sendTyping).toHaveBeenCalledWith("+33600000000");
  });

  it("log forwards to umami", () => {
    const { cli } = makeSignalCli();
    const session = new SignalSession(cli, "BOT", "1", "fr", new Date());
    expect(() => {
      session.log({ event: "/message-sent" });
    }).not.toThrow();
  });
});
