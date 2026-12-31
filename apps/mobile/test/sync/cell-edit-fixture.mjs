import { createHash, randomBytes, randomUUID } from "node:crypto";
import { makeTestTempDir, removeTestTempDir } from "../../../../scripts/test-temp.mjs";
import { expect } from "vitest";
import { startMobileGeneration } from "../../../server/src/mobile/changes/generation.ts";
import { Client, inviteUser } from "../../../server/test/helpers.ts";
import { keptCopyChanged } from "../../src/connection/assets";
import { ConnectionClient, mobileApiPrefix } from "../../src/connection/client";
import { ConnectionError } from "../../src/connection/errors";
import { DatabaseModel } from "../../src/database/model";
import { databaseTransport } from "../../src/database/model/wire";
import { uuid7 } from "../../src/import/jobs";
import { ReplicaManager } from "../../src/storage/manager";
import { SyncEngine } from "../../src/sync";
import { connectionTransport } from "../../src/sync/wire";
import { startConnectionServers } from "../connection/real-server.mjs";
import { nodeFiles, nodeSql } from "../storage/node-driver";
import { join } from "node:path";
import { open as openFile } from "node:fs/promises";

export function ok(response) {
  expect(response.statusCode, response.body).toBe(200);
  return response.json();
}

export async function fixture(cleanup, { legacy = false, devicePolicy = true, migrations: replicaMigrations, uploadFilePage } = {}) {
  const local = await startConnectionServers();
  cleanup.push(local.close);
  const instance = local.instances[0];
  const browser = new Client(instance.app);
  browser.cookie = instance.cookie;
  const root = makeTestTempDir("nibloft-cell-edits-");
  cleanup.push(() => removeTestTempDir(root));
  const calls = [];
  /** Every request the device sent, with its path and the status it got. */
  const requests = [];
  /** Every refusal the device got (status 400 and up): its path, status and the server's error code. */
  const answers = [];
  /** Every command that the device sent of a person's own things: notices, comments, reminders. */
  const personalCalls = [];
  let losePersonal = false;
  let beforeSend,
    intercept,
    onReply,
    uploads,
    exactBases = true,
    revisionsBatch = true,
    inFront = true,
    offset = 0;

  /** Upload-route requests pass through the test's hook, which may forward, drop, or answer them. */
  async function viaUploads(request, forward) {
    if (!uploads) return forward(request);
    const url = new URL(request.url);
    return uploads({ method: request.method ?? "GET", path: url.pathname, query: url.searchParams, body: request.body }, () => forward(request));
  }

  async function connect(cookie = instance.cookie) {
    let catalog = { profiles: [], accounts: [] };
    const tokens = new Map();
    const client = new ConnectionClient({
      vault: {
        loadCatalog: async () => structuredClone(catalog),
        saveCatalog: async (value) => {
          catalog = structuredClone(value);
        },
        loadRevocations: async () => [],
        saveRevocations: async () => {},
        read: async (key) => structuredClone(tokens.get(key) ?? null),
        write: async (key, value) => {
          tokens.set(key, structuredClone(value));
        },
        remove: async (key) => {
          tokens.delete(key);
        },
      },
      // The native PATCH of one kept-file slice, read here from the replica's file store.
      assetTransport: async (request) => {
        if (request.asset.kind === "filePage" && uploadFilePage) return uploadFilePage(request, local.transport);
        if (request.asset.kind !== "chunk") throw new ConnectionError("invalid_request");
        const { path, offset, length } = request.asset.upload;
        const handle = await openFile(path, "r");
        const body = Buffer.alloc(length);
        try {
          const { bytesRead } = await handle.read(body, 0, length, offset);
          if (bytesRead !== length) throw new ConnectionError("storage", { delivery: "unsent", serverCode: keptCopyChanged });
        } finally {
          await handle.close();
        }
        const { asset: _asset, ...wire } = request;
        return viaUploads(
          { ...wire, headers: { ...wire.headers, "content-type": "application/octet-stream", "content-length": String(length) }, body },
          local.transport,
        );
      },
      transport: async (request) => {
        if (new URL(request.url).pathname.includes("/assets/uploads")) return viaUploads(request, local.transport);
        if (!devicePolicy && request.url.endsWith(mobileApiPrefix + "/account/policy")) {
          return { status: 403, headers: {}, body: '{"error":"mobile_route_not_allowed"}' };
        }
        const commands = request.url.endsWith(mobileApiPrefix + "/commands");
        if (commands && beforeSend) {
          const hook = beforeSend;
          beforeSend = undefined;
          await hook(JSON.parse(request.body));
        }
        if (intercept) {
          const replaced = await intercept(new URL(request.url).pathname, request.body, request.url);
          if (replaced) return replaced;
        }
        const discovery = request.url.endsWith("/api/mobile/discovery");
        // A simulated downgrade has a different descriptor and ETag.
        if (discovery && (!exactBases || !revisionsBatch)) delete request.headers["if-none-match"];
        // The old strict schema rejects the entire batch before looking up receipts.
        const unsupported = commands && !exactBases && JSON.parse(request.body).commands.some((command) => command.payload.exactBases);
        const response = unsupported ? { status: 400, headers: {}, body: '{"error":"invalid_input"}' } : await local.transport(request);
        requests.push({ method: request.method ?? "GET", path: new URL(request.url).pathname, status: response.status });
        if (request.url.endsWith(mobileApiPrefix + "/personal/commands")) {
          personalCalls.push(...JSON.parse(request.body).commands);
          if (losePersonal) {
            losePersonal = false;
            throw new ConnectionError("timeout", { delivery: "unknown" });
          }
        }
        if (response.status >= 400) {
          let error;
          try {
            error = JSON.parse(response.body).error;
          } catch {}
          answers.push({ path: new URL(request.url).pathname, query: new URL(request.url).search, status: response.status, error });
        }
        if ((legacy || !exactBases || !revisionsBatch) && response.status === 200 && discovery) {
          const body = JSON.parse(response.body);
          if (legacy) delete body.operations.commands.exactCellDependencies;
          if (!exactBases) delete body.operations.commands.exactCellBases;
          if (!revisionsBatch) delete body.operations.commands.revisionsBatch;
          return { ...response, headers: { ...response.headers, etag: '"older-server"' }, body: JSON.stringify(body) };
        }
        if (commands) {
          calls.push({ request: JSON.parse(request.body), response: JSON.parse(response.body) });
          if (onReply) {
            const hook = onReply;
            onReply = undefined;
            await hook();
          }
        }
        return response;
      },
      crypto: {
        randomToken: () => randomBytes(32).toString("base64url"),
        pkceChallenge: async (value) => createHash("sha256").update(value).digest("base64url"),
      },
      clock: () => ({ elapsedMs: performance.now(), wallMs: Date.now(), bootId: "cell-edits" }),
    });
    const profile = await client.connectServer(instance.issuer);
    const signIn = async () => {
      const { handle, authorizeUrl } = await client.beginAuthorization(profile, { redirectUri: "https://nibloft.com/ipad/callback" });
      return client.completeAuthorization(handle, await instance.approve(authorizeUrl, cookie));
    };
    return { client, identity: await signIn(), signIn };
  }

  async function open({ client, identity }, directory = root, migrations = replicaMigrations) {
    const manager = new ReplicaManager(nodeSql, nodeFiles(directory), migrations);
    const replica = await manager.open({ canonicalOrigin: identity.issuer, accountId: identity.userId, instanceId: identity.instanceId });
    cleanup.push(() => replica.close());
    const transport = connectionTransport(client, identity);
    const engine = SyncEngine.open(replica, {
      transport,
      randomBytes,
      now: () => Date.now() + offset,
      digest: async (value) => createHash("sha256").update(value).digest(),
      jitter: () => 0.5,
    });
    const model = new DatabaseModel(replica, {
      accountId: identity.userId,
      sync: engine,
      transport: databaseTransport(client, identity),
      plugins: () => [{ id: "rating", enabled: true }],
      newId: () => uuid7(randomUUID(), Date.now()),
      refreshWhileOnline: () => inFront,
    });
    return { replica, engine, transport, model, manager };
  }

  return {
    browser,
    instance,
    connect,
    open,
    calls,
    requests,
    answers,
    advertiseExactBases: (enabled) => {
      exactBases = enabled;
    },
    /** Hide `commands.revisionsBatch` from discovery, as a server from before batched revisions. */
    advertiseRevisionsBatch: (enabled) => {
      revisionsBatch = enabled;
    },
    beforeSend: (hook) => {
      beforeSend = hook;
    },
    /** Answer any matching request instead of the server until cleared. Return nothing to pass it through. */
    intercept: (hook) => {
      intercept = hook;
    },
    onReply: (hook) => {
      onReply = hook;
    },
    /** Wraps each device upload request: `(request, forward) => response`. Clear with nothing. */
    uploads: (hook) => {
      uploads = hook;
    },
    personalCalls,
    /** The server does the next command of a person's own things, but its answer is lost. */
    dropPersonalReply: () => {
      losePersonal = true;
    },
    dropReply: () => {
      onReply = () => {
        throw new ConnectionError("timeout", { delivery: "unknown" });
      };
    },
    dropRequest: () => {
      beforeSend = () => {
        throw new ConnectionError("timeout", { delivery: "unknown" });
      };
    },
    skew: (ms) => {
      offset = ms;
    },
    /** Whether the app is in front and online. The app tells its models when that changes (`readinessChanged`). */
    putInFront: (value) => {
      inFront = value;
    },
    rotate: () => {
      const sqlite = instance.app.db.$client;
      sqlite.prepare("UPDATE sync_instance SET rotate_on_start = 1").run();
      startMobileGeneration(sqlite, join(instance.dataDir, "nibloft.db"));
    },
    secondDevice: async (cookie) => open(await connect(cookie), join(root, "second-device")),
  };
}

