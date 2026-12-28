import { Schema as _Schema, Types, model } from "mongoose";
const Schema = _Schema;
import umami from "../utils/umami.ts";
import {
  IOrganisation,
  ISession,
  IPeople,
  IUser,
  UserModel,
  WikidataId,
  JORFReference,
  NotificationType,
  MessageApp
} from "../types.ts";
import { FunctionTags } from "../entities/FunctionTags.ts";
import { loadUser } from "../entities/Session.ts";
import { cleanPeopleName } from "../utils/JORFSearch.utils.ts";
import { getISOWeek } from "../utils/date.utils.ts";
import { logError } from "../utils/debugLogger.ts";

export const USER_SCHEMA_VERSION = 3;

// Cap on pending notification records (source_ids) kept per user for the broad
// "function"/"organisation"/"meta" types. Oldest records are dropped past this.
export const MAX_PENDING_NOTIFICATION_RECORDS = 300;

// Capped-type pending records older than this are dropped: stale broad updates
// are likely irrelevant by the time the user eventually re-engages.
export const MAX_PENDING_AGE_MS = 90 * 24 * 60 * 60 * 1000; // 90 days

// Safety net for the exempt "people"/"name" types: they are never aged-out, but
// a pathological user can't grow them without bound. Far above any normal usage.
export const MAX_PEOPLE_NAME_RECORDS = 2000;

const escapeRegex = (value: string): string =>
  value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const UserSchema = new Schema<IUser, UserModel>(
  {
    chatId: {
      type: String,
      required: true
    },
    messageApp: {
      type: String,
      required: true
    },
    roomId: {
      type: String,
      required: false,
      default: undefined
    },
    language_code: {
      type: String,
      required: true,
      default: "fr"
    },
    status: {
      type: String,
      enum: ["active", "blocked"],
      default: "active",
      required: true
    },
    waitingReengagement: { type: Boolean, default: false, required: false },
    lastReengagementSentAt: { type: Date, required: false },
    reengagementReminderCount: { type: Number, default: 0, required: false },
    followedPeople: {
      type: [
        {
          peopleId: {
            type: Types.ObjectId
          },
          lastUpdate: {
            type: Date,
            default: Date.now
          }
        }
      ],
      default: [],
      required: true
    },
    followedFunctions: {
      type: [
        {
          functionTag: {
            type: String
          },
          lastUpdate: {
            type: Date,
            default: Date.now
          }
        }
      ],
      default: [],
      required: false
    },
    followedNames: {
      type: [String],
      default: [],
      required: false
    },
    followedOrganisations: {
      type: [
        {
          wikidataId: {
            type: String
          },
          lastUpdate: {
            type: Date,
            default: Date.now
          }
        }
      ],
      default: [],
      required: false
    },
    followedMeta: {
      type: [
        {
          alertString: {
            type: String
          },
          lastUpdate: {
            type: Date,
            default: Date.now
          }
        }
      ],
      default: [],
      required: false
    },
    costHistory: {
      type: [{ operationDate: Date, operationType: String, cost: Number }],
      default: [],
      required: false
    },
    pendingNotifications: {
      type: [
        {
          notificationType: {
            type: String
          },
          source_ids: { type: [String] },
          insertDate: {
            type: Date
          },
          items_nb: {
            type: Number
          },
          retroactiveKeys: {
            type: [String],
            default: undefined
          }
        }
      ],
      default: [],
      required: false
    },
    transferData: {
      type: {
        code: {
          type: String
        },
        expiresAt: {
          type: Date
        }
      },
      required: false,
      default: undefined
    },
    schemaVersion: {
      type: Number,
      required: true
    },
    lastInteractionDay: {
      type: Date,
      required: false,
      default: Date.now
    },
    lastInteractionWeek: {
      type: Date,
      required: false,
      default: Date.now
    },
    lastInteractionMonth: {
      type: Date,
      required: false,
      default: Date.now
    },
    // Despite the name: last *accepted outbound send* to the user (stamped by
    // recordSuccessfulDelivery), not an inbound receive. Diagnostics-only.
    lastMessageReceivedAt: {
      type: Date,
      required: false,
      default: Date.now
    },
    lastEngagementAt: {
      type: Date,
      required: false,
      default: Date.now
    }
  },
  {
    timestamps: true
  }
);

