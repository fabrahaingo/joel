import { beforeEach, describe, expect, it, vi } from "vitest";
import mongoose from "mongoose";

vi.mock("../utils/umami.ts", () => ({
  default: { log: vi.fn(), logAsync: vi.fn(() => Promise.resolve()) }
}));

const { logWarning } = vi.hoisted(() => ({
  logWarning: vi.fn(() => Promise.resolve())
}));
vi.mock("../utils/debugLogger.ts", () => ({
  logError: vi.fn(() => Promise.resolve()),
  logWarning
}));

import User, { USER_SCHEMA_VERSION } from "../models/User.ts";
import { adoptSignalAccountId } from "../entities/SignalSession.ts";
import type { MessageApp } from "../types.ts";

const sourceNumber = "+33600000001";
const sourceUuid = "11111111-1111-4111-8111-111111111111";

const makeUser = (messageApp: MessageApp, chatId: string, name: string) =>
  User.create({
    messageApp,
    chatId,
    schemaVersion: USER_SCHEMA_VERSION,
    followedNames: [name]
  });

const stored = async () =>
  (await User.find().sort({ followedNames: 1 }).lean()).map((u) => [
    u.messageApp,
    u.chatId,
    u.followedNames[0]
  ]);

beforeEach(async () => {
  if (!mongoose.connection.db) throw new Error("no db");
  await mongoose.connection.db.dropDatabase();
  await User.syncIndexes();
  logWarning.mockClear();
});

describe("adoptSignalAccountId", () => {
  it("moves the account stored under the number, and only that one", async () => {
    for (const chatId of [sourceNumber, sourceNumber.slice(1)]) {
      await User.deleteMany({});
      await makeUser("WhatsApp", sourceNumber.slice(1), "C");
      await makeUser("Signal", chatId, "A");
      await makeUser("Signal", "+33600000002", "B");
      await adoptSignalAccountId({ sourceNumber, sourceUuid });
      expect(await stored()).toEqual([
        ["Signal", sourceUuid, "A"],
        ["Signal", "+33600000002", "B"],
        ["WhatsApp", sourceNumber.slice(1), "C"]
      ]);
    }
    expect(logWarning).not.toHaveBeenCalled();
  });

  it("leaves both accounts alone when the account id has its own", async () => {
    await makeUser("Signal", sourceNumber, "A");
    await makeUser("Signal", sourceUuid, "B");
    await adoptSignalAccountId({ sourceNumber, sourceUuid });
    expect(await stored()).toEqual([
      ["Signal", sourceNumber, "A"],
      ["Signal", sourceUuid, "B"]
    ]);
    expect(logWarning).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(logWarning.mock.calls)).not.toContain("336");
  });

  it("moves the + form when the number is stored in both forms", async () => {
    await makeUser("Signal", sourceNumber.slice(1), "A");
    await makeUser("Signal", sourceNumber, "B");
    await adoptSignalAccountId({ sourceNumber, sourceUuid });
    expect(await stored()).toEqual([
      ["Signal", sourceNumber.slice(1), "A"],
      ["Signal", sourceUuid, "B"]
    ]);
    expect(logWarning).toHaveBeenCalledTimes(1);
  });

  it("does nothing for a hidden number", async () => {
    await makeUser("Signal", sourceNumber, "A");
    await adoptSignalAccountId({ sourceNumber: null, sourceUuid });
    expect(await stored()).toEqual([["Signal", sourceNumber, "A"]]);
  });
});
