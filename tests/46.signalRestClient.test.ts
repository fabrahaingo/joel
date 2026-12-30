import { describe, it, expect, vi, afterEach } from "vitest";
import {
  parseSignalFrame,
  parsePollVote,
  SignalRestClient,
  type SignalEnvelopeMessage,
  type WebSocketLike,
  SignalApiError,
  signalSenderId
} from "../utils/signalRestClient.ts";

afterEach(() => vi.restoreAllMocks());

describe("parseSignalFrame", () => {
  it("returns the envelope for a data message", () => {
    const frame = JSON.stringify({
      envelope: {
        sourceNumber: "+33600000000",
        sourceUuid: "uuid-0",
        dataMessage: { message: "hi" }
      }
    });
    const res = parseSignalFrame(frame);
    expect(res?.envelope.dataMessage?.message).toBe("hi");
  });

  it("ignores frames without a dataMessage (receipts/typing/sync)", () => {
    const frame = JSON.stringify({
      envelope: {
        sourceNumber: "+33600000000",
        sourceUuid: "uuid-0",
        receiptMessage: {}
      }
    });
    expect(parseSignalFrame(frame)).toBeNull();
  });

  it("ignores non-string and non-JSON input", () => {
    expect(parseSignalFrame(123)).toBeNull();
    expect(parseSignalFrame("not json")).toBeNull();
  });

  it("accepts a sender who only shares their account id", () => {
    for (const sourceNumber of [null, undefined, ""]) {
      const frame = JSON.stringify({
        envelope: {
          sourceNumber,
          sourceUuid: "uuid-1",
          dataMessage: { message: "hi" }
        }
      });
      const parsed = parseSignalFrame(frame);
      expect(parsed && signalSenderId(parsed.envelope)).toBe("uuid-1");
    }
  });

  it("reads content sent without text as an empty message", () => {
    const parse = (dataMessage: object) =>
      parseSignalFrame(
        JSON.stringify({
          envelope: { sourceNumber: "+336", sourceUuid: "uuid-0", dataMessage }
        })
      );
    for (const content of [
      { sticker: { packId: "p", stickerId: 1 } },
      { attachments: [{ contentType: "audio/aac" }] },
      { contacts: [{ name: {} }] }
    ])
      expect(
        parse({ message: null, ...content })?.envelope.dataMessage?.message
      ).toBe("");
    for (const other of [
      { reaction: { emoji: "x" } },
      { isExpirationUpdate: true },
      { attachments: [] }
    ])
      expect(parse({ message: null, ...other })).toBeNull();
  });

  it("identifies a sender by account id even if they share their number", () => {
    expect(
      signalSenderId({ sourceNumber: "+33600000000", sourceUuid: "uuid-1" })
    ).toBe("uuid-1");
    expect(signalSenderId({ sourceNumber: "+33600000000" })).toBeNull();
  });

  it("ignores a message without any sender", () => {
    const frame = JSON.stringify({
      envelope: { sourceNumber: null, dataMessage: { message: "hi" } }
    });
    expect(parseSignalFrame(frame)).toBeNull();
  });

  it("ignores group messages and group votes", () => {
    const envelope = (dataMessage: object) =>
      JSON.stringify({
        envelope: {
          sourceNumber: "+33600000000",
          sourceUuid: "uuid-0",
          dataMessage: { groupInfo: { groupId: "g" }, ...dataMessage }
        }
      });
    expect(parseSignalFrame(envelope({ message: "hi" }))).toBeNull();
    expect(
      parsePollVote(
        envelope({ pollVote: { targetSentTimestamp: 1, optionIndexes: [0] } })
      )
    ).toBeNull();
  });
});

interface WsEvent {
  data?: unknown;
}

// Minimal fake WebSocket implementing WebSocketLike + event dispatch.
class FakeWS implements WebSocketLike {
  handlers: Record<string, ((ev: WsEvent) => void)[]> = {};
  static last: FakeWS;
  closed = false;
  constructor(public url: string) {
    FakeWS.last = this;
  }
  addEventListener(type: string, cb: (ev: WsEvent) => void) {
    (this.handlers[type] ??= []).push(cb);
  }
  emit(type: string, ev: WsEvent = {}) {
    (this.handlers[type] ?? []).forEach((h) => {
      h(ev);
    });
  }
  close() {
    this.closed = true;
    this.emit("close");
  }
}

