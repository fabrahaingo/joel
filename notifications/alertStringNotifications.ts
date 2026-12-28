import {
  ExtendedMiniUserInfo,
  ExternalMessageOptions,
  MessageSendingOptionsExternal,
  sendMessage
} from "../entities/Session.ts";
import { JORFSearchPublication } from "../entities/JORFSearchResponseMeta.ts";
import { IUser, JORFReference, MessageApp } from "../types.ts";
import User from "../models/User.ts";
import umami, { UmamiNotificationData } from "../utils/umami.ts";
import {
  dateToFrenchString,
  formatDuration,
  timeDaysBetweenDates
} from "../utils/date.utils.ts";
import {
  fuzzyIncludesPrepared,
  getSplitTextMessageSize,
  normalizeFrenchText,
  prepareFuzzyMatchText
} from "../utils/text.utils.ts";
import {
  NotificationTask,
  dispatchTasksToMessageApps
} from "./notificationDispatch.ts";
import { QueryFilter, Types } from "mongoose";
import { logError } from "../utils/debugLogger.ts";
import {
  sendWhatsAppTemplate,
  WHATSAPP_NEAR_MISS_WINDOW_MS,
  WHATSAPP_REENGAGEMENT_TIMEOUT_WITH_MARGIN_MS
} from "../entities/WhatsAppSession.ts";

const DEFAULT_GROUP_SEPARATOR = "\n====================\n\n";

const ALERT_MATCH_YIELD_EVERY = 200;
const USER_TASK_YIELD_EVERY = 500;

const yieldToEventLoop = () =>
  new Promise<void>((resolve) => setImmediate(resolve));

