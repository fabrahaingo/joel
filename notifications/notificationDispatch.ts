import { MessageApp } from "../types.ts";
import { TELEGRAM_API_SENDING_CONCURRENCY } from "../entities/TelegramSession.ts";
import { WHATSAPP_API_SENDING_CONCURRENCY } from "../entities/WhatsAppSession.ts";
import { SIGNAL_API_SENDING_CONCURRENCY } from "../entities/SignalSession.ts";
import { JORFSearchItem } from "../entities/JORFSearchResponse.ts";
import { Types } from "mongoose";
import { AsyncLocalStorage } from "node:async_hooks";
import pLimit, { LimitFunction } from "p-limit";
import { MATRIX_API_SENDING_CONCURRENCY } from "../entities/MatrixSession.ts";
import { ExtendedMiniUserInfo } from "../entities/Session.ts";
import { logError } from "../utils/debugLogger.ts";
import { chatThrottleKey } from "../utils/chatThrottle.ts";

/**
 * Marks a handler call as delivering records found by the retroactive check
 * (see `notifications/retroactiveCheck.ts`). The caller has already selected
 * the records each follow should get, so the handler neither filters them by
 * the follow's `lastUpdate` nor advances it: those records are dated before
 * the cursor by construction.
 *
 * `keys` limits delivery to these follow keys (People id or wikidataId). An
 * organisation record also names organisations that were not checked, and
 * their followers must not get it through this path.
 *
 * `windowHeadroomMs` routes a WhatsApp user to the pending path when less than
 * that much of their 24h window is left. Nothing moves a follow's cursor on
 * this path, so a free message the send guard skips is lost rather than
 * retried: the user must be routed while the send is still sure to fit.
 */
export interface RetroactiveScope {
  keys?: ReadonlySet<string>;
  windowHeadroomMs?: number;
}

export const RETROACTIVE_HEADER =
  "🕰️ Publications ajoutées ou corrigées a posteriori";

/**
 * Schedules the sendMessage to respect per-app throttling rules.
 * Returns the promise representing the delivery attempt.
 */
export interface NotificationTask<T, R = JORFSearchItem> {
  userId: Types.ObjectId;
  userInfo: ExtendedMiniUserInfo;
  updatedRecordsMap: Map<T, R[]>;
  recordCount: number;
}

const concurrencyLimitByMessageApp = new Map<MessageApp, number>([
  ["Matrix", MATRIX_API_SENDING_CONCURRENCY],
  ["Tchap", MATRIX_API_SENDING_CONCURRENCY],
  ["Telegram", TELEGRAM_API_SENDING_CONCURRENCY],
  ["WhatsApp", WHATSAPP_API_SENDING_CONCURRENCY],
  ["Signal", SIGNAL_API_SENDING_CONCURRENCY]
]);

// One limiter per app for the whole process, so dispatch calls running at the
// same time (the notification handlers) share each app's concurrency cap.
const appLimiters = new Map<MessageApp, LimitFunction>();

// Set while a dispatch runs for a user waiting in a chat: its tasks get their
// own limiters instead of queueing behind a scheduled run's tasks (p-limit is
// FIFO). The bot-wide send rate is still bounded by the chat throttle's pacer.
const ownLimiters = new AsyncLocalStorage<Map<MessageApp, LimitFunction>>();

/**
 * Runs `fn` with notification dispatches that do not share the process-wide
 * per-app limiters, for a dispatch a user is waiting on.
 */
export function withOwnDispatchLimits<T>(fn: () => Promise<T>): Promise<T> {
  return ownLimiters.run(new Map(), fn);
}

function appLimiter(messageApp: MessageApp): LimitFunction {
  const limiters = ownLimiters.getStore() ?? appLimiters;
  let limiter = limiters.get(messageApp);
  if (limiter == null) {
    limiter = pLimit(concurrencyLimitByMessageApp.get(messageApp) ?? 1);
    limiters.set(messageApp, limiter);
  }
  return limiter;
}

// Last task queued per chat, across every dispatch call.
const chatTails = new Map<string, Promise<void>>();

/**
 * Runs `task` once every task queued earlier for the same chat has settled, so
 * two tasks for one user never run at once and run in submission order. The
 * tasks read and then write the user's notification state (pending
 * notifications, follow cursors, re-engagement claim).
 */
function runInChatOrder(
  chatKey: string,
  task: () => Promise<void>
): Promise<void> {
  const run = (chatTails.get(chatKey) ?? Promise.resolve()).then(task);
  const tail = run.catch(() => undefined);
  chatTails.set(chatKey, tail);
  return run.finally(() => {
    if (chatTails.get(chatKey) === tail) chatTails.delete(chatKey);
  });
}

/** Number of chats with a notification task queued or running. */
export function dispatchQueuedChats(): number {
  return chatTails.size;
}

export async function dispatchTasksToMessageApps<T, R = JORFSearchItem>(
  taskList: NotificationTask<T, R>[],
  taskFunction: (task: NotificationTask<T, R>) => Promise<void>
): Promise<void> {
  taskList.sort((a, b) => b.recordCount - a.recordCount);

  const tasksByMessageApp = new Map<MessageApp, NotificationTask<T, R>[]>();
  for (const task of taskList) {
    const appTasks = tasksByMessageApp.get(task.userInfo.messageApp);
    if (appTasks == null) {
      tasksByMessageApp.set(task.userInfo.messageApp, [task]);
    } else {
      appTasks.push(task);
    }
  }

  const appPromises = [...tasksByMessageApp.entries()].map(
    async ([messageApp, appTasks]) => {
      if (messageApp === "WhatsApp") {
        // Edge-first: send the users closest to their 24h re-engagement window edge
        // first, so the slow run reaches them in its first seconds and they keep the
        // benefit of the scheduler's day-of-week start-advance instead of losing it to
        // queue latency. Record count is only a tiebreaker here. (lastEngagementAt asc)
        appTasks.sort(
          (a, b) =>
            a.userInfo.lastEngagementAt.getTime() -
              b.userInfo.lastEngagementAt.getTime() ||
            b.recordCount - a.recordCount
        );
      } else {
        // this ensures coherent size within batches, so they don't wait too much for each other
        appTasks.sort((a, b) => b.recordCount - a.recordCount);
      }

      // Isolate each task: a single send that throws must never reject the
      // app-level Promise.all and abort the whole run (and every later handler)
      // for all remaining users. Log and drop only the failing user.
      const runTask = async (task: NotificationTask<T, R>) => {
        try {
          await taskFunction(task);
        } catch (err) {
          await logError(
            messageApp,
            `Notification task failed for user ${task.userInfo.chatId}`,
            err
          );
        }
      };

      const limit = appLimiter(messageApp);
      // The chat lock is taken before the app slot, so a task waiting for an
      // earlier task of its chat does not hold one of the app's slots.
      await Promise.all(
        appTasks.map((task) =>
          runInChatOrder(
            chatThrottleKey(messageApp, task.userInfo.chatId),
            () => limit(() => runTask(task))
          )
        )
      );
    }
  );

  await Promise.all(appPromises);
}
