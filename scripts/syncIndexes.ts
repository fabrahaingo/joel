#!/usr/bin/env tsx
/**
 * Aligns the MongoDB indexes of the Publication and People collections with
 * their schemas: creates the declared indexes that are missing and drops the
 * ones the schema does not declare. Mongoose autoIndex creates missing indexes
 * at startup but never drops any, so obsolete indexes stay until this runs.
 *
 * Run with: tsx scripts/syncIndexes.ts [--dry-run]
 *
 * --dry-run prints the indexes that would be dropped and created, and changes
 * nothing.
 *
 * Dropping an index frees its cache and write cost but cannot be undone
 * without rebuilding it; review the dry run first. Missing indexes are built
 * before obsolete ones are dropped. An index whose options changed while its
 * name stayed the same cannot be built next to the old one: the run then fails
 * before dropping anything, so give a changed index a new name.
 */

import "dotenv/config";
import mongoose from "mongoose";
import { mongodbConnect, mongodbDisconnect } from "../db.ts";
import { Publication } from "../models/Publication.ts";
import People from "../models/People.ts";

// The script decides what to create and drop: without this, model
// initialisation would race it to create the missing indexes.
mongoose.set("autoIndex", false);

const MODELS = [Publication, People];

const formatIndex = (index: unknown) => JSON.stringify(index);

async function syncIndexes(dryRun: boolean): Promise<void> {
  console.log(`Starting index sync${dryRun ? " (dry run)" : ""}...`);

  await mongodbConnect();

  for (const model of MODELS) {
    const collection = model.collection.collectionName;
    const { toDrop, toCreate } = await model.diffIndexes();

    if (toDrop.length === 0 && toCreate.length === 0) {
      console.log(`${collection}: indexes already in sync`);
      continue;
    }

    const verb = dryRun ? "would drop" : "dropping";
    for (const index of toDrop) {
      console.log(`${collection}: ${verb} ${formatIndex(index)}`);
    }
    for (const index of toCreate) {
      console.log(
        `${collection}: ${dryRun ? "would create" : "creating"} ${formatIndex(index)}`
      );
    }
    if (dryRun) continue;

    // Build the missing indexes first, so queries keep an index to use while
    // the obsolete ones are dropped. syncIndexes alone drops first.
    await model.createIndexes();
    const dropped = await model.syncIndexes();
    console.log(
      `${collection}: dropped ${String(dropped.length)} index(es)${dropped.length > 0 ? `: ${dropped.join(", ")}` : ""}`
    );
    const remaining = await model.diffIndexes();
    if (remaining.toDrop.length > 0 || remaining.toCreate.length > 0) {
      throw new Error(
        `${collection}: indexes still out of sync after syncIndexes: ${formatIndex(remaining)}`
      );
    }
    console.log(`${collection}: created ${String(toCreate.length)} index(es)`);
  }

  console.log("Index sync completed successfully!");
  await mongodbDisconnect();
}

syncIndexes(process.argv.includes("--dry-run")).catch((error: unknown) => {
  console.error("Index sync failed:", error);
  process.exit(1);
});
