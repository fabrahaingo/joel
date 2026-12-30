import { ISession, IUser, MessageApp } from "../types.ts";
import User from "../models/User.ts";
import {
  ExternalMessageOptions,
  loadUser,
  MessageSendingOptionsInternal,
  recordSuccessfulDelivery
} from "./Session.ts";
import umami, { UmamiEvent, UmamiLogger } from "../utils/umami.ts";
import {
  markdown2html,
  markdown2plainText,
  splitText
} from "../utils/text.utils.ts";
import { MatrixClient, MatrixError } from "matrix-bot-sdk";
import { Keyboard, KEYBOARD_KEYS, KeyboardKey } from "./Keyboard.ts";
import { logError } from "../utils/debugLogger.ts";
import { enforceKeyboardLimits } from "../utils/uiLimits.ts";
import {
  chatThrottleKey,
  markSent,
  waitForChatSlot
} from "../utils/chatThrottle.ts";

export const MATRIX_MESSAGE_CHAR_LIMIT = 5000;
// Minimum spacing between two messages to the same user.
const MATRIX_COOL_DOWN_DELAY_MS = 1000;
const DIRECT_ROOM_CACHE_TTL_MS = 5 * 60 * 1000;
const JOINED_ROOMS_CACHE_TTL_MS = 60 * 1000;

// Notification sends in flight at once. Spacing per user and the bot-wide rate
// come from the chat throttle; M_LIMIT_EXCEEDED retries honour the
// homeserver's retry_after_ms.
export const MATRIX_API_SENDING_CONCURRENCY = 1;

const MAX_MESSAGE_RETRY = 5;

const mainMenuKeyboardMatrix: Keyboard = [[KEYBOARD_KEYS.MAIN_MENU.key]];

const fullMenuKeyboard: KeyboardKey[] = [
  KEYBOARD_KEYS.PEOPLE_SEARCH.key,
  KEYBOARD_KEYS.ORGANISATION_FOLLOW.key,
  KEYBOARD_KEYS.FUNCTION_FOLLOW.key,
  KEYBOARD_KEYS.TEXT_SEARCH.key,
  KEYBOARD_KEYS.ENA_INSP_PROMO_SEARCH_LONG_NO_KEYBOARD.key,
  KEYBOARD_KEYS.FOLLOWS_LIST.key,
  KEYBOARD_KEYS.HELP.key
];

interface ExtendedMatrixClient {
  matrix: MatrixClient;
  messageApp: MessageApp;
}

const directRoomCache = new Map<
  string,
  { roomId: string; expiresAt: number }
>();
let joinedRoomsCache: { rooms: Set<string>; expiresAt: number } | undefined =
  undefined;

// Clears the module-level DM-room and joined-rooms caches. Exposed so callers
// (and tests) can force a fresh lookup; without it these process-lived caches
// leak state between independent send flows.
export function resetMatrixSessionCaches(): void {
  directRoomCache.clear();
  joinedRoomsCache = undefined;
}

export class MatrixSession implements ISession {
  messageApp: MessageApp;
  client: ExtendedMatrixClient;
  language_code: string;
  chatId: string;
  roomId: string;
  user: IUser | null | undefined = undefined;
  isReply: boolean | undefined;
  mainMenuKeyboard: Keyboard;
  lastEngagementAt: Date;

  constructor(
    messageApp: "Matrix" | "Tchap",
    client: MatrixClient,
    chatId: string,
    roomId: string,
    language_code: string,
    lastEngagementAt: Date
  ) {
    if (!["Matrix", "Tchap"].some((m) => m === messageApp))
      throw new Error(
        "Only Matrix and Tchap modes are allowed for matrix apps"
      );

    this.messageApp = messageApp;
    this.client = { matrix: client, messageApp };
    this.chatId = chatId;
    this.roomId = roomId;
    this.language_code = language_code;
    this.mainMenuKeyboard = mainMenuKeyboardMatrix;
    this.lastEngagementAt = lastEngagementAt;
  }

  // try to fetch user from db
  async loadUser(): Promise<IUser | null> {
    // Shared loadUser() already syncs a changed roomId (session.roomId is always
    // set for Matrix), so no extra reconciliation is needed here.
    this.user = await loadUser(this);
    return this.user;
  }

  // Force create a user record
  async createUser() {
    this.user = await User.findOrCreate(this);
  }

  sendTypingAction() {
    //await this.telegramBot.sendChatAction(this.chatIdTg, "typing");
  }

  log(args: { event: UmamiEvent; payload?: Record<string, unknown> }) {
    umami.log({
      event: args.event,
      messageApp: this.messageApp,
      payload: args.payload,
      hasAccount: this.user != null
    });
  }

