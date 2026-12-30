import {
  describe,
  it,
  expect,
  vi,
  beforeAll,
  beforeEach,
  afterAll
} from "vitest";

// Drives the real apps/matrixApp.ts handlers through a fake Matrix client and
// an in-memory User store, to check which rooms get bound to which users.

const BOT = "@joel:example.org";
const STABILIZATION_MS = 1000;

interface FakeUser {
  _id: string;
  messageApp: string;
  chatId: string;
  status: "active" | "blocked";
  roomId?: string;
  follows: boolean;
  followsNothing: () => boolean;
}

type Handler = (...args: unknown[]) => unknown;

const h = vi.hoisted(() => {
  process.env.MATRIX_HOME_URL = "matrix.example.org";
  process.env.MATRIX_BOT_TOKEN = "test-token";
  process.env.MATRIX_BOT_TYPE = "Matrix";
  process.env.MATRIX_ENCRYPTION_ENABLED = "false";

  const handlers = new Map<string, Handler[]>();
  const roomStates = new Map<string, unknown[]>();
  const client = {
    on: (event: string, fn: Handler) => {
      handlers.set(event, [...(handlers.get(event) ?? []), fn]);
    },
    getUserId: () => Promise.resolve("@joel:example.org"),
    start: () => Promise.resolve(),
    stop: () => undefined,
    crypto: {},
    joinRoom: vi.fn((roomId: string) => Promise.resolve(roomId)),
    leaveRoom: vi.fn(() => Promise.resolve()),
    sendMessage: vi.fn(() => Promise.resolve("$sent")),
    sendReadReceipt: vi.fn(() => Promise.resolve()),
    getRoomState: vi.fn((roomId: string) =>
      Promise.resolve(roomStates.get(roomId) ?? [])
    )
  };

  const users = new Map<string, Record<string, unknown>>();
  const matches = (
    user: Record<string, unknown>,
    filter: Record<string, unknown>
  ) => Object.entries(filter).every(([k, v]) => user[k] === v);
  const applyUpdate = (
    user: Record<string, unknown>,
    update: {
      $set?: Record<string, unknown>;
      $unset?: Record<string, unknown>;
    }
  ) => {
    Object.assign(user, update.$set ?? {});
    for (const key of Object.keys(update.$unset ?? {}))
      Reflect.deleteProperty(user, key);
  };
  const User = {
    findOne: vi.fn((filter: Record<string, unknown>) =>
      Promise.resolve(
        [...users.values()].find((u) => matches(u, filter)) ?? null
      )
    ),
    updateOne: vi.fn(
      (
        filter: Record<string, unknown>,
        update: Parameters<typeof applyUpdate>[1]
      ) => {
        const user = [...users.values()].find((u) => matches(u, filter));
        if (user) applyUpdate(user, update);
        return Promise.resolve({ matchedCount: user ? 1 : 0 });
      }
    ),
    updateMany: vi.fn(
      (
        filter: Record<string, unknown>,
        update: Parameters<typeof applyUpdate>[1]
      ) => {
        for (const user of users.values())
          if (matches(user, filter)) applyUpdate(user, update);
        return Promise.resolve();
      }
    )
  };

  return {
    handlers,
    roomStates,
    client,
    users,
    User,
    handleIncomingMessage: vi.fn<
      (session: unknown, text: string, options?: unknown) => Promise<void>
    >(() => Promise.resolve()),
    sessions: [] as { chatId: string; roomId: string }[],
    umamiLog: vi.fn(),
    umamiLogAsync: vi.fn(() => Promise.resolve()),
    logError: vi.fn(() => Promise.resolve()),
    logWarning: vi.fn(() => Promise.resolve())
  };
});

