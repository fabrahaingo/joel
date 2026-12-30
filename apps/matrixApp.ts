import "dotenv/config";
import { isKeyboardLabel } from "../entities/Keyboard.ts";
import {
  AutojoinUpgradedRoomsMixin,
  MatrixClient,
  RustSdkCryptoStorageProvider,
  SimpleFsStorageProvider
} from "matrix-bot-sdk";
import { closePollMenu, MatrixSession } from "../entities/MatrixSession.ts";
import umami from "../utils/umami.ts";
import { mongodbConnect, mongodbDisconnect } from "../db.ts";
import { startDailyNotificationJobs } from "../notifications/notificationScheduler.ts";
import User from "../models/User.ts";
import {
  migrateUpgradedRoom,
  RoomCreateEvent
} from "../utils/matrixRoomUpgrade.ts";
import { IUser } from "../types.ts";
import { KEYBOARD_KEYS } from "../entities/Keyboard.ts";
import {
  flushDebugLogs,
  logError,
  logTelegramDebugStatus,
  logWarning
} from "../utils/debugLogger.ts";
import {
  isBlankEnv,
  missingEnvVars,
  parseBooleanEnv
} from "../utils/env.utils.ts";
import { configureMatrixLogging } from "../utils/matrixLogService.ts";
import {
  attachSyncHealth,
  createSyncHealth,
  SyncingClient
} from "../utils/matrixSyncHealth.ts";
import { handleIncomingMessage } from "../utils/messageWorkflow.ts";
import { mongoProbe, startHealthServer } from "../utils/healthServer.ts";
import { healthPort } from "../utils/healthProbe.ts";
import {
  classifyDirectRoom,
  partitionRoomMembers,
  RoomMemberStateEvent,
  RoomMembers
} from "../utils/matrixRoomMembership.ts";
// Persist sync token + crypto state
import fs from "node:fs";
import { StoreType } from "@matrix-org/matrix-sdk-crypto-nodejs";

const { MATRIX_HOME_URL, MATRIX_BOT_TOKEN, MATRIX_BOT_TYPE } = process.env;
if (
  isBlankEnv(MATRIX_HOME_URL) ||
  isBlankEnv(MATRIX_BOT_TOKEN) ||
  isBlankEnv(MATRIX_BOT_TYPE)
) {
  const missing = missingEnvVars({
    MATRIX_HOME_URL,
    MATRIX_BOT_TOKEN,
    MATRIX_BOT_TYPE
  });
  console.log(
    `Matrix: env is not set (missing: ${missing.join(", ")}), bot did not start \u{1F6A9}`
  );
  process.exit(0);
}

if (!["Matrix", "Tchap"].some((m) => m === MATRIX_BOT_TYPE)) {
  console.log(
    `Matrix: MATRIX_BOT_TYPE set to ${MATRIX_BOT_TYPE} ! Only Matrix and Tchap modes are allowed for matrix apps`
  );
  process.exit(1);
}
const matrixApp = MATRIX_BOT_TYPE as "Matrix" | "Tchap";

// Summarize the SDK's own output before it emits anything: unconfigured, it
// prints whole error bodies and untagged lines shared with the other bots.
configureMatrixLogging(matrixApp);
logTelegramDebugStatus();

// Global constant to check if encryption is enabled for the bot
export const MATRIX_ENCRYPTION_ENABLED = parseBooleanEnv(
  process.env.MATRIX_ENCRYPTION_ENABLED,
  true
);

if (MATRIX_ENCRYPTION_ENABLED) {
  console.log(`${matrixApp}: \u{1F512} Encryption is ENABLED for the bot `);
} else {
  console.log(`${matrixApp}: ⚠️ Encryption is DISABLED for the bot`);
}

// Constants for room.join handler
const ROOM_STATE_STABILIZATION_DELAY = 1000; // ms to wait for room state to stabilize
const DEFAULT_LANGUAGE = "fr"; // default language for new users
const MULTI_PERSON_ROOM_MESSAGE =
  "JOEL ne permet pas de rejoindre des salons multi-personnes.";

fs.mkdirSync("matrix", { recursive: true });
const storageProvider = new SimpleFsStorageProvider("matrix/matrix-bot.json");
const cryptoProvider = MATRIX_ENCRYPTION_ENABLED
  ? new RustSdkCryptoStorageProvider("matrix/matrix-crypto", StoreType.Sqlite)
  : undefined;

// Use the access token you got from login or registration above.
const client = MATRIX_ENCRYPTION_ENABLED
  ? new MatrixClient(
      "https://" + MATRIX_HOME_URL,
      MATRIX_BOT_TOKEN,
      storageProvider,
      cryptoProvider
    )
  : new MatrixClient(
      "https://" + MATRIX_HOME_URL,
      MATRIX_BOT_TOKEN,
      storageProvider
    );

