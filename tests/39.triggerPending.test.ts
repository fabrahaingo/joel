import { describe, it, expect, beforeEach, vi } from "vitest";
import mongoose from "mongoose";

const { logErrorSpy, callRefSpy, notifyAllSpy, notifyPeopleSpy, notifyOrgSpy } =
  vi.hoisted(() => ({
    logErrorSpy: vi.fn(() => Promise.resolve()),
    callRefSpy: vi.fn(),
    notifyAllSpy: vi.fn(() => Promise.resolve([] as string[])),
    notifyPeopleSpy: vi.fn(() => Promise.resolve()),
    notifyOrgSpy: vi.fn(() => Promise.resolve())
  }));

vi.mock("../utils/debugLogger.ts", () => ({ logError: logErrorSpy }));
vi.mock("../utils/umami.ts", () => ({
  default: { log: vi.fn(), logAsync: vi.fn(() => Promise.resolve()) }
}));
vi.mock("../utils/JORFSearch.utils.ts", async (importActual) => {
  const actual =
    await importActual<typeof import("../utils/JORFSearch.utils.ts")>();
  return { ...actual, callJORFSearchReference: callRefSpy };
});
vi.mock("../notifications/runNotificationProcess.ts", () => ({
  notifyAllFollows: notifyAllSpy
}));
vi.mock("../notifications/peopleNotifications.ts", () => ({
  notifyPeopleUpdates: notifyPeopleSpy
}));
vi.mock("../notifications/organisationNotifications.ts", () => ({
  notifyOrganisationsUpdates: notifyOrgSpy
}));

import User, { USER_SCHEMA_VERSION } from "../models/User.ts";
import { Publication } from "../models/Publication.ts";
import { triggerPendingNotifications } from "../commands/triggerPendingNotifications.ts";
import type { ISession, IUser } from "../types.ts";
import type { JORFSearchItem } from "../entities/JORFSearchResponse.ts";
import { JORFSEARCH_UNAVAILABLE_TEXT } from "../utils/jorfSearchHealth.ts";

const sendSpy = vi.fn(() => Promise.resolve(true));
const makeSession = (user: IUser | null): ISession =>
  ({
    messageApp: "Telegram",
    chatId: "tp-" + Math.random().toString(36).slice(2),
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
  }) as unknown as ISession;

const item = (): JORFSearchItem => ({
  nom: "Dupont",
  prenom: "Jean",
  source_id: "R1",
  source_date: "2026-06-20",
  source_name: "JORF",
  type_ordre: "nomination",
  organisations: []
});

const userWithPending = (pending: IUser["pendingNotifications"]) =>
  User.create({
    chatId: "tpu-" + Math.random().toString(36).slice(2),
    messageApp: "Telegram",
    schemaVersion: USER_SCHEMA_VERSION,
    status: "active",
    waitingReengagement: true,
    pendingNotifications: pending
  });

beforeEach(async () => {
  if (!mongoose.connection.db) throw new Error("no db");
  await mongoose.connection.db.dropDatabase();
  vi.clearAllMocks();
  sendSpy.mockResolvedValue(true);
  callRefSpy.mockResolvedValue([item()]);
});