vi.mock("matrix-bot-sdk", () => ({
  AutojoinUpgradedRoomsMixin: { setupOnClient: vi.fn() },
  MatrixClient: vi.fn(function () {
    return h.client;
  }),
  RustSdkCryptoStorageProvider: vi.fn(),
  SimpleFsStorageProvider: vi.fn()
}));
vi.mock("@matrix-org/matrix-sdk-crypto-nodejs", () => ({
  StoreType: { Sqlite: 0 }
}));
vi.mock("../models/User.ts", () => ({ default: h.User }));
vi.mock("../entities/MatrixSession.ts", () => ({
  closePollMenu: vi.fn(() => Promise.resolve()),
  MatrixSession: vi.fn(function (
    this: Record<string, unknown>,
    messageApp: string,
    _client: unknown,
    chatId: string,
    roomId: string
  ) {
    this.messageApp = messageApp;
    this.chatId = chatId;
    this.roomId = roomId;
    h.sessions.push({ chatId, roomId });
  })
}));
vi.mock("../utils/messageWorkflow.ts", () => ({
  handleIncomingMessage: h.handleIncomingMessage
}));
vi.mock("../utils/umami.ts", () => ({
  default: { log: h.umamiLog, logAsync: h.umamiLogAsync }
}));
vi.mock("../utils/debugLogger.ts", () => ({
  logError: h.logError,
  logWarning: h.logWarning,
  logTelegramDebugStatus: vi.fn()
}));
vi.mock("../db.ts", () => ({
  mongodbConnect: vi.fn(() => Promise.resolve()),
  mongodbDisconnect: vi.fn(() => Promise.resolve())
}));
vi.mock("../notifications/notificationScheduler.ts", () => ({
  startDailyNotificationJobs: vi.fn()
}));
vi.mock("../utils/healthServer.ts", () => ({
  mongoProbe: vi.fn(),
  startHealthServer: vi.fn(() => ({ close: vi.fn() }))
}));
vi.mock("../utils/matrixLogService.ts", () => ({
  configureMatrixLogging: vi.fn()
}));
vi.mock("../utils/matrixSyncHealth.ts", () => ({
  attachSyncHealth: vi.fn(),
  createSyncHealth: vi.fn(() => ({ isHealthy: () => true }))
}));

const { KEYBOARD_KEYS } = await import("../entities/Keyboard.ts");
const FOLLOWS_LIST = KEYBOARD_KEYS.FOLLOWS_LIST.key.text;

let roomCounter = 0;
const newRoom = () => `!room${String(++roomCounter)}:example.org`;

const member = (userId: string, membership: string) => ({
  type: "m.room.member",
  state_key: userId,
  content: { membership }
});

function setRoom(roomId: string, members: Record<string, string>) {
  h.roomStates.set(roomId, [
    member(BOT, "join"),
    ...Object.entries(members).map(([id, m]) => member(id, m))
  ]);
}

function addUser(
  chatId: string,
  fields: Partial<Omit<FakeUser, "followsNothing">> = {}
): FakeUser {
  const user: FakeUser = {
    _id: `id-${chatId}`,
    messageApp: "Matrix",
    chatId,
    status: "active",
    follows: true,
    followsNothing() {
      return !this.follows;
    },
    ...fields
  };
  h.users.set(chatId, user as unknown as Record<string, unknown>);
  return user;
}

function emit(event: string, ...args: unknown[]) {
  for (const fn of h.handlers.get(event) ?? []) fn(...args);
}

const flush = async () => {
  for (let i = 0; i < 10; i++)
    await new Promise((resolve) => setImmediate(resolve));
};

async function invite(roomId: string, inviter: string) {
  emit("room.invite", roomId, {
    sender: inviter,
    type: "m.room.member",
    state_key: BOT,
    content: { membership: "invite" }
  });
  await flush();
}

async function botJoins(roomId: string) {
  emit("room.join", roomId);
  await vi.advanceTimersByTimeAsync(STABILIZATION_MS);
  await flush();
}

async function memberEvent(
  roomId: string,
  sender: string,
  membership: string,
  waitMs = 0
) {
  emit("room.event", roomId, {
    type: "m.room.member",
    sender,
    event_id: `$${sender}-${membership}`,
    origin_server_ts: Date.now(),
    content: { membership }
  });
  await flush();
  if (waitMs) await vi.advanceTimersByTimeAsync(waitMs);
  await flush();
}

const welcomedIn = (roomId: string) =>
  h.handleIncomingMessage.mock.calls
    .map(([session, text]) => ({
      ...(session as { chatId: string; roomId: string }),
      text
    }))
    .filter((c) => c.roomId === roomId);

const roomWritesFor = (roomId: string) =>
  h.User.updateOne.mock.calls.filter(
    ([, update]) =>
      (update as { $set?: { roomId?: string } }).$set?.roomId === roomId
  );