// The sync loop retries forever and only writes to the SDK logger, so without
// this an outage is invisible outside stdout.
const syncHealth = createSyncHealth(matrixApp);
attachSyncHealth(client as unknown as SyncingClient, syncHealth);

// Who invited the bot to each room it is joining, read by the room.join handler.
const roomInviters = new Map<string, string>();

client.on(
  "room.invite",
  (roomId: string, inviteEvent: { sender?: string }) =>
    void (async () => {
      if (inviteEvent.sender != null)
        roomInviters.set(roomId, inviteEvent.sender);
      try {
        await client.joinRoom(roomId);
      } catch (error) {
        roomInviters.delete(roomId);
        await logWarning(matrixApp, `Could not join room ${roomId}`, error);
      }
    })()
);
AutojoinUpgradedRoomsMixin.setupOnClient(client); // optional but nice to have

// Before we start the bot, register our command handler
client.on("room.event", handleCommand);

// Migrate the users of a room once its upgrade completes
client.on(
  "room.upgraded",
  (newRoomId: string, createEvent: RoomCreateEvent) =>
    void migrateUpgradedRoom(client, matrixApp, newRoomId, createEvent).catch(
      (error: unknown) =>
        logWarning(matrixApp, `Room upgrade to ${newRoomId} failed`, error)
    )
);

// Handle bot being invited to a new room
client.on("room.join", (roomId: string) => {
  // Mark this room as recently joined to avoid duplicate welcome messages
  // from processing stale m.room.member events
  recentlyJoinedRooms.add(roomId);
  setTimeout(() => {
    recentlyJoinedRooms.delete(roomId);
  }, ROOM_STATE_STABILIZATION_DELAY * 3);
  void (async () => {
    try {
      // Wait a moment for room state to stabilize
      await new Promise((resolve) =>
        setTimeout(resolve, ROOM_STATE_STABILIZATION_DELAY)
      );

      const inviter = roomInviters.get(roomId);
      roomInviters.delete(roomId);
      const verdict = classifyDirectRoom(await getRoomMembers(roomId), inviter);

      if (verdict.kind === "empty") {
        console.log(`${matrixApp}: leaving empty room ${roomId}`);
        await client.leaveRoom(roomId);
        return;
      }

      if (verdict.kind === "multi") {
        console.log(
          `${matrixApp}: leaving room ${roomId} because it has more than one member besides the bot`
        );
        await client.sendMessage(roomId, {
          msgtype: "m.text",
          body: MULTI_PERSON_ROOM_MESSAGE
        });
        await client.leaveRoom(roomId);
        return;
      }

      if (verdict.kind === "unverified") {
        if (inviter != null) {
          console.log(
            `${matrixApp}: leaving room ${roomId} because ${inviter} invited the bot to a room owned by someone else`
          );
          await client.leaveRoom(roomId);
        }
        // Without a known inviter (room upgrade, restart), the room is kept but
        // not bound: the user's next message binds it through loadUser.
        return;
      }

      const otherUserId = verdict.userId;

      // Check if user already exists in database
      const previousUser: IUser | null = await User.findOne({
        messageApp: matrixApp,
        chatId: otherUserId
      });
      // Prepare welcome message
      let msgText: string;
      if (previousUser != null) {
        // Existing user
        if (previousUser.status === "blocked") {
          await User.updateOne(
            { _id: previousUser._id },
            { $set: { status: "active", roomId: roomId } }
          );
          umami.log({
            event: "/user-unblocked-joel",
            messageApp: matrixApp,
            hasAccount: true
          });
        } else {
          // Update room ID for active user
          await User.updateOne(
            { _id: previousUser._id },
            { $set: { roomId: roomId } }
          );
        }
        msgText = !previousUser.followsNothing()
          ? KEYBOARD_KEYS.FOLLOWS_LIST.key.text
          : "/start";
      } else {
        // New user - send welcome message
        msgText = "/start";
      }

      // Create a session and send the welcome message
      const matrixSession = new MatrixSession(
        matrixApp,
        client,
        otherUserId,
        roomId,
        DEFAULT_LANGUAGE,
        new Date()
      );

      await handleIncomingMessage(matrixSession, msgText, {
        errorContext: "Error sending welcome message"
      });

      console.log(
        `${matrixApp}: Sent welcome message to ${otherUserId} in room ${roomId}`
      );
    } catch (error) {
      await logError(matrixApp, "Error in room.join handler", error);
    }
  })();
});

let serverUserId: string | undefined;

async function ensureServerUserId() {
  serverUserId ??= await client.getUserId();
  return serverUserId;
}

