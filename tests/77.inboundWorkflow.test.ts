import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import mongoose from "mongoose";

const { processMessageSpy, triggerPendingSpy } = vi.hoisted(() => ({
  processMessageSpy: vi.fn(() => Promise.resolve()),
  triggerPendingSpy: vi.fn(() => Promise.resolve())
}));

vi.mock("../utils/umami.ts", () => ({
  default: { log: vi.fn(), logAsync: vi.fn(() => Promise.resolve()) }
}));
vi.mock("../utils/debugLogger.ts", () => ({
  logError: vi.fn(() => Promise.resolve())
}));
vi.mock("../commands/Commands.ts", () => ({
  processMessage: processMessageSpy
}));
vi.mock("../commands/triggerPendingNotifications.ts", () => ({
  triggerPendingNotifications: triggerPendingSpy
}));

import User, { USER_SCHEMA_VERSION } from "../models/User.ts";
import { handleIncomingMessage } from "../utils/messageWorkflow.ts";
import type { ISession, IUser } from "../types.ts";

const makeSession = (chatId: string, user: IUser | null = null) => {
  const session = {
    messageApp: "Telegram",
    chatId,
    language_code: "fr",
    user,
    isReply: false,
    lastEngagementAt: new Date("2026-12-28T10:00:00Z"),
    loadUser: vi.fn(() => Promise.resolve(session.user ?? null)),
    createUser: () => Promise.resolve(),
    sendMessage: vi.fn(() => Promise.resolve(true)),
    sendTypingAction: vi.fn(),
    log: vi.fn(),
    extractMessageAppsOptions: () => ({})
  };
  return session as typeof session & ISession;
};

const makeUser = (chatId: string, over: Record<string, unknown> = {}) =>
  User.create({
    chatId,
    messageApp: "Telegram",
    schemaVersion: USER_SCHEMA_VERSION,
    status: "blocked",
    waitingReengagement: true,
    reengagementReminderCount: 2,
    followedNames: ["Dupont Jean"],
    ...over
  });

const hasAccount = (session: ReturnType<typeof makeSession>) =>
  (
    session.log.mock.calls[0] as unknown as [
      { payload: { has_account: boolean } }
    ]
  )[0].payload.has_account;

beforeEach(async () => {
  if (!mongoose.connection.db) throw new Error("no db");
  await mongoose.connection.db.dropDatabase();
  vi.clearAllMocks();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("handleIncomingMessage", () => {
  it("resets re-engagement and loads the user with one lookup", async () => {
    await makeUser("wf-1");
    const findSpy = vi.spyOn(User, "find");
    const session = makeSession("wf-1");

    await handleIncomingMessage(session, "Bonjour");

    expect(hasAccount(session)).toBe(true);
    expect(findSpy).toHaveBeenCalledTimes(1);
    expect(session.loadUser).not.toHaveBeenCalled();
    expect(processMessageSpy).toHaveBeenCalledTimes(1);

    const loaded = session.user;
    if (loaded == null) throw new Error("user not loaded");
    expect(loaded.chatId).toBe("wf-1");
    expect(loaded.status).toBe("active");
    expect(loaded.waitingReengagement).toBe(false);
    expect(loaded.reengagementReminderCount).toBe(0);
    expect(loaded.lastEngagementAt.getTime()).toBe(
      session.lastEngagementAt.getTime()
    );
    expect((loaded as unknown as mongoose.Document).isModified()).toBe(false);

    const stored = await User.findOne({ chatId: "wf-1" }).lean();
    expect(stored?.status).toBe("active");
    expect(stored?.waitingReengagement).toBe(false);
    expect(stored?.reengagementReminderCount).toBe(0);
  });

  it("reports no account and leaves session.user null for a stranger", async () => {
    const session = makeSession("wf-none");

    await handleIncomingMessage(session, "Bonjour");

    expect(hasAccount(session)).toBe(false);
    expect(session.user).toBeNull();
    expect(processMessageSpy).toHaveBeenCalledTimes(1);
  });

  it("does not look the user up for an empty message", async () => {
    await makeUser("wf-empty");
    const findSpy = vi.spyOn(User, "find");
    const session = makeSession("wf-empty");

    await handleIncomingMessage(session, "   ");

    expect(findSpy).not.toHaveBeenCalled();
    expect(processMessageSpy).not.toHaveBeenCalled();
    expect(
      (await User.findOne({ chatId: "wf-empty" }).lean())?.waitingReengagement
    ).toBe(false);
  });

  it("still deletes a user who follows nothing", async () => {
    await makeUser("wf-nothing", { followedNames: [] });
    const session = makeSession("wf-nothing");

    await handleIncomingMessage(session, "Bonjour");

    expect(session.user).toBeNull();
    expect(await User.countDocuments({ chatId: "wf-nothing" })).toBe(0);
  });

  it("delivers pending notifications instead of the command", async () => {
    await makeUser("wf-pending", {
      pendingNotifications: [
        {
          notificationType: "people",
          source_ids: ["JORFTEXT1"],
          insertDate: new Date(),
          items_nb: 1
        }
      ]
    });
    const session = makeSession("wf-pending");

    await handleIncomingMessage(session, "Bonjour");

    expect(triggerPendingSpy).toHaveBeenCalledTimes(1);
    expect(processMessageSpy).not.toHaveBeenCalled();
  });

  it("uses the session's own loader when a user is already attached", async () => {
    const user = await makeUser("wf-attached");
    const findSpy = vi.spyOn(User, "find");
    const session = makeSession("wf-attached", user);

    await handleIncomingMessage(session, "Bonjour");

    expect(findSpy).not.toHaveBeenCalled();
    expect(session.loadUser).toHaveBeenCalledTimes(1);
  });
});

describe("updateInteractionMetrics", () => {
  it("skips the write when nothing changed", async () => {
    const user = await makeUser("um-1", {
      status: "active",
      waitingReengagement: false
    });
    await user.updateInteractionMetrics();

    const updateSpy = vi.spyOn(User, "updateOne");
    await user.updateInteractionMetrics();
    expect(updateSpy).not.toHaveBeenCalled();
  });

  it("writes the fields that changed", async () => {
    const user = await makeUser("um-2", {
      status: "active",
      waitingReengagement: false
    });
    await user.updateInteractionMetrics();
    user.status = "blocked";
    user.waitingReengagement = true;

    const updateSpy = vi.spyOn(User, "updateOne");
    await user.updateInteractionMetrics();
    expect(updateSpy).toHaveBeenCalledTimes(1);
    expect(updateSpy.mock.calls[0][1]).toEqual({
      $set: { status: "active", waitingReengagement: false }
    });
  });
});
