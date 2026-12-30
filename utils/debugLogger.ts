import axios, { type AxiosError } from "axios";
import os from "node:os";
import { MessageApp } from "../types.ts";
import umami from "./umami.ts";
import { splitText } from "./text.utils.ts";
import { settleWithin } from "./settleWithin.ts";
import {
  TELEGRAM_COOL_DOWN_DELAY_SECONDS,
  TELEGRAM_MESSAGE_CHAR_LIMIT
} from "../entities/TelegramSession.ts";

type LogLevel = "warning" | "error";

// Bounds each post, so an unreachable Telegram cannot pile up pending alerts.
const DEBUG_POST_TIMEOUT_MS = 5000;

const DEBUG_CHAT_ID = process.env.DEBUG_CHAT_ID;
const TELEGRAM_DEBUG_BOT_TOKEN = process.env.TELEGRAM_DEBUG_BOT_TOKEN;

// Runtime and tooling variables whose values are public words that occur in
// ordinary log text: substituting them turns "started in production mode" into
// "started in <NODE_ENV> mode". Everything not listed here is still redacted,
// so an unrecognized variable is treated as a secret.
const NON_SECRET_ENV_PATTERNS = [
  /^NODE_ENV$/,
  /^NODE_OPTIONS$/,
  /^NODE_VERSION$/,
  /^MATRIX_BOT_TYPE$/,
  /^MATRIX_ENCRYPTION_ENABLED$/,
  /^TZ$/,
  /^LANG$/,
  /^PWD$/,
  /^HOME$/,
  /^PATH$/,
  /^SHELL$/,
  /^TERM$/,
  /^HOSTNAME$/,
  /^npm_/,
  /^VITEST/,
  /^CI$/
];

const isNonSecretEnvKey = (key: string): boolean =>
  NON_SECRET_ENV_PATTERNS.some((pattern) => pattern.test(key));

/**
 * Replaces all `process.env` values (with at least 8 characters) found in the
 * given string with their variable name as a placeholder (e.g. `<TELEGRAM_BOT_TOKEN>`).
 * This prevents accidental secret leakage in logs.
 */
export const sanitizeSecrets = (input: string): string => {
  const entries = Object.entries(process.env)
    .filter(
      (entry): entry is [string, string] =>
        entry[1] != null &&
        entry[1].trim().length >= 8 &&
        !isNonSecretEnvKey(entry[0])
    )
    // Sort by value length descending so longer values are replaced first,
    // avoiding partial replacements when one secret is a prefix of another.
    .sort(([, a], [, b]) => b.length - a.length);

  let result = input;
  for (const [key, value] of entries) {
    // `includes` scans without allocating; the split/join below copies the
    // whole string, which matters on multi-kB payloads.
    if (!result.includes(value)) continue;
    result = result.split(value).join(`<${key}>`);
  }
  return result;
};

// Patch console methods so that all string arguments are sanitized before output,
// preventing secrets from leaking through ad-hoc console.log calls.
const _consoleLog = console.log.bind(console);
const _consoleWarn = console.warn.bind(console);
const _consoleError = console.error.bind(console);
const _consoleInfo = console.info.bind(console);

const sanitizeArg = (arg: unknown): unknown => {
  if (typeof arg === "string") return sanitizeSecrets(arg);
  if (arg instanceof Error) {
    return sanitizeSecrets(
      `${arg.name}: ${arg.message}${arg.stack ? `\n${arg.stack}` : ""}`
    );
  }
  return arg;
};

console.log = (...args: unknown[]) => {
  _consoleLog(...args.map(sanitizeArg));
};
console.warn = (...args: unknown[]) => {
  _consoleWarn(...args.map(sanitizeArg));
};
console.error = (...args: unknown[]) => {
  _consoleError(...args.map(sanitizeArg));
};
console.info = (...args: unknown[]) => {
  _consoleInfo(...args.map(sanitizeArg));
};

