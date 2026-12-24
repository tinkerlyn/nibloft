import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { LOCALES, tIn } from "@nibloft/shared";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { teams, workspaceOwnership } from "../src/db/schema.js";
import { fileStore, uploadsDir } from "../src/files.js";
import { patchPolicy, type PolicyScope } from "../src/policy.js";
import { storageUsage } from "../src/storage-quota.js";
import { Client, inviteUser, makeApp, setupAdmin } from "./helpers.js";

const server = `
export function activate(api) {
  api.route("GET", "/public", () => ({ ok: true }), { public: true });
  api.route("GET", "/data/:key", ({ user, params }) => ({ value: api.userData.get(user.id, params.key) }));
  api.route("PUT", "/data/:key", ({ user, params, body }) => api.userData.set(user.id, params.key, body.value));
  api.route("DELETE", "/data/:key", ({ user, params }) => api.userData.delete(user.id, params.key));
  api.route("GET", "/secret", ({ user }) => ({ connected: api.userSecrets.get(user.id) !== null }));
  api.route("PUT", "/secret", ({ user, body }) => api.userSecrets.set(user.id, body.value));
  api.route("DELETE", "/secret", ({ user }) => api.userSecrets.delete(user.id));
  api.route("GET", "/role/:id", ({ user, params }) => ({ role: api.pages.role(user.id, params.id) }));
  api.route("POST", "/upload/:id", ({ user, params, body }) => {
    const bytes = Buffer.from(body.text);
    const data = body.stream ? new ReadableStream({
      start(controller) {
        controller.enqueue(bytes);
        controller.close();
      },
    }) : bytes;
    return api.attachments.create({ userId: user.id, pageId: params.id, filename: "plugin.txt", mimeType: "text/plain", data });
  });
}
`;

const instance = { kind: "instance" } satisfies PolicyScope;
const account = (id: string) => ({ kind: "account", id }) as const;
const root = "/api/plugins/quota_test";
const data = `${root}/data`;
const secret = `${root}/secret`;
let app: FastifyInstance;
let admin: Client;
let member: Client;
let adminId: string;
let memberId: string;

beforeEach(async () => {
  app = await makeApp((dir) => {
    const plugin = path.join(dir, "plugins", "quota_test");
    fs.mkdirSync(path.join(plugin, "assets"), { recursive: true });
    fs.writeFileSync(
      path.join(plugin, "manifest.json"),
      JSON.stringify({ id: "quota_test", name: "Quota test", version: "1.0.0", server: "server.mjs", client: "client.js" }),
    );
    fs.writeFileSync(path.join(plugin, "server.mjs"), server);
    fs.writeFileSync(path.join(plugin, "client.js"), "export const test = true;");
    fs.writeFileSync(path.join(plugin, "assets", "plugin.css"), "body {}");
  });
  admin = await setupAdmin(app);
  member = await inviteUser(app, admin, { name: "Member", email: "member@example.test", password: "fixture-password" });
  adminId = await admin.id();
  memberId = await member.id();
  expect((await admin.patch("/api/admin/plugins/quota_test", { enabled: true })).statusCode).toBe(200);
});

afterEach(async () => {
  vi.restoreAllMocks();
  await app.close();
  app.db.$client.close();
});

const upload = (client: Client, page: string, value: string, stream = false) => client.post(`${root}/upload/${page}`, { text: value, stream });
const usage = (scope: PolicyScope) => storageUsage(app.db, scope);
const diskFiles = () => fs.readdirSync(uploadsDir(app.config.dataDir));

async function teamPage(name = "Team") {
  const space = await admin.post("/api/workspaces", { name });
  expect(space.statusCode).toBe(200);
  const workspaceId = space.json().workspace.id as string;
  const pageId = await admin.createPage(workspaceId, "Team document");
  const team = { kind: "team", id: randomUUID() } as const;
  app.db.insert(teams).values({ id: team.id, name }).run();
  app.db.insert(workspaceOwnership).values({ workspaceId, teamId: team.id }).run();
  return { team, pageId, share: (role: "viewer" | "editor") => admin.put(`/api/pages/${pageId}/shares`, { userId: memberId, role }) };
}