beforeAll(async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  await import("../apps/matrixApp.ts");
});

afterAll(() => {
  vi.useRealTimers();
});

beforeEach(async () => {
  // Let the previous test's recently-joined markers expire.
  await vi.advanceTimersByTimeAsync(STABILIZATION_MS * 4);
  vi.clearAllMocks();
  h.users.clear();
  h.sessions.length = 0;
});

describe("matrixApp invites", () => {
  it("accepts every invite and joins the room", async () => {
    const room = newRoom();
    await invite(room, "@alice:x");
    expect(h.client.joinRoom).toHaveBeenCalledWith(room);
  });

  it("logs a warning and forgets the inviter when joining fails", async () => {
    const room = newRoom();
    h.client.joinRoom.mockRejectedValueOnce(new Error("forbidden"));
    await invite(room, "@alice:x");
    expect(h.logWarning).toHaveBeenCalledWith(
      "Matrix",
      `Could not join room ${room}`,
      expect.any(Error)
    );

    // A later join that did not come through this invite is not trusted.
    addUser("@alice:x", { roomId: "!old:x" });
    setRoom(room, { "@alice:x": "join" });
    await botJoins(room);
    expect(welcomedIn(room)).toEqual([]);
    expect(h.users.get("@alice:x")?.roomId).toBe("!old:x");
  });
});

describe("matrixApp direct room binding (legitimate DMs)", () => {
  it("welcomes a new user who created the DM and invited the bot", async () => {
    const room = newRoom();
    setRoom(room, { "@alice:x": "join" });
    await invite(room, "@alice:x");
    await botJoins(room);

    expect(welcomedIn(room)).toEqual([
      expect.objectContaining({ chatId: "@alice:x", text: "/start" })
    ]);
    expect(h.client.leaveRoom).not.toHaveBeenCalled();
    expect(h.client.sendMessage).not.toHaveBeenCalled();
  });

  it("rebinds an existing active user to the new DM and shows their follows", async () => {
    const room = newRoom();
    addUser("@alice:x", { roomId: "!old:x" });
    setRoom(room, { "@alice:x": "join" });
    await invite(room, "@alice:x");
    await botJoins(room);

    expect(h.users.get("@alice:x")).toMatchObject({
      roomId: room,
      status: "active"
    });
    expect(welcomedIn(room)).toEqual([
      expect.objectContaining({ chatId: "@alice:x", text: FOLLOWS_LIST })
    ]);
    expect(h.umamiLog).not.toHaveBeenCalled();
  });

  it("reactivates a blocked user who opens a new DM", async () => {
    const room = newRoom();
    addUser("@alice:x", { status: "blocked" });
    setRoom(room, { "@alice:x": "join" });
    await invite(room, "@alice:x");
    await botJoins(room);

    expect(h.users.get("@alice:x")).toMatchObject({
      roomId: room,
      status: "active"
    });
    expect(h.umamiLog).toHaveBeenCalledWith(
      expect.objectContaining({ event: "/user-unblocked-joel" })
    );
  });

  it("sends /start to an existing user who follows nothing", async () => {
    const room = newRoom();
    addUser("@alice:x", { follows: false });
    setRoom(room, { "@alice:x": "join" });
    await invite(room, "@alice:x");
    await botJoins(room);

    expect(welcomedIn(room)).toEqual([
      expect.objectContaining({ chatId: "@alice:x", text: "/start" })
    ]);
  });
});

