import { removeTestTempDir } from "../../../../scripts/test-temp.mjs";
import { createHash, randomBytes } from "node:crypto";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { request } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { Client } from "../../../server/test/helpers.ts";
import { ConnectionClient } from "../../src/connection/client";
import { DatabaseModel } from "../../src/database/model";
import { databaseTransport } from "../../src/database/model/wire";
import { documentAttachmentId } from "../../src/downloads/attachment";
import { downloadWire } from "../../src/downloads/wire";
import { PageActions } from "../../src/page-actions/edits";
import { indexCatalog } from "../../src/sidebar/model";
import { SyncEngine } from "../../src/sync";
import { connectionTransport } from "../../src/sync/wire";
import { startConnectionServers } from "../connection/real-server.mjs";
import { fixture, hash } from "../downloads/fixtures";

vi.mock("expo-crypto", () => ({ getRandomValues: (bytes) => globalThis.crypto.getRandomValues(bytes) }));

const png = (seed) =>
  Buffer.concat([Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a0ZkAAAAASUVORK5CYII=", "base64"), Buffer.from(seed)]);

/** Answer one HTTPS request to the test server. */
function send(url, method, headers, body, ca) {
  return new Promise((resolve, reject) => {
    const req = request(url, { method, headers, ca, agent: false }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("error", reject);
      res.on("end", () => resolve({ res, bytes: Buffer.concat(chunks) }));
    });
    req.on("error", reject);
    req.end(body);
  });
}

async function connect(local, instance, policy) {
  let catalog = { profiles: [], accounts: [] };
  const credentials = new Map();
  const ca = await readFile(local.caPath);
  const ranges = [];
  const client = new ConnectionClient({
    vault: {
      loadCatalog: async () => structuredClone(catalog),
      saveCatalog: async (value) => {
        catalog = structuredClone(value);
      },
      loadRevocations: async () => [],
      saveRevocations: async () => {},
      read: async (key) => structuredClone(credentials.get(key) ?? null),
      write: async (key, value) => {
        credentials.set(key, structuredClone(value));
      },
      remove: async (key) => {
        credentials.delete(key);
      },
    },
    transport: (input) => {
      // An older server has no policy route, so nothing bounds how long its content stays readable offline.
      if (policy === "legacy" && input.url.endsWith("/api/mobile/v1/account/policy")) {
        return Promise.resolve({ status: 403, headers: {}, body: '{"error":"mobile_route_not_allowed"}' });
      }
      return local.transport(input);
    },
    // The native asset session: ranged downloads, and the cover upload as one multipart body.
    assetTransport: async ({ url, method, headers, asset }) => {
      if (asset.kind === "cover") {
        const boundary = "nibloft-cover-display";
        const file = asset.upload;
        const body = Buffer.concat([
          Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${file.filename}"\r\nContent-Type: ${file.contentType}\r\n\r\n`),
          await readFile(file.path),
          Buffer.from(`\r\n--${boundary}--\r\n`),
        ]);
        const { res, bytes } = await send(
          url,
          method,
          { ...headers, "content-type": `multipart/form-data; boundary=${boundary}`, "content-length": String(body.length) },
          body,
          ca,
        );
        return { status: res.statusCode, headers: res.headers, body: bytes.toString("utf8") };
      }
      ranges.push(url);
      const { res, bytes } = await send(url, method, headers, undefined, ca);
      const ok = res.statusCode >= 200 && res.statusCode < 300;
      return {
        status: res.statusCode,
        headers: res.headers,
        body: ok ? "" : bytes.toString("utf8"),
        asset: ok ? { base64: bytes.toString("base64"), contentType: res.headers["content-type"], contentRange: res.headers["content-range"] } : undefined,
      };
    },
    crypto: {
      randomToken: () => randomBytes(32).toString("base64url"),
      pkceChallenge: async (value) => Buffer.from(hash(Buffer.from(value)), "hex").toString("base64url"),
    },
    clock: () => ({ elapsedMs: performance.now(), wallMs: Date.now(), bootId: "cover-display" }),
  });
  const profile = await client.connectServer(instance.issuer);
  const { handle, authorizeUrl } = await client.beginAuthorization(profile, { redirectUri: "https://nibloft.com/ipad/callback" });
  const identity = await client.completeAuthorization(handle, await instance.approve(authorizeUrl));
  return { client, identity, ranges };
}

async function withDevice(run, { policy = "bounded" } = {}) {
  const local = await startConnectionServers();
  const root = await mkdtemp(join(tmpdir(), "nibloft-cover-display-"));
  let f;
  try {
    const instance = local.instances[0];
    const browser = new Client(instance.app);
    browser.cookie = instance.cookie;
    const workspace = await browser.personalWorkspace();
    const { client, identity, ranges } = await connect(local, instance, policy);
    const wire = downloadWire(client, identity, [], undefined, async (bytes) => hash(bytes));
    const account = { canonicalOrigin: identity.issuer, instanceId: identity.instanceId, accountId: identity.userId };
    const openEngine = () =>
      SyncEngine.open(f.replica, {
        transport: connectionTransport(client, identity),
        digest: async (text) => Buffer.from(hash(Buffer.from(text)), "hex"),
        randomBytes,
      });
    // Row pages download through the database model, as in the app.
    const install = (engine) => {
      wire.bodies.set(
        "database",
        new DatabaseModel(f.replica, { accountId: identity.userId, sync: engine, transport: databaseTransport(client, identity) }).downloadAdapter(),
      );
      return engine;
    };
    f = await fixture(root, { wire, account, at: Date.now() });
    let engine = install(openEngine());
    const device = {
      get f() {
        return f;
      },
      get engine() {
        return engine;
      },
      /** Close the app and open it again, as after iPadOS ended it. */
      relaunch: async () => {
        await f.close();
        f = await fixture(root, { wire, account, at: Date.now() });
        engine = install(openEngine());
      },
    };
    return await run({ instance, browser, workspace, identity, device, ranges });
  } finally {
    await f?.close();
    await local.close();
    await removeTestTempDir(root);
  }
}

/** Sync until queued cover preparations and commands are sent, then let the downloads settle. */
async function settle(device) {
  await device.engine.sync();
  for (let work = device.engine.drainCoverPreparation(); work; work = device.engine.drainCoverPreparation()) {
    await work;
    await device.engine.sync();
  }
  device.f.queue.wake();
  await device.f.queue.settled();
  device.f.tick(1);
  await device.f.queue.settled();
}

/** What the page header shows: CoverPreview's local overlay, then the cover file the device may read. */
async function shownCover(device, identity, pageId) {
  const { engine, f } = device;
  const draft = await engine.pendingCover(pageId);
  if (draft) return { pending: true, bytes: await readFile(new URL(draft.uri).pathname) };
  const [fields, observation] = await Promise.all([engine.readLocalFields(pageId), engine.readSidebarRevision(pageId)]);
  const candidate = "cover" in fields ? fields.cover : observation?.target.fields.cover?.value;
  const value = candidate?.cover;
  if (!value) return { value: null };
  const id = documentAttachmentId(value, identity.issuer);
  const path = id ? await f.queue.readAsset(pageId, id) : null;
  return { value, bytes: path ? await readFile(path) : null };
}

async function pickCover(device, pageId, bytes, online = true) {
  const frame = indexCatalog(await device.engine.readPageTree()).pages.get(pageId);
  return PageActions.for(device.engine).pickCover(frame, online, async (path) => {
    await writeFile(path, bytes);
    return { filename: "cover.png", contentType: "image/png", size: bytes.length, hash: createHash("sha256").update(bytes).digest("hex") };
  });
}

const relaunches = [
  ["shows it offline after a relaunch on a server without offline deadlines", "legacy"],
  ["keeps it locked offline after a relaunch until the server confirms access", "bounded"],
];
it.each(relaunches)("shows a cover set on the iPad on a page kept offline once it was sent, and %s", async (_name, policy) => {
  const run = async ({ instance, browser, workspace, identity, device, ranges }) => {
    const pageId = await browser.createPage(workspace, "Kept trip");
    await settle(device);
    await device.f.queue.pin({ kind: "page", id: pageId }, true);
    await settle(device);
    expect(device.f.queue.getSnapshot().pages.get(pageId)?.readiness).toEqual({ status: "ready" });

    const bytes = png("kept");
    expect(await pickCover(device, pageId, bytes)).toBe("queued");
    expect(await shownCover(device, identity, pageId)).toMatchObject({ pending: true, bytes });
    await settle(device);
    const shown = await shownCover(device, identity, pageId);
    expect(shown.value).toMatch(/\/api\/attachments\//);
    expect(shown.bytes).toEqual(bytes);
    // The draft let go of its local original. The picture on screen is the page's downloaded copy.
    const owners = await device.f.replica.read("SELECT owner FROM replica_blob_owners WHERE hash = ?", [createHash("sha256").update(bytes).digest("hex")]);
    expect(owners.map(({ owner }) => owner)).toEqual(["download:" + pageId]);

    const downloaded = ranges.length;
    instance.setOffline(true);
    await device.relaunch();
    device.f.network("offline");
    await device.f.queue.settled();
    if (policy === "bounded") {
      // The app can't tell how much of the deadline passed while it was closed. The picture stays on the iPad, unseen.
      const hash = createHash("sha256").update(bytes).digest("hex");
      const locked = async () => {
        expect(await shownCover(device, identity, pageId)).toEqual({ value: shown.value, bytes: null });
        const { replica } = device.f;
        expect(await replica.read("SELECT verified FROM download_assets WHERE page_id = ? AND hash = ?", [pageId, hash])).toEqual([{ verified: 1 }]);
        expect(await readFile(await replica.originalPath(hash))).toEqual(bytes);
      };
      await locked();
      // A check that never reaches the server confirms nothing.
      expect(await device.engine.sync()).not.toEqual({ phase: "idle" });
      await locked();
      instance.setOffline(false);
      // Without the wait that the failed check set.
      expect(await device.engine.signedIn()).toEqual({ phase: "idle" });
    }
    expect((await shownCover(device, identity, pageId)).bytes).toEqual(bytes);
    expect(ranges).toHaveLength(downloaded);
  };
  await withDevice(run, { policy });
}, 60_000);

it("shows a cover set on the iPad on an open page that is not kept offline", async () => {
  await withDevice(async ({ browser, workspace, identity, device }) => {
    const pageId = await browser.createPage(workspace, "Open trip");
    await settle(device);
    // As the page screen does: usePageReader views the page and records the visit.
    const close = device.f.queue.viewPage(pageId);
    await device.f.queue.recordOpen(pageId);
    await settle(device);

    const bytes = png("open");
    expect(await pickCover(device, pageId, bytes)).toBe("queued");
    await settle(device);
    expect((await shownCover(device, identity, pageId)).bytes).toEqual(bytes);
    close();
  });
}, 60_000);

it("shows a cover queued offline once it was sent", async () => {
  await withDevice(async ({ instance, browser, workspace, identity, device }) => {
    const pageId = await browser.createPage(workspace, "Offline trip");
    await settle(device);
    await device.f.queue.pin({ kind: "page", id: pageId }, true);
    await settle(device);

    instance.setOffline(true);
    device.f.network("offline");
    const bytes = png("offline");
    expect(await pickCover(device, pageId, bytes, false)).toBe("queued");
    await device.engine.sync().catch(() => undefined);
    expect(await shownCover(device, identity, pageId)).toMatchObject({ pending: true, bytes });

    instance.setOffline(false);
    device.f.network("online");
    await settle(device);
    expect((await shownCover(device, identity, pageId)).bytes).toEqual(bytes);
  });
}, 60_000);

it("shows a cover changed in the browser while the iPad has the page open", async () => {
  await withDevice(async ({ browser, workspace, identity, device }) => {
    const pageId = await browser.createPage(workspace, "Browser trip");
    await settle(device);
    await device.f.queue.pin({ kind: "page", id: pageId }, true);
    await settle(device);

    const bytes = png("browser");
    const boundary = "browser-cover";
    const body = Buffer.concat([
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="cover.png"\r\nContent-Type: image/png\r\n\r\n`),
      bytes,
      Buffer.from(`\r\n--${boundary}--\r\n`),
    ]);
    const uploaded = await browser.request("POST", `/api/pages/${pageId}/attachments`, body, { "content-type": `multipart/form-data; boundary=${boundary}` });
    expect(uploaded.statusCode, uploaded.body).toBe(200);
    expect((await browser.patch(`/api/pages/${pageId}`, { cover: uploaded.json().attachment.url })).statusCode).toBe(200);

    await settle(device);
    expect((await shownCover(device, identity, pageId)).bytes).toEqual(bytes);
  });
}, 60_000);

it("shows a cover set on the iPad on a database row page kept offline", async () => {
  await withDevice(async ({ browser, workspace, identity, device }) => {
    const created = await browser.post("/api/databases", { workspaceId: workspace, parentId: null, title: "Trips" });
    expect(created.statusCode, created.body).toBe(200);
    const row = await browser.post(`/api/databases/${created.json().database.id}/rows`, { title: "Lisbon" });
    expect(row.statusCode, row.body).toBe(200);
    const rowId = row.json().row.id;
    expect((await browser.put("/api/favorites/" + rowId, {})).statusCode).toBe(200);
    await settle(device);
    await device.f.queue.pin({ kind: "page", id: rowId }, true);
    await settle(device);
    expect(device.f.queue.getSnapshot().pages.get(rowId)?.readiness).toEqual({ status: "ready" });

    const bytes = png("row");
    expect(await pickCover(device, rowId, bytes)).toBe("queued");
    await settle(device);
    expect((await shownCover(device, identity, rowId)).bytes).toEqual(bytes);
  });
}, 60_000);