export async function notifyAlertStringUpdates(
  metaRecords: JORFSearchPublication[],
  enabledApps: MessageApp[],
  messageAppsOptions: ExternalMessageOptions,
  // Single clock snapshotted at process start, threaded through every handler so
  // the 24h-window decision can't drift as the (slow) run progresses.
  windowNow: Date,
  userIds?: Types.ObjectId[],
  forceWHMessages = false,
  // Newest instant this run is known to have complete JORFSearch coverage for.
  // Equal to `windowNow` on a healthy run; clamped to just before the oldest
  // unfetched day when the range had a gap, so a follow's `lastUpdate` never
  // steps over a day whose records were never seen. Kept apart from
  // `windowNow`: rewinding the 24h-window clock would let WhatsApp sends slip
  // outside their re-engagement window.
  coverageCursor: Date = windowNow
) {
  if (metaRecords.length === 0) return;

  let dbFilters: QueryFilter<IUser> = {
    "followedMeta.0": { $exists: true },
    status: "active",
    messageApp: { $in: enabledApps }
  };

  if (userIds != null) {
    if (userIds.length === 0) {
      throw new Error("Empty userIds provided to notifyAlertStringUpdates");
    }
    dbFilters = { ...dbFilters, _id: { $in: userIds } };
  }

  const usersFollowingAlerts = await User.find(dbFilters, {
    _id: 1,
    messageApp: 1,
    chatId: 1,
    roomId: 1,
    status: 1,
    followedMeta: 1,
    waitingReengagement: 1,
    lastEngagementAt: 1
  }).lean();

  if (usersFollowingAlerts.length === 0) return;

  const userUpdateTasks: NotificationTask<string, JORFSearchPublication>[] = [];

  // Matching is distinct alerts × records, computed once per alert string and
  // shared by every user following it. Each record is prepared once per run.
  const preparedRecords = metaRecords.map((record) => {
    const normalizedTitle = normalizeFrenchText(record.title);
    return {
      record,
      title: prepareFuzzyMatchText(normalizedTitle),
      publicationTime: record.date ? new Date(record.date).getTime() : null
    };
  });

  const matchesByAlert = new Map<string, number[]>();
  for (const user of usersFollowingAlerts) {
    for (const follow of user.followedMeta) {
      if (follow.alertString) matchesByAlert.set(follow.alertString, []);
    }
  }

  let alertsMatched = 0;
  for (const [alertString, matchedRecordIdx] of matchesByAlert) {
    const alert = prepareFuzzyMatchText(normalizeFrenchText(alertString));
    preparedRecords.forEach((entry, idx) => {
      if (fuzzyIncludesPrepared(entry.title, alert)) matchedRecordIdx.push(idx);
    });
    // The bot shares this event loop: let it answer between batches.
    if (++alertsMatched % ALERT_MATCH_YIELD_EVERY === 0)
      await yieldToEventLoop();
  }

  let usersProcessed = 0;
  for (const user of usersFollowingAlerts) {
    if (++usersProcessed % USER_TASK_YIELD_EVERY === 0)
      await yieldToEventLoop();

    const newAlertUpdates = new Map<string, JORFSearchPublication[]>();

    for (const follow of user.followedMeta) {
      if (!follow.alertString) continue;
      const matchedRecordIdx = matchesByAlert.get(follow.alertString) ?? [];

      const lastUpdate = follow.lastUpdate;
      const dateFilteredUpdates: JORFSearchPublication[] = [];
      for (const idx of matchedRecordIdx) {
        const { record, publicationTime } = preparedRecords[idx];
        // Undated records are always kept
        if (
          publicationTime === null ||
          publicationTime > lastUpdate.getTime()
        ) {
          dateFilteredUpdates.push(record);
        }
      }

      if (dateFilteredUpdates.length > 0) {
        newAlertUpdates.set(follow.alertString, dateFilteredUpdates);
      }
    }

    let totalUserRecordsCount = 0;
    newAlertUpdates.forEach((items) => {
      totalUserRecordsCount += items.length;
    });

    if (totalUserRecordsCount > 0) {
      userUpdateTasks.push({
        userId: user._id,
        userInfo: {
          messageApp: user.messageApp,
          chatId: user.chatId,
          roomId: user.roomId,
          status: user.status,
          waitingReengagement: user.waitingReengagement,
          hasAccount: true,
          lastEngagementAt: user.lastEngagementAt
        },
        updatedRecordsMap: newAlertUpdates,
        recordCount: totalUserRecordsCount
      });
    }
  }

  if (userUpdateTasks.length === 0) return;

  await dispatchTasksToMessageApps<string, JORFSearchPublication>(
    userUpdateTasks,
    async (task) => {
      const now = windowNow;

      const reengagementExpired =
        now.getTime() - task.userInfo.lastEngagementAt.getTime() >
        WHATSAPP_REENGAGEMENT_TIMEOUT_WITH_MARGIN_MS;

      // WH user must be re-engaged before sending notifications
      if (
        task.userInfo.messageApp === "WhatsApp" &&
        !forceWHMessages &&
        reengagementExpired
      ) {
        const notificationSources = new Map<JORFReference, number>();

        for (const records of task.updatedRecordsMap.values()) {
          for (const record of records) {
            notificationSources.set(
              record.id,
              (notificationSources.get(record.id) ?? 0) + 1
            );
          }
        }

        await User.insertPendingNotifications(
          task.userId,
          task.userInfo.messageApp,
          "meta",
          notificationSources
        );

        if (!task.userInfo.waitingReengagement) {
          const whatsAppAPI = messageAppsOptions.whatsAppAPI;
          if (whatsAppAPI == null) {
            await logError(
              "WhatsApp",
              "Undefined messageAppsOptions.whatsAppAPI in notifyAlertStringUpdates"
            );
            return;
          }
          // Atomically claim the template send before sending: our snapshot of
          // waitingReengagement is stale by now — another handler in this run
          // may already have templated this user. On send failure the claim is
          // kept on purpose: pending notifications are already stored and the
          // sweep treats a waiting user without lastReengagementSentAt as
          // immediately due, so the template goes out next daily sweep at the
          // latest.
          const claimed = await User.findOneAndUpdate(
            { _id: task.userId, waitingReengagement: { $ne: true } },
            { $set: { waitingReengagement: true } }
          );
          if (claimed == null) return; // already claimed by another handler/run
          const templateSent = await sendWhatsAppTemplate(
            whatsAppAPI,
            task.userInfo,
            "meta",
            messageAppsOptions
          );
          if (!templateSent) return;

          // If near miss (user engaged very recently)
          if (
            now.getTime() - task.userInfo.lastEngagementAt.getTime() <
            WHATSAPP_NEAR_MISS_WINDOW_MS
          ) {
            const miss_out_delay_ms =
              now.getTime() -
              task.userInfo.lastEngagementAt.getTime() -
              24 * 60 * 60 * 1000;
            const miss_out_delay_s = Math.floor(miss_out_delay_ms / 1000);
            await umami.logAsync({
              event: "/wh-reengagement-near-miss",
              messageApp: "WhatsApp",
              hasAccount: true,
              payload: {
                delay_s: Math.floor(
                  (now.getTime() - task.userInfo.lastEngagementAt.getTime()) /
                    1000
                ),
                notification_type: "meta",
                miss_out_delay_s
              }
            });
            await logError(
              "WhatsApp",
              `WH user reengagement near-miss: 24 hour window (from ${task.userInfo.lastEngagementAt.toISOString()} to now (${now.toISOString()}), missed by ${formatDuration(miss_out_delay_ms)}`
            );
          }
        }

        /*
        // Update lastUpdate for pending notifications to avoid duplicate processing
        const updatedAlertStrings = [...task.updatedRecordsMap.keys()];
        const res = await User.updateOne(
          { _id: task.userId },
          {
            $max: {
              "followedMeta.$[elem].lastUpdate": coverageCursor
            }
          },
          {
            arrayFilters: [
              {
                "elem.alertString": { $in: updatedAlertStrings }
              }
            ]
          }
        );
        if (res.matchedCount === 0) {
          await logError(
            task.userInfo.messageApp,
            `No lastUpdate updated for user ${task.userId.toString()} after storing pending text update notifications (WH reengagement)`
          );
        }
         */

        return;
      }

      const messageSent = await sendAlertStringUpdate(
        task.userInfo,
        task.updatedRecordsMap,
        messageAppsOptions,
        now
      );
      if (!messageSent) return;

      const res = await User.updateOne(
        {
          _id: task.userId,
          "followedMeta.alertString": {
            $in: [...task.updatedRecordsMap.keys()]
          }
        },
        {
          $max: {
            "followedMeta.$[elem].lastUpdate": coverageCursor
          }
        },
        {
          arrayFilters: [
            {
              "elem.alertString": { $in: [...task.updatedRecordsMap.keys()] }
            }
          ]
        }
      );
      if (res.matchedCount === 0) {
        await logError(
          task.userInfo.messageApp,
          `No lastUpdate updated for user ${task.userId.toString()} after sending text update notifications`
        );
      }
    }
  );
}