UserSchema.static(
  "findOrCreate",
  async function (session: ISession): Promise<IUser> {
    try {
      if (session.user != null) return session.user;

      const user: IUser | null = await loadUser(session);
      if (user != null) return user;

      umami.log({ event: "/new-user", messageApp: session.messageApp });
      const newUser = await this.create({
        chatId: session.chatId,
        messageApp: session.messageApp,
        roomId: session.roomId,
        language_code: session.language_code,
        schemaVersion: USER_SCHEMA_VERSION
      });

      await newUser.updateInteractionMetrics();
      return newUser;
    } catch (error) {
      await logError(session.messageApp, "Error findOrCreate user", error);
    }
    throw new Error("Error findOrCreate user");
  }
);

UserSchema.method(
  "updateInteractionMetrics",
  async function updateInteractionMetrics(this: IUser): Promise<void> {
    const User = this.constructor as UserModel;

    const currentDay = new Date();
    currentDay.setHours(4, 0, 0, 0);

    // Only fields that differ from the loaded document are written, so a
    // repeat interaction on the same day costs no write.
    const $set: Partial<IUser> = {};

    if (this.waitingReengagement) {
      this.waitingReengagement = false;
      $set.waitingReengagement = false;
    }

    if (this.status === "blocked") {
      umami.log({
        event: "/user-unblocked-joel",
        messageApp: this.messageApp,
        hasAccount: true
      });
      this.status = "active";
      $set.status = "active";
    }

    // Daily active users
    if (this.lastInteractionDay.toDateString() !== currentDay.toDateString()) {
      this.lastInteractionDay = currentDay;
      $set.lastInteractionDay = currentDay;
      umami.log({
        event: "/daily-active-user",
        messageApp: this.messageApp,
        hasAccount: true
      });
    }

    // Weekly active users
    const thisWeek = getISOWeek(currentDay);
    const lastInteractionWeek = getISOWeek(this.lastInteractionWeek);

    if (thisWeek !== lastInteractionWeek) {
      this.lastInteractionWeek = currentDay;
      $set.lastInteractionWeek = currentDay;
      umami.log({
        event: "/weekly-active-user",
        messageApp: this.messageApp,
        hasAccount: true
      });
    }

    // Monthly active users
    if (
      this.lastInteractionMonth.getMonth() !== currentDay.getMonth() ||
      this.lastInteractionMonth.getFullYear() !== currentDay.getFullYear()
    ) {
      const startMonth = new Date(currentDay);
      startMonth.setDate(1);

      this.lastInteractionMonth = startMonth;
      $set.lastInteractionMonth = startMonth;

      umami.log({
        event: "/monthly-active-user",
        messageApp: this.messageApp,
        hasAccount: true
      });
    }

    if (Object.keys($set).length === 0) return;
    await User.updateOne({ _id: this._id }, { $set });
  }
);

UserSchema.method(
  "checkFollowedPeople",
  function checkFollowedPeople(
    this: IUser,
    people: IPeople | Types.ObjectId
  ): boolean {
    const peopleId = people instanceof Types.ObjectId ? people : people._id;
    return this.followedPeople.some(
      (person) => person.peopleId.toString() === peopleId.toString()
    );
  }
);

UserSchema.method(
  "addFollowedPeople",
  async function addFollowedPeople(this: IUser, peopleToFollow: IPeople) {
    const User = this.constructor as UserModel;

    const now = new Date();

    const res = await User.updateOne(
      { _id: this._id, "followedPeople.peopleId": { $ne: peopleToFollow._id } },
      {
        $push: {
          followedPeople: {
            peopleId: peopleToFollow._id,
            lastUpdate: now
          }
        }
      }
    );

    if (res.modifiedCount > 0) {
      this.followedPeople.push({
        peopleId: peopleToFollow._id,
        lastUpdate: now
      });
      return true;
    }
    return false;
  }
);