const describeRequestHost = (
  url: string | undefined,
  baseURL: string | undefined
): string | null => {
  if (url == null) return null;
  try {
    return new URL(url, baseURL).host;
  } catch {
    return null;
  }
};

/**
 * One line per HTTP failure: an axios stack only lists the library's own
 * frames. The request path is left out because it carries the user's search
 * terms, so only the method and host identify the upstream.
 */
const formatAxiosError = (error: AxiosError): string => {
  const header = `AxiosError${error.code != null ? ` ${error.code}` : ""}: ${error.message}`;
  const host = describeRequestHost(error.config?.url, error.config?.baseURL);
  const method = error.config?.method?.toUpperCase();
  const status = error.response?.status;
  const context = [
    host != null
      ? [method, host].filter((part) => part != null).join(" ")
      : null,
    status != null ? `HTTP ${String(status)}` : null
  ].filter((part): part is string => part != null);
  return context.length > 0 ? `${header} (${context.join(", ")})` : header;
};

const formatError = (error: unknown): string | null => {
  if (error == null) return null;
  if (axios.isAxiosError(error)) return formatAxiosError(error);
  if (error instanceof Error) {
    const header = `${error.name}: ${error.message}`;
    // V8 stacks already start with "Name: message"; only prepend the header when
    // the runtime omitted it, otherwise every alert repeats its first line.
    if (error.stack == null) return header;
    return error.stack.startsWith(header)
      ? error.stack
      : `${header}\n${error.stack}`;
  }
  if (typeof error === "string") return error;
  try {
    return JSON.stringify(error);
  } catch (stringifyError) {
    return `Unknown error (could not serialize): ${String(stringifyError)}`;
  }
};

// Coolify substitutes shared/global variables at deploy time; when one fails to
// resolve it leaves the literal "{{ ... }}" placeholder in the value instead of
// the real secret. Such a value is unusable (e.g. a "{{...}}" bot token yields a
// bad API URL → 400s), so treat it the same as unset.
const isUnresolvedPlaceholder = (value: string): boolean =>
  /\{\{.*?\}\}/.test(value);

const describeEnvIssue = (
  name: string,
  value: string | undefined
): string | null => {
  if (value == null || value.trim().length === 0) return `${name} is not set`;
  if (isUnresolvedPlaceholder(value))
    return `${name} is unresolved ({{...}} placeholder)`;
  return null;
};

/**
 * Logs at boot whether Telegram debug notifications are usable, naming any env
 * var that is unset or left as an unresolved Coolify placeholder.
 */
export const logTelegramDebugStatus = (): void => {
  const issues = [
    describeEnvIssue("DEBUG_CHAT_ID", DEBUG_CHAT_ID),
    describeEnvIssue("TELEGRAM_DEBUG_BOT_TOKEN", TELEGRAM_DEBUG_BOT_TOKEN)
  ].filter((issue): issue is string => issue != null);

  if (issues.length === 0) {
    console.log("Telegram debug notifications: ENABLED ✅");
  } else {
    console.warn(
      `Telegram debug notifications: DISABLED — ${issues.join("; ")}`
    );
  }
};

