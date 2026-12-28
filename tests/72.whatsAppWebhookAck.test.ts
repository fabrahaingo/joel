import { describe, it, expect, vi, beforeEach } from "vitest";
import { createHmac } from "node:crypto";

// Drives the real apps/whatsAppApp.ts webhook route through a fake express app
// and the real whatsapp-api-js signature check.

type Handler = (...args: unknown[]) => unknown;

const h = vi.hoisted(() => {
  process.env.WHATSAPP_USER_TOKEN = "test-user-token";
  process.env.WHATSAPP_APP_SECRET = "test-app-secret";
  process.env.WHATSAPP_PHONE_NUMBER = "15550001111";
  process.env.WHATSAPP_PHONE_ID = "123456789";
  process.env.WHATSAPP_VERIFY_TOKEN = "test-verify-token";

  const postRoutes = new Map<string, Handler>();
  const app = {
    use: () => undefined,
    get: () => undefined,
    options: () => undefined,
    listen: () => undefined,
    post: (path: string, handler: Handler) => {
      postRoutes.set(path, handler);
    }
  };
  const express = Object.assign(() => app, { json: () => () => undefined });

  return {
    express,
    postRoutes,
    handleIncomingMessage: vi.fn<
      (session: unknown, text: string) => Promise<void>
    >(() => Promise.resolve()),
    logError: vi.fn(() => Promise.resolve())
  };
});

vi.mock("express", () => ({ default: h.express }));
vi.mock("../db.ts", () => ({
  mongodbConnect: vi.fn(() => Promise.resolve()),
  mongodbDisconnect: vi.fn(() => Promise.resolve())
}));
vi.mock("../notifications/notificationScheduler.ts", () => ({
  startDailyNotificationJobs: vi.fn()
}));
vi.mock("../utils/messageWorkflow.ts", () => ({
  handleIncomingMessage: h.handleIncomingMessage
}));
vi.mock("../commands/stats.ts", () => ({ getCachedStats: vi.fn() }));
vi.mock("../utils/umami.ts", () => ({
  default: {
    log: vi.fn(),
    logAsync: vi.fn(() => Promise.resolve()),
    flush: vi.fn(() => Promise.resolve())
  }
}));
vi.mock("../utils/debugLogger.ts", () => ({
  logError: h.logError,
  logWarning: vi.fn(() => Promise.resolve()),
  sendTelegramDebugMessage: vi.fn(() => Promise.resolve()),
  flushDebugLogs: vi.fn(() => Promise.resolve())
}));
vi.mock("../entities/WhatsAppSession.ts", () => ({
  WHATSAPP_API_VERSION: "v24.0",
  handleWhatsAppAPIErrors: vi.fn(() => Promise.resolve(false)),
  WhatsAppSession: class {
    chatId: string;
    constructor(_api: unknown, _phoneID: string, chatId: string) {
      this.chatId = chatId;
    }
  }
}));

// markAsRead goes to the Graph API.
vi.stubGlobal(
  "fetch",
  vi.fn(() => Promise.resolve(new Response("{}", { status: 200 })))
);

await import("../apps/whatsAppApp.ts");

const webhook = h.postRoutes.get("/webhook");

let messageSeq = 0;
const inboundPayload = (text: string, messageId?: string) => {
  messageSeq++;
  return {
    object: "whatsapp_business_account",
    entry: [
      {
        id: "entry-1",
        changes: [
          {
            field: "messages",
            value: {
              messaging_product: "whatsapp",
              metadata: {
                display_phone_number: process.env.WHATSAPP_PHONE_NUMBER,
                phone_number_id: process.env.WHATSAPP_PHONE_ID
              },
              contacts: [{ wa_id: "33600000000", profile: { name: "U" } }],
              messages: [
                {
                  from: "33600000000",
                  id: messageId ?? `wamid.${String(messageSeq)}`,
                  timestamp: String(Math.floor(Date.now() / 1000)),
                  type: "text",
                  text: { body: text }
                }
              ]
            }
          }
        ]
      }
    ]
  };
};

const post = async (payload: unknown, signature?: string) => {
  const raw = JSON.stringify(payload);
  const sig =
    signature ??
    "sha256=" +
      createHmac("sha256", String(process.env.WHATSAPP_APP_SECRET))
        .update(raw)
        .digest("hex");
  const res = { sendStatus: vi.fn() };
  const req = {
    body: payload,
    rawBody: Buffer.from(raw),
    header: (name: string) =>
      name.toLowerCase() === "x-hub-signature-256" ? sig : undefined
  };
  if (webhook == null) throw new Error("webhook route not registered");
  await webhook(req, res);
  return res.sendStatus;
};

const settle = () => new Promise((resolve) => setTimeout(resolve, 10));

beforeEach(() => {
  h.handleIncomingMessage.mockReset();
  h.handleIncomingMessage.mockResolvedValue(undefined);
  h.logError.mockClear();
});

describe("WhatsApp webhook acknowledgement", () => {
  it("answers 200 before the command has finished", async () => {
    let finish = (): void => undefined;
    let finished = false;
    h.handleIncomingMessage.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finish = () => {
            finished = true;
            resolve();
          };
        })
    );

    const sendStatus = await post(inboundPayload("Aide"));

    expect(sendStatus).toHaveBeenCalledWith(200);
    expect(finished).toBe(false);
    await settle();
    expect(h.handleIncomingMessage).toHaveBeenCalledTimes(1);
    expect(h.handleIncomingMessage.mock.calls[0][1]).toBe("Aide");
    finish();
  });

  it("runs the commands of one chat in arrival order", async () => {
    const order: string[] = [];
    let releaseFirst = (): void => undefined;
    h.handleIncomingMessage.mockImplementation(async (_s, text) => {
      order.push(`start ${text}`);
      if (text === "first")
        await new Promise<void>((resolve) => {
          releaseFirst = resolve;
        });
      order.push(`end ${text}`);
    });

    await post(inboundPayload("first"));
    await post(inboundPayload("second"));
    await settle();
    expect(order).toEqual(["start first"]);
    releaseFirst();
    await settle();
    expect(order).toEqual([
      "start first",
      "end first",
      "start second",
      "end second"
    ]);
  });

  it("drops a redelivered message", async () => {
    const payload = inboundPayload("Suivre", "wamid.dup");
    expect(await post(payload)).toHaveBeenCalledWith(200);
    expect(await post(payload)).toHaveBeenCalledWith(200);
    await settle();
    expect(h.handleIncomingMessage).toHaveBeenCalledTimes(1);
  });

  it("rejects a payload whose signature does not match", async () => {
    const sendStatus = await post(inboundPayload("Aide"), "sha256=00");
    expect(sendStatus).toHaveBeenCalledWith(401);
    await settle();
    expect(h.handleIncomingMessage).not.toHaveBeenCalled();
  });

  it("logs a failing command without affecting the reply", async () => {
    h.handleIncomingMessage.mockRejectedValueOnce(new Error("boom"));
    const sendStatus = await post(inboundPayload("Aide"));
    expect(sendStatus).toHaveBeenCalledWith(200);
    await settle();
    expect(h.logError).toHaveBeenCalledWith(
      "WhatsApp",
      "Error processing inbound message",
      expect.any(Error)
    );
  });
});
