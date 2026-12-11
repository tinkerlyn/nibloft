import { MOBILE_CATALOG_FINGERPRINT_VERSION, mobileCatalogSnapshotOnlySchema } from "@nibloft/shared";
import Database from "better-sqlite3";
import type { LightMyRequestResponse } from "fastify";
import { expect, it, vi, type TestContext } from "vitest";
import { catalogGuest, ok } from "./fixtures/mobile-catalog.js";
import { advanceCatalogDigestWindow, baselineOf, changesPath, snapshot } from "./fixtures/mobile-changes.js";
import { Client, makeApp, setupAdmin } from "./helpers.js";
import { bearer, signInDevice } from "./mobile-session-helpers.js";

async function makeBudgetApp(counter: string, visitsFor: (pageId: string) => number, onTestFinished: TestContext["onTestFinished"]) {
  const register = Database.prototype.function;
  const registration = vi.spyOn(Database.prototype, "function").mockImplementation(function (
    this: Database.Database,
    ...args: Parameters<Database.Database["function"]> | [string, (pageId: string) => number]
  ) {
    const [name, step] = args;
    if (name !== counter || typeof step !== "function") return Reflect.apply(register, this, args);

    // Let SQLite walk the real fixture and count extra visits through the production callback.
    return register.call(this, name, {}, (pageId: string) => {
      const visits = visitsFor(pageId);
      for (let visit = 1; visit < visits; visit++) step(pageId);
      return step(pageId);
    });
  });
  const app = await makeApp().finally(() => registration.mockRestore());
  onTestFinished(async () => {
    await app.close();
    app.db.$client.close();
  });
  return app;
}

function expectProjectionBudget(response: LightMyRequestResponse) {
  expect(response.statusCode).toBe(409);
  expect(response.headers["retry-after"]).toBe("300");
  expect(mobileCatalogSnapshotOnlySchema.parse(response.json()).reason).toBe("projection_budget");
}

it("returns the typed projection budget status for an account whose candidate walk exceeds its bound", async ({ onTestFinished }) => {
  const candidate = "over-budget-candidate";
  const app = await makeBudgetApp("mobile_changes_candidate_step", (pageId) => (pageId === candidate ? 160_001 : 1), onTestFinished);
  const admin = await setupAdmin(app);
  const anon = new Client(app);
  const space = await admin.personalWorkspace();
  const auth = bearer((await signInDevice(anon, admin)).access_token);
  const base = await snapshot(anon, auth);
  app.db.$client.prepare("INSERT INTO pages (id, workspace_id, title) VALUES (?, ?, 'Candidate')").run(candidate, space);
  const response = await anon.post(
    changesPath,
    { fingerprintVersion: MOBILE_CATALOG_FINGERPRINT_VERSION, watermark: base.watermark, baseline: baselineOf(base.entries) },
    auth,
  );
  expectProjectionBudget(response);
});

it("paces snapshots when a caller's private ancestor walk exceeds one million visits", async ({ onTestFinished }) => {
  let visitsPerStep = 1_000_000;
  const app = await makeBudgetApp("mobile_changes_ancestor_step", () => visitsPerStep, onTestFinished);
  const admin = await setupAdmin(app);
  const anon = new Client(app);
  const space = await admin.personalWorkspace();
  const leaf = await admin.createPage(space, "Shared leaf");
  const guest = await catalogGuest(app, admin, leaf);
  const auth = bearer((await signInDevice(anon, guest)).access_token);
  const base = await snapshot(anon, auth);
  const grandparent = await admin.createPage(space, "Private grandparent");
  const parent = await admin.createPage(space, "Private parent", grandparent);
  const atLimitTitle = "Shared leaf at the ancestor limit";
  app.db.$client.prepare("UPDATE pages SET parent_id = ?, title = ? WHERE id = ?").run(parent, atLimitTitle, leaf);
  const compare = () =>
    anon.post(changesPath, { fingerprintVersion: MOBILE_CATALOG_FINGERPRINT_VERSION, watermark: base.watermark, baseline: baselineOf(base.entries) }, auth);
  expect(ok(await compare()).changes).toContainEqual(
    expect.objectContaining({ type: "upsert", entry: expect.objectContaining({ id: leaf, title: atLimitTitle }) }),
  );

  visitsPerStep++;
  ok(await admin.patch(`/api/pages/${leaf}`, { title: "Renamed shared leaf" }));
  advanceCatalogDigestWindow();
  onTestFinished(() => {
    vi.restoreAllMocks();
  });
  expectProjectionBudget(await compare());
});
