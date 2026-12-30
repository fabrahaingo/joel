import { EventEmitter } from "node:events";
import { KEYBOARD_KEYS } from "../entities/Keyboard.ts";

// sourceUuid is the sender's Signal account id. It stays the same when they
// change, hide or share their phone number.
export interface SignalSender {
  sourceNumber?: string | null;
  sourceUuid?: string | null;
}

export interface SignalEnvelopeMessage {
  envelope: SignalSender & {
    /** When the sender's device sent it, in ms since the Unix epoch. */
    timestamp?: number;
    dataMessage?: { message?: string };
  };
}

// Minimal surface of the global WebSocket the adapter relies on. Lets tests
// inject a fake without a real socket.
export interface WebSocketLike {
  addEventListener(type: string, cb: (ev: { data?: unknown }) => void): void;
  close(): void;
}

const RECONNECT_BASE_MS = 1_000;
const RECONNECT_MAX_MS = 30_000;
const CONNECT_TIMEOUT_MS = 30_000;
// The REST API waits for signal-cli without any bound of its own. A first send
// to a contact (key exchange) can take tens of seconds.
const REQUEST_TIMEOUT_MS = 60_000;
// Below the 5 s the container healthcheck allows.
const ACCOUNT_CHECK_TIMEOUT_MS = 3_000;
const LINK_POLL_INTERVAL_MS = 5_000;
// If signal-cli restarts on its own, the REST API keeps this socket open without
// renewing the receive subscription behind it, and nothing reports it. Messages
// then wait on Signal's servers until a new socket subscribes again.
const SOCKET_RENEWAL_MS = 10 * 60_000;
// A frozen peer never confirms a close: past this, the socket counts as closed.
const SOCKET_CLOSE_GRACE_MS = 5_000;
// Cap on tracked polls so a long-running bot never leaks registry entries.
const MAX_TRACKED_POLLS = 200;

// A poll vote as it arrives on the receive stream. The vote carries the option
// index, not the label; the label is recovered from the poll registry.
export interface SignalPollVote extends SignalSender {
  timestamp?: number;
  targetSentTimestamp: string;
  optionIndexes: number[];
}

export class SignalApiError extends Error {
  readonly status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }

  /** Signal throttles the bot's account: retrying at once makes it worse. */
  get isRateLimited(): boolean {
    return this.status === 429;
  }
}

/** The sender's Signal account id: JOEL's chatId, also accepted as recipient. */
export function signalSenderId(sender: SignalSender): string | null {
  const { sourceUuid } = sender;
  return sourceUuid == null || sourceUuid === "" ? null : sourceUuid;
}

interface SignalFrameEnvelope extends SignalSender {
  timestamp?: number;
  dataMessage?: {
    message?: string | null;
    groupInfo?: unknown;
    pollVote?: { targetSentTimestamp?: number; optionIndexes?: number[] };
    sticker?: unknown;
    attachments?: unknown[];
    contacts?: unknown[];
  };
}

// Envelope of a receive frame carrying a one-to-one data message, or null.
// Group messages are left out: JOEL only talks in private conversations.
function parseDirectEnvelope(data: unknown): SignalFrameEnvelope | null {
  if (typeof data !== "string") return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(data);
  } catch {
    return null;
  }
  const env = (parsed as { envelope?: SignalFrameEnvelope } | null)?.envelope;
  if (env?.dataMessage == null || env.dataMessage.groupInfo != null)
    return null;
  return signalSenderId(env) == null ? null : env;
}

// Parse a signal-cli-rest-api receive frame into the envelope shape the bot
// consumes. A sticker, attachment or contact card sent without text gives an
// empty message. Returns null for anything the sender did not write as a
// message (receipts, typing, sync, reactions, poll votes, group messages,
// malformed frames).
export function parseSignalFrame(data: unknown): SignalEnvelopeMessage | null {
  const env = parseDirectEnvelope(data);
  if (env?.dataMessage == null) return null;
  const { message, sticker, attachments, contacts } = env.dataMessage;
  if (message != null) return { envelope: env } as SignalEnvelopeMessage;
  if (sticker == null && !attachments?.length && !contacts?.length) return null;
  return {
    envelope: { ...env, dataMessage: { ...env.dataMessage, message: "" } }
  };
}

// Parse a poll vote frame. Returns null unless the frame is a well-formed vote
// for at least one option: withdrawing a vote arrives as an empty selection.
export function parsePollVote(data: unknown): SignalPollVote | null {
  const env = parseDirectEnvelope(data);
  const vote = env?.dataMessage?.pollVote;
  if (
    env == null ||
    vote?.targetSentTimestamp == null ||
    !Array.isArray(vote.optionIndexes) ||
    vote.optionIndexes.length === 0
  ) {
    return null;
  }
  return {
    sourceNumber: env.sourceNumber,
    sourceUuid: env.sourceUuid,
    timestamp: env.timestamp,
    targetSentTimestamp: String(vote.targetSentTimestamp),
    optionIndexes: vote.optionIndexes
  };
}

