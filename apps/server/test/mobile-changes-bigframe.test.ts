import type { FastifyInstance } from "fastify";
import { MOBILE_CATALOG_FINGERPRINT_VERSION } from "@nibloft/shared";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { advanceCatalogDigestWindow, baselineOf, changesPath, snapshot } from "./fixtures/mobile-changes.js";
import { Client, makeApp, setupAdmin } from "./helpers.js";
import { bearer, signInDevice } from "./mobile-session-helpers.js";

let app: FastifyInstance;
let admin: Client;
let anon: Client;
beforeEach(async () => {
  app = await makeApp();
  admin = await setupAdmin(app);
  anon = new Client(app);
});
afterEach(async () => {
  vi.restoreAllMocks();
  await app.close();
  app.db.$client.close();
});

it("can sync around an oversized frame and explicitly resets when that frame changes", async () => {
  const auth = bearer((await signInDevice(anon, admin)).access_token);
  const space = await admin.personalWorkspace();
  const big = await admin.createPage(space, "Small");
  app.db.$client.prepare("UPDATE pages SET icon = ? WHERE id = ?").run("y".repeat(600 * 1024), big);
  let replica = await snapshot(anon, auth);
  for (let i = 0; i < 3; i++) {
    await admin.createPage(space, `Other ${i}`);
    advanceCatalogDigestWindow();
    const r = await anon.post(
      changesPath,
      { fingerprintVersion: MOBILE_CATALOG_FINGERPRINT_VERSION, watermark: replica.watermark, baseline: baselineOf(replica.entries) },
      auth,
    );
    expect(r.statusCode, r.body.slice(0, 120)).toBe(200);
    expect(r.json().changes.map((change: { type: string }) => change.type)).toEqual(["upsert"]);
    replica = await snapshot(anon, auth);
  }
  app.db.$client.prepare("UPDATE pages SET icon = ? WHERE id = ?").run("z".repeat(600 * 1024), big);
  advanceCatalogDigestWindow();
  const r = await anon.post(
    changesPath,
    { fingerprintVersion: MOBILE_CATALOG_FINGERPRINT_VERSION, watermark: replica.watermark, baseline: baselineOf(replica.entries) },
    auth,
  );
  expect(r.statusCode).toBe(409);
  expect(r.json()).toMatchObject({ error: "catalog_changes_reset", reason: "change_too_large" });
}, 60_000);
