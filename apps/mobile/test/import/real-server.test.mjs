import { removeTestTempDir } from "../../../../scripts/test-temp.mjs";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, readFile, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { Client, inviteUser } from "../../../server/test/helpers.ts";
import { ConnectionClient, mobileApiPrefix } from "../../src/connection/client";
import { ConnectionError } from "../../src/connection/errors";
import { accountKey } from "../../src/connection/types";
import { databaseSchema, importApi } from "../../src/import/api";
import { mapCsv, readCsv } from "../../src/import/csv";
import { ImportJobs, uuid7 } from "../../src/import/jobs";
import { ImportJournal } from "../../src/import/journal";
import { startConnectionServers } from "../connection/real-server.mjs";
import { nodeFiles } from "../storage/node-driver";

const cleanup = [];
afterEach(async () => {
  for (const stop of cleanup.splice(0).reverse()) await stop();
});

async function fixture() {
  const local = await startConnectionServers();
  cleanup.push(local.close);
  const instance = local.instances[0];
  const browser = new Client(instance.app);
  browser.cookie = instance.cookie;
  const tokens = new Map();
  let catalog = { profiles: [], accounts: [] };
  let loseReply = false;
  const hooks = {};
  const sent = [];
  const connection = new ConnectionClient({
    vault: {
      loadCatalog: async () => structuredClone(catalog),
      saveCatalog: async (value) => {
        catalog = structuredClone(value);
      },
      loadRevocations: async () => [],
      saveRevocations: async () => {},
      read: async (key) => structuredClone(tokens.get(key) ?? null),
      write: async (key, value) => tokens.set(key, structuredClone(value)),
      remove: async (key) => tokens.delete(key),
    },
    transport: (request) => (hooks.request ? hooks.request(request, () => local.transport(request)) : local.transport(request)),
    async assetTransport(request) {
      const { directory, workspaceId, parentId, files, dispatch } = request.asset.upload;
      const boundary = "import-server-test";
      const field = (name, value) => `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`;
      const parts = [Buffer.from(field("workspaceId", workspaceId) + (parentId ? field("parentId", parentId) : ""))];
      for (const [index, { name, size, hash }] of files.entries()) {
        parts.push(
          Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="files"; filename="${name}"\r\nContent-Type: application/octet-stream\r\n\r\n`),
        );
        const copy = await readFile(join(directory, String(index)));
        if (copy.length !== size || createHash("sha256").update(copy).digest("hex") !== hash) {
          throw new ConnectionError("storage", { delivery: "unsent", serverCode: "import_copy_changed" });
        }
        parts.push(copy, Buffer.from("\r\n"));
      }
      parts.push(Buffer.from(`--${boundary}--\r\n`));
      const body = Buffer.concat(parts);
      await dispatch();
      const forward = (bytes = body) =>
        local.transport({
          ...request,
          headers: { ...request.headers, "content-type": "multipart/form-data; boundary=" + boundary, "content-length": String(bytes.length) },
          body: bytes,
        });
      const response = hooks.upload ? await hooks.upload(body, forward) : await forward();
      sent.push({ key: request.headers["idempotency-key"], generation: request.headers["x-nibloft-generation"], result: JSON.parse(response.body) });
      if (loseReply && response.status === 200) {
        loseReply = false;
        throw new ConnectionError("timeout", { delivery: "unknown" });
      }
      return response;
    },
    crypto: {
      randomToken: () => randomBytes(32).toString("base64url"),
      pkceChallenge: async (value) => createHash("sha256").update(value).digest("base64url"),
    },
    clock: () => ({ elapsedMs: performance.now(), wallMs: Date.now(), bootId: "import-test" }),
  });
  const profile = await connection.connectServer(instance.issuer);
  const root = await mkdtemp(join(tmpdir(), "nibloft-import-server-"));
  cleanup.push(() => removeTestTempDir(root));
  let now = Date.now();

  async function signIn(cookie) {
    const { handle, authorizeUrl } = await connection.beginAuthorization(profile, { redirectUri: "https://nibloft.com/ipad/callback" });
    const identity = await connection.completeAuthorization(handle, await instance.approve(authorizeUrl, cookie));
    const remote = connection.forAccount(identity);
    const {
      data: { session },
    } = await remote.request(mobileApiPrefix + "/sessions/current");
    const {
      data: { watermark },
    } = await remote.request(mobileApiPrefix + "/catalog/snapshot");
    const context = { generation: watermark.incarnation, session: session.id };
    const journal = () => new ImportJournal(nodeFiles(root), join(root, identity.userId), accountKey(identity));
    const api = importApi(connection, identity, {
      directory: (id) => journal().directory(id),
      readCsv: async (id) => nodeFiles(root).readText(join(journal().directory(id), "0")),
    });
    const ops = { ...api, context: async () => context, refresh: async () => {}, now: () => now, key: (time) => uuid7(randomUUID(), time), id: randomUUID };
    return {
      context,
      api,
      remote,
      identity,
      journal,
      async open(driver = journal()) {
        const jobs = new ImportJobs(accountKey(identity), driver, ops);
        jobs.connected(true);
        await jobs.load();
        return jobs;
      },
      async stage(sources) {
        const id = randomUUID();
        const stage = await journal().prepare(id);
        const files = [];
        for (const [index, [name, content]] of sources.entries()) {
          await writeFile(join(stage, String(index)), content);
          files.push({ name, size: Buffer.byteLength(content), hash: createHash("sha256").update(content).digest("hex") });
        }
        return { id, files, stage };
      },
    };
  }
  return {
    browser,
    instance,
    sent,
    hooks,
    signIn,
    turn: () => {
      now += 5_000;
    },
    dropReply: () => {
      loseReply = true;
    },
    pageCounts(parent) {
      return instance.app.db.$client
        .prepare("SELECT title, count(*) AS count FROM pages WHERE parent_id = ? AND deleted_at IS NULL GROUP BY title ORDER BY title")
        .all(parent);
    },
  };
}

it("replays a lost reply once, rejects a viewer and a different session, reports a partial error, and undoes both pages", async () => {
  const f = await fixture();
  const space = await f.browser.personalWorkspace();
  const parent = await f.browser.createPage(space, "Import destination");
  const owner = await f.signIn(f.instance.cookie);
  const jobs = await owner.open();
  const stage = await owner.stage([
    ["first.md", "First import"],
    ["broken.docx", "This is not a Word document"],
  ]);
  f.dropReply();
  await jobs.start(stage.id, { workspaceId: space, parentId: parent }, stage.files);
  const request = jobs.getSnapshot()[0];
  expect(request).toMatchObject({ state: "sending", reason: "offline" });
  f.turn();
  const restarted = await owner.open();
  await restarted.tick();
  expect(f.sent).toHaveLength(2);
  expect(f.sent[0]).toEqual(f.sent[1]);
  await expect
    .poll(async () => {
      f.turn();
      await restarted.tick();
      return restarted.getSnapshot()[0]?.state;
    })
    .toBe("done");
  const finished = restarted.getSnapshot()[0];
  expect(finished.job.report.details.unreadable).toEqual([expect.objectContaining({ where: "broken.docx" })]);
  expect(f.pageCounts(parent).map(({ count }) => count)).toEqual([1, 1]);

  const viewer = await inviteUser(f.instance.app, f.browser, { name: "Reader", email: "reader@import.test", password: "A fixture password" });
  const viewerId = (await viewer.get("/api/auth/me")).json().user.id;
  const grant = await f.browser.put(`/api/pages/${parent}/shares`, { userId: viewerId, role: "viewer" });
  expect(grant.statusCode, grant.body).toBe(200);
  const readOnly = await f.signIn(viewer.cookie);
  const denied = await readOnly.open();
  const source = await readOnly.stage([["forbidden.md", "No write access"]]);
  await denied.start(source.id, { workspaceId: space, parentId: parent }, source.files);
  expect(denied.getSnapshot()[0]).toMatchObject({ state: "failed", reason: "permission" });
  expect(await readOnly.api.status(space, new AbortController().signal)).toBeNull();

  // A new authorization for the same user cannot replay the previous session's receipt.
  const second = await f.signIn(f.instance.cookie);
  expect(second.context.session).not.toBe(owner.context.session);
  await expect(second.api.submit(request, new AbortController().signal, () => {})).rejects.toMatchObject({ details: { serverCode: "import_session_changed" } });
  // Keep the accepted job via the new session and undo it with a new receipt.
  const refreshed = await second.open();
  await refreshed.undo(stage.id);
  expect(refreshed.getSnapshot()[0]).toMatchObject({ job: { undone: true }, undoCounts: { trashed: 2 } });
  expect(f.pageCounts(parent)).toEqual([]);
}, 30_000);

it("previews CSV columns with the authorized metadata and creates the same rows and columns as the web importer", async () => {
  const f = await fixture();
  const space = await f.browser.personalWorkspace();
  const result = await f.browser.post("/api/databases", { workspaceId: space, title: "Tasks" });
  expect(result.statusCode, result.body).toBe(200);
  const id = result.json().database.id;
  const owner = await f.signIn(f.instance.cookie);
  const jobs = await owner.open();
  const schema = await databaseSchema(owner.remote, id, false, new AbortController().signal);
  const title = schema.properties.find(({ type }) => type === "title").name;
  const csv = `Done;${title};Cost;Note;Note\nYes;First;€3,50;Hello;Duplicate\nNo;Second;€2;World;Duplicate`;
  const parsed = readCsv(csv);
  expect(mapCsv(parsed.rows, schema.properties, true).map(({ target }) => target?.type)).toEqual(["checkbox", "title", "currency", "text", undefined]);
  const source = await owner.stage([["tasks.csv", csv]]);
  await jobs.start(source.id, { workspaceId: space, parentId: id, databaseId: id }, source.files, true);
  expect(jobs.getSnapshot()[0]).toMatchObject({ state: "done", csv: { imported: 2, createdColumns: ["Done", "Cost", "Note"], ignoredColumns: ["Note"] } });
  expect(f.pageCounts(id).map(({ title }) => title)).toEqual(["First", "Second"]);
  const updated = await databaseSchema(owner.remote, id, false, new AbortController().signal);
  expect(updated.properties).toEqual(
    expect.arrayContaining([
      { name: "Done", type: "checkbox" },
      { name: "Cost", type: "currency" },
      { name: "Note", type: "text" },
    ]),
  );

  const second = await owner.stage([["more.csv", `${title};Skip\nThird;spare`]]);
  await jobs.start(second.id, { workspaceId: space, parentId: id, databaseId: id }, second.files, false);
  expect(jobs.getSnapshot().find(({ id }) => id === second.id)).toMatchObject({ csv: { imported: 1, createdColumns: [], ignoredColumns: ["Skip"] } });
  await f.browser.patch("/api/pages/" + id, { locked: true });
  const locked = await owner.stage([["locked.csv", `${title}\nLocked`]]);
  await jobs.start(locked.id, { workspaceId: space, parentId: id, databaseId: id }, locked.files, true);
  expect(jobs.getSnapshot().find(({ id }) => id === locked.id)).toMatchObject({ state: "failed", reason: "permission" });
}, 30_000);

it("replays cut uploads at three byte offsets and imports each page exactly once", async () => {
  const f = await fixture();
  const space = await f.browser.personalWorkspace();
  const parent = await f.browser.createPage(space, "Import destination");
  const owner = await f.signIn(f.instance.cookie);
  const jobs = await owner.open();
  const stage = await owner.stage([
    ["first.md", "# First\n" + "a".repeat(20_000)],
    ["second.md", "# Second\n" + "b".repeat(20_000)],
  ]);
  const destination = { workspaceId: space, parentId: parent };
  for (const [index, fraction] of [0.01, 0.5, 0.999].entries()) {
    f.hooks.upload = async (bytes, forward) => {
      await forward(bytes.subarray(0, Math.floor(fraction * bytes.length))).catch(() => undefined);
      throw new ConnectionError("offline", { delivery: "unknown" });
    };
    if (index === 0) await jobs.start(stage.id, destination, stage.files);
    else {
      f.turn();
      await jobs.tick();
    }
    expect(jobs.getSnapshot()[0]).toMatchObject({ state: "sending", possiblySent: true });
  }
  delete f.hooks.upload;
  const restarted = await owner.open();
  await expect
    .poll(async () => {
      f.turn();
      await restarted.tick();
      return restarted.getSnapshot()[0]?.state;
    })
    .toBe("done");
  expect(f.pageCounts(parent)).toEqual([
    { title: "First", count: 1 },
    { title: "Second", count: 1 },
  ]);
}, 60_000);

it.each(["shorter", "same size"])(
  "refuses a %s staged copy before upload",
  async (damage) => {
    const f = await fixture();
    const space = await f.browser.personalWorkspace();
    const parent = await f.browser.createPage(space, "Import destination");
    const owner = await f.signIn(f.instance.cookie);
    const jobs = await owner.open();
    const staged = await owner.stage([["note.md", "Original"]]);
    const copy = join(staged.stage, "0");
    if (damage === "shorter") await truncate(copy, 4);
    else await writeFile(copy, "Modified");
    await jobs.start(staged.id, { workspaceId: space, parentId: parent }, staged.files);
    expect(jobs.getSnapshot()[0]).toMatchObject({ state: "failed", reason: "damagedCopy", possiblySent: false });
    expect(f.sent).toEqual([]);
    expect(f.pageCounts(parent)).toEqual([]);
  },
  30_000,
);

it("reports an unknown outcome when a stopped CSV upload already created rows", async () => {
  const f = await fixture();
  const space = await f.browser.personalWorkspace();
  const created = await f.browser.post("/api/databases", { workspaceId: space, title: "Rows" });
  const databaseId = created.json().database.id;
  const owner = await f.signIn(f.instance.cookie);
  const jobs = await owner.open();
  const title = (await databaseSchema(owner.remote, databaseId, false, new AbortController().signal)).properties.find((p) => p.type === "title").name;
  const source = await owner.stage([["records.csv", `${title}\nAda`]]);
  let accepted;
  let reply;
  const applied = new Promise((resolve) => {
    accepted = resolve;
  });
  const hold = new Promise((resolve) => {
    reply = resolve;
  });
  f.hooks.request = async (request, forward) => {
    const response = await forward();
    if (request.method === "POST" && request.url.endsWith("/import")) {
      accepted();
      await hold;
    }
    return response;
  };
  const submit = jobs.start(source.id, { workspaceId: space, parentId: databaseId, databaseId }, source.files);
  await applied;
  try {
    await jobs.cancel(source.id);
  } finally {
    reply();
    await submit;
  }
  expect(jobs.getSnapshot()[0]).toMatchObject({ state: "unknown", reason: "cancelledUnknown" });
  expect(f.pageCounts(databaseId)).toEqual([{ title: "Ada", count: 1 }]);
}, 30_000);

it("replays an accepted upload after the write recording the reply is interrupted", async () => {
  const f = await fixture();
  const space = await f.browser.personalWorkspace();
  const parent = await f.browser.createPage(space, "Import destination");
  const owner = await f.signIn(f.instance.cookie);
  const journal = owner.journal();
  const save = journal.save.bind(journal);
  journal.save = async (row) => {
    if (row.state === "processing") throw new Error("Stopped before writing the reply.");
    await save(row);
  };
  const jobs = await owner.open(journal);
  const stage = await owner.stage([
    ["first.md", "# First"],
    ["second.md", "# Second"],
  ]);
  await expect(jobs.start(stage.id, { workspaceId: space, parentId: parent }, stage.files)).rejects.toThrow("Could not save an import.");
  const restarted = await owner.open();
  expect(restarted.getSnapshot()[0]).toMatchObject({ state: "sending", possiblySent: true });
  await expect
    .poll(async () => {
      f.turn();
      await restarted.tick();
      return restarted.getSnapshot()[0]?.state;
    })
    .toBe("done");
  expect(f.sent).toHaveLength(2);
  expect(f.sent[0]).toEqual(f.sent[1]);
  expect(f.pageCounts(parent)).toEqual([
    { title: "First", count: 1 },
    { title: "Second", count: 1 },
  ]);
}, 30_000);