async function throwApiError(action: string, res: Response): Promise<never> {
  const body = await res.text().catch(() => "");
  throw new SignalApiError(
    `signal-cli-rest-api ${action} failed: ${String(res.status)} ${res.statusText} ${body}`.trim(),
    res.status
  );
}

export class SignalRestClient extends EventEmitter {
  private readonly apiUrl: string;
  private readonly wsUrl: string;
  private readonly phoneNumber: string;
  private readonly wsFactory: (url: string) => WebSocketLike;
  private ws: WebSocketLike | null = null;
  private socketOpen = false;
  private settleConnect: (() => void) | null = null;
  private reconnectAttempts = 0;
  private intentionalShutdown = false;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  // Poll timestamp -> the recipient and ordered answer labels, so an incoming
  // vote (which carries only the option index) can be resolved back to a label.
  private readonly pollRegistry = new Map<
    string,
    { recipient: string; answers: string[] }
  >();

  constructor(
    apiUrl: string,
    phoneNumber: string,
    wsFactory: (url: string) => WebSocketLike = (url) => new WebSocket(url)
  ) {
    super();
    this.apiUrl = apiUrl.replace(/\/+$/, "");
    this.phoneNumber = phoneNumber;
    this.wsFactory = wsFactory;
    const wsBase = this.apiUrl.replace(/^http/, "ws"); // http->ws, https->wss
    this.wsUrl = `${wsBase}/v1/receive/${phoneNumber}`;
  }

  /** True while the receive WebSocket is open. */
  get isConnected(): boolean {
    return this.socketOpen;
  }

  /** True once disconnect() was called, until the next connect(). */
  get isDisconnected(): boolean {
    return this.intentionalShutdown;
  }

  /**
   * Whether the daemon holds the bot's account. The receive WebSocket opens
   * even without one, so an open socket alone does not prove the bot works.
   */
  async isAccountLinked(): Promise<boolean> {
    const res = await fetch(`${this.apiUrl}/v1/accounts`, {
      signal: AbortSignal.timeout(ACCOUNT_CHECK_TIMEOUT_MS)
    });
    if (!res.ok) await throwApiError("account list", res);
    const accounts = (await res.json()) as { number?: string }[];
    return accounts.some(({ number }) => number === this.phoneNumber);
  }

  /**
   * Resolves true once the account is linked, false if disconnect() is called
   * first. In the daemon's manual receive mode, a socket opened for an account
   * it does not hold never delivers anything, so connect() must come after.
   */
  async waitUntilLinked(onWaiting: () => void): Promise<boolean> {
    let notified = false;
    while (!this.intentionalShutdown) {
      if (await this.isAccountLinked().catch(() => false))
        return !this.intentionalShutdown;
      if (!notified) onWaiting();
      notified = true;
      await new Promise((resolve) =>
        setTimeout(resolve, LINK_POLL_INTERVAL_MS)
      );
    }
    return false;
  }

