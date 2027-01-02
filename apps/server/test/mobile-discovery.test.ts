import { removeTestTempDirSync } from "../../../scripts/test-temp.mjs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import type { FastifyInstance } from "fastify";
import { afterEach, expect, it, vi } from "vitest";
import { mobileContractRangeSchema, mobileDiscoverySchema, negotiateMobileContract } from "@nibloft/shared";
import { buildApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { openDb } from "../src/db/index.js";
import { DISCOVERY_REQUESTS_PER_MINUTE, validateMobileDiscovery } from "../src/mobile/discovery.js";
import { mobileArea as assets } from "../src/mobile/assets/index.js";
import { makeApp, setupAdmin } from "./helpers.js";

const discovery = "/api/mobile/discovery";
const oauthMetadata = "/.well-known/oauth-authorization-server";

const legacyAssetOperations = {
  manifest: true,
  resumableUpload: true,
  coverUpload: true,
  coverGallery: true,
  customIcons: true,
  coverReplay: true,
  coverUploadMaxBytes: 50 * 1024 * 1024,
};

// Keep the pre-extension fields explicit so a new field cannot leak into this client fixture.
const legacyDiscoverySchema = mobileDiscoverySchema.safeExtend({
  branding: mobileDiscoverySchema.shape.branding.pick({ name: true, logoUrl: true }),
  operations: mobileDiscoverySchema.shape.operations.extend({
    assets: mobileDiscoverySchema.shape.operations.shape.assets
      .unwrap()
      .pick({
        manifest: true,
        resumableUpload: true,
        coverUpload: true,
        coverGallery: true,
        customIcons: true,
        coverReplay: true,
        coverUploadMaxBytes: true,
      })
      .optional(),
  }),
});

async function close(app: FastifyInstance) {
  await app.close();
  app.db.$client.close();
  removeTestTempDirSync(app.config.dataDir);
}

afterEach(() => vi.unstubAllEnvs());

// Snapshots captured against origin/main (1f4badae), before the mobile route is registered.
it("preserves the legacy health response", async () => {
  vi.stubEnv("NIBLOFT_VERSION", "0.1.2");
  const app = await makeApp();
  try {
    const health = await app.inject("/api/health");
    expect(health.statusCode).toBe(200);
    expect(health.json()).toMatchInlineSnapshot(`
      {
        "ok": true,
        "sourceCodeUrl": "https://github.com/tinkerlyn/nibloft",
        "version": "0.1.2",
      }
    `);
  } finally {
    await close(app);
  }
});

it("reports an unsupported APP_URL path without disrupting existing discovery", async () => {
  const issuer = "https://notes.example.test/nibloft";
  const app = await makeApp(undefined, { APP_URL: issuer });
  try {
    expect((await app.inject("/api/health")).statusCode).toBe(200);
    const oauth = await app.inject(oauthMetadata);
    expect(oauth.statusCode).toBe(200);
    expect(oauth.json().issuer).toBe(issuer);
    for (const response of await Promise.all([app.inject(discovery), app.inject(discovery)])) {
      expect(response.statusCode).toBe(503);
      expect(response.headers["cache-control"]).toBe("no-store");
      expect(response.json()).toMatchObject({ error: "mobile_unavailable", message: expect.stringContaining("APP_URL") });
    }
  } finally {
    await close(app);
  }
});

it("agrees with legacy discovery and revalidates changes to branding and instance-wide creation switches", async () => {
  const app = await makeApp(undefined, { APP_URL: "https://notes.example.test", SOURCE_CODE_URL: "https://code.example.test/nibloft" });
  try {
    const publicResponse = await app.inject(discovery);
    expect(publicResponse.statusCode).toBe(200);
    expect(publicResponse.headers["cache-control"]).toBe("private, no-cache");
    expect(publicResponse.headers.etag).toMatch(/^W\//);
    const { operatorAdmission, ...legacyDescriptor } = publicResponse.json();
    const descriptor = mobileDiscoverySchema.parse(publicResponse.json());
    const { version, sourceCodeUrl } = (await app.inject("/api/health")).json();
    const { issuer } = (await app.inject(oauthMetadata)).json();
    expect(descriptor).toEqual({
      contractVersion: 4,
      minContractVersion: 4,
      instanceId: expect.stringMatching(/^[a-f0-9]{32}$/),
      issuer,
      oauthMetadataUrl: issuer + oauthMetadata,
      version,
      sourceCodeUrl,
      branding: { name: "Nibloft", logoUrl: null },
      oauthClient: { clientId: "nibloft-ipad", redirectUris: ["https://nibloft.com/ipad/callback"] },
      operations: {
        access: { scopedRequests: true },
        accountAdmin: { captureTarget: true, preferences: true, readerPreferences: true, deletion: true, security: true, administration: true, otherSessions: true },
        spaceAdmin: {
          spaces: true,
          membership: true,
          memberLookup: true,
          tour: true,
          setupAssistant: true,
          bootstrap: true,
          writeReceipts: true,
          expectedRoles: true,
          features: true,
        },
        sharing: { grants: true, publicLinks: true, forms: true, writeReceipts: true, expectedRoles: true, emailLookup: true },
        sessions: { signIn: true, refresh: true, revoke: true, password: true },
        library: { pageLinks: true },
        catalog: { snapshot: true, sidebarVersion: 1, sidebarExtras: true, trash: true, lifecycleRevisions: true, coverRevisions: true, libraryMetadata: true },
        changes: { deltas: true },
        commands: {
          pages: true, rows: true, sidebar: true, inboxCapture: true, views: true, properties: true, rowOrder: true,
          deletePermanently: true, setIcon: true, setCover: true, duplicateRow: true, exactCellDependencies: true, exactCellBases: true, revisionsBatch: true, rowPlace: true, linkChanges: true, rowTemplates: true, links: true,
          galleryCreate: true, galleryPlacement: true, galleryBlueprintVersion: 1, offlineNotebook: true, offlineFile: true,
        },
        documents: { snapshot: true, snapshots: true, updates: true, strictUpdates: true, changes: true, links: true, liveRead: true, presence: true, livePath: "/collab?device=1" },
        assets: { ...legacyAssetOperations, fileCellUpload: true, pageFiles: true },
        annotations: { reconcile: true },
        database: { projection: true, deltas: true, people: true, membership: true, rowSearch: true, itemKeys: true, groups: true, structure: true, activity: true, sections: true },
        surfaces: { read: true, commands: true },
        personal: {
          tasks: true,
          taskSetDueDate: true,
          taskSetAssignees: true,
          taskAssigneeDirectory: true,
          savedSearches: true,
          reminders: true,
          comments: true,
          commentPages: true,
          commentWrites: true,
          notices: true,
          commentFormats: true,
          commentReactions: true,
          commentFiles: true,
          commentFileWrites: true,
          notifications: true,
          watchedViews: true,
          timer: true,
          timerSync: true,
          timerTracking: true,
          timerLogRenewal: true,
          timerLogReuseNotice: true,
          timerLogDestination: true,
          reminderBadge: true,
          spaceFeatures: true,
        },
        contentAdmin: { history: true, templates: true, import: true, export: true },
        actions: {
          buttons: true,
          forms: true,
          automations: true,
          revisions: true,
          queueing: {
            press: "definition",
            submit: "definition",
            run: "definition",
            pause: "queueable",
            resume: "queueable",
            templateCopies: "online_only",
            stepsAfterWebhooks: "online_only",
          },
        },
      },
      operatorAdmission,
      pageTypes: { supported: ["document", "file", "notebook", "whiteboard"], creatable: ["document"] },
    });
    const old = { ...descriptor, operations: { ...descriptor.operations, commands: { pages: true, rows: true, sidebar: true } } };
    expect(mobileDiscoverySchema.parse(old).operations.commands?.inboxCapture).toBeUndefined();
    expect(mobileDiscoverySchema.parse(old).operations.commands?.exactCellDependencies).toBeUndefined();
    expect(mobileDiscoverySchema.parse(old).operations.commands?.galleryCreate).toBeUndefined();
    expect(mobileDiscoverySchema.parse(old).operations.commands?.galleryPlacement).toBeUndefined();
    expect(mobileDiscoverySchema.parse(old).operations.commands?.galleryBlueprintVersion).toBeUndefined();
    expect({ ...legacyDescriptor, operatorAdmission }).toEqual(descriptor);
    expect(operatorAdmission).toMatchObject({ requestStepUp: 1, families: { backupDownload: true, backupRestore: false } });
    expect((await app.inject("/api/capabilities")).statusCode).toBe(401);
    const admin = await setupAdmin(app);
    expect((await admin.get("/api/capabilities")).json().pageTypes).toEqual(descriptor.pageTypes);

    const initialized = await app.inject({ url: discovery, headers: { "if-none-match": publicResponse.headers.etag! } });
    expect(initialized.statusCode).toBe(200);
    expect(initialized.json()).toEqual({
      ...descriptor,
      operatorAdmission,
      operations: { ...descriptor.operations, spaceAdmin: { ...descriptor.operations.spaceAdmin, bootstrap: false } },
    });

    // Neither stale cookies nor accidental bearer headers change this public response.
    const credentials = await admin.request("GET", discovery, undefined, { authorization: "Bearer invalid", cookie: "nibloft_signed_in=1" });
    expect(credentials.statusCode).toBe(200);
    expect(credentials.headers["set-cookie"]).toBeUndefined();
    expect(credentials.body).toBe(initialized.body);
    expect(credentials.headers.etag).toBe(initialized.headers.etag);
    const condition = { "if-none-match": `"old", ${initialized.headers.etag!.replace(/^W\//, "")}` };
    const fresh = await app.inject({ url: discovery, headers: condition });
    expect(fresh.statusCode).toBe(304);
    expect(fresh.body).toBe("");
    const head = await app.inject({ method: "HEAD", url: discovery });
    expect(head.statusCode).toBe(200);
    expect(head.headers.etag).toBe(initialized.headers.etag);
    expect(head.body).toBe("");

    expect((await admin.put("/api/admin/settings", { appName: "Example Notes", pageTypes: { file: true, notebook: true, whiteboard: true } })).statusCode).toBe(
      200,
    );
    const auditCount = () => app.db.$client.prepare("SELECT count(*) FROM audit_events").pluck().get();
    const before = auditCount();
    const changed = await app.inject({ url: discovery, headers: condition });
    expect(changed.statusCode).toBe(200);
    expect(changed.headers.etag).not.toBe(publicResponse.headers.etag);
    expect(changed.json().branding).toEqual({ name: "Example Notes", logoUrl: null });
    expect((await app.inject("/api/branding")).json().branding).toMatchObject(changed.json().branding);
    expect(changed.json().pageTypes.creatable).toEqual(["document", "file", "notebook", "whiteboard"]);
    expect((await admin.get("/api/capabilities")).json().pageTypes.creatable).toEqual(["document", "file", "notebook", "whiteboard"]);
    const manifestOnly = vi.spyOn(assets, "describe").mockReturnValue({ operations: { assets: { manifest: true } } });
    try {
      expect((await app.inject(discovery)).json().pageTypes.creatable).toEqual(["document", "notebook", "whiteboard"]);
    } finally {
      manifestOnly.mockRestore();
    }
    expect(auditCount()).toBe(before);
  } finally {
    await close(app);
  }
});

it("keeps private Files uploads and sign-in branding additive within contract 4", async () => {
  const app = await makeApp();
  try {
    const admin = await setupAdmin(app);
    const branding = { accentColor: "#2458a6", signInMessage: "Welcome <Studio>" };
    expect((await admin.put("/api/admin/settings", branding)).statusCode).toBe(200);
    const response = await app.inject(discovery);
    expect(response.statusCode).toBe(200);
    const current = response.json();
    const range = { contractVersion: 4, minContractVersion: 4 };
    expect(current).toMatchObject({
      ...range,
      branding: { name: "Nibloft", logoUrl: null, ...branding },
      operations: { assets: { ...legacyAssetOperations, fileCellUpload: true, pageFiles: true }, commands: { rows: true } },
    });

    // An older contract 4 decoder strips the additions and keeps its existing assets and branding.
    const legacy = legacyDiscoverySchema.parse(current);
    expect(legacy.branding).toEqual({ name: "Nibloft", logoUrl: null });
    expect(legacy.operations.assets).toEqual(legacyAssetOperations);
    expect(negotiateMobileContract(current, range)).toMatchObject({
      state: "compatible",
      version: 4,
      descriptor: { branding, operations: { assets: { fileCellUpload: true, pageFiles: true } } },
    });

    // The pre-extension descriptor is also the wire shape served to newer clients by an older server.
    expect(negotiateMobileContract(legacy, range)).toEqual({ state: "compatible", version: 4, descriptor: legacy });
    const disabled = { ...legacy, operations: { ...legacy.operations, assets: { ...legacyAssetOperations, fileCellUpload: false } } };
    expect(negotiateMobileContract(disabled, range)).toEqual({ state: "compatible", version: 4, descriptor: disabled });
    const malformed = { ...legacy, operations: { ...legacy.operations, assets: { ...legacyAssetOperations, fileCellUpload: "true" } } };
    expect(negotiateMobileContract(malformed, range)).toEqual({ state: "malformed" });

    const invalidMessage = { ...current, branding: { ...current.branding, signInMessage: "Welcome\nStudio" } };
    expect(negotiateMobileContract(invalidMessage, range)).toMatchObject({
      state: "compatible",
      version: 4,
      descriptor: { branding: { name: "Nibloft", logoUrl: null, accentColor: branding.accentColor, signInMessage: undefined } },
    });
  } finally {
    await close(app);
  }
});

it.each([
  { trust: "10.0.0.10", remote: "10.0.0.10", host: "backend.local:3000", forwarded: "notes.example.test", proto: "https" },
  { trust: "10.0.0.10", remote: "10.0.0.10", host: "alias.example.test", forwarded: "alias.example.test", proto: "http" },
  { trust: "10.0.0.10", remote: "198.51.100.27", host: "alias.example.test", forwarded: "spoof.example.test", proto: "http" },
  { trust: "false", remote: "10.0.0.10", host: "alias.example.test", forwarded: "spoof.example.test", proto: "http" },
])("serves the configured OAuth issuer via $host (trust $trust, peer $remote)", async ({ trust, remote, host, forwarded, proto }) => {
  const issuer = "https://notes.example.test";
  const app = await makeApp(undefined, { APP_URL: issuer, TRUST_PROXY: trust });
  try {
    const headers = { host, "x-forwarded-host": forwarded, "x-forwarded-proto": proto, "x-forwarded-for": "203.0.113.34" };
    const a = await app.inject({ url: discovery, remoteAddress: remote, headers });
    const b = await app.inject({ url: oauthMetadata, remoteAddress: remote, headers });
    expect(a.statusCode).toBe(200);
    expect(b.statusCode).toBe(200);
    expect(a.json()).toMatchObject({ issuer, oauthMetadataUrl: issuer + oauthMetadata });
    expect(b.json().issuer).toBe(issuer);
  } finally {
    await close(app);
  }
});

it("uses the API error shape and Retry-After when public discovery is throttled", async () => {
  const app = await makeApp();
  try {
    for (let i = 0; i < DISCOVERY_REQUESTS_PER_MINUTE; i++) expect((await app.inject(discovery)).statusCode).toBe(200);
    const rejected = await app.inject(discovery);
    expect(rejected.statusCode).toBe(429);
    expect(Number(rejected.headers["retry-after"])).toBeGreaterThan(0);
    expect(rejected.json()).toEqual({ error: "too_many_requests", message: expect.any(String) });
  } finally {
    await close(app);
  }
});

it("accepts a newer range and ignores unknown fields, operations and areas", async () => {
  const app = await makeApp();
  try {
    const current = (await app.inject(discovery)).json();
    const future = {
      ...current,
      contractVersion: 5,
      extra: true,
      branding: { ...current.branding, futureIcons: [] },
      operations: { catalog: { snapshot: true, futureOperation: { description: "unknown" } }, futureArea: { futureOperation: true } },
      pageTypes: { ...current.pageTypes, supported: [...current.pageTypes.supported, "future"] },
    };
    const parsed = mobileDiscoverySchema.parse(future);
    expect(parsed.contractVersion).toBe(5);
    expect(parsed.minContractVersion).toBe(4);
    expect(parsed.operations).toEqual({ catalog: { snapshot: true } });
    expect(parsed).not.toHaveProperty("extra");
    expect(parsed.branding).toEqual(current.branding);
    expect(parsed.pageTypes.supported).toContain("future");
    expect(mobileDiscoverySchema.safeParse({ ...future, minContractVersion: 4 }).success).toBe(true);
    expect(mobileDiscoverySchema.safeParse({ ...future, minContractVersion: 6 }).success).toBe(false);
    expect(negotiateMobileContract(future, { contractVersion: 4, minContractVersion: 3 })).toEqual({
      state: "compatible",
      version: 4,
      descriptor: parsed,
    });

    expect(validateMobileDiscovery({ ...parsed, operations: { catalog: { snapshot: true } } }).operations).toEqual({ catalog: { snapshot: true } });
    expect(() => validateMobileDiscovery(future)).toThrow("missing from the shared schema");
  } finally {
    await close(app);
  }
});

it("negotiates the envelope before parsing fields that a later contract can change", () => {
  const current = { contractVersion: 1, minContractVersion: 1 };
  const future = {
    contractVersion: 3,
    minContractVersion: 2,
    instanceId: { bytes: [1, 2] },
    issuer: ["https://notes.example.test", "nibloft"],
    pageTypes: ["document"],
  };
  expect(mobileContractRangeSchema.parse(future)).toEqual({ contractVersion: 3, minContractVersion: 2 });
  expect(mobileDiscoverySchema.safeParse(future).success).toBe(false);
  expect(negotiateMobileContract(future, current)).toEqual({ state: "update_app" });
  expect(negotiateMobileContract(current, future)).toEqual({ state: "update_server" });
  expect(negotiateMobileContract({ ...future, minContractVersion: 1 }, current)).toEqual({ state: "malformed" });
  expect(negotiateMobileContract({ ...future, minContractVersion: 4 }, current)).toEqual({ state: "malformed" });
  expect(negotiateMobileContract({ contractVersion: 1 }, current)).toEqual({ state: "malformed" });
  expect(negotiateMobileContract({ error: "mobile_unavailable" }, current)).toEqual({ state: "update_server" });
  expect(negotiateMobileContract({ ok: true, version: "0.1.0" }, current)).toEqual({ state: "not_mobile_endpoint" });
});

it("regenerates a missing instance row on startup and saves the replacement", async () => {
  const db = openDb(":memory:");
  const old = db.$client.prepare("SELECT instance_id FROM mobile_instance").pluck().get();
  db.$client.exec("DELETE FROM mobile_instance");
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "nibloft-mobile-id-repair-"));
  const app = await buildApp({ db, config: loadConfig({ DATA_DIR: dataDir }) });
  try {
    const response = await app.inject(discovery);
    expect(response.statusCode).toBe(200);
    const { instanceId } = mobileDiscoverySchema.parse(response.json());
    expect(instanceId).not.toBe(old);
    expect(db.$client.prepare("SELECT instance_id FROM mobile_instance").pluck().get()).toBe(instanceId);
  } finally {
    await close(app);
  }
});

