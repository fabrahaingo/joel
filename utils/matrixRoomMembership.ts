export interface RoomMemberStateEvent {
  type?: string;
  state_key?: string;
  content?: { membership?: string };
}

export interface RoomMembers {
  joined: string[];
  invited: string[];
}

/** Splits a room's `m.room.member` state into joined and invited users, excluding the bot. */
export function partitionRoomMembers(
  stateEvents: RoomMemberStateEvent[],
  botUserId: string
): RoomMembers {
  const joined = new Set<string>();
  const invited = new Set<string>();
  for (const event of stateEvents) {
    if (event.type !== "m.room.member") continue;
    const memberId = event.state_key;
    if (memberId == null || memberId === botUserId) continue;
    const membership = event.content?.membership;
    if (membership === "join") joined.add(memberId);
    else if (membership === "invite") invited.add(memberId);
  }
  return { joined: [...joined], invited: [...invited] };
}

export type DirectRoomVerdict =
  | { kind: "direct"; userId: string }
  | { kind: "empty" }
  | { kind: "multi" }
  | { kind: "unverified"; userId: string };

/**
 * Decides whether a room the bot just joined is a direct chat it may bind to a
 * user. Only a member who has joined can own the room: an invite is not consent,
 * and anyone can invite any user. The owner must also be the one who invited the
 * bot, so a third party cannot pull the bot into a room it shares with a victim.
 * `inviter` is undefined when the join did not come from an invite seen by this
 * process (room upgrade, restart between invite and join).
 */
export function classifyDirectRoom(
  members: RoomMembers,
  inviter: string | undefined
): DirectRoomVerdict {
  if (members.joined.length === 0) return { kind: "empty" };
  if (members.joined.length + members.invited.length > 1)
    return { kind: "multi" };
  const userId = members.joined[0];
  if (inviter !== userId) return { kind: "unverified", userId };
  return { kind: "direct", userId };
}