  async sendMessage(
    formattedData: string,
    options?: MessageSendingOptionsInternal
  ): Promise<boolean> {
    const hasAccount = this.user != null;
    return await sendMatrixMessage(
      this.client,
      {
        messageApp: this.messageApp,
        chatId: this.chatId,
        roomId: this.roomId
      },
      formattedData,
      { ...options, useAsyncUmamiLog: false, hasAccount }
    );
  }

  extractMessageAppsOptions(): ExternalMessageOptions {
    switch (this.client.messageApp) {
      case "Matrix":
        return { matrixClient: this.client.matrix };
      case "Tchap":
        return { tchapClient: this.client.matrix };
    }
    const errText = `Unknown matrix message app ${this.client.messageApp}`;
    void logError(this.messageApp, errText);
    throw new Error(errText);
  }
}

export async function sendMatrixMessage(
  client: ExtendedMatrixClient,
  userInfo: {
    messageApp: IUser["messageApp"];
    chatId: IUser["chatId"];
    roomId?: IUser["roomId"];
  },
  message: string,
  options: MessageSendingOptionsInternal,
  retryNumber = 0
): Promise<boolean> {
  const umamiLogger: UmamiLogger = options.useAsyncUmamiLog
    ? umami.logAsync
    : umami.log;
  let keyboard = options.keyboard;
  if (keyboard != null)
    keyboard =
      (await enforceKeyboardLimits(client.messageApp, keyboard)) ??
      mainMenuKeyboardMatrix;
  if (!options.forceNoKeyboard) keyboard ??= mainMenuKeyboardMatrix;

  const mArr = splitText(message, MATRIX_MESSAGE_CHAR_LIMIT);
  let i = 0;
  try {
    let joinedRoomIds: Set<string> | undefined;

    if (!userInfo.roomId) {
      joinedRoomIds = await getJoinedRooms(client.matrix);
    } else if (
      joinedRoomsCache?.expiresAt &&
      joinedRoomsCache.expiresAt > Date.now()
    ) {
      joinedRoomIds = joinedRoomsCache.rooms;
    }

    if (
      userInfo.roomId &&
      joinedRoomIds &&
      !joinedRoomIds.has(userInfo.roomId)
    ) {
      joinedRoomIds = await getJoinedRooms(client.matrix, true);

      try {
        await User.updateOne(
          { messageApp: client.messageApp, chatId: userInfo.chatId },
          { $unset: { roomId: 1 } }
        );
      } catch (updateError) {
        await logError(
          userInfo.messageApp,
          `${userInfo.messageApp}: failed to unset stored room for ${userInfo.chatId}`,
          updateError
        );
      }

      directRoomCache.delete(userInfo.chatId);
      userInfo.roomId = undefined;
    }

    if (!userInfo.roomId) {
      const dmRoomId = await findUserDMRoomId(
        client.matrix,
        userInfo.chatId,
        joinedRoomIds
      );

      if (dmRoomId) {
        try {
          await User.updateOne(
            { messageApp: client.messageApp, chatId: userInfo.chatId },
            { $set: { roomId: dmRoomId } }
          );
        } catch (updateError) {
          await logError(
            userInfo.messageApp,
            `${userInfo.messageApp}: failed to persist DM room for ${userInfo.chatId}`,
            updateError
          );
        }
        userInfo.roomId = dmRoomId;
        directRoomCache.set(userInfo.chatId, {
          roomId: dmRoomId,
          expiresAt: Date.now() + DIRECT_ROOM_CACHE_TTL_MS
        });
      }
    }

    if (!userInfo.roomId) {
      await logError(
        userInfo.messageApp,
        `${userInfo.messageApp}: Could not find DM room for user ${userInfo.chatId}`
      );
      return false;
    }
    const throttleKey = chatThrottleKey(client.messageApp, userInfo.chatId);
    let promptId = "";
    for (; i < mArr.length; i++) {
      // avoid spamming the homeserver
      await waitForChatSlot(throttleKey, MATRIX_COOL_DOWN_DELAY_MS);
      promptId = await client.matrix.sendMessage(userInfo.roomId, {
        msgtype: "m.text",
        body: markdown2plainText(mArr[i]),
        format: "org.matrix.custom.html",
        formatted_body: markdown2html(mArr[i])
      });

      markSent(throttleKey, MATRIX_COOL_DOWN_DELAY_MS);
      umami.log({
        event: "/message-sent",
        messageApp: client.messageApp,
        hasAccount: options.hasAccount
      });
    }
    if (options.separateMenuMessage)
      await sendPollMenu(
        client,
        userInfo.roomId,
        {
          title: KEYBOARD_KEYS.MAIN_MENU.key.text,
          options: fullMenuKeyboard.map((k) => ({ text: k.text }))
        },
        options.hasAccount,
        userInfo.chatId
      );
    else if (keyboard != null) {
      const res = await sendMatrixReactions(
        client,
        userInfo,
        userInfo.roomId,
        keyboard.flat().map((k) => k.text),
        promptId,
        options
      );
      if (!res) return false;
    }
  } catch (error) {
    const retryFunction = async (nextRetryNumber: number) =>
      sendMatrixMessage(
        client,
        userInfo,
        mArr.slice(i).join("\n"),
        options,
        nextRetryNumber
      );
    return handleMatrixAPIErrors(
      error,
      "sendMatrixMessage",
      userInfo.chatId,
      client.messageApp,
      umamiLogger,
      { retryFunction, retryNumber }
    );
  }
  await recordSuccessfulDelivery(client.messageApp, userInfo.chatId);

  return true;
}