export async function follow(model, ...selections) {
  for (const selection of selections) {
    await model.follow(selection);
    expect(await model.refresh(selection)).toBe("current");
  }
}

export async function upload(browser, rowId, name) {
  const boundary = "file-" + randomUUID();
  const body = Buffer.from(
    "--" +
      boundary +
      '\r\nContent-Disposition: form-data; name="file"; filename="' +
      name +
      '"\r\nContent-Type: text/plain\r\n\r\n' +
      name +
      "\r\n--" +
      boundary +
      "--\r\n",
  );
  const { attachment } = ok(await browser.post("/api/pages/" + rowId + "/attachments", body, { "content-type": "multipart/form-data; boundary=" + boundary }));
  return { id: attachment.id, name: attachment.filename };
}

export async function cells(cleanup, { all = false, member = false, ...options } = {}) {
  const f = await fixture(cleanup, options);
  const { browser } = f;
  const editor = member
    ? await inviteUser(f.instance.app, browser, {
        name: "Reporter",
        email: "reporter@example.test",
        password: "reporter-password",
      })
    : browser;
  const workspaceId = member ? ok(await browser.post("/api/workspaces", { name: "Reports" })).workspace.id : await browser.personalWorkspace();
  if (member) ok(await browser.put("/api/workspaces/" + workspaceId + "/members", { userId: await editor.id(), role: "editor" }));
  const makeDatabase = async (title) => ok(await browser.post("/api/databases", { workspaceId, parentId: null, title })).database;
  const database = await makeDatabase("Field reports");
  const db = "/api/databases/" + database.id;
  const selection = { databaseId: database.id };
  const makeProperty = async (type, name, config, twoWay) => ok(await browser.post(db + "/properties", { type, name, config, twoWay })).property;
  const { row } = ok(await browser.post(db + "/rows", { title: "Morning log" }));
  const route = db + "/rows/" + row.id;
  const number = await makeProperty("number", "Amount");
  const kinds = { number: [number, 2, 5, 3] };
  let target, places, sourceRows, twin;
  if (all) {
    const related = await makeDatabase("Places");
    target = { databaseId: related.id };
    const relatedDb = "/api/databases/" + related.id;
    places = await Promise.all(["Dunes", "Harbour", "Marsh"].map(async (title) => ok(await browser.post(relatedDb + "/rows", { title })).row.id));
    sourceRows = [
      row.id,
      ...(await Promise.all(["Second report", "Third report"].map(async (title) => ok(await browser.post(db + "/rows", { title })).row.id))),
    ];
    const relation = await makeProperty("relation", "Place", { databaseId: related.id }, true);
    twin = relation.config.twinPropertyId;
    const person = await makeProperty("person", "Reporter");
    const self = await browser.id();
    const other = await inviteUser(f.instance.app, browser, {
      name: "Reporter",
      email: "reporter@example.test",
      password: "reporter-password",
    });
    const otherId = await other.id();
    const file = await makeProperty("file", "Evidence");
    const one = await upload(browser, row.id, "one.txt");
    const two = await upload(browser, row.id, "two.txt");
    const three = await upload(browser, row.id, "three.txt");
    const opts = ["a", "b", "c"].map((id) => ({ id, name: id.toUpperCase(), color: "gray" }));
    ok(await browser.patch("/api/admin/plugins/rating", { enabled: true }));
    Object.assign(kinds, {
      title: [ok(await browser.get(db)).database.properties.find((prop) => prop.type === "title"), "First", "Browser", "Second"],
      text: [await makeProperty("text", "Notes"), "first", "browser", "second"],
      currency: [await makeProperty("currency", "Cost"), 2.5, 5.5, 3.5],
      percent: [await makeProperty("percent", "Rate"), 0.2, 0.5, 0.3],
      date: [await makeProperty("date", "Day"), { start: "2026-01-01", end: null }, { start: "2026-01-02", end: null }, { start: "2026-01-03", end: null }],
      range: [
        await makeProperty("date", "Trip"),
        { start: "2026-01-01", end: "2026-01-03" },
        { start: "2026-01-04", end: "2026-01-05" },
        { start: "2026-01-06", end: "2026-01-09" },
      ],
      select: [await makeProperty("select", "Stage", { options: opts }), "a", "b", "c"],
      multi: [await makeProperty("multi_select", "Tags", { options: opts }), ["a"], ["a", "b"], ["a", "c"]],
      status: [await makeProperty("status", "Progress", { options: opts }), "a", "b", "c"],
      checkbox: [await makeProperty("checkbox", "Done"), true, false, null],
      url: [await makeProperty("url", "Link"), "https://example.test/a", "https://example.test/b", "https://example.test/c"],
      email: [await makeProperty("email", "Email"), "a@example.test", "b@example.test", "c@example.test"],
      phone: [await makeProperty("phone", "Phone"), "+12345551", "+12345552", "+12345553"],
      person: [person, [self], [otherId], null],
      file: [file, [one], [one, two], [one, three]],
      relation: [relation, [places[0]], places.slice(0, 2), [places[0], places[2]]],
      rating: [await makeProperty("plugin", "Rating", { plugin: { id: "rating", type: "stars" } }), "1", "5", "3"],
    });
  }
  const credentials = await f.connect(editor.cookie);
  const account = await f.open(credentials);
  expect(await account.engine.sync()).toEqual({ phase: "idle" });
  await follow(account.model, selection, ...(target ? [target] : []));
  return { f, ...account, credentials, workspaceId, db, route, selection, target, row, kinds, places, sourceRows, twin };
}