describe("SignalRestClient.connect / message", () => {
  it("opens a ws:// URL derived from an http:// api url and emits messages", async () => {
    const client = new SignalRestClient(
      "http://signal-api:8080",
      "+33111111111",
      (url) => new FakeWS(url)
    );
    const received: unknown[] = [];
    client.on("message", (m: SignalEnvelopeMessage) => received.push(m));

    const connected = client.connect();
    FakeWS.last.emit("open");
    await connected;

    expect(FakeWS.last.url).toBe(
      "ws://signal-api:8080/v1/receive/+33111111111"
    );

    FakeWS.last.emit("message", {
      data: JSON.stringify({
        envelope: {
          sourceNumber: "+33600000000",
          sourceUuid: "uuid-0",
          dataMessage: { message: "yo" }
        }
      })
    });
    expect(received).toHaveLength(1);

    client.disconnect();
    expect(FakeWS.last.closed).toBe(true);
  });

  it("reconnects after an unexpected close", () => {
    const urls: FakeWS[] = [];
    const client = new SignalRestClient(
      "https://signal-api:8080",
      "+33111111111",
      (url) => {
        const ws = new FakeWS(url);
        urls.push(ws);
        return ws;
      }
    );
    vi.useFakeTimers();
    void client.connect();
    urls[0].emit("open");
    // simulate a drop
    urls[0].emit("close");
    vi.runOnlyPendingTimers();
    expect(urls.length).toBe(2); // a new socket was opened
    expect(urls[0].url).toBe("wss://signal-api:8080/v1/receive/+33111111111");
    client.disconnect();
    vi.useRealTimers();
  });
});

describe("SignalRestClient.sendMessage", () => {
  it("POSTs to /v2/send with number, recipients and message", async () => {
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response(null, { status: 201 }));
    const client = new SignalRestClient(
      "http://signal-api:8080",
      "+33111111111",
      () => new FakeWS("x")
    );
    await client.sendMessage("+33600000000", "hello");

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("http://signal-api:8080/v2/send");
    expect(JSON.parse(init?.body as string)).toEqual({
      number: "+33111111111",
      recipients: ["+33600000000"],
      message: "hello",
      text_mode: "styled"
    });
  });

  it("throws on a non-2xx response", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response("bad number", { status: 400, statusText: "Bad Request" })
    );
    const client = new SignalRestClient(
      "http://signal-api:8080",
      "+33111111111",
      () => new FakeWS("x")
    );
    await expect(client.sendMessage("+33600000000", "hi")).rejects.toThrow(
      /send failed: 400/
    );
  });
});

describe("SignalRestClient.sendTyping", () => {
  it("PUTs to /v1/typing-indicator/{bot} with the recipient", async () => {
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response(null, { status: 204 }));
    const client = new SignalRestClient(
      "http://signal-api:8080",
      "+33111111111",
      () => new FakeWS("x")
    );
    await client.sendTyping("+33600000000");
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("http://signal-api:8080/v1/typing-indicator/+33111111111");
    expect(init?.method).toBe("PUT");
    expect(JSON.parse(init?.body as string)).toEqual({
      recipient: "+33600000000"
    });
  });
});

describe("parsePollVote", () => {
  it("parses a vote frame into voter + timestamp + indexes", () => {
    const frame = JSON.stringify({
      envelope: {
        sourceNumber: "+33600000000",
        sourceUuid: "uuid-0",
        dataMessage: {
          message: null,
          pollVote: { targetSentTimestamp: 1783018038934, optionIndexes: [2] }
        }
      }
    });
    expect(parsePollVote(frame)).toEqual({
      sourceNumber: "+33600000000",
      sourceUuid: "uuid-0",
      targetSentTimestamp: "1783018038934",
      optionIndexes: [2]
    });
  });

  it("returns null for a plain text frame", () => {
    const frame = JSON.stringify({
      envelope: {
        sourceNumber: "+33600000000",
        sourceUuid: "uuid-0",
        dataMessage: { message: "hi" }
      }
    });
    expect(parsePollVote(frame)).toBeNull();
  });
});

describe("parsePollVote selections", () => {
  const frame = (sender: object, optionIndexes: number[]) =>
    JSON.stringify({
      envelope: {
        ...sender,
        dataMessage: { pollVote: { targetSentTimestamp: 5, optionIndexes } }
      }
    });

  it("ignores a withdrawn vote", () => {
    expect(
      parsePollVote(
        frame({ sourceNumber: "+33600000000", sourceUuid: "uuid-0" }, [])
      )
    ).toBeNull();
  });

  it("keeps the account id of a voter who hides their number", () => {
    const vote = parsePollVote(
      frame({ sourceNumber: null, sourceUuid: "uuid-1" }, [1])
    );
    expect(vote && signalSenderId(vote)).toBe("uuid-1");
  });
});