describe("triggerPendingNotifications", () => {
  it("logs and asks for a follow when there is no user", async () => {
    await triggerPendingNotifications(makeSession(null));
    expect(logErrorSpy).toHaveBeenCalled();
    expect(String(sendSpy.mock.calls.at(-1)?.[0])).toContain(
      "ajouter un suivi"
    );
  });

  it("reports when nothing is pending", async () => {
    const user = await userWithPending([]);
    await triggerPendingNotifications(
      makeSession(await User.findById(user._id))
    );
    expect(String(sendSpy.mock.calls.at(-1)?.[0])).toContain(
      "Aucune notification"
    );
  });

  it("fetches refs, dispatches and clears the pending pile", async () => {
    await Publication.create({
      id: "M1",
      date: "2026-06-20",
      date_obj: new Date(),
      title: "Decret",
      tags: {}
    });
    const older = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
    const user = await userWithPending([
      {
        notificationType: "people",
        source_ids: ["R1"],
        insertDate: new Date(),
        items_nb: 2
      },
      {
        notificationType: "name",
        source_ids: ["R3"],
        insertDate: older,
        items_nb: 1
      },
      {
        notificationType: "meta",
        source_ids: ["M1"],
        insertDate: new Date(),
        items_nb: 1
      }
    ]);
    const session = makeSession(await User.findById(user._id));
    await triggerPendingNotifications(session);

    const [reference, messageApp, options] = callRefSpy.mock
      .calls[0] as unknown as [string, string, { onRetry: () => void }];
    expect([reference, messageApp]).toEqual(["R1", "Telegram"]);
    // A slow reference lookup keeps the typing indicator up.
    options.onRetry();
    expect(session.sendTypingAction).toHaveBeenCalled();
    expect(notifyAllSpy).toHaveBeenCalled();
    // Scoped to the triggering user and forced past the WH window: this is an
    // on-demand delivery, not a broadcast.
    const notifyArgs = notifyAllSpy.mock.calls[0] as unknown[];
    expect((notifyArgs[5] as { toString(): string }[])[0].toString()).toBe(
      user._id.toString()
    );
    expect(notifyArgs[6]).toBe(true);
    // Publications are keyed by `id`; a lookup on any other field returns
    // nothing and the pending pile is cleared without delivering them.
    expect((notifyArgs[1] as { id: string }[]).map((p) => p.id)).toEqual([
      "M1"
    ]);
    const refreshed = await User.findById(user._id);
    expect(refreshed?.pendingNotifications.length).toBe(0);
    expect(refreshed?.waitingReengagement).toBe(false);
  });

  it("delivers a pending alert-string notification on its own", async () => {
    await Publication.create({
      id: "M2",
      date: "2026-06-21",
      date_obj: new Date(),
      title: "Arrete",
      tags: {}
    });
    const user = await userWithPending([
      {
        notificationType: "meta",
        source_ids: ["M2"],
        insertDate: new Date(),
        items_nb: 1
      }
    ]);

    await triggerPendingNotifications(
      makeSession(await User.findById(user._id))
    );

    const notifyArgs = notifyAllSpy.mock.calls[0] as unknown[];
    expect((notifyArgs[1] as { id: string }[]).map((p) => p.id)).toEqual([
      "M2"
    ]);
  });

  it("fetches a reference repeated across batches only once", async () => {
    const user = await userWithPending([
      {
        notificationType: "people",
        source_ids: ["R1"],
        insertDate: new Date(),
        items_nb: 1
      },
      {
        notificationType: "organisation",
        source_ids: ["R1"],
        insertDate: new Date(),
        items_nb: 1
      }
    ]);

    await triggerPendingNotifications(
      makeSession(await User.findById(user._id))
    );

    expect(callRefSpy).toHaveBeenCalledTimes(1);
  });

  it("keeps the pile and tells the user when a ref cannot be fetched", async () => {
    callRefSpy.mockImplementation((ref: string) =>
      Promise.resolve(ref === "R2" ? null : [item()])
    );
    const user = await userWithPending([
      {
        notificationType: "function",
        source_ids: ["R1", "R2"],
        insertDate: new Date(),
        items_nb: 2
      }
    ]);
    await triggerPendingNotifications(
      makeSession(await User.findById(user._id))
    );

    expect(notifyAllSpy).not.toHaveBeenCalled();
    expect(String(sendSpy.mock.calls.at(-1)?.[0])).toContain(
      JORFSEARCH_UNAVAILABLE_TEXT
    );
    const after = await User.findById(user._id);
    expect(after?.pendingNotifications).toHaveLength(1);
    // callJORFSearchReference reports the failure; one alert per ref is noise.
    expect(logErrorSpy).not.toHaveBeenCalled();
  });

  it("stops fetching once a ref has failed", async () => {
    callRefSpy.mockResolvedValue(null);
    const user = await userWithPending([
      {
        notificationType: "function",
        source_ids: ["R1", "R2", "R3", "R4", "R5", "R6", "R7", "R8"],
        insertDate: new Date(),
        items_nb: 8
      }
    ]);
    await triggerPendingNotifications(
      makeSession(await User.findById(user._id))
    );

    // Only the first concurrent batch (FETCH_CONCURRENCY = 4) was in flight
    // when the failure landed.
    expect(callRefSpy).toHaveBeenCalledTimes(4);
  });

  it("logs on an unexpected error", async () => {
    callRefSpy.mockRejectedValue(new Error("boom"));
    const user = await userWithPending([
      {
        notificationType: "organisation",
        source_ids: ["R1"],
        insertDate: new Date(),
        items_nb: 1
      }
    ]);
    notifyAllSpy.mockRejectedValueOnce(new Error("dispatch failed"));
    await triggerPendingNotifications(
      makeSession(await User.findById(user._id))
    );
    expect(logErrorSpy).toHaveBeenCalled();
  });

  it("keeps the pending pile when a handler is reported as failed", async () => {
    const user = await userWithPending([
      {
        notificationType: "organisation",
        source_ids: ["R1"],
        insertDate: new Date(),
        items_nb: 1
      }
    ]);
    notifyAllSpy.mockResolvedValueOnce(["organisations"]);

    await triggerPendingNotifications(
      makeSession(await User.findById(user._id))
    );

    const refreshed = await User.findById(user._id);
    expect(refreshed?.pendingNotifications.length).toBe(1);
    expect(logErrorSpy).toHaveBeenCalled();
  });
});

