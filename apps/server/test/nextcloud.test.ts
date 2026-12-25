import { randomUUID } from "node:crypto";
import { buffer } from "node:stream/consumers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import yauzl from "yauzl";
import { Client, inviteUser, makeApp, setupAdmin } from "./helpers.js";
import { fakeNextcloud, type FakeNextcloud } from "./nextcloud-fake.js";

let app: FastifyInstance;
let nc: FakeNextcloud;
let boris: Client;
let alice: Client;
let page: string;

beforeEach(async () => {
  nc = fakeNextcloud();
  vi.stubGlobal("fetch", nc.fetch);
  app = await makeApp();
  boris = await setupAdmin(app);
  alice = await inviteUser(app, boris, { name: "Alice", email: "alice@example.com", password: "alice-password" });
  const team = (await boris.post("/api/workspaces", { name: "Maison" })).json().workspace.id;
  page = await boris.createPage(team, "Papiers");
});

afterEach(async () => {
  try {
    await app.close();
    app.db.$client.close();
  } finally {
    vi.unstubAllGlobals();
  }
});

const enable = (values: Record<string, unknown>) => boris.patch("/api/admin/plugins/nextcloud", { enabled: true, values });

function ok(res: LightMyRequestResponse) {
  expect(res.statusCode, res.body).toBe(200);
  return res.json();
}

async function fileCell() {
  ok(await enable({ url: nc.url }));
  const userId = await alice.id();
  ok(await alice.post("/api/plugins/nextcloud/login/password", { login: "boris@example.com", password: "app-pw-manual" }));
  const { database } = ok(await boris.post("/api/databases", { workspaceId: await boris.personalWorkspace(), title: "Files" }));
  const databaseId = database.id as string;
  const dbPath = `/api/databases/${databaseId}`;
  const propertyId = ok(await boris.post(`${dbPath}/properties`, { name: "Files", type: "file" })).property.id as string;
  const rowId = ok(await boris.post(`${dbPath}/rows`, {})).row.id as string;
  const pagePath = `/api/pages/${rowId}`;
  const grant = async (role: "editor" | "viewer") => ok(await boris.put(`${pagePath}/shares`, { userId, role }));
  const dest = { databaseId, rowId, propertyId, path: "/Notes.md", maxBytes: 40 };
  const copy = (changes?: Partial<typeof dest>, client = alice) => client.post("/api/plugins/nextcloud/file-cell-source", { ...dest, ...changes });
  await grant("editor");
  return { copy, databaseId, rowId, propertyId, grant, pagePath, rowPath: `${dbPath}/rows/${rowId}` };
}

async function exportHasFile(pagePath: string, bytes: Buffer) {
  const res = await alice.get(`${pagePath}/export`);
  expect(res.statusCode).toBe(200);
  const zip = await yauzl.fromBufferPromise(res.rawPayload, { lazyEntries: true });
  let containsFile = false;
  for await (const entry of zip.eachEntry()) {
    const contents = await buffer(await zip.openReadStreamPromise(entry));
    containsFile ||= entry.fileName.includes("Notes.md") || contents.includes(bytes);
  }
  return containsFile;
}

