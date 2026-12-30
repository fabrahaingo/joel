import { supportsTextLinks } from "../utils/uiLimits.ts";
import {
  ExtendedMiniUserInfo,
  ExternalMessageOptions,
  MessageSendingOptionsExternal,
  sendMessage
} from "../entities/Session.ts";
import { JORFSearchItem } from "../entities/JORFSearchResponse.ts";
import {
  IOrganisation,
  IUser,
  JORFReference,
  MessageApp,
  WikidataId
} from "../types.ts";
import Organisation from "../models/Organisation.ts";
import User from "../models/User.ts";
import {
  formatDuration,
  JORFtoDate,
  timeDaysBetweenDates
} from "../utils/date.utils.ts";
import { formatSearchResult } from "../utils/formatSearchResult.ts";
import { getJORFSearchLinkOrganisation } from "../utils/JORFSearch.utils.ts";
import umami, { UmamiNotificationData } from "../utils/umami.ts";
import {
  NotificationTask,
  RETROACTIVE_HEADER,
  RetroactiveScope,
  dispatchTasksToMessageApps
} from "./notificationDispatch.ts";
import {
  LeafFormatter,
  createReferenceGrouping,
  formatGroupedRecords,
  groupRecordsBy,
  SeparatorSelector
} from "./grouping.ts";
import { getSplitTextMessageSize } from "../utils/text.utils.ts";
import { logError } from "../utils/debugLogger.ts";
import { QueryFilter, Types } from "mongoose";
import {
  sendWhatsAppTemplate,
  WHATSAPP_NEAR_MISS_WINDOW_MS,
  WHATSAPP_REENGAGEMENT_TIMEOUT_WITH_MARGIN_MS
} from "../entities/WhatsAppSession.ts";

const DEFAULT_GROUP_SEPARATOR = "====================\n\n";
const DEFAULT_SUBGROUP_SEPARATOR = "\n--------------------\n\n";

const organisationReferenceGrouping = createReferenceGrouping({
  omitOrganisationNames: true
});

const organisationLeafFormatter: LeafFormatter = (
  records,
  markdownEnabled,
  config
) =>
  formatSearchResult(records, markdownEnabled, {
    isConfirmation: false,
    isListing: true,
    displayName: "all",
    omitOrganisationNames: config.omitOrganisationNames ?? false,
    omitReference: true
  });

const organisationSeparatorSelector: SeparatorSelector = () =>
  DEFAULT_SUBGROUP_SEPARATOR;

