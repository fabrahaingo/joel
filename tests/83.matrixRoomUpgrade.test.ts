import { describe, it, expect, beforeEach, vi } from "vitest";
import mongoose from "mongoose";
import User, { USER_SCHEMA_VERSION } from "../models/User.ts";
import { migrateUpgradedRoom } from "../utils/matrixRoomUpgrade.ts";

const OLD_ROOM = "!old:example.org";
const NEW_ROOM = "!new:example.org";

const createEvent = (predecessor?: string) => ({
  content: predecessor ? { predecessor: { room_id: predecessor } } : {}
});

const clientWithTombstone = (tombstone: unknown) => ({
  getRoomStateEvent: vi.fn(() =>
    tombstone instanceof Error
      ? Promise.reject(tombstone)
      : Promise.resolve(tombstone)
  )
});

const roomOf = async (chatId: string, messageApp = "Matrix") =>
  (await User.findOne({ chatId, messageApp }).lean())?.roomId;

beforeEach(async () => {
  if (!mongoose.connection.db) throw new Error("no db");
  await mongoose.connection.db.dropDatabase();
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  for (const [chatId, messageApp] of [
    ["@victim:example.org", "Matrix"],
    ["@agent:tchap.example", "Tchap"]
  ] as const) {
    await User.create({
      chatId,
      messageApp,
      roomId: OLD_ROOM,
      schemaVersion: USER_SCHEMA_VERSION,
      status: "active"
    });
  }
});

describe("migrateUpgradedRoom", () => {
  it("moves the app's users when the old room's tombstone names the new room", async () => {
    const client = clientWithTombstone({ replacement_room: NEW_ROOM });

    const moved = await migrateUpgradedRoom(
      client,
      "Matrix",
      NEW_ROOM,
      createEvent(OLD_ROOM)
    );

    expect(moved).toBe(1);
    expect(client.getRoomStateEvent).toHaveBeenCalledWith(
      OLD_ROOM,
      "m.room.tombstone",
      ""
    );
    expect(await roomOf("@victim:example.org")).toBe(NEW_ROOM);
    expect(await roomOf("@agent:tchap.example", "Tchap")).toBe(OLD_ROOM);
  });

  it("ignores a room naming a predecessor that has no tombstone", async () => {
    const client = clientWithTombstone(new Error("M_NOT_FOUND"));

    expect(
      await migrateUpgradedRoom(
        client,
        "Matrix",
        NEW_ROOM,
        createEvent(OLD_ROOM)
      )
    ).toBe(0);
    expect(await roomOf("@victim:example.org")).toBe(OLD_ROOM);
  });

  it("ignores a room the tombstone does not point to", async () => {
    const client = clientWithTombstone({
      replacement_room: "!other:example.org"
    });

    expect(
      await migrateUpgradedRoom(
        client,
        "Matrix",
        NEW_ROOM,
        createEvent(OLD_ROOM)
      )
    ).toBe(0);
    expect(await roomOf("@victim:example.org")).toBe(OLD_ROOM);
  });

  it("does nothing for a room created without a predecessor", async () => {
    const client = clientWithTombstone({ replacement_room: NEW_ROOM });

    expect(
      await migrateUpgradedRoom(client, "Matrix", NEW_ROOM, createEvent())
    ).toBe(0);
    expect(client.getRoomStateEvent).not.toHaveBeenCalled();
  });
});
