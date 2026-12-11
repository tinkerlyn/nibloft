import { removeTestTempDirSync } from "../../../scripts/test-temp.mjs";
import { copyFileSync, mkdtempSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { openDb } from "../src/db/index.js";
import { Client, setupAdmin } from "./helpers.js";
import { bearer, signInDevice } from "./mobile-session-helpers.js";

it("rotates the shared generation after rolling back a published personal-only change", async () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), "nibloft-personal-restore-"));
  const file = path.join(directory, "nibloft.db");
  const earlier = path.join(directory, "earlier.db");
  const config = loadConfig({
    APP_SECRET: "test-secret-0123456789",
    APP_URL: "http://localhost:3000",
    DATA_DIR: directory,
    DEMO_PAGE: "false",
    UPDATE_CHECK: "false",
  });
  const snapshot = "/api/mobile/v1/personal/snapshot";
  const changes = "/api/mobile/v1/personal/changes";
  let app = await buildApp({ db: openDb(file), config });
  try {
    const owner = await setupAdmin(app);
    const page = await owner.createPage(await owner.personalWorkspace(), "Personal restore");
    expect((await owner.put(`/api/pages/${page}/content`, { markdown: "An earlier document revision" })).statusCode).toBe(200);
    let anon = new Client(app);
    const auth = bearer((await signInDevice(anon, owner)).access_token);
    expect((await anon.request("GET", `/api/mobile/v1/documents/snapshot?id=${page}`, undefined, auth)).statusCode).toBe(200);
    expect((await anon.post(snapshot, {}, auth)).statusCode).toBe(200);
    const saved = () => JSON.parse(readFileSync(file + ".mobile-generation", "utf8"));
    const before = saved();
    expect(Number(before.documentSeq)).toBeGreaterThan(0);
    await app.db.$client.backup(earlier);

    expect((await owner.post(`/api/pages/${page}/comments`, { body: "After backup" })).statusCode).toBe(200);
    const projected = await anon.post(snapshot, {}, auth);
    expect(projected.statusCode, projected.body).toBe(200);
    expect(saved().seq).toBe(before.seq);
    expect(saved().documentSeq).toBe(before.documentSeq);
    expect(Number(saved().personal)).toBeGreaterThan(Number(before.personal ?? 0));
    await app.close();
    app.db.$client.close();
    copyFileSync(earlier, file);

    app = await buildApp({ db: openDb(file), config });
    anon = new Client(app);
    const old = await anon.post(changes, { cursor: projected.json().cursor, baseline: "" }, auth);
    expect(old.statusCode).toBe(409);
    expect(old.json()).toMatchObject({ error: "personal_reset", reason: "generation_changed" });
    const recovered = await anon.post(snapshot, {}, auth);
    expect(recovered.statusCode, recovered.body).toBe(200);
    expect(recovered.json().changes).toEqual([]);
  } finally {
    await app.close();
    if (app.db.$client.open) app.db.$client.close();
    removeTestTempDirSync(directory);
  }
});
