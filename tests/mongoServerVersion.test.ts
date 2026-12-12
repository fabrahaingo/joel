import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import mongoose from "mongoose";

// Production runs MongoDB 8.0. package.json `config.mongodbMemoryServer.version`
// makes the in-memory test server use the same release; without it,
// mongodb-memory-server downloads its own default, which follows the newest
// MongoDB release. docker-compose.mongo.yml carries the same version as an
// image tag so dependabot reports new 8.0 patches.
const root = new URL("../", import.meta.url);
const pkg = JSON.parse(readFileSync(new URL("package.json", root), "utf8")) as {
  config: { mongodbMemoryServer: { version: string } };
};
const pinned = pkg.config.mongodbMemoryServer.version;

describe("test MongoDB server", () => {
  it("runs the version pinned in package.json", async () => {
    const db = mongoose.connection.db;
    if (!db) throw new Error("No db connection found.");
    const { version } = await db.admin().serverInfo();
    expect(
      version,
      "mongodb-memory-server ignored config.mongodbMemoryServer.version in package.json: check how its new release reads the binary version"
    ).toBe(pinned);
  });

  it("matches the image tag in docker-compose.mongo.yml", () => {
    const compose = readFileSync(
      new URL("docker-compose.mongo.yml", root),
      "utf8"
    );
    const tag = /^\s*image:\s*mongo:(\S+)\s*$/m.exec(compose)?.[1];
    expect(
      tag,
      "docker-compose.mongo.yml and package.json config.mongodbMemoryServer.version must name the same MongoDB release: update both"
    ).toBe(pinned);
  });
});