UserSchema.method(
  "addFollowedPeopleBulk",
  async function addFollowedPeopleBulk(this: IUser, peopleToFollow: IPeople[]) {
    const User = this.constructor as UserModel;

    const now = new Date();

    const ops = peopleToFollow.map((people) => ({
      updateOne: {
        filter: {
          _id: this._id,
          "followedPeople.peopleId": { $ne: people._id }
        },
        update: {
          $push: {
            followedPeople: { peopleId: people._id, lastUpdate: now }
          }
        }
      }
    }));

    if (ops.length === 0) return true;

    await User.bulkWrite(ops, { ordered: false });

    // Best-effort sync in-memory (non-authoritative)
    for (const people of peopleToFollow) {
      if (this.checkFollowedPeople(people._id)) continue;
      this.followedPeople.push({
        peopleId: people._id,
        lastUpdate: now
      });
    }
    return true;
  }
);

UserSchema.method(
  "removeFollowedPeople",
  async function removeFollowedPeople(
    this: IUser,
    peopleToUnfollow: IPeople | Types.ObjectId
  ) {
    const User = this.constructor as UserModel;

    const peopleId =
      peopleToUnfollow instanceof Types.ObjectId
        ? peopleToUnfollow
        : peopleToUnfollow._id;

    const res = await User.updateOne(
      { _id: this._id, "followedPeople.peopleId": peopleId },
      { $pull: { followedPeople: { peopleId } } }
    );

    if (res.modifiedCount > 0) {
      this.followedPeople = this.followedPeople.filter(
        (elem) => elem.peopleId.toString() !== peopleId.toString()
      );
      return true;
    }
    return false;
  }
);

UserSchema.method(
  "checkFollowedFunction",
  function checkFollowedFunction(this: IUser, fct: FunctionTags): boolean {
    return this.followedFunctions.some((elem) => {
      return elem.functionTag === fct;
    });
  }
);

UserSchema.method(
  "addFollowedFunction",
  async function addFollowedFunction(this: IUser, fct: FunctionTags) {
    const User = this.constructor as UserModel;

    const now = new Date();

    const res = await User.updateOne(
      { _id: this._id, "followedFunctions.functionTag": { $ne: fct } },
      {
        $push: {
          followedFunctions: { functionTag: fct, lastUpdate: now }
        }
      }
    );

    if (res.modifiedCount > 0) {
      this.followedFunctions.push({ functionTag: fct, lastUpdate: now });
      return true;
    }
    return false;
  }
);

UserSchema.method(
  "removeFollowedFunction",
  async function removeFollowedFunction(this: IUser, fct: FunctionTags) {
    const User = this.constructor as UserModel;

    const res = await User.updateOne(
      { _id: this._id, "followedFunctions.functionTag": fct },
      { $pull: { followedFunctions: { functionTag: fct } } }
    );

    if (res.modifiedCount > 0) {
      this.followedFunctions = this.followedFunctions.filter(
        (elem) => elem.functionTag !== fct
      );
      return true;
    }
    return false;
  }
);

UserSchema.method(
  "checkFollowedName",
  function checkFollowedName(this: IUser, name: string): boolean {
    const nameClean = cleanPeopleName(name);
    return this.followedNames.some((elem) => {
      return elem.toUpperCase() === nameClean.toUpperCase();
    });
  }
);

UserSchema.method(
  "checkFollowedAlertString",
  function checkFollowedAlertString(this: IUser, alertString: string): boolean {
    const normalizedAlertString = alertString.trim().toLowerCase();
    return this.followedMeta.some((elem) => {
      return elem.alertString.trim().toLowerCase() === normalizedAlertString;
    });
  }
);