describe("triggerPendingNotifications: retroactive batches", () => {
  const refItem = (ref: string): JORFSearchItem => ({
    ...item(),
    source_id: ref
  });
  const batch = (
    notificationType: "people" | "organisation" | "function",
    source_ids: string[],
    retroactiveKeys?: string[]
  ) => ({
    notificationType,
    source_ids,
    insertDate: new Date(),
    items_nb: source_ids.length,
    ...(retroactiveKeys ? { retroactiveKeys } : {})
  });

  beforeEach(() => {
    // Drops "once" values an earlier test queued but never consumed.
    callRefSpy.mockReset();
    notifyAllSpy.mockReset();
    notifyAllSpy.mockResolvedValue([]);
    callRefSpy.mockImplementation((ref: string) =>
      Promise.resolve([refItem(ref)])
    );
  });

  it("replays them in retroactive mode, apart from the regular batches", async () => {
    const user = await userWithPending([
      batch("people", ["NORMAL"]),
      batch("people", ["RP1", "RP2"], ["p1"]),
      batch("people", ["RP3"], ["p2"]),
      batch("organisation", ["RO"], ["Q1"])
    ]);

    await triggerPendingNotifications(makeSession(user));

    const regularItems = (
      notifyAllSpy.mock.calls[0] as unknown[]
    )[0] as JORFSearchItem[];
    expect(regularItems.map((i) => i.source_id)).toEqual(["NORMAL"]);

    expect(notifyPeopleSpy).toHaveBeenCalledTimes(1);
    const peopleArgs = notifyPeopleSpy.mock.calls[0] as unknown[];
    expect(
      (peopleArgs[0] as JORFSearchItem[]).map((i) => i.source_id).sort()
    ).toEqual(["RP1", "RP2", "RP3"]);
    expect(peopleArgs[1]).toEqual(["Telegram"]);
    expect(peopleArgs[4]).toEqual([user._id]);
    expect(peopleArgs[5]).toBe(true);
    expect([...(peopleArgs[7] as { keys: Set<string> }).keys].sort()).toEqual([
      "p1",
      "p2"
    ]);

    expect(notifyOrgSpy).toHaveBeenCalledTimes(1);
    const orgArgs = notifyOrgSpy.mock.calls[0] as unknown[];
    expect((orgArgs[0] as JORFSearchItem[]).map((i) => i.source_id)).toEqual([
      "RO"
    ]);
    expect([...(orgArgs[7] as { keys: Set<string> }).keys]).toEqual(["Q1"]);

    const refreshed = await User.findById(user._id).lean();
    expect(refreshed?.pendingNotifications).toEqual([]);
  });

  it("does not call the retroactive handlers without retroactive batches", async () => {
    const user = await userWithPending([batch("people", ["NORMAL"])]);
    await triggerPendingNotifications(makeSession(user));
    expect(notifyPeopleSpy).not.toHaveBeenCalled();
    expect(notifyOrgSpy).not.toHaveBeenCalled();
  });

  it("treats keys on another notification type as a regular batch", async () => {
    const user = await userWithPending([batch("function", ["F1"], ["tag"])]);
    await triggerPendingNotifications(makeSession(user));
    const regularItems = (
      notifyAllSpy.mock.calls[0] as unknown[]
    )[0] as JORFSearchItem[];
    expect(regularItems.map((i) => i.source_id)).toEqual(["F1"]);
    expect(notifyPeopleSpy).not.toHaveBeenCalled();
  });

  it("keeps the pile when a retroactive delivery throws", async () => {
    const user = await userWithPending([batch("people", ["RP1"], ["p1"])]);
    notifyPeopleSpy.mockRejectedValueOnce(new Error("boom"));

    await triggerPendingNotifications(makeSession(user));

    expect(logErrorSpy).toHaveBeenCalledWith(
      "Telegram",
      expect.stringContaining("retroactive people"),
      expect.any(Error)
    );
    const refreshed = await User.findById(user._id).lean();
    expect(refreshed?.pendingNotifications).toHaveLength(1);
    expect(refreshed?.waitingReengagement).toBe(true);
  });

  it("keeps the pile when a retroactive ref cannot be fetched", async () => {
    const user = await userWithPending([batch("people", ["RP1"], ["p1"])]);
    callRefSpy.mockResolvedValueOnce(null);

    await triggerPendingNotifications(makeSession(user));

    expect(notifyPeopleSpy).not.toHaveBeenCalled();
    const refreshed = await User.findById(user._id).lean();
    expect(refreshed?.pendingNotifications).toHaveLength(1);
  });
});
