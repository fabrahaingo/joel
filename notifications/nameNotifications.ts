import { supportsTextLinks } from "../utils/uiLimits.ts";
import { QueryFilter, Types } from "mongoose";
import {
  ExtendedMiniUserInfo,
  ExternalMessageOptions,
  MessageSendingOptionsExternal,
  sendMessage
} from "../entities/Session.ts";
import { JORFSearchItem } from "../entities/JORFSearchResponse.ts";
import { IUser, JORFReference, MessageApp } from "../types.ts";
import User from "../models/User.ts";
import People from "../models/People.ts";
import umami, { UmamiNotificationData } from "../utils/umami.ts";
import { formatSearchResult } from "../utils/formatSearchResult.ts";
import {
  cleanPeopleName,
  getJORFSearchLinkPeople
} from "../utils/JORFSearch.utils.ts";
import {
  NotificationTask,
  dispatchTasksToMessageApps
} from "./notificationDispatch.ts";
import { getSplitTextMessageSize } from "../utils/text.utils.ts";
import { logError } from "../utils/debugLogger.ts";
import {
  sendWhatsAppTemplate,
  WHATSAPP_NEAR_MISS_WINDOW_MS,
  WHATSAPP_REENGAGEMENT_TIMEOUT_WITH_MARGIN_MS
} from "../entities/WhatsAppSession.ts";
import { formatDuration, timeDaysBetweenDates } from "../utils/date.utils.ts";

const DEFAULT_GROUP_SEPARATOR = "\n====================\n\n";

export async function updateFollowedNamesToFollowedPeople(
  userId: Types.ObjectId,
  updatedRecordsMapKeys: string[],
  peopleIdByFollowedNameMap: Map<string, Types.ObjectId>,
  usersById: Map<string, Pick<IUser, "_id" | "followedPeople">>,
  coverageCursor: Date,
  errorLogSuffix: string,
  messageApp: MessageApp,
  source: "direct" | "pending"
): Promise<void> {
  const user = usersById.get(userId.toString());
  if (user === undefined) return;

  const peopleIdFollowedByUserStr = user.followedPeople.map((f) =>
    f.peopleId.toString()
  );

  const newFollowsIdUnique = updatedRecordsMapKeys.reduce(
    (tab: Types.ObjectId[], idStr) => {
      const id = peopleIdByFollowedNameMap.get(idStr);
      if (
        id !== undefined &&
        !peopleIdFollowedByUserStr.includes(id.toString())
      )
        tab.push(id);
      return tab;
    },
    []
  );

  const res = await User.updateOne(
    { _id: user._id },
    {
      $pull: {
        followedNames: {
          $in: updatedRecordsMapKeys
        }
      },
      $push: {
        followedPeople: {
          $each: newFollowsIdUnique.map((id) => ({
            peopleId: id,
            lastUpdate: coverageCursor
          }))
        }
      }
    }
  );
  if (res.modifiedCount === 0) {
    await logError(
      messageApp,
      `No lastUpdate updated for user ${userId.toString()} ${errorLogSuffix}${source === "pending" ? ` (WH reengagement)` : ""}`
    );
  }
}