export async function sendAlertStringUpdate(
  userInfo: ExtendedMiniUserInfo,
  updatedRecordMap: Map<string, JORFSearchPublication[]>,
  messageAppsOptions: ExternalMessageOptions,
  // Run-wide clock from the notification path; forwarded to the WH guard.
  windowNow?: Date
): Promise<boolean> {
  if (updatedRecordMap.size === 0) return true;

  const pluralHandler = updatedRecordMap.size > 1 ? "s" : "";
  const markdownLinkEnabled = userInfo.messageApp !== "WhatsApp";

  let notificationText = `📢 Nouvelle${pluralHandler} alerte${pluralHandler} texte :\n\n`;

  const keys = Array.from(updatedRecordMap.keys());
  const lastKey = keys[keys.length - 1];

  for (const alert of updatedRecordMap.keys()) {
    const updates = updatedRecordMap.get(alert);
    if (!updates || updates.length === 0) continue;

    notificationText += `🔔 *${alert}*\n`;

    for (const record of updates) {
      const publicationLink = `https://bodata.steinertriples.ch/${record.id}/redirect`;
      const dateString = record.date
        ? dateToFrenchString(record.date)
        : undefined;

      notificationText += `• ${record.title}\n`;
      if (dateString) notificationText += `🗓️ ${dateString}\n`;
      notificationText += markdownLinkEnabled
        ? `🔗 [Lien vers le texte](${publicationLink})\n\n`
        : `🔗 ${publicationLink}\n\n`;
    }

    if (alert !== lastKey) notificationText += DEFAULT_GROUP_SEPARATOR;
  }

  const messageAppsOptionsApp: MessageSendingOptionsExternal = {
    ...messageAppsOptions,
    separateMenuMessage: userInfo.messageApp === "WhatsApp",
    useAsyncUmamiLog: true,
    hasAccount: true,
    windowNow
  };

  const messageSent = await sendMessage(
    userInfo,
    notificationText,
    messageAppsOptionsApp
  );
  if (!messageSent) return false;

  const notifData: UmamiNotificationData = {
    message_nb: getSplitTextMessageSize(notificationText, userInfo.messageApp),
    updated_follows_nb: updatedRecordMap.size,
    total_records_nb: updatedRecordMap
      .values()
      .reduce((total: number, value) => total + value.length, 0),
    last_engagement_delay_days: timeDaysBetweenDates(
      userInfo.lastEngagementAt,
      new Date()
    )
  };

  await umami.logAsync({
    event: "/notification-update-meta",
    messageApp: userInfo.messageApp,
    notificationData: notifData,
    hasAccount: true
  });

  return true;
}