UserSchema.method(
  "addFollowedAlertString",
  async function addFollowedAlertString(this: IUser, alertString: string) {
    const User = this.constructor as UserModel;

    const trimmed = alertString.trim();
    const regex = new RegExp(`^${escapeRegex(trimmed)}$`, "i");

    const now = new Date();

    const res = await User.updateOne(
      {
        _id: this._id,
        followedMeta: { $not: { $elemMatch: { alertString: regex } } }
      },
      {
        $push: {
          followedMeta: { alertString: trimmed, lastUpdate: now }
        }
      }
    );

    if (res.modifiedCount > 0) {
      this.followedMeta.push({ alertString: trimmed, lastUpdate: now });
      return true;
    }
    return false;
  }
);

UserSchema.method(
  "removeFollowedAlertString",
  async function removeFollowedAlertString(this: IUser, alertString: string) {
    const User = this.constructor as UserModel;

    const trimmed = alertString.trim();
    const regex = new RegExp(`^${escapeRegex(trimmed)}$`, "i");

    const res = await User.updateOne(
      { _id: this._id, followedMeta: { $elemMatch: { alertString: regex } } },
      { $pull: { followedMeta: { alertString: regex } } }
    );

    if (res.modifiedCount > 0) {
      const normalized = trimmed.toLowerCase();
      this.followedMeta = this.followedMeta.filter(
        (elem) => elem.alertString.trim().toLowerCase() !== normalized
      );
      return true;
    }
    return false;
  }
);

UserSchema.method(
  "checkFollowedOrganisation",
  function checkFollowedOrganisation(
    this: IUser,
    organisation: IOrganisation | WikidataId
  ): boolean {
    const wikidataId =
      typeof organisation === "string" ? organisation : organisation.wikidataId;
    return this.followedOrganisations.some(
      (elem) => elem.wikidataId === wikidataId
    );
  }
);

UserSchema.method(
  "addFollowedOrganisation",
  async function addFollowedOrganisation(
    this: IUser,
    organisation: IOrganisation | WikidataId
  ) {
    const User = this.constructor as UserModel;

    const wikidataId =
      typeof organisation === "string" ? organisation : organisation.wikidataId;

    const now = new Date();

    const res = await User.updateOne(
      {
        _id: this._id,
        "followedOrganisations.wikidataId": { $ne: wikidataId }
      },
      {
        $push: {
          followedOrganisations: { wikidataId, lastUpdate: now }
        }
      }
    );

    if (res.modifiedCount > 0) {
      this.followedOrganisations.push({ wikidataId, lastUpdate: now });
      return true;
    }
    return false;
  }
);

UserSchema.method(
  "removeFollowedOrganisation",
  async function removeFollowedOrganisation(
    this: IUser,
    organisation: IOrganisation | WikidataId
  ) {
    const User = this.constructor as UserModel;

    const wikidataId =
      typeof organisation === "string" ? organisation : organisation.wikidataId;

    const res = await User.updateOne(
      { _id: this._id, "followedOrganisations.wikidataId": wikidataId },
      { $pull: { followedOrganisations: { wikidataId } } }
    );

    if (res.modifiedCount > 0) {
      this.followedOrganisations = this.followedOrganisations.filter(
        (elem) => elem.wikidataId !== wikidataId
      );
      return true;
    }
    return false;
  }
);

UserSchema.method(
  "addFollowedName",
  async function addFollowedName(this: IUser, name: string) {
    const User = this.constructor as UserModel;

    const nameClean = cleanPeopleName(name);
    const regex = new RegExp(`^${escapeRegex(nameClean)}$`, "i");

    const res = await User.updateOne(
      {
        _id: this._id,
        followedNames: { $not: { $elemMatch: { $regex: regex } } }
      },
      { $push: { followedNames: nameClean } }
    );

    if (res.modifiedCount > 0) {
      this.followedNames.push(nameClean);
      return true;
    }
    return false;
  }
);