it("charges UTF-8 JSON growth to its user and permits equal-size writes, shrinking and deletion over quota", async () => {
  const key = `${data}/state`;
  const owner = account(memberId);
  patchPolicy(app.db, owner, 0, { limits: { storageBytes: 6 } });
  expect((await member.put(key, { value: "éé" })).statusCode).toBe(200);
  expect(usage(owner)).toEqual({ usedBytes: 6, reservedBytes: 0 });
  const denied = await member.put(key, { value: "ééé" });
  expect(denied.statusCode).toBe(413);
  expect(denied.json().error).toBe("storage_limit");
  expect((await member.get(key)).json()).toEqual({ value: "éé" });
  expect((await admin.get(key)).json()).toEqual({ value: null });
  expect((await admin.put(key, { value: "independent" })).statusCode).toBe(200);

  patchPolicy(app.db, owner, 1, { limits: { storageBytes: 0 } });
  expect((await member.put(key, { value: "øø" })).statusCode).toBe(200);
  expect((await member.put(key, { value: "é" })).statusCode).toBe(200);
  expect(usage(owner).usedBytes).toBe(4);
  expect((await member.delete(key)).statusCode).toBe(200);
  expect(usage(owner).usedBytes).toBe(0);
  expect((await admin.get(key)).json()).toEqual({ value: "independent" });
});

