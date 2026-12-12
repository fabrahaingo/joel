import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import mongoose from "mongoose";

// Production runs MongoDB 8.0. package.json `config.mongodbMemoryServer.version`
// makes the in-memory test server use the same release; without it,
// mongodb-memory-server downloads its own default, which follows the newest
// MongoDB release.
const pkg = JSON.parse(
  readFileSync(new URL("../package.json", import.meta.url), "utf8")
) as { config: { mongodbMemoryServer: { version: string } } };

describe("test MongoDB server", () => {
  it("runs the version pinned in package.json", async () => {
    const db = mongoose.connection.db;
    if (!db) throw new Error("No db connection found.");
    const { version } = await db.admin().serverInfo();
    expect(
      version,
      "mongodb-memory-server ignored config.mongodbMemoryServer.version in package.json: check how its new release reads the binary version"
    ).toBe(pkg.config.mongodbMemoryServer.version);
  });
});