export async function notifyNameMentionUpdates(
  updatedRecords: JORFSearchItem[],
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
  let dbFilters: QueryFilter<IUser> = {
    "followedNames.0": { $exists: true },
    status: "active",
    messageApp: { $in: enabledApps }
  };

  if (userIds != null) {
    if (userIds.length === 0) {
      throw new Error("Empty userIds provided to notifyNameMentionUpdates");
    }
    dbFilters = { ...dbFilters, _id: { $in: userIds } };
  }

  const nameMaps = updatedRecords.reduce(
    (acc, item: JORFSearchItem) => {
      const nomPrenom = cleanPeopleName(`${item.nom} ${item.prenom}`);
      const prenomNom = cleanPeopleName(`${item.prenom} ${item.nom}`);

      const nomPrenomList = acc.nomPrenomMap.get(nomPrenom) ?? [];
      const prenomNomList = acc.prenomNomMap.get(prenomNom) ?? [];

      nomPrenomList.push(item);
      prenomNomList.push(item);

      acc.nomPrenomMap.set(nomPrenom, nomPrenomList);
      acc.prenomNomMap.set(prenomNom, prenomNomList);

      return acc;
    },
    {
      nomPrenomMap: new Map<string, JORFSearchItem[]>(),
      prenomNomMap: new Map<string, JORFSearchItem[]>()
    }
  );

  // Records mentioning a followed name, by the name as the user stored it.
  const mentionsByFollowedName = new Map<string, JORFSearchItem[] | null>();
  const mentionsOf = (followedName: string): JORFSearchItem[] | null => {
    let mentions = mentionsByFollowedName.get(followedName);
    if (mentions === undefined) {
      const cleanFollowedName = cleanPeopleName(followedName);
      const found =
        nameMaps.prenomNomMap.get(cleanFollowedName) ??
        nameMaps.nomPrenomMap.get(cleanFollowedName);
      mentions = found === undefined || found.length === 0 ? null : found;
      mentionsByFollowedName.set(followedName, mentions);
    }
    return mentions;
  };

  // Only the followed names are loaded for every candidate; the other fields
  // are loaded for the users with at least one mentioned name.
  const candidates = await User.find(dbFilters, {
    _id: 1,
    followedNames: 1
  }).lean();
  const mentionedUserIds = candidates
    .filter((u) => u.followedNames.some((name) => mentionsOf(name) !== null))
    .map((u) => u._id);
  if (mentionedUserIds.length === 0) return;

  const userFollowingNames = await User.find(
    { ...dbFilters, _id: { $in: mentionedUserIds } },
    {
      _id: 1,
      messageApp: 1,
      chatId: 1,
      roomId: 1,
      followedNames: 1,
      followedPeople: { peopleId: 1, lastUpdate: 1 },
      schemaVersion: 1,
      status: 1,
      waitingReengagement: 1,
      lastEngagementAt: 1
    }
  ).lean();
  if (userFollowingNames.length === 0) return;

  const usersById = new Map(
    userFollowingNames.map((u) => [u._id.toString(), u])
  );

  // A followed name converts to the person its first mention names.
  const firstMentionByName = new Map<string, JORFSearchItem>();
  for (const user of userFollowingNames) {
    for (const name of user.followedNames) {
      const mentions = mentionsOf(name);
      if (mentions !== null) firstMentionByName.set(name, mentions[0]);
    }
  }
  const mentionedNames = [...firstMentionByName.keys()];
  const mentionedPeople = await People.findOrCreateMany(
    [...firstMentionByName.values()].map((first) => ({
      nom: first.nom,
      prenom: first.prenom
    }))
  );
  const peopleIdByFollowedNameMap = new Map<string, Types.ObjectId>(
    mentionedNames.map((name, i) => [name, mentionedPeople[i]._id])
  );

  const userUpdateTasks: NotificationTask<string>[] = [];

  for (const user of userFollowingNames) {
    const newUserTagsUpdates = new Map<string, JORFSearchItem[]>();

    for (const followedName of user.followedNames) {
      const mentions = mentionsOf(followedName);
      if (mentions === null) continue;
      newUserTagsUpdates.set(followedName, mentions);
    }

    let totalUserRecordsCount = 0;
    newUserTagsUpdates.forEach((items) => {
      totalUserRecordsCount += items.length;
    });

    if (totalUserRecordsCount > 0)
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
        updatedRecordsMap: newUserTagsUpdates,
        recordCount: totalUserRecordsCount
      });
  }

  if (userUpdateTasks.length === 0) return;

  await dispatchTasksToMessageApps<string>(userUpdateTasks, async (task) => {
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
            record.source_id,
            (notificationSources.get(record.source_id) ?? 0) + 1
          );
        }
      }

      await User.insertPendingNotifications(
        task.userId,
        task.userInfo.messageApp,
        "name",
        notificationSources
      );

      if (!task.userInfo.waitingReengagement) {
        const whatsAppAPI = messageAppsOptions.whatsAppAPI;
        if (whatsAppAPI == null) {
          await logError(
            "WhatsApp",
            "Undefined messageAppsOptions.whatsAppAPI in notifyNameMentionUpdates"
          );
          return;
        }
        // Atomically claim the template send before sending: our snapshot of
        // waitingReengagement is stale by now — another handler in this run may
        // already have templated this user. On send failure the claim is kept
        // on purpose: pending notifications are already stored and the sweep
        // treats a waiting user without lastReengagementSentAt as immediately
        // due, so the template goes out on the next daily sweep at the latest.
        const claimed = await User.findOneAndUpdate(
          { _id: task.userId, waitingReengagement: { $ne: true } },
          { $set: { waitingReengagement: true } }
        );
        if (claimed == null) return; // already claimed by another handler/run
        const templateSent = await sendWhatsAppTemplate(
          whatsAppAPI,
          task.userInfo,
          "name",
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
              notification_type: "name",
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
      // Update lastUpdate by converting followedNames to followedPeople
      // This prevents duplicate processing of the same name updates
      await updateFollowedNamesToFollowedPeople(
        task.userId,
        [...task.updatedRecordsMap.keys()],
        peopleIdByFollowedNameMap,
        usersById,
        coverageCursor,
        "after storing pending name update notifications",
        task.userInfo.messageApp,
        "pending"
      );
      */

      return;
    }

    const messageSent = await sendNameMentionUpdates(
      task.userInfo,
      task.updatedRecordsMap,
      messageAppsOptions,
      now
    );

    if (messageSent) {
      await updateFollowedNamesToFollowedPeople(
        task.userId,
        [...task.updatedRecordsMap.keys()],
        peopleIdByFollowedNameMap,
        usersById,
        coverageCursor,
        "after sending name update notifications",
        task.userInfo.messageApp,
        "direct"
      );
    }
  });
}