export async function notifyOrganisationsUpdates(
  allUpdatedRecords: JORFSearchItem[],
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
  const updatedOrgsWikidataIdSet = new Set<WikidataId>(
    allUpdatedRecords
      .flatMap((r) => r.organisations)
      .map((o) => o.wikidata_id)
      .filter((id): id is WikidataId => !!id)
  );
  if (updatedOrgsWikidataIdSet.size === 0) return;

  const updatedOrgsInDb: IOrganisation[] = await Organisation.find({
    wikidataId: { $in: [...updatedOrgsWikidataIdSet] }
  }).lean();
  if (updatedOrgsInDb.length === 0) return;

  let dbFilters: QueryFilter<IUser> = {
    followedOrganisations: {
      $exists: true,
      $not: { $size: 0 },
      $elemMatch: {
        wikidataId: {
          $in: updatedOrgsInDb.map((o) => o.wikidataId)
        }
      }
    },
    status: "active",
    messageApp: { $in: enabledApps }
  };
  if (userIds != null) {
    if (userIds.length === 0) {
      throw new Error("Empty userIds provided to notifyOrganisationsUpdates");
    }
    dbFilters = { ...dbFilters, _id: { $in: userIds } };
  }

  const usersFollowingOrganisations = await User.find(dbFilters, {
    _id: 1,
    chatId: 1,
    roomId: 1,
    messageApp: 1,
    followedOrganisations: { wikidataId: 1, lastUpdate: 1 },
    schemaVersion: 1,
    waitingReengagement: 1,
    status: 1,
    lastEngagementAt: 1
  }).lean();
  if (usersFollowingOrganisations.length === 0) return;

  const orgNameById = new Map<WikidataId, string>(
    updatedOrgsInDb.map((o) => [o.wikidataId, o.nom])
  );

  const updatedRecordsWithOrgsInDb = allUpdatedRecords.filter((r) =>
    r.organisations.some(
      ({ wikidata_id }) => !!wikidata_id && orgNameById.has(wikidata_id)
    )
  );

  const updatedOrganisationsbyIdMap = new Map<WikidataId, JORFSearchItem[]>();

  updatedRecordsWithOrgsInDb.forEach((item) => {
    item.organisations.forEach(({ wikidata_id }) => {
      if (wikidata_id != undefined) {
        const list = updatedOrganisationsbyIdMap.get(wikidata_id);
        if (list === undefined)
          updatedOrganisationsbyIdMap.set(wikidata_id, [item]);
        else list.push(item);
      }
    });
  });

  const userUpdateTasks: NotificationTask<WikidataId>[] = [];

  for (const user of usersFollowingOrganisations) {
    const newUserOrganisationsUpdates = new Map<WikidataId, JORFSearchItem[]>();

    user.followedOrganisations
      .filter(
        (orgFollow) =>
          updatedOrganisationsbyIdMap.has(orgFollow.wikidataId) &&
          (retroactive?.keys?.has(orgFollow.wikidataId) ?? true)
      )
      .forEach((orgFollow) => {
        const dateFilteredUserOrgUpdates: JORFSearchItem[] = (
          updatedOrganisationsbyIdMap.get(orgFollow.wikidataId) ?? []
        ).filter(
          (record: JORFSearchItem) =>
            retroactive != null ||
            JORFtoDate(record.source_date).getTime() >
              orgFollow.lastUpdate.getTime()
        );
        if (dateFilteredUserOrgUpdates.length > 0)
          newUserOrganisationsUpdates.set(
            orgFollow.wikidataId,
            dateFilteredUserOrgUpdates
          );
      });

    let totalUserRecordsCount = 0;
    newUserOrganisationsUpdates.forEach((items) => {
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
        updatedRecordsMap: newUserOrganisationsUpdates,
        recordCount: totalUserRecordsCount
      });
  }

  if (userUpdateTasks.length === 0) return;

  await dispatchTasksToMessageApps<WikidataId>(
    userUpdateTasks,
    async (task) => {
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
          "organisation",
          notificationSources,
          retroactive != null ? [...task.updatedRecordsMap.keys()] : undefined
        );

        if (!task.userInfo.waitingReengagement) {
          const whatsAppAPI = messageAppsOptions.whatsAppAPI;
          if (whatsAppAPI == null) {
            await logError(
              "WhatsApp",
              "Undefined messageAppsOptions.whatsAppAPI in notifyOrganisationsUpdates"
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
            "organisation",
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
                notification_type: "organisation",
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
        const updatedWikidataIds = [...task.updatedRecordsMap.keys()];
        const res = await User.updateOne(
          {
            _id: task.userId,
            "followedOrganisations.wikidataId": {
              $in: updatedWikidataIds
            }
          },
          { $max: { "followedOrganisations.$[elem].lastUpdate": coverageCursor } },
          {
            arrayFilters: [
              {
                "elem.wikidataId": {
                  $in: updatedWikidataIds
                }
              }
            ]
          }
        );
        if (res.matchedCount === 0) {
          await logError(
            task.userInfo.messageApp,
            `No lastUpdate updated for user ${task.userId.toString()} after storing pending organisation update notifications (WH reengagement)`
          );
        }
        */

        return;
      }

      const messageSent = await sendOrganisationUpdate(
        task.userInfo,
        task.updatedRecordsMap,
        orgNameById,
        messageAppsOptions,
        now,
        retroactive != null
      );
      if (!messageSent || retroactive != null) return;

      const res = await User.updateOne(
        {
          _id: task.userId,
          "followedOrganisations.wikidataId": {
            $in: [...task.updatedRecordsMap.keys()]
          }
        },
        {
          $max: { "followedOrganisations.$[elem].lastUpdate": coverageCursor }
        },
        {
          arrayFilters: [
            {
              "elem.wikidataId": {
                $in: [...task.updatedRecordsMap.keys()]
              }
            }
          ]
        }
      );
      if (res.matchedCount === 0) {
        await logError(
          task.userInfo.messageApp,
          `No lastUpdate updated for user ${task.userId.toString()} after sending organisation update notifications`
        );
      }
    }
  );
}

export async function sendOrganisationUpdate(
  userInfo: ExtendedMiniUserInfo,
  organisationsUpdateRecordsMap: Map<WikidataId, JORFSearchItem[]>,
  orgNameById: Map<WikidataId, string>,
  messageAppsOptions: ExternalMessageOptions,
  // Run-wide clock from the notification path; forwarded to the WH guard.
  windowNow?: Date,
  retroactive = false
): Promise<boolean> {
  if (organisationsUpdateRecordsMap.size === 0) return true;

  let notification_text = retroactive
    ? `${RETROACTIVE_HEADER} parmi les organisations que vous suivez :\n\n`
    : "📢 Nouvelles publications parmi les organisations que vous suivez :\n\n";

  const markdownLinkEnabled = supportsTextLinks(userInfo.messageApp);

  const keys = Array.from(organisationsUpdateRecordsMap.keys());
  const lastKey = keys[keys.length - 1];

  for (const orgId of organisationsUpdateRecordsMap.keys()) {
    const orgName = orgNameById.get(orgId);
    if (orgName === undefined) {
      await logError(
        userInfo.messageApp,
        "Unable to find the name of the organisation with wikidataId " + orgId
      );
      continue;
    }
    const orgRecords = organisationsUpdateRecordsMap.get(orgId);
    if (orgRecords === undefined || orgRecords.length === 0) {
      await logError(
        userInfo.messageApp,
        "Organisation notification update sent with no records"
      );
      continue;
    }

    const pluralHandler = orgRecords.length > 1 ? "s" : "";
    notification_text += `Nouvelle${pluralHandler} publication${pluralHandler} pour ${
      markdownLinkEnabled
        ? `[${orgName}](${getJORFSearchLinkOrganisation(orgId)})`
        : `*${orgName}*`
    }\n\n`;

    const groupedByReference = groupRecordsBy(
      orgRecords,
      organisationReferenceGrouping
    );

    const formattedGroups = formatGroupedRecords(
      groupedByReference,
      organisationReferenceGrouping,
      markdownLinkEnabled,
      organisationLeafFormatter,
      organisationSeparatorSelector
    );

    notification_text +=
      formattedGroups.length > 0
        ? formattedGroups
        : formatSearchResult(orgRecords, markdownLinkEnabled, {
            isConfirmation: false,
            isListing: true,
            displayName: "all",
            omitOrganisationNames: true
          });

    if (orgId !== lastKey) notification_text += DEFAULT_GROUP_SEPARATOR;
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
    updated_follows_nb: organisationsUpdateRecordsMap.size,
    total_records_nb: organisationsUpdateRecordsMap
      .values()
      .reduce((total: number, value) => total + value.length, 0),
    last_engagement_delay_days: timeDaysBetweenDates(
      userInfo.lastEngagementAt,
      new Date()
    )
  };

  await umami.logAsync({
    event: "/notification-update-organisation",
    messageApp: userInfo.messageApp,
    notificationData: notifData,
    hasAccount: true,
    payload: { retroactive }
  });
  return true;
}
