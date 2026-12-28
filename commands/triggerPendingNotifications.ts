import { ISession, JORFReference } from "../types.ts";
import { logError } from "../utils/debugLogger.ts";
import { timeDaysBetweenDates } from "../utils/date.utils.ts";
import { notifyAllFollows } from "../notifications/runNotificationProcess.ts";
import { withOwnDispatchLimits } from "../notifications/notificationDispatch.ts";
import { notifyPeopleUpdates } from "../notifications/peopleNotifications.ts";
import { notifyOrganisationsUpdates } from "../notifications/organisationNotifications.ts";
import { JORFSearchItem } from "../entities/JORFSearchResponse.ts";
import pLimit from "p-limit";
import { JORFSearchPublication } from "../entities/JORFSearchResponseMeta.ts";
import {
  callJORFSearchReference,
  keepTypingWhileRetrying
} from "../utils/JORFSearch.utils.ts";
import User from "../models/User.ts";
import { Publication } from "../models/Publication.ts";
import { JORFSEARCH_UNAVAILABLE_TEXT } from "../utils/jorfSearchHealth.ts";

// Pending refs are re-fetched from JORFSearch on re-engagement. A pending pile
// can hold hundreds of refs, so fetch a few in parallel rather than serially.
// callJORFSearchReference already retries with backoff on transient failures,
// and reports the failure itself.
const FETCH_CONCURRENCY = 4;

const PENDING_KEPT_TEXT = `${JORFSEARCH_UNAVAILABLE_TEXT}

Vos notifications en attente sont conservées et vous seront envoyées à votre prochain message.`;

/** The stored publications of pending text-alert batches, as plain objects. */
async function findPendingPublications(
  ids: JORFReference[]
): Promise<JORFSearchPublication[]> {
  if (ids.length === 0) return [];
  return await Publication.find(
    { id: { $in: ids } },
    { _id: 0, __v: 0, normalizedTitle: 0, normalizedTitleWords: 0 }
  ).lean<JORFSearchPublication[]>();
}

