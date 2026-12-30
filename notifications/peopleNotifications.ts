import { supportsTextLinks } from "../utils/uiLimits.ts";
import { QueryFilter, Types } from "mongoose";
import {
  ExtendedMiniUserInfo,
  ExternalMessageOptions,
  MessageSendingOptionsExternal,
  sendMessage
} from "../entities/Session.ts";
import { JORFSearchItem } from "../entities/JORFSearchResponse.ts";
import { IPeople, IUser, JORFReference, MessageApp } from "../types.ts";
import People, { PEOPLE_NAME_COLLATION } from "../models/People.ts";
import User from "../models/User.ts";
import umami, { UmamiNotificationData } from "../utils/umami.ts";
import {
  formatDuration,
  JORFtoDate,
  timeDaysBetweenDates
} from "../utils/date.utils.ts";
import { formatSearchResult } from "../utils/formatSearchResult.ts";
import {
  cleanPeopleName,
  getJORFSearchLinkPeople
} from "../utils/JORFSearch.utils.ts";
import {
  NotificationTask,
  RETROACTIVE_HEADER,
  RetroactiveScope,
  dispatchTasksToMessageApps
} from "./notificationDispatch.ts";
import { getSplitTextMessageSize } from "../utils/text.utils.ts";
import { logError } from "../utils/debugLogger.ts";
import {
  sendWhatsAppTemplate,
  WHATSAPP_NEAR_MISS_WINDOW_MS,
  WHATSAPP_REENGAGEMENT_TIMEOUT_WITH_MARGIN_MS
} from "../entities/WhatsAppSession.ts";

const DEFAULT_GROUP_SEPARATOR = "\n====================\n\n";

function convertPeopleIdStringsToObjectIds(
  idStrings: string[],
  peopleIdMapByStr: Map<string, Types.ObjectId>
): Types.ObjectId[] {
  return idStrings
    .map((idStr) => peopleIdMapByStr.get(idStr))
    .filter((id): id is Types.ObjectId => id !== undefined);
}

function cleanNameKey(nom: string, prenom: string): string {
  return JSON.stringify([cleanPeopleName(nom), cleanPeopleName(prenom)]);
}