export const sendTelegramDebugMessage = async (text: string): Promise<void> => {
  // Skip (and narrow types) when either var is unset, empty, or an unresolved
  // Coolify "{{...}}" placeholder.
  if (
    DEBUG_CHAT_ID == null ||
    DEBUG_CHAT_ID.trim().length === 0 ||
    isUnresolvedPlaceholder(DEBUG_CHAT_ID) ||
    TELEGRAM_DEBUG_BOT_TOKEN == null ||
    TELEGRAM_DEBUG_BOT_TOKEN.trim().length === 0 ||
    isUnresolvedPlaceholder(TELEGRAM_DEBUG_BOT_TOKEN)
  ) {
    return;
  }

  const endpoint = `https://api.telegram.org/bot${TELEGRAM_DEBUG_BOT_TOKEN}/sendMessage`;

  try {
    const mArr = splitText(text, TELEGRAM_MESSAGE_CHAR_LIMIT);

    for (let i = 0; i < mArr.length; i++) {
      // prevent hitting the Telegram API rate limit
      if (i > 0) {
        await new Promise((resolve) =>
          setTimeout(resolve, TELEGRAM_COOL_DOWN_DELAY_SECONDS * 1000)
        );
      }
      await axios.post(
        endpoint,
        { chat_id: DEBUG_CHAT_ID, text: mArr[i] },
        { timeout: DEBUG_POST_TIMEOUT_MS }
      );
    }
  } catch (sendError) {
    if (axios.isAxiosError(sendError)) {
      console.error(
        "Failed to send debug log to Telegram:",
        sendError.response?.status,
        JSON.stringify(sendError.response?.data)
      );
    } else {
      console.error("Failed to send debug log to Telegram:", sendError);
    }
  }
};

const FLUSH_TIMEOUT_MS = 5_000;
// Alerts waiting for their turn beyond this are only printed to the console:
// an error storm must not build an unbounded backlog for one chat.
const MAX_QUEUED_DEBUG_POSTS = 100;

// Debug posts queued by the log functions below, which do not wait for them.
const pendingDebugPosts = new Set<Promise<void>>();
// Posts go out one at a time: a post queued behind others starts at least one
// Telegram cooldown after the previous start, so a burst of alerts stays under
// the debug chat's rate limit. A post queued on an idle logger starts at once.
let debugPostTail: Promise<void> = Promise.resolve();
let lastDebugPostStartedAt = 0;

const startDebugPost = async (text: string): Promise<void> => {
  lastDebugPostStartedAt = Date.now();
  try {
    await sendTelegramDebugMessage(text);
  } catch (error) {
    _consoleError("Failed to send debug log to Telegram:", error);
  }
};

/**
 * Queues the Telegram debug post without waiting for it: an alert must not
 * delay the user-facing path that raised it. The post never rejects.
 */
/**
 * Masks the identifiers of users in an alert bound for the debug chat, a
 * third-party store: phone numbers and other numeric chat ids keep their last
 * two digits, Matrix user ids and email addresses keep their server or domain,
 * Signal account ids (UUIDs) keep their last four characters.
 * The console keeps the full text.
 */