describe("nextcloud plugin", () => {
  it("returns uncached source bytes, then publishes them only on an idempotent Files-cell commit", async () => {
    const cell = await fileCell();
    const copied = await cell.copy();
    expect(copied.statusCode).toBe(200);
    expect(copied.headers).toMatchObject({ "cache-control": "no-store", "content-type": "application/octet-stream", "x-content-type-options": "nosniff" });
    expect(copied.body).toBe("# Notes");
    expect(await exportHasFile(cell.pagePath, copied.rawPayload)).toBe(false);

    const time = Date.now().toString(16).padStart(12, "0");
    const uploadId = `${time.slice(0, 8)}-${time.slice(8)}-7${randomUUID().slice(15)}`;
    const preparePath = `${cell.rowPath}?${new URLSearchParams({ propertyId: cell.propertyId, uploadId })}`;
    const boundary = "nextcloud-cell-fixture";
    const payload = Buffer.concat([
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="Notes.md"\r\nContent-Type: text/markdown\r\n\r\n`),
      copied.rawPayload,
      Buffer.from(`\r\n--${boundary}--\r\n`),
    ]);
    const prepare = () => alice.request("PATCH", preparePath, payload, { "content-type": `multipart/form-data; boundary=${boundary}` });
    const commit = () => alice.patch(cell.rowPath, { fileUploads: { propertyId: cell.propertyId, ids: [uploadId] } });
    expect(ok(await prepare())).toEqual({ fileUpload: { id: uploadId } });
    await cell.grant("viewer");
    expect(await exportHasFile(cell.pagePath, copied.rawPayload)).toBe(false);
    expect((await commit()).statusCode).toBe(404);

    await cell.grant("editor");
    expect(ok(await prepare())).toEqual({ fileUpload: { id: uploadId } });
    expect(ok(await commit()).fileUploadsCommitted).toBe(true);
    const { row } = ok(await commit());
    expect(row.values[cell.propertyId]).toEqual([{ id: expect.any(String), name: "Notes.md" }]);
    await cell.grant("viewer");
    expect(await exportHasFile(cell.pagePath, copied.rawPayload)).toBe(true);
  });

  it("requires a live editable destination before reading upstream and before returning source bytes", async () => {
    const cell = await fileCell();
    nc.calls.length = 0;
    expect((await cell.copy({}, new Client(app))).statusCode).toBe(401);
    expect((await cell.copy({ databaseId: cell.rowId })).statusCode).toBe(404);
    expect((await cell.copy({ propertyId: cell.rowId })).statusCode).toBe(404);
    ok(await boris.patch(cell.pagePath, { locked: true }));
    expect((await cell.copy()).statusCode).toBe(404);
    ok(await boris.patch(cell.pagePath, { locked: false }));
    await cell.grant("viewer");
    expect((await cell.copy()).statusCode).toBe(404);
    expect(nc.calls).toEqual([]);

    await cell.grant("editor");
    expect((await cell.copy({ maxBytes: 4 })).statusCode).toBe(413);
    nc.onDownload = async () => new Response("synthetic bytes without a size header");
    expect((await cell.copy({ maxBytes: 4 })).statusCode).toBe(413);
    nc.onDownload = async () => {
      await cell.grant("viewer");
      return undefined;
    };
    const revoked = await cell.copy();
    expect(revoked.statusCode).toBe(404);
    expect(revoked.body).not.toContain("# Notes");
    expect(await exportHasFile(cell.pagePath, Buffer.from("# Notes"))).toBe(false);
  });

  it("is off until the admin turns it on, and asks for its address", async () => {
    expect((await boris.get("/api/plugins/nextcloud/status")).statusCode).toBe(404);
    expect((await enable({})).statusCode).toBe(200);
    expect((await boris.get("/api/plugins/nextcloud/status")).json()).toEqual({ configured: false, connected: false, account: null, url: null });
    const res = await boris.get("/api/plugins/nextcloud/files");
    expect(res.statusCode).toBe(400);
    expect(res.json().message).toMatch(/^L'administrateur n'a pas encore indiqué/);
  });

  it("connects each person's own account with Login Flow v2, then browses and searches their files", async () => {
    await enable({ url: `${nc.url}/`, browserUrl: "https://cloud.example.org" });
    expect((await boris.get("/api/plugins/nextcloud/files")).statusCode).toBe(409);

    // The login page is given at the address people use in their browser.
    const login = (await boris.post("/api/plugins/nextcloud/login")).json();
    expect(login.url).toBe("https://cloud.example.org/index.php/login/v2/flow/abc");
    expect((await boris.post("/api/plugins/nextcloud/login/poll")).json()).toEqual({ connected: false, account: null });
    nc.allowLogin();
    expect((await boris.post("/api/plugins/nextcloud/login/poll")).json()).toEqual({ connected: true, account: "Boris T." });
    expect((await boris.get("/api/plugins/nextcloud/status")).json()).toEqual({
      configured: true,
      connected: true,
      account: "Boris T.",
      url: "https://cloud.example.org",
    });

    // The app password is stored encrypted.
    const stored = app.db.$client.prepare("select value from plugin_user_data").all() as { value: string }[];
    expect(stored).toHaveLength(1);
    expect(stored[0]!.value).not.toContain("app-pw-flow");

    const root = (await boris.get("/api/plugins/nextcloud/files?path=/")).json();
    expect(root.entries.map((e: { name: string; folder: boolean }) => [e.name, e.folder])).toEqual([
      ["Factures", true],
      ["Photos", true],
      ["Notes.md", false],
    ]);
    const photos = (await boris.get(`/api/plugins/nextcloud/files?path=${encodeURIComponent("/Photos/../Photos")}`)).json();
    expect(photos.folder).toMatchObject({ path: "/Photos", url: "https://cloud.example.org/index.php/f/2" });
    expect(photos.entries).toEqual([
      {
        path: "/Photos/Chat gris.png",
        name: "Chat gris.png",
        folder: false,
        size: 29,
        mimeType: "image/png",
        modified: "2026-11-02T08:30:00.000Z",
        fileId: "3",
        preview: true,
        url: "https://cloud.example.org/index.php/f/3",
      },
    ]);
    // ".." can't leave the user's files.
    expect((await boris.get("/api/plugins/nextcloud/files?path=/../../etc")).statusCode).toBe(404);

    const found = (await boris.get(`/api/plugins/nextcloud/search?q=${encodeURIComponent("edf &")}`)).json();
    expect(found.entries.map((e: { path: string }) => e.path)).toEqual(["/Factures/EDF & co.pdf"]);

    const preview = await boris.get("/api/plugins/nextcloud/preview?fileId=3");
    expect(preview.headers["content-type"]).toBe("image/png");
    expect(preview.headers["content-security-policy"]).toContain("sandbox");

    // Alice hasn't connected an account: she doesn't see Boris's files.
    expect((await alice.get("/api/plugins/nextcloud/status")).json().connected).toBe(false);
    expect((await alice.get("/api/plugins/nextcloud/files")).statusCode).toBe(409);
  });

  it("copies picked files into a page, for people who can edit it", async () => {
    await enable({ url: nc.url });
    const bad = await boris.post("/api/plugins/nextcloud/login/password", { login: "boris@example.com", password: "nope" });
    expect(bad.statusCode).toBe(400);
    expect((await boris.post("/api/plugins/nextcloud/login/password", { login: "boris@example.com", password: "app-pw-manual" })).json().account).toBe(
      "Boris T.",
    );

    const res = await boris.post("/api/plugins/nextcloud/import", { pageId: page, paths: ["/Factures/EDF & co.pdf", "/Photos/Chat gris.png"] });
    expect(res.statusCode, res.body).toBe(200);
    const [pdf, png] = res.json().attachments;
    expect(pdf).toMatchObject({ filename: "EDF & co.pdf", mimeType: "application/pdf", size: 16 });
    expect(png).toMatchObject({ filename: "Chat gris.png", mimeType: "image/png" });
    expect((await boris.get(pdf.url)).body).toBe("%PDF-1.4 facture");

    // Alice connects her own account but can't add files to a page she can't edit.
    await alice.post("/api/plugins/nextcloud/login/password", { login: "boris@example.com", password: "app-pw-manual" });
    expect((await alice.post("/api/plugins/nextcloud/import", { pageId: page, paths: ["/Notes.md"] })).statusCode).toBe(404);
  });

  it("revokes the app password on disconnecting, and forgets accounts when the address changes", async () => {
    await enable({ url: nc.url });
    await boris.post("/api/plugins/nextcloud/login/password", { login: "boris@example.com", password: "app-pw-manual" });
    expect((await boris.request("DELETE", "/api/plugins/nextcloud/login")).json()).toEqual({ connected: false });
    expect(nc.passwords.has("app-pw-manual")).toBe(false);
    expect((await boris.get("/api/plugins/nextcloud/status")).json().connected).toBe(false);

    // Also listed, and disconnected, in "My account › Connected services".
    nc.passwords.add("app-pw-manual");
    await boris.post("/api/plugins/nextcloud/login/password", { login: "boris@example.com", password: "app-pw-manual" });
    expect((await boris.get("/api/plugins/accounts")).json().accounts).toEqual([
      { pluginId: "nextcloud", name: "Nextcloud", account: `Boris T. · ${new URL(nc.url).host}` },
    ]);
    expect((await alice.get("/api/plugins/accounts")).json().accounts).toEqual([{ pluginId: "nextcloud", name: "Nextcloud", account: null }]);
    expect((await boris.request("DELETE", "/api/plugins/accounts/nextcloud")).statusCode).toBe(200);
    expect(nc.passwords.has("app-pw-manual")).toBe(false);
    expect((await boris.get("/api/plugins/accounts")).json().accounts[0].account).toBeNull();

    nc.passwords.add("app-pw-manual");
    await boris.post("/api/plugins/nextcloud/login/password", { login: "boris@example.com", password: "app-pw-manual" });
    await enable({ url: "https://other.example.org" });
    expect((await boris.get("/api/plugins/nextcloud/status")).json().connected).toBe(false);
  });
});