export async function notifyPeopleUpdates(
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
  coverageCursor: Date = windowNow,
  retroactive?: RetroactiveScope
) {
  if (updatedRecords.length === 0) return;

  const peopleJSONSet = new Set<string>();
  updatedRecords.forEach((person) => {
    peopleJSONSet.add(
      JSON.stringify({ nom: person.nom, prenom: person.prenom })
    );
  });

  const byPrenom = [...peopleJSONSet]
    .map((i) => JSON.parse(i) as { nom: string; prenom: string })
    .reduce(
      (acc: Record<string, { nom: string; prenom: string }[]>, person) => {
        (acc[person.prenom] ??= []).push(person);
        return acc;
      },
      {}
    );

  const filtersbyPrenom = Object.entries(byPrenom).map(([prenom, arr]) => ({
    prenom,
    nom: { $in: arr.map((a) => a.nom) }
  }));

  const updatedPeopleList: IPeople[] = await People.find({
    $or: filtersbyPrenom
  })
    .collation(PEOPLE_NAME_COLLATION)
    .lean();
  if (updatedPeopleList.length === 0) return;

  let dbFilters: QueryFilter<IUser> = {
    followedPeople: {
      $elemMatch: {
        peopleId: {
          $in: updatedPeopleList.map((i) => i._id)
        }
      }
    },
    status: "active",
    messageApp: { $in: enabledApps }
  };

  if (userIds != null) {
    if (userIds.length === 0) {
      throw new Error("Empty userIds provided to notifyPeopleUpdates");
    }
    dbFilters = { ...dbFilters, _id: { $in: userIds } };
  }

  const usersFollowingPeople = await User.find(dbFilters, {
    _id: 1,
    messageApp: 1,
    chatId: 1,
    roomId: 1,
    followedPeople: { peopleId: 1, lastUpdate: 1 },
    schemaVersion: 1,
    status: 1,
    waitingReengagement: 1,
    lastEngagementAt: 1
  }).lean();
  if (usersFollowingPeople.length === 0) return;

  // Keyed on the cleaned names. People has no unique index, so one name can
  // have several People docs (created concurrently): each gets the records,
  // so the followers of every copy are notified.
  const peopleIdStrsByCleanName = new Map<string, string[]>();
  const cleanNameByPeopleIdStr = new Map<string, string>();
  for (const p of updatedPeopleList) {
    const key = cleanNameKey(p.nom, p.prenom);
    const idStr = p._id.toString();
    cleanNameByPeopleIdStr.set(idStr, key);
    const ids = peopleIdStrsByCleanName.get(key);
    if (ids === undefined) peopleIdStrsByCleanName.set(key, [idStr]);
    else ids.push(idStr);
  }

  const updatedPeoplebyIdMap = new Map<string, JORFSearchItem[]>();

  for (const item of updatedRecords) {
    const peopleIdStrs = peopleIdStrsByCleanName.get(
      cleanNameKey(item.nom, item.prenom)
    );
    if (peopleIdStrs === undefined) continue;
    for (const peopleIdStr of peopleIdStrs) {
      const list = updatedPeoplebyIdMap.get(peopleIdStr);
      if (list === undefined) updatedPeoplebyIdMap.set(peopleIdStr, [item]);
      else list.push(item);
    }
  }

  const userUpdateTasks: NotificationTask<string>[] = [];

  const peopleIdMapByStr = new Map<string, Types.ObjectId>();
  updatedPeopleList.forEach((p) => {
    peopleIdMapByStr.set(p._id.toString(), p._id);
  });

  for (const user of usersFollowingPeople) {
    const newUserPeopleUpdates = new Map<string, JORFSearchItem[]>();
    // A user following two copies of one person gets the records once.
    const userCleanNames = new Set<string>();

    user.followedPeople
      .filter(
        (peopleFollow) =>
          peopleIdMapByStr.has(peopleFollow.peopleId.toString()) &&
          (retroactive?.keys?.has(peopleFollow.peopleId.toString()) ?? true)
      )
      .forEach((peopleFollow) => {
        const cleanName = cleanNameByPeopleIdStr.get(
          peopleFollow.peopleId.toString()
        );
        if (cleanName !== undefined) {
          if (userCleanNames.has(cleanName)) return;
          userCleanNames.add(cleanName);
        }
        const dateFilteredUserOrgUpdates: JORFSearchItem[] = (
          updatedPeoplebyIdMap.get(peopleFollow.peopleId.toString()) ?? []
        ).filter(
          (record: JORFSearchItem) =>
            retroactive != null ||
            JORFtoDate(record.source_date).getTime() >
              peopleFollow.lastUpdate.getTime()
        );
        if (dateFilteredUserOrgUpdates.length > 0)
          newUserPeopleUpdates.set(
            peopleFollow.peopleId.toString(),
            dateFilteredUserOrgUpdates
          );
      });

    let totalUserRecordsCount = 0;
    newUserPeopleUpdates.forEach((items) => {
      totalUserRecordsCount += items.length;
    });

    if (totalUserRecordsCount > 0)
      userUpdateTasks.push({
        userId: user._id,
        userInfo: {
          messageApp: user.messageApp,
          chatId: user.chatId,
          roomId: user.roomId,
          waitingReengagement: user.waitingReengagement,
          status: user.status,
          hasAccount: true,
          lastEngagementAt: user.lastEngagementAt
        },
        updatedRecordsMap: newUserPeopleUpdates,
        recordCount: totalUserRecordsCount
      });
  }

  if (userUpdateTasks.length === 0) return;

  await dispatchTasksToMessageApps<string>(userUpdateTasks, async (task) => {
    const now = windowNow;

    const reengagementExpired =
      now.getTime() -
        task.userInfo.lastEngagementAt.getTime() +
        (retroactive?.windowHeadroomMs ?? 0) >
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
        "people",
        notificationSources,
        retroactive != null ? [...task.updatedRecordsMap.keys()] : undefined
      );

      if (!task.userInfo.waitingReengagement) {
        const whatsAppAPI = messageAppsOptions.whatsAppAPI;
        if (whatsAppAPI == null) {
          await logError(
            "WhatsApp",
            "Undefined messageAppsOptions.whatsAppAPI in notifyPeopleUpdates"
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
          "people",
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
              notification_type: "people",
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
      const updatedRecordsPeopleId = convertPeopleIdStringsToObjectIds(
        [...task.updatedRecordsMap.keys()],
        peopleIdMapByStr
      );

      const res = await User.updateOne(
        {
          _id: task.userId,
          "followedPeople.peopleId": {
            $in: updatedRecordsPeopleId
          }
        },
        { $max: { "followedPeople.$[elem].lastUpdate": coverageCursor } },
        {
          arrayFilters: [
            {
              "elem.peopleId": { $in: updatedRecordsPeopleId }
            }
          ]
        }
      );
      if (res.matchedCount === 0) {
        await logError(
          task.userInfo.messageApp,
          `No lastUpdate updated for user ${task.userId.toString()} after storing pending people update notifications (WH reengagement)`
        );
      }
     */

      return;
    }

    const messageSent = await sendPeopleUpdate(
      task.userInfo,
      task.updatedRecordsMap,
      messageAppsOptions,
      now,
      retroactive != null
    );
    if (!messageSent || retroactive != null) return;

    const updatedRecordsPeopleId = convertPeopleIdStringsToObjectIds(
      [...task.updatedRecordsMap.keys()],
      peopleIdMapByStr
    );

    const res = await User.updateOne(
      {
        _id: task.userId,
        "followedPeople.peopleId": {
          $in: updatedRecordsPeopleId
        }
      },
      { $max: { "followedPeople.$[elem].lastUpdate": coverageCursor } },
      {
        arrayFilters: [
          {
            "elem.peopleId": { $in: updatedRecordsPeopleId }
          }
        ]
      }
    );
    if (res.matchedCount === 0) {
      await logError(
        task.userInfo.messageApp,
        `No lastUpdate updated for user ${task.userId.toString()} after sending people update notifications`
      );
    }
  });
}

export async function sendPeopleUpdate(
  userInfo: ExtendedMiniUserInfo,
  updatedRecordMap: Map<string, JORFSearchItem[]>,
  messageAppsOptions: ExternalMessageOptions,
  // Run-wide clock from the notification path; forwarded to the WH guard so it
  // agrees with the routing decision. Undefined elsewhere → guard uses new Date().
  windowNow?: Date,
  retroactive = false
) {
  if (updatedRecordMap.size === 0) return true;

  const pluralHandler = updatedRecordMap.size > 1 ? "s" : "";

  const markdownLinkEnabled = supportsTextLinks(userInfo.messageApp);

  let notification_text = retroactive
    ? `${RETROACTIVE_HEADER} parmi les personnes que vous suivez :\n\n`
    : `📢 Nouvelle${pluralHandler} publication${pluralHandler} parmi les personnes que vous suivez :\n\n`;

  const keys = Array.from(updatedRecordMap.keys());
  const lastKey = keys[keys.length - 1];

  for (const peopleId of updatedRecordMap.keys()) {
    const peopleRecords = updatedRecordMap.get(peopleId);
    if (peopleRecords === undefined || peopleRecords.length === 0) {
      await logError(
        userInfo.messageApp,
        "FollowedPeople notification update sent with no records"
      );
      continue;
    }

    const prenomNom = peopleRecords[0].prenom + " " + peopleRecords[0].nom;

    const pluralHandlerPeople = peopleRecords.length > 1 ? "s" : "";
    notification_text += `Nouvelle${pluralHandlerPeople} publication${pluralHandlerPeople} pour ${
      markdownLinkEnabled
        ? `[${prenomNom}](${getJORFSearchLinkPeople(prenomNom)})`
        : `*${prenomNom}*`
    }\n\n`;

    notification_text += formatSearchResult(
      peopleRecords,
      markdownLinkEnabled,
      {
        isConfirmation: false,
        isListing: true,
        displayName: "no"
      }
    );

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
    event: "/notification-update-people",
    messageApp: userInfo.messageApp,
    notificationData: notifData,
    hasAccount: true,
    payload: { retroactive }
  });
  return true;
}