export const redactUserIdentifiers = (text: string): string =>
  text
    .replace(
      /\b[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{8}([0-9a-f]{4})\b/gi,
      "…$1"
    )
    .replace(/(?<![\w.@])[\w.+-]+@([A-Za-z0-9-]+\.[A-Za-z0-9.-]+)/g, "…@$1")
    .replace(
      /(?<![\w@])@[A-Za-z0-9._=/+-]+:([A-Za-z0-9.-]+(?::\d+)?)/g,
      "@…:$1"
    )
    .replace(/(?<![\w.])\+?\d{6,15}(?!\w|\.\w)/g, (digits) =>
      digits.length > 2 ? `…${digits.slice(-2)}` : digits
    );

const postDebugMessage = (rawText: string): void => {
  const text = redactUserIdentifiers(rawText);
  if (pendingDebugPosts.size >= MAX_QUEUED_DEBUG_POSTS) {
    _consoleError("Debug alert backlog full: alert not sent to Telegram.");
    return;
  }
  const post =
    pendingDebugPosts.size === 0
      ? startDebugPost(text)
      : debugPostTail.then(async () => {
          const waitMs =
            lastDebugPostStartedAt +
            TELEGRAM_COOL_DOWN_DELAY_SECONDS * 1000 -
            Date.now();
          if (waitMs > 0) {
            await new Promise((resolve) => setTimeout(resolve, waitMs));
          }
          await startDebugPost(text);
        });
  debugPostTail = post;
  pendingDebugPosts.add(post);
  void post.finally(() => pendingDebugPosts.delete(post));
};

/**
 * Resolves once every debug post has settled, or after `timeoutMs`, whichever
 * comes first.
 */
export const flushDebugLogs = async (
  timeoutMs = FLUSH_TIMEOUT_MS
): Promise<void> => {
  await settleWithin(pendingDebugPosts, timeoutMs);
};

const logToConsole = (
  level: LogLevel,
  message: string,
  error?: unknown
): void => {
  const sanitizedMessage = sanitizeSecrets(message);
  const errorText = formatError(error);
  const sanitizedError =
    errorText != null ? sanitizeSecrets(errorText) : undefined;

  if (level === "warning") {
    _consoleWarn(sanitizedMessage);
    if (sanitizedError != null) _consoleWarn(sanitizedError);
  } else {
    _consoleError(sanitizedMessage);
    if (sanitizedError != null) _consoleError(sanitizedError);
  }
};

const buildLogMessage = (
  level: LogLevel,
  // Free-form label: a single MessageApp, or a comma-joined list when one
  // failure affects several apps.
  messageApp: string,
  message: string,
  error?: unknown
): string => {
  const levelEmoji = level === "error" ? "❌" : "⚠️";
  const errorText = formatError(error);
  const processEnv = (process.env.NODE_ENV ?? "").trim();
  // Every deployment sharing DEBUG_CHAT_ID reports into the same chat, and in
  // Docker the hostname is the container id: it tells apart two instances of
  // one bot, which is exactly what a "only one bot instance" conflict is about.
  const host = os.hostname();
  return [
    `${levelEmoji} [${messageApp} (${processEnv.length > 0 ? processEnv : "production"}) @ ${host}] ${sanitizeSecrets(message)}`,
    errorText != null ? `Details:\n${sanitizeSecrets(errorText)}` : null
  ]
    .filter((part): part is string => part != null)
    .join("\n");
};

// The log functions below log to the console before they return and start the
// Telegram alert without waiting for it (see postDebugMessage). They keep a
// promise return type so callers can await them on every path.

export const logWarning = (
  messageApp: MessageApp,
  message: string,
  error?: unknown
): Promise<void> => {
  logToConsole("warning", message, error);
  postDebugMessage(buildLogMessage("warning", messageApp, message, error));
  return Promise.resolve();
};

export const logError = (
  messageApp: MessageApp,
  message: string,
  error?: unknown
): Promise<void> => {
  logToConsole("error", message, error);
  umami.log({ event: "/console-log", messageApp });
  postDebugMessage(buildLogMessage("error", messageApp, message, error));
  return Promise.resolve();
};

/**
 * The {@link logWarning} counterpart of {@link logErrorForApps}: one Telegram
 * alert naming every affected app, for a condition that is worth watching but
 * did not cost anyone a notification.
 */
export const logWarningForApps = (
  messageApps: MessageApp[],
  message: string,
  error?: unknown
): Promise<void> => {
  if (messageApps.length === 0) return Promise.resolve();
  if (messageApps.length === 1)
    return logWarning(messageApps[0], message, error);
  logToConsole("warning", message, error);
  postDebugMessage(
    buildLogMessage("warning", messageApps.join(", "), message, error)
  );
  return Promise.resolve();
};

/**
 * Reports a single failure that affects several apps at once (a shared
 * dependency being down, for instance). Emits one Telegram alert naming every
 * affected app instead of one alert per app, so a shared failure does not spam
 * the debug channel once per app.
 * Umami still records one event per app so per-app error rates stay comparable.
 */
export const logErrorForApps = (
  messageApps: MessageApp[],
  message: string,
  error?: unknown
): Promise<void> => {
  if (messageApps.length === 0) return Promise.resolve();
  if (messageApps.length === 1) return logError(messageApps[0], message, error);
  logToConsole("error", message, error);
  for (const messageApp of messageApps) {
    umami.log({ event: "/console-log", messageApp });
  }
  postDebugMessage(
    buildLogMessage("error", messageApps.join(", "), message, error)
  );
  return Promise.resolve();
};