interface PollMenu {
  title: string;
  options: { text: string }[];
}

export async function sendPollMenu(
  client: ExtendedMatrixClient,
  roomId: string,
  pollMenu: PollMenu,
  hasAccount?: boolean,
  // Spaces the poll from the previous message to this user when given.
  chatId?: string
): Promise<boolean> {
  if (
    (await enforceKeyboardLimits(client.messageApp, [pollMenu.options])) == null
  )
    return false;

  //const body = fallbackBody(pollMenu.title, pollMenu.options);

  const content = {
    //"org.matrix.msc1767.text": body,
    "org.matrix.msc3381.poll.start": {
      answers: pollMenu.options.map((o) => ({
        id: o.text,
        "org.matrix.msc1767.text": o.text
      })),
      kind: "org.matrix.msc3381.poll.undisclosed",
      max_selections: 1,
      question: {
        "org.matrix.msc1767.text": pollMenu.title
      }
    }
  };

  const throttleKey =
    chatId != null ? chatThrottleKey(client.messageApp, chatId) : undefined;
  if (throttleKey != null)
    await waitForChatSlot(throttleKey, MATRIX_COOL_DOWN_DELAY_MS);
  await client.matrix.sendEvent(
    roomId,
    "org.matrix.msc3381.poll.start",
    content
  );
  if (throttleKey != null) markSent(throttleKey, MATRIX_COOL_DOWN_DELAY_MS);
  umami.log({
    event: "/message-sent",
    messageApp: client.messageApp,
    hasAccount
  });

  return true;
}

export async function closePollMenu(
  matrixClient: MatrixClient,
  roomId: string,
  event_id: string
): Promise<boolean> {
  const content = {
    "org.matrix.msc3381.poll.end": {},
    "m.relates_to": {
      event_id: event_id,
      rel_type: "m.reference"
    },
    "org.matrix.msc1767.text": "Menu non disponible"
  };
  await matrixClient.sendEvent(roomId, "org.matrix.msc3381.poll.end", content);

  return true;
}

async function sendMatrixReactions(
  client: ExtendedMatrixClient,
  userInfo: {
    messageApp: IUser["messageApp"];
    chatId: IUser["chatId"];
  },
  // The caller resolves and verifies the DM room before sending reactions, so it
  // is passed in already-validated rather than re-resolved here.
  roomId: string,
  reactions: string[],
  eventId: string,
  options: MessageSendingOptionsInternal,
  retryNumber = 0
): Promise<boolean> {
  const umamiLogger = options.useAsyncUmamiLog ? umami.logAsync : umami.log;
  let i = 0;
  try {
    for (; i < reactions.length; i++) {
      const content = {
        "m.relates_to": {
          rel_type: "m.annotation",
          event_id: eventId,
          key: reactions[i]
        }
      };
      await client.matrix.sendEvent(roomId, "m.reaction", content);
    }
  } catch (error) {
    const retryFunction = async (nextRetryNumber: number) =>
      sendMatrixReactions(
        client,
        userInfo,
        roomId,
        reactions.slice(i),
        eventId,
        options,
        nextRetryNumber
      );
    return handleMatrixAPIErrors(
      error,
      "sendMatrixReactions",
      userInfo.chatId,
      client.messageApp,
      umamiLogger,
      { retryFunction, retryNumber }
    );
  }
  return true;
}

type DirectRoomData = Record<string, string[]>;

async function getJoinedRooms(
  client: MatrixClient,
  forceRefresh = false
): Promise<Set<string>> {
  const now = Date.now();
  if (
    !forceRefresh &&
    joinedRoomsCache?.expiresAt &&
    joinedRoomsCache.expiresAt > now
  )
    return joinedRoomsCache.rooms;

  const roomIds = await client.getJoinedRooms().catch(() => [] as string[]);

  joinedRoomsCache = {
    rooms: new Set(roomIds),
    expiresAt: now + JOINED_ROOMS_CACHE_TTL_MS
  };

  return joinedRoomsCache.rooms;
}