async function getRoomMembers(roomId: string): Promise<RoomMembers> {
  const stateEvents = (await client.getRoomState(
    roomId
  )) as RoomMemberStateEvent[];
  return partitionRoomMembers(stateEvents, await ensureServerUserId());
}

async function getOtherMemberCount(roomId: string) {
  const { joined, invited } = await getRoomMembers(roomId);
  return joined.length + invited.length;
}

/**
 * Check if a room has no joined member besides the bot and leave if so. Pending
 * invites do not keep the bot in a room.
 * @returns true if the room was empty and the bot left, false otherwise
 */
async function leaveIfEmptyRoom(roomId: string): Promise<boolean> {
  try {
    const { joined } = await getRoomMembers(roomId);
    if (joined.length === 0) {
      console.log(`${matrixApp}: leaving empty room ${roomId}`);
      await client.leaveRoom(roomId);
      return true;
    }
    return false;
  } catch (error) {
    await logWarning(
      matrixApp,
      `Could not check if room ${roomId} is empty`,
      error
    );
    return false;
  }
}

// Track rooms the bot just joined to avoid processing stale member events
const recentlyJoinedRooms = new Set<string>();

await (async function () {
  // Register stopper
  let shuttingDown = false;
  let healthServer: ReturnType<typeof startHealthServer> | undefined;
  try {
    const shutdown = async (signal: string) => {
      if (shuttingDown) return;
      shuttingDown = true;

      console.log(`${matrixApp}: Received ${signal}, shutting down...`);

      try {
        // Stop starting new work
        client.stop(); // sets stopSyncing=true (not async)
        healthServer?.close();
        // Deliver the analytics events and alerts still in flight.
        await Promise.all([umami.flush(), flushDebugLogs()]);

        // Close DB cleanly
        await mongodbDisconnect();

        // Let stdout flush naturally; do not force-exit yet
        process.exitCode = 0;
      } catch (error) {
        await logError(matrixApp, `Error during ${signal} shutdown`, error);
        process.exitCode = 1;
      }

      // Safety net: if something keeps the event loop alive, force exit.
      setTimeout(() => process.exit(process.exitCode ?? 1), 10_000).unref();
    };

    for (const sig of ["SIGINT", "SIGTERM"] as const) {
      process.once(sig, () => {
        void shutdown(sig);
      });
    }

    // Start the bot by connecting to MongoDB
    await mongodbConnect();

    // Now that everything is set up, start the bot. This will start the sync loop and run until killed.
    serverUserId = await client.getUserId();
    await client.start();

    console.log("Bot device ID:", client.crypto.clientDeviceId);
    console.log("Bot ed25519 fingerprint:", client.crypto.clientDeviceEd25519);

    const messageOptions =
      matrixApp === "Matrix"
        ? { matrixClient: client }
        : { tchapClient: client };

    startDailyNotificationJobs([matrixApp], messageOptions);

    healthServer = startHealthServer(
      matrixApp,
      healthPort("matrix", process.env),
      {
        mongo: mongoProbe,
        sync: () =>
          syncHealth.isHealthy()
            ? { ok: true }
            : { ok: false, detail: "matrix sync outage" }
      }
    );

    console.log(`${matrixApp}: JOEL started successfully \u{2705}`);
  } catch (error) {
    await logError(matrixApp, "Failed to start app", error);
    // Mongoose keeps the event loop alive, so returning here would leave a
    // process that syncs nothing and schedules no notifications while the
    // container still reports as healthy.
    process.exitCode = 1;
    await mongodbDisconnect().catch(() => undefined);
    process.exit(1);
  }
})();

interface MatrixRoomEvent {
  type: string;
  sender: string;
  event_id: string;
  origin_server_ts?: number; // ms since Unix epoch
  content: {
    body?: string;
    "m.relates_to"?: {
      rel_type: string;
      event_id?: string;
      key?: string;
      "m.in_reply_to"?: { event_id: string };
    };
    membership?: string;
    "org.matrix.msc3381.poll.response"?: { answers?: string[] };
    "m.poll.response"?: { answers?: string[] };
  };
}