export async function sendNameMentionUpdates(
  userInfo: ExtendedMiniUserInfo,
  updatedRecordMap: Map<string, JORFSearchItem[]>,
  messageAppsOptions: ExternalMessageOptions,
  // Run-wide clock from the notification path; forwarded to the WH guard.
  windowNow?: Date
): Promise<boolean> {
  if (updatedRecordMap.size === 0) return true;

  const pluralHandler = updatedRecordMap.size > 1 ? "s" : "";

  const markdownLinkEnabled = supportsTextLinks(userInfo.messageApp);

  let notification_text = `📢 Nouvelle${pluralHandler} publication${pluralHandler} parmi les noms que vous suivez manuellement:\n\n`;

  const keys = Array.from(updatedRecordMap.keys());
  const lastKey = keys[keys.length - 1];

  for (const peopleId of updatedRecordMap.keys()) {
    const nameUpdates = updatedRecordMap.get(peopleId);
    if (nameUpdates === undefined || nameUpdates.length === 0) {
      await logError(
        userInfo.messageApp,
        "FollowedName notification update sent with no records"
      );
      continue;
    }

    const prenomNom = nameUpdates[0].prenom + " " + nameUpdates[0].nom;

    const pluralHandlerPeople = nameUpdates.length > 1 ? "s" : "";
    notification_text += `Nouvelle${pluralHandlerPeople} publication${pluralHandlerPeople} pour ${
      markdownLinkEnabled
        ? `[${prenomNom}](${getJORFSearchLinkPeople(prenomNom)})`
        : `*${prenomNom}*`
    }\n\n`;

    notification_text += formatSearchResult(nameUpdates, markdownLinkEnabled, {
      isConfirmation: false,
      isListing: true,
      displayName: "no"
    });
    notification_text += `Vous suivez maintenant *${prenomNom}* ✅`;

    if (peopleId !== lastKey) notification_text += DEFAULT_GROUP_SEPARATOR;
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
    notification_text,
    messageAppsOptionsApp
  );
  if (!messageSent) return false;

  const notifData: UmamiNotificationData = {
    message_nb: getSplitTextMessageSize(notification_text, userInfo.messageApp),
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
    event: "/notification-update-name",
    messageApp: userInfo.messageApp,
    notificationData: notifData,
    hasAccount: true
  });
  return true;
}