async function findUserDMRoomId(
  client: MatrixClient,
  userId: string,
  joinedRoomIds?: Set<string>
): Promise<string | undefined> {
  const cached = directRoomCache.get(userId);
  const now = Date.now();
  if (cached?.expiresAt && cached.expiresAt > now) return cached.roomId;

  const data = (await client
    .getAccountData("m.direct")
    .catch(() => ({}))) as DirectRoomData;
  const rooms = Array.isArray(data[userId]) ? data[userId] : [];
  if (!rooms.length) {
    directRoomCache.delete(userId);
    return undefined;
  }

  let joinedRooms = joinedRoomIds;
  joinedRooms ??= await getJoinedRooms(client);

  const matchedRoomId = rooms.find((id) => joinedRooms.has(id));
  if (matchedRoomId !== undefined) {
    directRoomCache.set(userId, {
      roomId: matchedRoomId,
      expiresAt: now + DIRECT_ROOM_CACHE_TTL_MS
    });
    return matchedRoomId;
  }

  directRoomCache.delete(userId);
  return undefined;
}
export async function extractMatrixSession(
  session: ISession,
  userFacingError?: boolean
): Promise<MatrixSession | undefined> {
  if (!["Matrix", "Tchap"].some((m) => m === session.messageApp)) {
    await logError(session.messageApp, "Session is not a MatrixSession");
    if (userFacingError) {
      await session.sendMessage(
        `Cette fonctionnalité n'est pas encore disponible sur ${session.messageApp}`
      );
    }
    return undefined;
  }
  if (!(session instanceof MatrixSession)) {
    await logError(
      session.messageApp,
      "Session messageApp is Matrix, but session is not a MatrixSession"
    );
    return undefined;
  }

  return session;
}

async function handleMatrixAPIErrors(
  error: unknown,
  callerFunctionLabel: string,
  chatId: string,
  messageApp: MessageApp,
  umamiLogger: UmamiLogger,
  // Always supplied by both callers (message + reaction sends).
  retryParameters: {
    retryFunction: (retryNumber: number) => Promise<boolean>;
    retryNumber: number;
  }
): Promise<boolean> {
  const user: IUser | null = await User.findOne({
    messageApp: messageApp,
    chatId: chatId
  }).lean();

  const mError = error as MatrixError | NodeJS.ErrnoException;
  let errCode: string | undefined = undefined;
  if ("errcode" in mError && mError.errcode) {
    errCode = mError.errcode;
  } else if ("code" in mError) {
    errCode = mError.code;
  }

  switch (errCode) {
    case "M_LIMIT_EXCEEDED": {
      if (retryParameters.retryNumber > MAX_MESSAGE_RETRY) {
        await umamiLogger({
          event: "/message-fail-too-many-requests-aborted",
          messageApp
        });
        return false;
      }
      await umamiLogger({
        event: "/message-fail-too-many-requests",
        messageApp
      });
      let retryAfterMs = MATRIX_COOL_DOWN_DELAY_MS;
      if ("retryAfterMs" in mError && mError.retryAfterMs)
        retryAfterMs = mError.retryAfterMs;
      await new Promise((resolve) =>
        setTimeout(
          resolve,
          Math.pow(2, retryParameters.retryNumber) * retryAfterMs
        )
      );
      return await retryParameters.retryFunction(
        retryParameters.retryNumber + 1
      );
    }
    case "M_FORBIDDEN": // user blocked the bot, user left the room ...
      if (user?.status === "active") {
        await User.updateOne(
          { messageApp, chatId },
          { $set: { status: "blocked" } }
        );
        await umamiLogger({
          event: "/user-blocked-joel",
          messageApp: messageApp
        });
        directRoomCache.delete(chatId);
      }
      return false;
    case "ECONNRESET":
    case "EPIPE":
    case "ETIMEDOUT":
    case "ESOCKETTIMEDOUT":
    case "ECONNABORTED":
      if (retryParameters.retryNumber > MAX_MESSAGE_RETRY) {
        await logError(
          messageApp,
          `Error sending ${messageApp} message after ${String(MAX_MESSAGE_RETRY)} retries`,
          error
        );
        return false;
      }
      return await retryParameters.retryFunction(
        retryParameters.retryNumber + 1
      );
  }
  await logError(
    messageApp,
    `Error in ${callerFunctionLabel} to ${chatId}`,
    error
  );
  return false;
}