it("upgrades a populated pre-mobile SQLite database and preserves its new ID across restarts", async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "nibloft-mobile-upgrade-"));
  const file = path.join(dataDir, "nibloft.db");
  const config = loadConfig({ DATA_DIR: dataDir, DEMO_PAGE: "false", UPDATE_CHECK: "false" });
  try {
    const old = new Database(file);
    try {
      const bundledMigrations = fileURLToPath(new URL("../migrations", import.meta.url));
      const previousMigrations = path.join(dataDir, "previous-migrations");
      const previousMeta = path.join(previousMigrations, "meta");
      fs.mkdirSync(previousMeta, { recursive: true });
      const journal = JSON.parse(fs.readFileSync(path.join(bundledMigrations, "meta/_journal.json"), "utf8"));
      const cutoff = journal.entries.findIndex(({ tag }: { tag: string }) => tag === "0065_browser_session_auth_source");
      expect(cutoff).toBeGreaterThan(0);
      journal.entries = journal.entries.slice(0, cutoff);
      fs.writeFileSync(path.join(previousMeta, "_journal.json"), JSON.stringify(journal));
      for (const { tag } of journal.entries) fs.symlinkSync(path.join(bundledMigrations, tag + ".sql"), path.join(previousMigrations, tag + ".sql"));
      migrate(drizzle(old), { migrationsFolder: previousMigrations });
      old.exec("INSERT INTO users (id, name, email, password_hash) VALUES ('before', 'Before', 'before@example.test', 'fixture')");
      old.exec("INSERT INTO sessions (token_hash, user_id, expires_at) VALUES ('old-browser', 'before', 9999999999999)");
    } finally {
      old.close();
    }
    const boot = async () => {
      const db = openDb(file);
      const app = await buildApp({ db, config });
      try {
        expect(db.$client.prepare("SELECT name FROM users WHERE id = 'before'").pluck().get()).toBe("Before");
        expect(db.$client.prepare("SELECT auth_source FROM sessions WHERE token_hash = 'old-browser'").pluck().get()).toBeNull();
        expect(db.$client.pragma("integrity_check", { simple: true })).toBe("ok");
        expect(db.$client.pragma("foreign_key_check")).toEqual([]);
        const response = await app.inject(discovery);
        expect(response.statusCode).toBe(200);
        return mobileDiscoverySchema.parse(response.json()).instanceId;
      } finally {
        await app.close();
        db.$client.close();
      }
    };
    const id = await boot();
    expect(await boot()).toBe(id);
  } finally {
    removeTestTempDirSync(dataDir);
  }
});