export const triggerPendingNotifications = async (
  session: ISession
): Promise<void> => {
  try {
    if (session.user == null) {
      await logError(
        session.messageApp,
        `No user found during triggerPendingNotifications for app ${session.messageApp} and id ${session.chatId}`,
        new Error("No user found for triggerPendingNotifications")
      );
      await session.sendMessage("Veuillez ajouter un suivi.");
      return;
    }
    // Note: the re-engagement flag is cleared atomically together with pending +
    // reminder count in the single $set below, after notifyAllFollows succeeds.
    // Clearing it separately up-front left flag:false but pending intact whenever
    // notifyAllFollows threw. The inbound reset in handleIncomingMessage already
    // clears the flag on the normal path.
    if (session.user.pendingNotifications.length == 0) {
      await session.sendMessage("Aucune notification en attente.");
      return;
    }

    let source_id_publications: JORFReference[] = [];
    let source_id_items: JORFReference[] = [];
    // Retroactive batches skip the follows' lastUpdate filter on replay: their
    // records are dated before it by construction.
    const retroactive = {
      people: { refs: new Set<JORFReference>(), keys: new Set<string>() },
      organisation: { refs: new Set<JORFReference>(), keys: new Set<string>() }
    };

    let people_item_nb = 0;
    let function_item_nb = 0;
    let organisation_item_nb = 0;
    let name_item_nb = 0;
    let meta_item_nb = 0;

    for (const pendingNotification of session.user.pendingNotifications) {
      switch (pendingNotification.notificationType) {
        case "people":
          people_item_nb += pendingNotification.items_nb;
          break;
        case "function":
          function_item_nb += pendingNotification.items_nb;
          break;
        case "organisation":
          organisation_item_nb += pendingNotification.items_nb;
          break;
        case "name":
          name_item_nb += pendingNotification.items_nb;
          break;
        case "meta":
          meta_item_nb += pendingNotification.items_nb;
          break;
      }

      const retroKeys = pendingNotification.retroactiveKeys;
      if (
        retroKeys != null &&
        (pendingNotification.notificationType === "people" ||
          pendingNotification.notificationType === "organisation")
      ) {
        const target = retroactive[pendingNotification.notificationType];
        pendingNotification.source_ids.forEach((id) => target.refs.add(id));
        retroKeys.forEach((key) => target.keys.add(key));
      } else if (pendingNotification.notificationType === "meta") {
        source_id_publications = source_id_publications.concat(
          pendingNotification.source_ids
        );
      } else {
        source_id_items = source_id_items.concat(
          pendingNotification.source_ids
        );
      }
    }

    const limit = pLimit(FETCH_CONCURRENCY);
    const itemsOut = new Map<JORFReference, JORFSearchItem[]>(); // keep order

    // The same reference can appear in several pending batches; fetch it once.
    const uniqueReferences = [
      ...new Set([
        ...source_id_items,
        ...retroactive.people.refs,
        ...retroactive.organisation.refs
      ])
    ];

    // Delivering a partial pile and then clearing it would lose the items of
    // the refs that failed, so one failure keeps the whole pile for later and
    // skips the refs not fetched yet.
    const failedReferences: JORFReference[] = [];
    const [candidateJORFPublications] = await Promise.all([
      findPendingPublications(source_id_publications),
      ...uniqueReferences.map((ref) =>
        limit(async () => {
          if (failedReferences.length > 0) return;
          const res = await callJORFSearchReference(
            ref,
            session.messageApp,
            keepTypingWhileRetrying(session)
          );
          if (res == null) {
            failedReferences.push(ref);
            return;
          }
          itemsOut.set(ref, res);
        })
      )
    ]);

    if (failedReferences.length > 0) {
      await session.sendMessage(PENDING_KEPT_TEXT);
      return;
    }

    const itemsOf = (refs: Iterable<JORFReference>): JORFSearchItem[] =>
      [...new Set(refs)].flatMap((ref) => itemsOut.get(ref) ?? []);

    const candidateJORFSearchItems = itemsOf(source_id_items);

    const userId = session.user._id;
    // The user is waiting: their sends must not queue behind a scheduled run.
    const failedHandlers = await withOwnDispatchLimits(() =>
      notifyAllFollows(
        candidateJORFSearchItems,
        candidateJORFPublications,
        [session.messageApp],
        session.extractMessageAppsOptions(),
        // Immediate re-engagement trigger: window clock is now. (forceWHMessages
        // below skips the window check anyway, but the param is required.)
        new Date(),
        [userId],
        true
      )
    );

    const retroactiveDeliveries = [
      {
        name: "retroactive people",
        batch: retroactive.people,
        notify: notifyPeopleUpdates
      },
      {
        name: "retroactive organisations",
        batch: retroactive.organisation,
        notify: notifyOrganisationsUpdates
      }
    ];
    for (const { name, batch, notify } of retroactiveDeliveries) {
      if (batch.refs.size === 0) continue;
      const now = new Date();
      try {
        await withOwnDispatchLimits(() =>
          notify(
            itemsOf(batch.refs),
            [session.messageApp],
            session.extractMessageAppsOptions(),
            now,
            [userId],
            true,
            now,
            { keys: batch.keys }
          )
        );
      } catch (error) {
        failedHandlers.push(name);
        await logError(
          session.messageApp,
          `Error delivering pending ${name} notifications`,
          error
        );
      }
    }

    if (failedHandlers.length > 0) {
      // Keep the pending queue so the user can retrigger; clearing it here would
      // drop the notifications the failed handlers never delivered.
      await logError(
        session.messageApp,
        `Pending notifications kept for user ${session.user._id.toString()}: handlers failed (${failedHandlers.join(", ")})`
      );
      return;
    }

    await User.updateOne(
      { _id: session.user._id },
      {
        $set: {
          waitingReengagement: false,
          pendingNotifications: [],
          reengagementReminderCount: 0
        }
      }
    );

    const earliestInsertDate = session.user.pendingNotifications.reduce(
      (earliest: Date, notification) => {
        if (notification.insertDate.getTime() < earliest.getTime())
          return notification.insertDate;
        return earliest;
      },
      session.user.pendingNotifications[0].insertDate
    );

    session.log({
      event: "/trigger-pending-updates",
      payload: {
        reengagement_delay_days: timeDaysBetweenDates(
          earliestInsertDate,
          new Date()
        ),
        number_batches: session.user.pendingNotifications.length,
        people_item_nb: people_item_nb,
        name_item_nb: name_item_nb,
        function_item_nb: function_item_nb,
        organisation_item_nb: organisation_item_nb,
        meta_item_nb: meta_item_nb
      }
    });
  } catch (error) {
    await logError(
      session.messageApp,
      "Error in triggerPendingNotifications command",
      error
    );
  }
};