describe("SignalRestClient account and errors", () => {
  const client = () =>
    new SignalRestClient(
      "http://signal-api:8080",
      "+33111111111",
      (url) => new FakeWS(url)
    );

  it("tells whether the daemon holds the account", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch");
    fetchMock.mockResolvedValueOnce(
      Response.json([{ number: "+33111111111", aci: "uuid-bot" }])
    );
    expect(await client().isAccountLinked()).toBe(true);
    fetchMock.mockResolvedValueOnce(Response.json([]));
    expect(await client().isAccountLinked()).toBe(false);
  });

  it("waits for the link, notifying once, and stops on disconnect", async () => {
    vi.useFakeTimers();
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockRejectedValueOnce(new Error("daemon starting"))
      .mockResolvedValueOnce(Response.json([]))
      .mockResolvedValueOnce(
        Response.json([{ number: "+33111111111", aci: "uuid-bot" }])
      );
    const onWaiting = vi.fn();
    const waiting = client().waitUntilLinked(onWaiting);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await waiting).toBe(true);
    expect(onWaiting).toHaveBeenCalledTimes(1);

    fetchMock.mockImplementation(() => Promise.resolve(Response.json([])));
    const stopped = client();
    const aborted = stopped.waitUntilLinked(onWaiting);
    await vi.advanceTimersByTimeAsync(0);
    stopped.disconnect();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await aborted).toBe(false);
    vi.useRealTimers();
  });

  it("accepts only its own account and reports a daemon error", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch");
    fetchMock.mockResolvedValueOnce(
      Response.json([{ number: "+33999999999", aci: "uuid-bot" }])
    );
    expect(await client().isAccountLinked()).toBe(false);
    fetchMock.mockResolvedValueOnce(
      Response.json([{ number: "+33111111111", aci: "uuid-bot" }], {
        status: 500
      })
    );
    await expect(client().isAccountLinked()).rejects.toThrow("500");
  });

  it("carries the status and the daemon's message in errors", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(() =>
      Promise.resolve(Response.json({ error: "slow down" }, { status: 429 }))
    );
    const error: unknown = await client()
      .sendMessage("+336", "x")
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SignalApiError);
    expect((error as SignalApiError).isRateLimited).toBe(true);
    expect((error as SignalApiError).message).toContain("slow down");
    expect(new SignalApiError("x", 400).isRateLimited).toBe(false);
  });

  it("bounds every request in time", async () => {
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(() => Promise.resolve(Response.json([])));
    const c = client();
    await c.isAccountLinked();
    await c.sendMessage("+336", "x");
    await c.createPoll("+336", "?", ["a", "b"]);
    await c.sendTyping("+336");
    await c.closePoll("+336", "1");
    expect(fetchMock).toHaveBeenCalledTimes(5);
    for (const [, init] of fetchMock.mock.calls)
      expect(init?.signal).toBeInstanceOf(AbortSignal);
  });

  it("passes on a voter's account id and vote time, for known and unknown polls", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(() =>
      Promise.resolve(Response.json({ timestamp: "7" }))
    );
    const c = client();
    const received: SignalEnvelopeMessage[] = [];
    c.on("message", (m: SignalEnvelopeMessage) => received.push(m));
    const connected = c.connect();
    FakeWS.last.emit("open");
    await connected;
    await c.createPoll("uuid-1", "?", ["a", "b"]);
    for (const targetSentTimestamp of [7, 8])
      FakeWS.last.emit("message", {
        data: JSON.stringify({
          envelope: {
            sourceNumber: null,
            sourceUuid: "uuid-1",
            timestamp: 42,
            dataMessage: {
              pollVote: { targetSentTimestamp, optionIndexes: [1] }
            }
          }
        })
      });
    expect(received).toHaveLength(2);
    for (const { envelope } of received)
      expect(envelope).toMatchObject({ sourceUuid: "uuid-1", timestamp: 42 });
    c.disconnect();
  });

  it("keeps an open socket past the handshake limit and ignores a late open", () => {
    vi.useFakeTimers();
    const sockets: FakeWS[] = [];
    const c = new SignalRestClient("http://x", "+331", (url) => {
      const ws = new FakeWS(url);
      sockets.push(ws);
      return ws;
    });
    void c.connect();
    sockets[0].emit("open");
    vi.advanceTimersByTime(60_000);
    expect(sockets).toHaveLength(1);
    expect(c.isConnected).toBe(true);

    sockets[0].emit("close");
    sockets[0].emit("close");
    sockets[0].emit("open");
    expect(c.isConnected).toBe(false);
    vi.advanceTimersByTime(1_000);
    expect(sockets).toHaveLength(2);
    c.disconnect();
    vi.useRealTimers();
  });

  it("renews an open socket so that a lost subscription comes back", () => {
    vi.useFakeTimers();
    const sockets: FakeWS[] = [];
    const c = new SignalRestClient("http://x", "+331", (url) => {
      const ws = new FakeWS(url);
      sockets.push(ws);
      return ws;
    });
    void c.connect();
    sockets[0].emit("open");
    vi.advanceTimersByTime(10 * 60_000);
    expect(sockets[0].closed).toBe(true);
    vi.advanceTimersByTime(1_000);
    expect(sockets).toHaveLength(2);
    c.disconnect();
    vi.advanceTimersByTime(20 * 60_000);
    expect(sockets).toHaveLength(2);
    vi.useRealTimers();
  });

  it("renews even if the peer never confirms the close", () => {
    vi.useFakeTimers();
    const sockets: FakeWS[] = [];
    const c = new SignalRestClient("http://x", "+331", (url) => {
      const ws = new FakeWS(url);
      if (sockets.length === 0) ws.close = () => undefined;
      sockets.push(ws);
      return ws;
    });
    void c.connect();
    sockets[0].emit("open");
    vi.advanceTimersByTime(10 * 60_000 + 5_000);
    expect(c.isConnected).toBe(false);
    vi.advanceTimersByTime(1_000);
    expect(sockets).toHaveLength(2);
    c.disconnect();
    vi.useRealTimers();
  });

  it("opens one socket per loss, after the same short delay each time", () => {
    vi.useFakeTimers();
    const sockets: FakeWS[] = [];
    const c = new SignalRestClient("http://x", "+331", (url) => {
      const ws = new FakeWS(url);
      sockets.push(ws);
      return ws;
    });
    void c.connect();
    for (let i = 0; i < 3; i++) {
      sockets[i].emit("open");
      sockets[i].emit("close");
      sockets[i].emit("close");
      vi.advanceTimersByTime(1_000);
      expect(sockets).toHaveLength(i + 2);
    }
    sockets[3].emit("open");
    vi.advanceTimersByTime(60_000);
    expect(sockets).toHaveLength(4);
    c.disconnect();
    vi.useRealTimers();
  });

  it("settles connect() on a later socket when the first one fails", async () => {
    vi.useFakeTimers();
    const sockets: FakeWS[] = [];
    const c = new SignalRestClient("http://x", "+331", (url) => {
      const ws = new FakeWS(url);
      sockets.push(ws);
      return ws;
    });
    const connected = c.connect();
    sockets[0].emit("close");
    vi.advanceTimersByTime(1_000);
    sockets[1].emit("open");
    await connected;
    expect(c.isConnected).toBe(true);
    c.disconnect();
    vi.useRealTimers();
  });

  it("does not report a link found after the shutdown", async () => {
    let answer: (r: Response) => void = () => undefined;
    vi.spyOn(globalThis, "fetch").mockReturnValue(
      new Promise((resolve) => (answer = resolve))
    );
    const c = client();
    const linked = c.waitUntilLinked(vi.fn());
    c.disconnect();
    answer(Response.json([{ number: "+33111111111", aci: "uuid-bot" }]));
    expect(await linked).toBe(false);
  });

  it("settles connect() when disconnected during the handshake", async () => {
    const c = client();
    const connected = c.connect();
    c.disconnect();
    await connected;
    expect(c.isConnected).toBe(false);
    expect(c.isDisconnected).toBe(true);
  });

  it("gives up on a handshake that never completes and reconnects", () => {
    vi.useFakeTimers();
    const sockets: FakeWS[] = [];
    const c = new SignalRestClient("http://x", "+331", (url) => {
      const ws = new FakeWS(url);
      sockets.push(ws);
      return ws;
    });
    c.connect().catch(() => undefined);
    expect(c.isConnected).toBe(false);
    vi.advanceTimersByTime(30_000);
    expect(sockets[0].closed).toBe(true);
    vi.advanceTimersByTime(1_000);
    expect(sockets).toHaveLength(2);
    c.disconnect();
    vi.useRealTimers();
  });
});