// This is the command handler we registered a few lines up
function handleCommand(roomId: string, event: MatrixRoomEvent) {
  void (async () => {
    try {
      // Ensure serverUserId is initialized
      const botUserId = await ensureServerUserId();

      // ignore message from itself
      if (event.sender === botUserId) return;

      let msgText: string | undefined;
      switch (event.type) {
        case "m.room.message":
          // Send read receipt in parallel (don't await)
          void client.sendReadReceipt(roomId, event.event_id);
          msgText = event.content.body;
          break;

        case "m.reaction": {
          // Buttons are reactions carrying a label; any other emoji is just a
          // reaction to the message.
          const key = event.content["m.relates_to"]?.key;
          if (key == null || !isKeyboardLabel(key)) return;
          msgText = key;
          break;
        }

        case "m.poll.response":
        case "org.matrix.msc3381.poll.response": {
          const eventId = event.content["m.relates_to"]?.event_id;
          if (eventId != null) await closePollMenu(client, roomId, eventId);
          const payload =
            event.content["m.poll.response"] ??
            event.content["org.matrix.msc3381.poll.response"];
          msgText = payload?.answers?.[0];
          break;
        }

        case "m.room.member": {
          if (event.content.membership === "leave") {
            const user: IUser | null = await User.findOne({
              messageApp: matrixApp,
              roomId: roomId,
              chatId: event.sender
            });
            if (user != null) {
              // If a user has left the room, mark him as blocked
              if (user.status === "active") {
                await User.updateOne(
                  { _id: user._id },
                  { $set: { status: "blocked" }, $unset: { roomId: 1 } },
                  { runValidators: true }
                );
                await umami.logAsync({
                  event: "/user-blocked-joel",
                  messageApp: matrixApp,
                  hasAccount: true
                });
              }
            }

            // Leave if room is now empty
            await leaveIfEmptyRoom(roomId);

            return;
          } else if (event.content.membership === "join") {
            // Skip if the bot itself is joining - this prevents duplicate welcome messages
            // as the room.join handler already processes bot joins
            if (event.sender === botUserId) {
              return;
            }

            // Wait a moment for room state to stabilize
            await new Promise((resolve) =>
              setTimeout(resolve, ROOM_STATE_STABILIZATION_DELAY)
            );

            // Skip if this room was recently joined by the bot to avoid processing
            // stale member events that would trigger duplicate welcome messages
            if (recentlyJoinedRooms.has(roomId)) {
              console.log(
                `${matrixApp}: Skipping member join event in recently joined room ${roomId}`
              );
              return;
            }

            // leave non-direct rooms when a new member joins
            try {
              const otherMemberCount = await getOtherMemberCount(roomId);
              if (otherMemberCount > 1) {
                console.log(
                  `${matrixApp}: leaving room ${roomId} because it has ${String(otherMemberCount)} members besides the bot`
                );
                await client.sendMessage(roomId, {
                  msgtype: "m.text",
                  body: "JOEL ne permet pas de rejoindre des salons multi-personnes."
                });
                await client.leaveRoom(roomId);
                return;
              } else {
                // only 1 other person in the room
                const previousUser: IUser | null = await User.findOne({
                  messageApp: matrixApp,
                  chatId: event.sender
                });
                if (previousUser != null) {
                  // If a user has joined the room, mark him as active
                  if (previousUser.status === "blocked") {
                    await User.updateOne(
                      { _id: previousUser._id },
                      { $set: { status: "active", roomId: roomId } }
                    );
                    umami.log({
                      event: "/user-unblocked-joel",
                      messageApp: matrixApp,
                      hasAccount: true
                    });
                  } else {
                    // Update room ID for active user
                    await User.updateOne(
                      { _id: previousUser._id },
                      { $set: { roomId: roomId } }
                    );
                  }
                  if (!previousUser.followsNothing())
                    msgText = KEYBOARD_KEYS.FOLLOWS_LIST.key.text;
                  else msgText = "/start";
                } else msgText = "/start"; // Send the welcome message to the new member
                break;
              }
            } catch {
              console.log(
                `Error checking member count on member join room ${roomId}`
              );
              return;
            }
          } else return;
        }
      }
      if (msgText == null) return;

      // ignore server-notices user; actual ID varies by server (@server:domain or @_server:domain)
      if (/^@_?server:/.test(event.sender)) {
        await logWarning(
          matrixApp,
          `${matrixApp}: message from the server: ${msgText}`
        );
        if (event.type === "m.room.message")
          await client.sendReadReceipt(roomId, event.event_id);
        return;
      }

      if (event.origin_server_ts == null) {
        await logError(matrixApp, "Missing origin_server_ts in received event");
        return;
      }

      const receivedMessageTime = new Date(event.origin_server_ts); // Matrix provides ms epoch

      try {
        const matrixSession = new MatrixSession(
          matrixApp,
          client,
          event.sender,
          roomId,
          "fr",
          receivedMessageTime
        );

        await handleIncomingMessage(matrixSession, msgText, {
          errorContext: "Error processing command"
        });
      } catch (error) {
        await logError(matrixApp, "Error in handleIncomingMessage", error);
      }
    } catch (error) {
      await logError(matrixApp, "Error in event handler setup", error);
    }
  })();
}