UserSchema.method(
  "removeFollowedName",
  async function removeFollowedName(this: IUser, name: string) {
    const User = this.constructor as UserModel;

    const nameClean = cleanPeopleName(name);
    const regex = new RegExp(`^${escapeRegex(nameClean)}$`, "i");

    const res = await User.updateOne(
      { _id: this._id, followedNames: { $elemMatch: { $regex: regex } } },
      { $pull: { followedNames: regex } }
    );

    if (res.modifiedCount > 0) {
      this.followedNames = this.followedNames.filter(
        (elem) =>
          cleanPeopleName(elem).toUpperCase() !== nameClean.toUpperCase()
      );
      return true;
    }
    return false;
  }
);

UserSchema.method(
  "followsNothing",
  function followsNothing(this: IUser): boolean {
    return (
      this.followedPeople.length +
        this.followedNames.length +
        this.followedFunctions.length +
        this.followedOrganisations.length +
        this.followedMeta.length ===
      0
    );
  }
);

export interface UserFollowsToRemove {
  peopleIds?: Types.ObjectId[];
  names?: string[];
  alertStrings?: string[];
  wikidataIds?: WikidataId[];
  functionTags?: FunctionTags[];
}

/**
 * Removes several follows of `user` in one update, matching each kind the way
 * the single-item `removeFollowed*` methods do (names and alert strings
 * case-insensitively), and mirrors the removal on the in-memory document.
 */
export async function removeUserFollows(
  user: IUser,
  follows: UserFollowsToRemove
): Promise<void> {
  const User = user.constructor as UserModel;
  const exactly = (value: string) => new RegExp(`^${escapeRegex(value)}$`, "i");

  const peopleIds = follows.peopleIds ?? [];
  const names = (follows.names ?? []).map(cleanPeopleName);
  const alertStrings = (follows.alertStrings ?? []).map((a) => a.trim());
  const wikidataIds = follows.wikidataIds ?? [];
  const functionTags = follows.functionTags ?? [];

  const $pull: Record<string, unknown> = {};
  if (peopleIds.length > 0)
    $pull.followedPeople = { peopleId: { $in: peopleIds } };
  if (names.length > 0) $pull.followedNames = { $in: names.map(exactly) };
  if (alertStrings.length > 0)
    $pull.followedMeta = { alertString: { $in: alertStrings.map(exactly) } };
  if (wikidataIds.length > 0)
    $pull.followedOrganisations = { wikidataId: { $in: wikidataIds } };
  if (functionTags.length > 0)
    $pull.followedFunctions = { functionTag: { $in: functionTags } };
  if (Object.keys($pull).length === 0) return;

  await User.updateOne({ _id: user._id }, { $pull });

  const peopleIdSet = new Set(peopleIds.map((id) => id.toString()));
  const nameSet = new Set(names.map((n) => n.toUpperCase()));
  const alertSet = new Set(alertStrings.map((a) => a.toLowerCase()));
  const wikidataIdSet = new Set<string>(wikidataIds);
  const functionTagSet = new Set<string>(functionTags);
  user.followedPeople = user.followedPeople.filter(
    (elem) => !peopleIdSet.has(elem.peopleId.toString())
  );
  user.followedNames = user.followedNames.filter(
    (elem) => !nameSet.has(cleanPeopleName(elem).toUpperCase())
  );
  user.followedMeta = user.followedMeta.filter(
    (elem) => !alertSet.has(elem.alertString.trim().toLowerCase())
  );
  user.followedOrganisations = user.followedOrganisations.filter(
    (elem) => !wikidataIdSet.has(elem.wikidataId)
  );
  user.followedFunctions = user.followedFunctions.filter(
    (elem) => !functionTagSet.has(elem.functionTag)
  );
}

