import { Types } from "mongoose";
import Organisation from "../models/Organisation.ts";
import People from "../models/People.ts";
import User from "../models/User.ts";
import { MessageApp, IUser } from "../types.ts";
import umami from "./umami.ts";
import { logError } from "./debugLogger.ts";

function uniqueObjectIds(
  ids: (Types.ObjectId | undefined)[]
): Types.ObjectId[] {
  const uniqueIds = new Set<string>();
  const result: Types.ObjectId[] = [];

  ids.forEach((id) => {
    if (id == null) return;
    const idStr = id.toString();
    if (!uniqueIds.has(idStr)) {
      uniqueIds.add(idStr);
      result.push(id);
    }
  });

  return result;
}

function uniqueStrings(values: string[]): string[] {
  return Array.from(new Set(values));
}

/**
 * Deletes the people and organisations among the given ones that no user
 * follows any more: one query per kind finds those still followed, one
 * deleteMany removes the rest.
 */
export async function deleteEntitiesWithNoFollowers(
  peopleIds: Types.ObjectId[],
  organisationIds: string[]
): Promise<void> {
  await Promise.all([
    deletePeopleWithNoFollowers(uniqueObjectIds(peopleIds)),
    deleteOrganisationsWithNoFollowers(uniqueStrings(organisationIds))
  ]);
}

async function deletePeopleWithNoFollowers(
  peopleIds: Types.ObjectId[]
): Promise<void> {
  if (peopleIds.length === 0) return;
  const stillFollowed = await User.aggregate<{ _id: Types.ObjectId }>([
    { $match: { "followedPeople.peopleId": { $in: peopleIds } } },
    { $unwind: "$followedPeople" },
    { $match: { "followedPeople.peopleId": { $in: peopleIds } } },
    { $group: { _id: "$followedPeople.peopleId" } }
  ]);
  const followed = new Set(stillFollowed.map(({ _id }) => _id.toString()));
  const orphans = peopleIds.filter((id) => !followed.has(id.toString()));
  if (orphans.length === 0) return;

  const { deletedCount } = await People.deleteMany({ _id: { $in: orphans } });
  for (let i = 0; i < deletedCount; i++)
    umami.log({ event: "/person-deletion-no-follow" });
}

async function deleteOrganisationsWithNoFollowers(
  wikidataIds: string[]
): Promise<void> {
  if (wikidataIds.length === 0) return;
  const followed = new Set(
    await User.distinct<string>("followedOrganisations.wikidataId", {
      "followedOrganisations.wikidataId": { $in: wikidataIds }
    })
  );
  const orphans = wikidataIds.filter((id) => !followed.has(id));
  if (orphans.length === 0) return;

  const { deletedCount } = await Organisation.deleteMany({
    wikidataId: { $in: orphans }
  });
  for (let i = 0; i < deletedCount; i++)
    umami.log({ event: "/organisation-deletion-no-follow" });
}

export async function deleteUserAndCleanup(
  messageApp: MessageApp,
  chatId: string
): Promise<void> {
  const user: IUser | null = await User.findOne({ messageApp, chatId });

  if (user == null) {
    await logError(
      messageApp,
      `Tried to delete non-existing user for app ${messageApp} and id ${chatId}.`
    );
    return;
  }

  const peopleIds = uniqueObjectIds(
    user.followedPeople.map((followed) => followed.peopleId)
  );
  const organisationIds = uniqueStrings(
    user.followedOrganisations.map((org) => org.wikidataId)
  );

  await User.deleteOne({ _id: user._id });
  await deleteEntitiesWithNoFollowers(peopleIds, organisationIds);
}