describe("SignalRestClient polls", () => {
  it("createPoll POSTs to /v1/polls/{bot} and returns the timestamp", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ timestamp: "1783018038934" }), {
        status: 201,
        headers: { "content-type": "application/json" }
      })
    );
    const client = new SignalRestClient(
      "http://signal-api:8080",
      "+33111111111",
      () => new FakeWS("x")
    );
    const ts = await client.createPoll("+33600000000", "Menu ?", [
      "📋 A",
      "💼 B"
    ]);
    expect(ts).toBe("1783018038934");
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("http://signal-api:8080/v1/polls/+33111111111");
    expect(JSON.parse(init?.body as string)).toEqual({
      recipient: "+33600000000",
      question: "Menu ?",
      answers: ["📋 A", "💼 B"],
      allow_multiple_selections: false
    });
  });

  it("routes a vote to its label as a normal message and closes the poll", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ timestamp: "999" }), {
        status: 201,
        headers: { "content-type": "application/json" }
      })
    );
    const client = new SignalRestClient(
      "http://signal-api:8080",
      "+33111111111",
      (url) => new FakeWS(url)
    );
    const received: { envelope: { dataMessage?: { message?: string } } }[] = [];
    client.on("message", (m: SignalEnvelopeMessage) => received.push(m));

    const connected = client.connect();
    FakeWS.last.emit("open");
    await connected;

    // Register the poll (answers order matters for index -> label).
    await client.createPoll("+33600000000", "Menu ?", [
      "📋 Mes suivis",
      "💼 Fonctions"
    ]);

    // A vote for index 1 arrives.
    FakeWS.last.emit("message", {
      data: JSON.stringify({
        envelope: {
          sourceNumber: "+33600000000",
          sourceUuid: "uuid-0",
          dataMessage: {
            message: null,
            pollVote: { targetSentTimestamp: 999, optionIndexes: [1] }
          }
        }
      })
    });

    // Emitted as a normal message carrying the resolved label.
    expect(received).toHaveLength(1);
    expect(received[0].envelope.dataMessage?.message).toBe("💼 Fonctions");

    // The poll was closed (DELETE) for the voter.
    const del = fetchMock.mock.calls.find((c) => c[1]?.method === "DELETE");
    expect(del).toBeDefined();
    expect(del?.[0]).toBe("http://signal-api:8080/v1/polls/+33111111111");
    expect(JSON.parse(del?.[1]?.body as string)).toEqual({
      recipient: "+33600000000",
      poll_timestamp: "999"
    });

    client.disconnect();
  });

  it("surfaces the main menu for a vote on an unknown poll (e.g. after restart)", async () => {
    const client = new SignalRestClient(
      "http://signal-api:8080",
      "+33111111111",
      (url) => new FakeWS(url)
    );
    const received: { envelope: { dataMessage?: { message?: string } } }[] = [];
    client.on("message", (m: SignalEnvelopeMessage) => received.push(m));
    const connected = client.connect();
    FakeWS.last.emit("open");
    await connected;

    FakeWS.last.emit("message", {
      data: JSON.stringify({
        envelope: {
          sourceNumber: "+33600000000",
          sourceUuid: "uuid-0",
          dataMessage: {
            message: null,
            pollVote: { targetSentTimestamp: 12345, optionIndexes: [0] }
          }
        }
      })
    });
    // Not resolvable -> re-emit as the main-menu label so the user isn't stuck.
    expect(received).toHaveLength(1);
    expect(received[0].envelope.dataMessage?.message).toContain(
      "Menu principal"
    );
    client.disconnect();
  });
});

describe("SignalRestClient.isConnected", () => {
  it("tracks the receive socket from connect to disconnect", async () => {
    const client = new SignalRestClient(
      "http://signal-api:8080",
      "+33111111111",
      (url) => new FakeWS(url)
    );

    expect(client.isConnected).toBe(false);

    const connected = client.connect();
    FakeWS.last.emit("open");
    await connected;
    expect(client.isConnected).toBe(true);

    client.disconnect();
    expect(client.isConnected).toBe(false);
  });

  it("reports a dropped socket before the reconnect lands", () => {
    const client = new SignalRestClient(
      "http://signal-api:8080",
      "+33111111111",
      (url) => new FakeWS(url)
    );
    vi.useFakeTimers();
    void client.connect();
    FakeWS.last.emit("open");
    FakeWS.last.emit("close");

    expect(client.isConnected).toBe(false);

    client.disconnect();
    vi.useRealTimers();
  });
});
