import { describe, it, expect } from "vitest";
import {
  classifyDirectRoom,
  partitionRoomMembers,
  RoomMemberStateEvent
} from "../utils/matrixRoomMembership.ts";

const BOT = "@joel:example.org";

const member = (userId: string, membership: string): RoomMemberStateEvent => ({
  type: "m.room.member",
  state_key: userId,
  content: { membership }
});

describe("partitionRoomMembers", () => {
  it("splits joined and invited members", () => {
    expect(
      partitionRoomMembers(
        [member("@alice:x", "join"), member("@bob:x", "invite")],
        BOT
      )
    ).toEqual({ joined: ["@alice:x"], invited: ["@bob:x"] });
  });

  it("excludes the bot itself whatever its membership", () => {
    expect(
      partitionRoomMembers(
        [member(BOT, "join"), member(BOT, "invite"), member("@a:x", "join")],
        BOT
      )
    ).toEqual({ joined: ["@a:x"], invited: [] });
  });

  it.each(["leave", "ban", "knock", undefined])(
    "ignores members whose membership is %s",
    (membership) => {
      const event: RoomMemberStateEvent = {
        type: "m.room.member",
        state_key: "@gone:x",
        content: membership === undefined ? {} : { membership }
      };
      expect(partitionRoomMembers([event], BOT)).toEqual({
        joined: [],
        invited: []
      });
    }
  );

  it("ignores non-member state and member events without a state key", () => {
    expect(
      partitionRoomMembers(
        [
          { type: "m.room.name", state_key: "", content: {} },
          { type: "m.room.member", content: { membership: "join" } },
          { state_key: "@a:x", content: { membership: "join" } }
        ],
        BOT
      )
    ).toEqual({ joined: [], invited: [] });
  });

  it("counts a repeated member once", () => {
    expect(
      partitionRoomMembers(
        [member("@a:x", "join"), member("@a:x", "join")],
        BOT
      )
    ).toEqual({ joined: ["@a:x"], invited: [] });
  });

  it("returns empty lists for an empty state", () => {
    expect(partitionRoomMembers([], BOT)).toEqual({ joined: [], invited: [] });
  });
});

describe("classifyDirectRoom", () => {
  it("binds the single joined member when they invited the bot", () => {
    expect(
      classifyDirectRoom({ joined: ["@a:x"], invited: [] }, "@a:x")
    ).toEqual({ kind: "direct", userId: "@a:x" });
  });

  it("treats a room with no joined member as empty, even with pending invites", () => {
    expect(
      classifyDirectRoom({ joined: [], invited: ["@victim:x"] }, "@attacker:x")
    ).toEqual({ kind: "empty" });
    expect(classifyDirectRoom({ joined: [], invited: [] }, undefined)).toEqual({
      kind: "empty"
    });
  });

  it("never binds a member who was only invited, even if they are the inviter", () => {
    expect(
      classifyDirectRoom({ joined: [], invited: ["@a:x"] }, "@a:x").kind
    ).toBe("empty");
  });

  it("rejects two joined members as multi-person", () => {
    expect(
      classifyDirectRoom({ joined: ["@a:x", "@b:x"], invited: [] }, "@a:x")
    ).toEqual({ kind: "multi" });
  });

  it("rejects one joined plus one invited member as multi-person", () => {
    expect(
      classifyDirectRoom({ joined: ["@a:x"], invited: ["@b:x"] }, "@a:x")
    ).toEqual({ kind: "multi" });
  });

  it("does not trust a room whose owner did not invite the bot", () => {
    expect(
      classifyDirectRoom({ joined: ["@victim:x"], invited: [] }, "@attacker:x")
    ).toEqual({ kind: "unverified", userId: "@victim:x" });
  });

  it("does not trust a room joined without a known invite", () => {
    expect(
      classifyDirectRoom({ joined: ["@a:x"], invited: [] }, undefined)
    ).toEqual({ kind: "unverified", userId: "@a:x" });
  });
});