UserSchema.static(
  "insertPendingNotifications",
  async function insertPendingNotifications(
    userId: Types.ObjectId,
    messageApp: MessageApp,
    notificationType: NotificationType,
    notificationSources: Map<JORFReference, number>,
    retroactiveKeys?: string[]
  ): Promise<void> {
    const source_ids: JORFReference[] = [];
    let items_nb = 0;

    const now = new Date();

    const user = await this.findOne(
      { _id: userId },
      { pendingNotifications: 1 }
    ).lean();
    if (user === null) {
      await logError(
        messageApp,
        `insertPendingNotifications couldn't find user with id ${userId.toString()}`
      );
      return;
    }

    for (const source of notificationSources.keys()) {
      if (
        user.pendingNotifications.some((elem) =>
          elem.source_ids.includes(source)
        )
      )
        continue;

      source_ids.push(source);
      const elem_nb = notificationSources.get(source);
      if (elem_nb != null) items_nb += elem_nb;
    }
    if (source_ids.length === 0) return;

    const newNotification: IUser["pendingNotifications"][number] = {
      notificationType,
      source_ids,
      insertDate: now,
      items_nb,
      ...(retroactiveKeys != null ? { retroactiveKeys } : {})
    };

    // Build the full list (oldest first, new batch is newest) and walk it
    // newest-first, keeping each type within its budget and dropping the oldest
    // records beyond it. "people"/"name" follows are specific: never aged-out,
    // only bounded by a large safety cap. Capped types are bounded by record
    // count AND dropped once older than MAX_PENDING_AGE_MS.
    const fullList = [...user.pendingNotifications, newNotification];
    const trimmed: IUser["pendingNotifications"] = [];
    const ageCutoffMs = now.getTime() - MAX_PENDING_AGE_MS;
    let keptCapped = 0;
    let keptExempt = 0;

    // Keep only the newest `remaining` source_ids of a batch (proportional items_nb).
    const sliceBatch = (
      batch: IUser["pendingNotifications"][number],
      remaining: number
    ): IUser["pendingNotifications"][number] => {
      const slicedIds = batch.source_ids.slice(
        batch.source_ids.length - remaining
      );
      return {
        ...batch,
        source_ids: slicedIds,
        items_nb: Math.round(
          (batch.items_nb * remaining) / batch.source_ids.length
        )
      };
    };

    for (let i = fullList.length - 1; i >= 0; i--) {
      const batch = fullList[i];
      const isExempt =
        batch.notificationType === "people" ||
        batch.notificationType === "name";

      const budget = isExempt
        ? MAX_PEOPLE_NAME_RECORDS - keptExempt
        : MAX_PENDING_NOTIFICATION_RECORDS - keptCapped;

      // Drop stale capped records, and anything beyond its type budget.
      if (!isExempt && batch.insertDate.getTime() < ageCutoffMs) continue;
      if (budget <= 0) continue;

      if (batch.source_ids.length <= budget) {
        trimmed.unshift(batch);
        if (isExempt) keptExempt += batch.source_ids.length;
        else keptCapped += batch.source_ids.length;
      } else {
        // boundary batch: keep only the newest `budget` source_ids
        trimmed.unshift(sliceBatch(batch, budget));
        if (isExempt) keptExempt += budget;
        else keptCapped += budget;
      }
    }

    await this.updateOne(
      { _id: userId },
      {
        $set: {
          pendingNotifications: trimmed
        }
      }
    );
  }
);

// Partial index: only docs waiting for re-engagement are indexed, keeping the
// sweep query's index small (the vast majority of users are not waiting).
UserSchema.index(
  { messageApp: 1, lastReengagementSentAt: 1 },
  { partialFilterExpression: { waitingReengagement: true } }
);

UserSchema.index({ "followedPeople.peopleId": 1 });
UserSchema.index({ "followedFunctions.functionTag": 1 });
UserSchema.index({ "followedOrganisations.wikidataId": 1 });

UserSchema.index({ "transferData.code": 1 });

UserSchema.index({ messageApp: 1, chatId: 1 }, { unique: true });

export default model<IUser, UserModel>("User", UserSchema);
