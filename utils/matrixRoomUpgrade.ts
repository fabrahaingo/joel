import type { MatrixClient } from "matrix-bot-sdk";
import User from "../models/User.ts";

export interface RoomCreateEvent {
  content?: { predecessor?: { room_id?: string } };
}

/**
 * Moves the users of an upgraded room to its replacement. Anyone can create a
 * room naming any predecessor, so only an upgrade the old room itself
 * announces (its `m.room.tombstone`, which only members allowed to close the
 * room can send) is followed. Returns the number of users moved.
 */
export async function migrateUpgradedRoom(
  client: Pick<MatrixClient, "getRoomStateEvent">,
  messageApp: "Matrix" | "Tchap",
  newRoomId: string,
  createEvent: RoomCreateEvent
): Promise<number> {
  const oldRoomId = createEvent.content?.predecessor?.room_id;
  if (!oldRoomId) return 0;

  let replacementRoom: unknown;
  try {
    const tombstone = (await client.getRoomStateEvent(
      oldRoomId,
      "m.room.tombstone",
      ""
    )) as { replacement_room?: unknown } | null;
    replacementRoom = tombstone?.replacement_room;
  } catch {
    // No tombstone in the old room (the homeserver answers 404).
    replacementRoom = undefined;
  }
  if (replacementRoom !== newRoomId) {
    console.log(
      `${messageApp}: ignored room upgrade from ${oldRoomId} to ${newRoomId}: no matching tombstone`
    );
    return 0;
  }

  const result = await User.updateMany(
    { messageApp, roomId: oldRoomId },
    { $set: { roomId: newRoomId } }
  );
  return result.modifiedCount;
}