  /** Resolves once the socket is open, or when disconnect() is called first. */
  connect(): Promise<void> {
    this.intentionalShutdown = false;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error("Signal rest-api WebSocket connect timed out"));
      }, CONNECT_TIMEOUT_MS);
      if (typeof timer.unref === "function") timer.unref();
      this.settleConnect = () => {
        clearTimeout(timer);
        this.settleConnect = null;
        resolve();
      };
      this.openSocket();
    });
  }

  private openSocket(): void {
    const ws = this.wsFactory(this.wsUrl);
    this.ws = ws;
    let ended = false;
    let renewalTimer: ReturnType<typeof setTimeout> | undefined;
    const onEnd = () => {
      if (ended) return;
      ended = true;
      clearTimeout(handshakeTimer);
      clearTimeout(renewalTimer);
      this.ws = null;
      this.socketOpen = false;
      if (!this.intentionalShutdown) this.scheduleReconnect();
    };
    // A daemon that accepts the connection but never answers the handshake
    // would otherwise leave the bot waiting on this socket forever.
    const handshakeTimer = setTimeout(() => {
      ws.close();
      onEnd();
    }, CONNECT_TIMEOUT_MS);
    if (typeof handshakeTimer.unref === "function") handshakeTimer.unref();
    ws.addEventListener("open", () => {
      if (ended) return;
      clearTimeout(handshakeTimer);
      this.socketOpen = true;
      renewalTimer = setTimeout(() => {
        ws.close();
        setTimeout(onEnd, SOCKET_CLOSE_GRACE_MS);
      }, SOCKET_RENEWAL_MS);
      if (typeof renewalTimer.unref === "function") renewalTimer.unref();
      this.reconnectAttempts = 0;
      this.settleConnect?.();
    });
    ws.addEventListener("message", (ev: { data?: unknown }) => {
      const parsed = parseSignalFrame(ev.data);
      if (parsed) {
        this.emit("message", parsed);
        return;
      }
      const vote = parsePollVote(ev.data);
      if (vote) this.handlePollVote(vote);
    });
    ws.addEventListener("close", onEnd);
    // 'error' is followed by 'close'; reconnection is handled there.
    ws.addEventListener("error", () => undefined);
  }

  private scheduleReconnect(): void {
    const delay = Math.min(
      RECONNECT_BASE_MS * 2 ** this.reconnectAttempts,
      RECONNECT_MAX_MS
    );
    this.reconnectAttempts += 1;
    this.reconnectTimer = setTimeout(() => {
      if (!this.intentionalShutdown) this.openSocket();
    }, delay);
    if (typeof this.reconnectTimer.unref === "function") {
      this.reconnectTimer.unref();
    }
  }

  /** The message is in the "styled" format: see markdown2SignalStyled. */
  async sendMessage(recipient: string, message: string): Promise<void> {
    const res = await fetch(`${this.apiUrl}/v2/send`, {
      method: "POST",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        number: this.phoneNumber,
        recipients: [recipient],
        message,
        text_mode: "styled"
      })
    });
    if (!res.ok) await throwApiError("send", res);
  }

  // Send a native Signal poll and remember its answers so an incoming vote can
  // be mapped back to a label. Returns the poll timestamp (its id).
  async createPoll(
    recipient: string,
    question: string,
    answers: string[]
  ): Promise<string> {
    const res = await fetch(`${this.apiUrl}/v1/polls/${this.phoneNumber}`, {
      method: "POST",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        recipient,
        question,
        answers,
        allow_multiple_selections: false
      })
    });
    if (!res.ok) await throwApiError("poll create", res);
    const { timestamp } = (await res.json()) as { timestamp: string };
    // Evict the oldest entry if the registry is full (insertion order).
    if (this.pollRegistry.size >= MAX_TRACKED_POLLS) {
      const oldest = this.pollRegistry.keys().next().value;
      if (oldest !== undefined) this.pollRegistry.delete(oldest);
    }
    this.pollRegistry.set(timestamp, { recipient, answers });
    return timestamp;
  }

  // Show the "…is typing" indicator to a recipient. Signal clears it on the
  // next message or after its own timeout, so no explicit stop is needed.
  async sendTyping(recipient: string): Promise<void> {
    const res = await fetch(
      `${this.apiUrl}/v1/typing-indicator/${this.phoneNumber}`,
      {
        method: "PUT",
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ recipient })
      }
    );
    if (!res.ok) await throwApiError("typing", res);
  }

  async closePoll(recipient: string, pollTimestamp: string): Promise<void> {
    const res = await fetch(`${this.apiUrl}/v1/polls/${this.phoneNumber}`, {
      method: "DELETE",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ recipient, poll_timestamp: pollTimestamp })
    });
    if (!res.ok) await throwApiError("poll close", res);
  }

  // Resolve a vote to its answer label and replay it as a normal inbound
  // message, so the existing command dispatcher handles the selection. Then
  // close the poll so it can't be voted on again.
  private handlePollVote(vote: SignalPollVote): void {
    const entry = this.pollRegistry.get(vote.targetSentTimestamp);
    if (entry == null) {
      // Unknown poll — e.g. one created before a restart, whose answers are no
      // longer in memory. The vote only carries an index, so the choice can't
      // be resolved; surface the main menu so the user isn't left stuck.
      this.emit("message", {
        envelope: {
          sourceNumber: vote.sourceNumber,
          sourceUuid: vote.sourceUuid,
          timestamp: vote.timestamp,
          dataMessage: { message: KEYBOARD_KEYS.MAIN_MENU.key.text }
        }
      } satisfies SignalEnvelopeMessage);
      return;
    }
    const label = entry.answers.find((_, i) => i === vote.optionIndexes[0]);
    if (label == null) return;

    this.emit("message", {
      envelope: {
        sourceNumber: vote.sourceNumber,
        sourceUuid: vote.sourceUuid,
        timestamp: vote.timestamp,
        dataMessage: { message: label }
      }
    } satisfies SignalEnvelopeMessage);

    this.pollRegistry.delete(vote.targetSentTimestamp);
    void this.closePoll(entry.recipient, vote.targetSentTimestamp).catch(
      (err: unknown) => {
        console.error("Signal: failed to close poll", err);
      }
    );
  }

  disconnect(): void {
    this.intentionalShutdown = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.ws) {
      this.ws.close();
      this.ws = null;
    }
    this.socketOpen = false;
    this.settleConnect?.();
  }
}