describe("matrixApp direct room binding (hostile rooms)", () => {
  it("does not bind or message a user who was only invited by someone else", async () => {
    const room = newRoom();
    addUser("@victim:x", { roomId: "!victim-dm:x" });
    // The attacker invited the victim and the bot, then left.
    setRoom(room, { "@victim:x": "invite", "@attacker:x": "leave" });
    await invite(room, "@attacker:x");
    await botJoins(room);

    expect(h.client.leaveRoom).toHaveBeenCalledWith(room);
    expect(h.users.get("@victim:x")?.roomId).toBe("!victim-dm:x");
    expect(roomWritesFor(room)).toEqual([]);
    expect(h.handleIncomingMessage).not.toHaveBeenCalled();
    expect(h.client.sendMessage).not.toHaveBeenCalled();
  });

  it("does not bind an invited-only user even when they are named as the inviter", async () => {
    const room = newRoom();
    addUser("@victim:x", { roomId: "!victim-dm:x" });
    setRoom(room, { "@victim:x": "invite" });
    await invite(room, "@victim:x");
    await botJoins(room);

    expect(h.client.leaveRoom).toHaveBeenCalledWith(room);
    expect(h.users.get("@victim:x")?.roomId).toBe("!victim-dm:x");
    expect(h.handleIncomingMessage).not.toHaveBeenCalled();
  });

  it("leaves without binding when a third party pulls the bot into a room the victim has joined", async () => {
    const room = newRoom();
    addUser("@victim:x", { roomId: "!victim-dm:x" });
    setRoom(room, { "@victim:x": "join", "@attacker:x": "leave" });
    await invite(room, "@attacker:x");
    await botJoins(room);

    expect(h.client.leaveRoom).toHaveBeenCalledWith(room);
    expect(h.users.get("@victim:x")?.roomId).toBe("!victim-dm:x");
    expect(roomWritesFor(room)).toEqual([]);
    expect(h.handleIncomingMessage).not.toHaveBeenCalled();
    expect(h.client.sendMessage).not.toHaveBeenCalled();
  });

  it("leaves a room where the inviter stays with an invited victim", async () => {
    const room = newRoom();
    addUser("@victim:x", { roomId: "!victim-dm:x" });
    setRoom(room, { "@attacker:x": "join", "@victim:x": "invite" });
    await invite(room, "@attacker:x");
    await botJoins(room);

    expect(h.client.sendMessage).toHaveBeenCalledWith(room, {
      msgtype: "m.text",
      body: "JOEL ne permet pas de rejoindre des salons multi-personnes."
    });
    expect(h.client.leaveRoom).toHaveBeenCalledWith(room);
    expect(h.users.get("@victim:x")?.roomId).toBe("!victim-dm:x");
    expect(h.handleIncomingMessage).not.toHaveBeenCalled();
  });

  it("leaves a room with two joined members", async () => {
    const room = newRoom();
    setRoom(room, { "@alice:x": "join", "@bob:x": "join" });
    await invite(room, "@alice:x");
    await botJoins(room);

    expect(h.client.sendMessage).toHaveBeenCalledTimes(1);
    expect(h.client.leaveRoom).toHaveBeenCalledWith(room);
    expect(h.handleIncomingMessage).not.toHaveBeenCalled();
  });

  it("leaves an empty room", async () => {
    const room = newRoom();
    setRoom(room, {});
    await invite(room, "@alice:x");
    await botJoins(room);

    expect(h.client.leaveRoom).toHaveBeenCalledWith(room);
    expect(h.client.sendMessage).not.toHaveBeenCalled();
    expect(h.handleIncomingMessage).not.toHaveBeenCalled();
  });

  it("stays silently in a room joined without a known invite (room upgrade)", async () => {
    const room = newRoom();
    addUser("@alice:x", { roomId: "!old:x" });
    setRoom(room, { "@alice:x": "join" });
    await botJoins(room);

    expect(h.client.leaveRoom).not.toHaveBeenCalled();
    expect(h.users.get("@alice:x")?.roomId).toBe("!old:x");
    expect(h.handleIncomingMessage).not.toHaveBeenCalled();
  });

  it("uses an invite only once", async () => {
    const room = newRoom();
    setRoom(room, { "@alice:x": "join" });
    await invite(room, "@alice:x");
    await botJoins(room);
    expect(welcomedIn(room)).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(STABILIZATION_MS * 4);
    await botJoins(room);
    expect(welcomedIn(room)).toHaveLength(1);
  });
});