it("charges the encrypted stored length and shares the instance ceiling with ordinary attachments and JSON", async () => {
  const owner = account(adminId);
  const page = await admin.createPage(await admin.personalWorkspace(), "Personal document");
  const value = "é".repeat(12);
  expect((await admin.put(secret, { value })).statusCode).toBe(200);
  const encryptedSize = () => app.db.$client.prepare<[], { size: number }>("SELECT length(CAST(value AS BLOB)) AS size FROM plugin_user_data").get()!.size;
  const bytes = encryptedSize();
  expect(bytes).toBeGreaterThan(Buffer.byteLength(JSON.stringify(value)));
  expect(usage(owner).usedBytes).toBe(bytes);

  patchPolicy(app.db, instance, 0, { limits: { storageBytes: bytes + 8 } });
  const boundary = "quota-plugin-boundary";
  const body = Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="normal.txt"\r\nContent-Type: text/plain\r\n\r\nabc\r\n--${boundary}--\r\n`,
  );
  const ordinary = await admin.post(`/api/pages/${page}/attachments`, body, { "content-type": `multipart/form-data; boundary=${boundary}` });
  expect(ordinary.statusCode).toBe(200);
  expect((await admin.put(`${data}/state`, { value: "é" })).statusCode).toBe(200);
  expect((await upload(admin, page, "ab")).statusCode).toBe(413);
  expect((await upload(admin, page, "x", true)).statusCode).toBe(200);
  expect(usage(instance)).toEqual({ usedBytes: bytes + 8, reservedBytes: 0 });

  expect((await admin.put(secret, { value: value + "é".repeat(12) })).statusCode).toBe(413);
  expect(encryptedSize()).toBe(bytes);
  expect((await member.get(secret)).json()).toEqual({ connected: false });
  expect((await member.put(secret, { value })).statusCode).toBe(413);
  patchPolicy(app.db, instance, 1, { limits: { storageBytes: 0 } });
  expect((await admin.put(secret, { value: "ø".repeat(12) })).statusCode).toBe(200);
  expect((await admin.put(secret, { value: "" })).statusCode).toBe(200);
  expect(encryptedSize()).toBeLessThan(bytes);
  expect((await admin.delete(secret)).statusCode).toBe(200);
  expect(usage(instance).usedBytes).toBe(8);
});

it("admits only one of two concurrent plugin data writes and rolls back a database write failure", async () => {
  const owner = account(memberId);
  patchPolicy(app.db, owner, 0, { limits: { storageBytes: 4 } });
  app.db.$client.exec(`
    CREATE TEMP TRIGGER reject_plugin_state BEFORE INSERT ON plugin_user_store
    WHEN NEW.key = 'rejected' BEGIN SELECT RAISE(ABORT, 'fixture write failure'); END
  `);
  expect((await member.put(`${data}/rejected`, { value: "é" })).statusCode).toBe(500);
  expect(usage(owner)).toEqual({ usedBytes: 0, reservedBytes: 0 });
  const writes = await Promise.all([member.put(`${data}/one`, { value: "é" }), member.put(`${data}/two`, { value: "é" })]);
  expect(writes.map((result) => result.statusCode).sort()).toEqual([200, 413]);
  expect(usage(owner)).toEqual({ usedBytes: 4, reservedBytes: 0 });
});

it("charges team attachments to the team and checks permissions ahead of resource policy", async () => {
  const { team, pageId, share } = await teamPage();
  const owner = account(memberId);
  patchPolicy(app.db, owner, 0, { limits: { storageBytes: 0 } });
  patchPolicy(app.db, team, 0, { limits: { storageBytes: 3 } });
  expect((await upload(member, pageId, "abc")).statusCode).toBe(404);
  expect((await share("viewer")).statusCode).toBe(200);
  expect((await upload(member, pageId, "abc")).statusCode).toBe(404);
  expect((await share("editor")).statusCode).toBe(200);
  const saved = await upload(member, pageId, "éx", true);
  expect(saved.statusCode).toBe(200);
  expect(saved.json()).toMatchObject({ filename: "plugin.txt", mimeType: "text/plain", size: 3 });
  expect((await member.get(saved.json().url)).body).toBe("éx");
  expect((await upload(admin, pageId, "y")).statusCode).toBe(413);
  expect(usage(team)).toEqual({ usedBytes: 3, reservedBytes: 0 });
  expect(usage(owner)).toEqual({ usedBytes: 0, reservedBytes: 0 });
  expect(diskFiles()).toEqual([saved.json().id]);

  const other = await teamPage("Other team");
  patchPolicy(app.db, other.team, 0, { limits: { storageBytes: 1 } });
  expect((await upload(member, other.pageId, "y")).statusCode).toBe(404);
  expect((await upload(admin, other.pageId, "y")).statusCode).toBe(200);
  expect(usage(other.team).usedBytes).toBe(1);
  expect(usage(team).usedBytes).toBe(3);

  patchPolicy(app.db, team, 1, { features: { plugins: false } });
  const denied = await upload(member, pageId, "z");
  expect(denied.statusCode).toBe(403);
  expect(denied.json().error).toBe("plugins_off");
  expect((await member.get(`${root}/role/${pageId}`)).json()).toEqual({ role: null });
  expect((await member.get(saved.json().url)).statusCode).toBe(200);
});

it("reserves shared capacity while a plugin upload is in flight and rolls back when the editor loses access", async () => {
  const { team, pageId, share } = await teamPage();
  expect((await share("editor")).statusCode).toBe(200);
  patchPolicy(app.db, instance, 0, { limits: { storageBytes: 4 } });
  const store = fileStore(app.config.dataDir);
  const put = store.putFile.bind(store);
  let release!: () => void;
  let started!: () => void;
  const writing = new Promise<void>((resolve) => (started = resolve));
  const gate = new Promise<void>((resolve) => (release = resolve));
  const puts = vi.spyOn(store, "putFile").mockImplementationOnce(async (...args) => {
    const size = await put(...args);
    started();
    await gate;
    return size;
  });
  const first = upload(member, pageId, "abcd");
  try {
    await Promise.race([
      writing,
      first.then(({ statusCode }) => {
        throw new Error(`Upload finished before commit gate (${statusCode})`);
      }),
    ]);
    expect(usage(team)).toEqual({ usedBytes: 0, reservedBytes: 4 });
    expect((await upload(admin, pageId, "x")).statusCode).toBe(413);
    expect((await member.put(`${data}/state`, { value: 1 })).statusCode).toBe(413);
    expect(puts).toHaveBeenCalledTimes(1);
    expect((await share("viewer")).statusCode).toBe(200);
  } finally {
    release();
    await first;
  }
  expect((await first).statusCode).toBe(404);
  expect(usage(instance)).toEqual({ usedBytes: 0, reservedBytes: 0 });
  expect(diskFiles()).toEqual([]);
  expect((await member.put(`${data}/state`, { value: 1 })).statusCode).toBe(200);
});

it("removes staged and published files when the file store fails and can retry the upload", async () => {
  const page = await admin.createPage(await admin.personalWorkspace(), "Personal document");
  const store = fileStore(app.config.dataDir);
  const put = store.putFile.bind(store);
  vi.spyOn(store, "putFile").mockImplementationOnce(async (...args) => {
    await put(...args);
    throw new Error("Injected store error after publishing the bytes");
  });
  expect((await upload(admin, page, "file")).statusCode).toBe(500);
  expect(usage(instance)).toEqual({ usedBytes: 0, reservedBytes: 0 });
  expect(diskFiles()).toEqual([]);
  expect((await upload(admin, page, "file")).statusCode).toBe(200);
});

it("rechecks the workspace owner's plugin policy at publication", async () => {
  const { team, pageId } = await teamPage();
  const store = fileStore(app.config.dataDir);
  const put = store.putFile.bind(store);
  vi.spyOn(store, "putFile").mockImplementationOnce(async (...args) => {
    const size = await put(...args);
    patchPolicy(app.db, team, 0, { features: { plugins: false } });
    return size;
  });
  const denied = await upload(admin, pageId, "file");
  expect(denied.statusCode).toBe(403);
  expect(denied.json().error).toBe("plugins_off");
  expect(diskFiles()).toEqual([]);
  expect(usage(instance)).toEqual({ usedBytes: 0, reservedBytes: 0 });
});

it("applies account and instance feature switches to plugin discovery, assets and dispatch", async () => {
  const guest = new Client(app);
  const manifest = async (client: Client) => (await client.get("/api/plugins")).json().plugins.find(({ id }: { id: string }) => id === "quota_test");
  const javascript = `${root}/client.js`;
  const asset = `${root}/assets/plugin.css`;
  expect((await guest.get(`${root}/public`)).statusCode).toBe(200);
  expect((await guest.get(javascript)).statusCode).toBe(200);
  expect((await guest.get(asset)).statusCode).toBe(200);
  patchPolicy(app.db, account(memberId), 0, { features: { plugins: false } });
  expect(await manifest(member)).toMatchObject({ enabled: false, clientUrl: null });
  expect(await manifest(admin)).toMatchObject({ enabled: true });
  expect((await member.get(javascript)).statusCode).toBe(404);
  expect((await member.get(asset)).statusCode).toBe(404);
  for (const locale of LOCALES) {
    expect((await member.patch("/api/auth/me", { locale })).statusCode).toBe(200);
    const response = await member.put(`${data}/state`, { value: true });
    expect(response.statusCode).toBe(403);
    expect(response.json()).toMatchObject({ error: "plugins_off", message: tIn(locale, "policy.pluginsOff") });
  }
  expect((await member.put(secret, { value: 1 })).json().error).toBe("plugins_off");
  expect((await admin.put(`${data}/state`, { value: true })).statusCode).toBe(200);

  patchPolicy(app.db, account(adminId), 0, { features: { plugins: true } });
  patchPolicy(app.db, instance, 0, { features: { plugins: false } });
  expect(await manifest(admin)).toMatchObject({ enabled: false, clientUrl: null });
  expect((await guest.get(`${root}/public`)).statusCode).toBe(404);
  expect((await guest.get(javascript)).statusCode).toBe(404);
  expect((await guest.get(asset)).statusCode).toBe(404);
  expect((await admin.get(`${data}/state`)).json().error).toBe("plugins_off");
  patchPolicy(app.db, instance, 1, { features: { plugins: null } });
  expect((await admin.get(`${data}/state`)).json()).toEqual({ value: true });
});