describe("matrixApp member events", () => {
  it("does not block a victim who declines an attacker's invite", async () => {
    const room = newRoom();
    addUser("@victim:x", { roomId: "!victim-dm:x" });
    setRoom(room, { "@victim:x": "invite", "@attacker:x": "leave" });
    await invite(room, "@attacker:x");
    await botJoins(room);

    setRoom(room, { "@victim:x": "leave", "@attacker:x": "leave" });
    await memberEvent(room, "@victim:x", "leave");

    expect(h.users.get("@victim:x")).toMatchObject({
      status: "active",
      roomId: "!victim-dm:x"
    });
    expect(h.umamiLogAsync).not.toHaveBeenCalled();
  });

  it("blocks a bound user who leaves their DM, and the bot leaves the empty room", async () => {
    const room = newRoom();
    addUser("@alice:x", { roomId: room });
    setRoom(room, { "@alice:x": "leave" });
    await memberEvent(room, "@alice:x", "leave");

    const alice = h.users.get("@alice:x");
    expect(alice?.status).toBe("blocked");
    expect(alice?.roomId).toBeUndefined();
    expect(h.umamiLogAsync).toHaveBeenCalledWith(
      expect.objectContaining({ event: "/user-blocked-joel" })
    );
    expect(h.client.leaveRoom).toHaveBeenCalledWith(room);
  });

  it("leaves a room once only pending invites remain", async () => {
    const room = newRoom();
    setRoom(room, { "@someone:x": "leave", "@pending:x": "invite" });
    await memberEvent(room, "@someone:x", "leave");

    expect(h.client.leaveRoom).toHaveBeenCalledWith(room);
  });

  it("stays in a room while a joined member remains", async () => {
    const room = newRoom();
    setRoom(room, { "@someone:x": "leave", "@alice:x": "join" });
    await memberEvent(room, "@someone:x", "leave");

    expect(h.client.leaveRoom).not.toHaveBeenCalled();
  });

  it("binds the user who joins a room the bot is already in", async () => {
    const room = newRoom();
    addUser("@alice:x", { roomId: "!old:x" });
    setRoom(room, { "@alice:x": "join" });
    await memberEvent(room, "@alice:x", "join", STABILIZATION_MS);

    expect(h.users.get("@alice:x")?.roomId).toBe(room);
    expect(welcomedIn(room)).toEqual([
      expect.objectContaining({ chatId: "@alice:x", text: FOLLOWS_LIST })
    ]);
  });

  it("leaves when a join makes the room multi-person, counting pending invites", async () => {
    const room = newRoom();
    setRoom(room, { "@alice:x": "join", "@bob:x": "invite" });
    await memberEvent(room, "@alice:x", "join", STABILIZATION_MS);

    expect(h.client.leaveRoom).toHaveBeenCalledWith(room);
    expect(h.handleIncomingMessage).not.toHaveBeenCalled();
  });

  it("ignores member joins right after the bot joined the room", async () => {
    const room = newRoom();
    setRoom(room, { "@alice:x": "join" });
    await invite(room, "@alice:x");
    emit("room.join", room);
    await memberEvent(room, "@alice:x", "join", STABILIZATION_MS);

    // Only the room.join welcome, not a second one from the member event.
    expect(welcomedIn(room)).toHaveLength(1);
  });
});

describe("matrixApp messages", () => {
  it("handles a message as coming from its sender in that room", async () => {
    const room = newRoom();
    emit("room.event", room, {
      type: "m.room.message",
      sender: "@alice:x",
      event_id: "$msg",
      origin_server_ts: Date.now(),
      content: { body: "hello" }
    });
    await flush();

    expect(h.handleIncomingMessage).toHaveBeenCalledWith(
      expect.objectContaining({ chatId: "@alice:x", roomId: room }),
      "hello",
      expect.anything()
    );
  });

  it("handles a reaction only when it is one of JOEL's buttons", async () => {
    const room = newRoom();
    for (const key of ["👍", FOLLOWS_LIST])
      emit("room.event", room, {
        type: "m.reaction",
        sender: "@alice:x",
        event_id: `$${key}`,
        origin_server_ts: Date.now(),
        content: { "m.relates_to": { rel_type: "m.annotation", key } }
      });
    await flush();

    expect(welcomedIn(room).map((c) => c.text)).toEqual([FOLLOWS_LIST]);
  });

  it("ignores the bot's own messages", async () => {
    emit("room.event", newRoom(), {
      type: "m.room.message",
      sender: BOT,
      event_id: "$own",
      origin_server_ts: Date.now(),
      content: { body: "hello" }
    });
    await flush();

    expect(h.handleIncomingMessage).not.toHaveBeenCalled();
  });
});
