import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { mobileCommandResultsSchema, mobileDiscoverySchema, type MobileDeviceCommand } from "@nibloft/shared";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeTestTempDir, removeTestTempDirSync } from "../../../scripts/test-temp.mjs";
import { timeOrderedId } from "../src/audit.js";
import { buildApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { openDb } from "../src/db/index.js";
import { expireCoverDrafts, MAX_COVER_DRAFTS_PER_DEVICE } from "../src/mobile/assets/covers.js";
import { Client, inviteUser, setupAdmin } from "./helpers.js";
import { catalogSpace } from "./fixtures/mobile-catalog.js";
import { bearer, signInDevice } from "./mobile-session-helpers.js";
import { startFakeLibraries, type FakeLibraries } from "./photo-libraries-fake.js";

// Runs while the upload route hashes the received file, after the body arrived.
const whileHashing = vi.hoisted(() => ({ run: undefined as undefined | (() => Promise<void>) }));
vi.mock("../src/pdf.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../src/pdf.js")>();
  return {
    ...original,
    sha256OfFile: async (path: string) => {
      await whileHashing.run?.();
      return original.sha256OfFile(path);
    },
  };
});

const mobile = "/api/mobile/v1";
type Auth = Record<string, string>;
type NewCommand = Extract<MobileDeviceCommand, { type: "page.setCover" }>;
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a15sAAAAASUVORK5CYII=", "base64");
const otherPng = Buffer.concat([png, Buffer.from("different trailing bytes")]);
const DAY = 86_400_000;

let app: FastifyInstance;
let libs: FakeLibraries;
let admin: Client;
let anon: Client;
let auth: Auth;
let space: string;
let generation: string;

function ok(response: LightMyRequestResponse, status = 200) {
  expect(response.statusCode, response.body).toBe(status);
  return response.json();
}
function refused(response: LightMyRequestResponse, status: number, error: string) {
  expect(response.statusCode, response.body).toBe(status);
  expect(response.json().error).toBe(error);
}
const value = <T>(query: string, ...args: unknown[]) =>
  app.db.$client
    .prepare<unknown[], T>(query)
    .pluck()
    .get(...args);
const drafts = () => value<number>("SELECT count(*) FROM mobile_cover_drafts");
const attachmentCount = () => value<number>("SELECT count(*) FROM attachments");
const page = (title: string) => admin.createPage(space, title);

/** A UUIDv7 whose time is `ms`, as the iPad's outbox makes them. */
function idAt(ms: number) {
  const hex = ms.toString(16).padStart(12, "0") + randomBytes(10).toString("hex");
  const variant = ((parseInt(hex[16]!, 16) & 0x3) | 0x8).toString(16);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-7${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

function multipart(bytes: Buffer, filename = "cover.png") {
  const boundary = "nibloft-cover-replay";
  const payload = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: image/png\r\n\r\n`),
    bytes,
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);
  return { payload, type: `multipart/form-data; boundary=${boundary}` };
}
function upload(pageId: string, operationId?: string, bytes = png, headers = auth, client = anon) {
  const { payload, type } = multipart(bytes);
  const query = new URLSearchParams({ pageId, incarnation: generation, ...(operationId && { operationId }) });
  return client.request("POST", `${mobile}/covers/upload?${query}`, payload, { ...headers, "content-type": type });
}
function photo(pageId: string, id: string, operationId?: string, headers = auth) {
  const query = new URLSearchParams({ pageId, incarnation: generation, ...(operationId && { operationId }) });
  return anon.post(`${mobile}/covers/photo?${query}`, { source: "openverse", id }, headers);
}
async function setCover(id: string, cover: string | null) {
  const proof = ok(await anon.request("GET", `${mobile}/commands/revisions?id=${id}&field=cover`, undefined, auth)).fields.cover.revision as string;
  const commands: NewCommand[] = [{ id: timeOrderedId(), type: "page.setCover", payload: { id, cover }, base: { cover: proof }, dependsOn: [] }];
  const response = await anon.post(mobile + "/commands", { incarnation: generation, commands }, auth);
  expect(mobileCommandResultsSchema.parse(ok(response)).outcomes[0]).toMatchObject({ outcome: "applied" });
}

async function start(env: Record<string, string> = {}) {
  const dataDir = makeTestTempDir("nibloft-cover-replay-");
  const config = loadConfig({
    APP_SECRET: "test-secret-0123456789",
    APP_URL: "http://localhost:3000",
    DATA_DIR: dataDir,
    DEMO_PAGE: "false",
    UPDATE_CHECK: "false",
    MAX_UPLOAD_MB: "1",
    ...env,
  });
  app = await buildApp({ db: openDb(join(dataDir, "db.sqlite")), config, coverEndpoints: libs.endpoints });
  admin = await setupAdmin(app);
  anon = new Client(app);
  auth = bearer((await signInDevice(anon, admin)).access_token);
  space = await catalogSpace(admin, "Covers");
  generation = value<string>("SELECT incarnation FROM sync_instance")!;
}

async function stop() {
  if (!app) return;
  await app.close();
  app.db.$client.close();
  removeTestTempDirSync(app.config.dataDir);
}

beforeEach(async () => {
  libs = await startFakeLibraries();
  await start();
});

afterEach(async () => {
  whileHashing.run = undefined;
  vi.restoreAllMocks();
  await stop();
  await libs.close();
});

describe("replaying a cover preparation", () => {
  it("returns the original upload for an exact replay without a second attachment or slot", async () => {
    const id = await page("Replay");
    const operationId = timeOrderedId();
    const first = ok(await upload(id, operationId));
    expect(first).toMatchObject({ credit: null, copied: true });
    const before = attachmentCount();
    expect(ok(await upload(id, operationId))).toEqual(first);
    expect(drafts()).toBe(1);
    expect(attachmentCount()).toBe(before);

    // The replayed draft keeps its own slot when the device is otherwise at capacity.
    for (let i = 1; i < MAX_COVER_DRAFTS_PER_DEVICE; i++) ok(await upload(id));
    expect(drafts()).toBe(MAX_COVER_DRAFTS_PER_DEVICE);
    expect(ok(await upload(id, operationId))).toEqual(first);
    refused(await upload(id, timeOrderedId()), 429, "cover_draft_limit");
    expect(drafts()).toBe(MAX_COVER_DRAFTS_PER_DEVICE);
  });

  it("refuses a replay while the device holds more pending uploads than the limit allows", async () => {
    const id = await page("Over the limit");
    const operationId = timeOrderedId();
    const photoOperation = timeOrderedId();
    ok(await upload(id, operationId));
    ok(await photo(id, "ov1", photoOperation));
    // Only possible if the limit was lowered after the uploads were made: the other drafts fill every slot.
    const { session, attachment } = app.db.$client.prepare("SELECT session_id AS session, attachment_id AS attachment FROM mobile_cover_drafts LIMIT 1").get() as {
      session: string;
      attachment: string;
    };
    const copy = app.db.$client.prepare("INSERT INTO attachments(id, page_id, filename, mime_type, size, created_by, created_at) SELECT ?, page_id, filename, mime_type, size, created_by, created_at FROM attachments WHERE id = ?");
    const draft = app.db.$client.prepare("INSERT INTO mobile_cover_drafts(attachment_id, session_id, expires_at) VALUES (?, ?, ?)");
    for (let i = 0; i < MAX_COVER_DRAFTS_PER_DEVICE; i++) {
      const other = crypto.randomUUID();
      copy.run(other, attachment);
      draft.run(other, session, Date.now() + DAY);
    }
    refused(await upload(id, operationId), 429, "cover_draft_limit");
    refused(await photo(id, "ov1", photoOperation), 429, "cover_draft_limit");
  });

  it("returns one attachment when the same operation arrives twice at once", async () => {
    const id = await page("Concurrent");
    const operationId = timeOrderedId();
    const [a, b] = await Promise.all([upload(id, operationId), upload(id, operationId)]);
    expect(ok(a)).toEqual(ok(b));
    expect(drafts()).toBe(1);
    expect(attachmentCount()).toBe(1);
  });

  it("refuses the same operation ID with changed input", async () => {
    const id = await page("Changed");
    const other = await page("Other page");
    const operationId = timeOrderedId();
    const first = ok(await upload(id, operationId));
    refused(await upload(id, operationId, otherPng), 409, "id_reused");
    refused(await upload(other, operationId), 409, "id_reused");
    expect(drafts()).toBe(1);
    expect(ok(await upload(id, operationId))).toEqual(first);
  });

  it("tells another session or account nothing about the operation and lets neither block it", async () => {
    const id = await page("Shared");
    const operationId = timeOrderedId();
    const first = ok(await upload(id, operationId));

    // A second device of the same account uses the ID: a fresh upload, not the first device's.
    const secondDevice = new Client(app);
    const second = bearer((await signInDevice(secondDevice, admin)).access_token);
    const fromSecond = ok(await upload(id, operationId, png, second, secondDevice));
    expect(fromSecond.cover).not.toBe(first.cover);
    // Changed input under that ID is that session's own business, not a reuse of the first device's.
    const otherCover = ok(await upload(id, timeOrderedId(), otherPng, second, secondDevice));
    expect(otherCover.cover).not.toBe(first.cover);

    // Another account with edit access does the same.
    const member = await inviteUser(app, admin, { name: "Alice", email: "alice@example.test", password: "passphrase-alice" });
    ok(await admin.put(`/api/pages/${id}/shares`, { userId: await member.id(), role: "editor" }));
    const memberDevice = new Client(app);
    const memberAuth = bearer((await signInDevice(memberDevice, member)).access_token);
    const fromMember = ok(await upload(id, operationId, otherPng, memberAuth, memberDevice));
    expect(fromMember.cover).not.toBe(first.cover);

    // The original device still gets its own result.
    expect(ok(await upload(id, operationId))).toEqual(first);
    expect(drafts()).toBe(4);
  });

  it("refuses a replay like a fresh request after access was lost, the page locked or the session ended", async () => {
    const id = await page("Access");
    const member = await inviteUser(app, admin, { name: "Alice", email: "alice@example.test", password: "passphrase-alice" });
    const memberId = await member.id();
    ok(await admin.put(`/api/pages/${id}/shares`, { userId: memberId, role: "editor" }));
    const memberDevice = new Client(app);
    const tokens = await signInDevice(memberDevice, member);
    const memberAuth = bearer(tokens.access_token);
    const operationId = timeOrderedId();
    ok(await upload(id, operationId, png, memberAuth, memberDevice));

    ok(await admin.put(`/api/pages/${id}/shares`, { userId: memberId, role: "viewer" }));
    const fresh = await upload(id, timeOrderedId(), png, memberAuth, memberDevice);
    const replayed = await upload(id, operationId, png, memberAuth, memberDevice);
    expect([403, 404]).toContain(fresh.statusCode);
    expect([replayed.statusCode, replayed.json().error]).toEqual([fresh.statusCode, fresh.json().error]);
    ok(await admin.delete(`/api/pages/${id}/shares/${memberId}`));
    const gone = await upload(id, timeOrderedId(), png, memberAuth, memberDevice);
    const goneReplay = await upload(id, operationId, png, memberAuth, memberDevice);
    expect([403, 404]).toContain(gone.statusCode);
    expect([goneReplay.statusCode, goneReplay.json().error]).toEqual([gone.statusCode, gone.json().error]);

    ok(await admin.put(`/api/pages/${id}/shares`, { userId: memberId, role: "editor" }));
    ok(await upload(id, operationId, png, memberAuth, memberDevice));
    // Access ends while the replayed bytes arrive: the replay is checked again before it answers.
    whileHashing.run = async () => {
      whileHashing.run = undefined;
      ok(await admin.delete(`/api/pages/${id}/shares/${memberId}`));
    };
    const lostDuringUpload = await upload(id, operationId, png, memberAuth, memberDevice);
    expect([lostDuringUpload.statusCode, lostDuringUpload.json().error]).toEqual([gone.statusCode, gone.json().error]);
    ok(await admin.put(`/api/pages/${id}/shares`, { userId: memberId, role: "editor" }));
    ok(await admin.patch(`/api/pages/${id}`, { locked: true }));
    refused(await upload(id, operationId, png, memberAuth, memberDevice), 423, "locked");
    ok(await admin.patch(`/api/pages/${id}`, { locked: false }));
    ok(await upload(id, operationId, png, memberAuth, memberDevice));

    ok(await memberDevice.post("/api/oauth/revoke", { token: tokens.refresh_token, token_type_hint: "refresh_token" }, { "content-type": "application/json" }));
    const ended = await upload(id, operationId, png, memberAuth, memberDevice);
    expect(ended.statusCode).toBe(401);
    expect(ended.body).not.toContain("/api/attachments/");
  });

  it("gives a specific error once the draft expired", async () => {
    const id = await page("Expiry");
    const operationId = timeOrderedId();
    ok(await upload(id, operationId));
    app.db.$client.prepare("UPDATE mobile_cover_drafts SET expires_at = ? WHERE operation_id = ?").run(Date.now() - 1, operationId);
    refused(await upload(id, operationId), 410, "cover_draft_expired");
    expect((await upload(id, operationId)).json().message).toBe("Le serveur n’a plus conservé l’image. Choisissez-la de nouveau.");

    await expireCoverDrafts(app);
    expect(drafts()).toBe(0);
    refused(await upload(id, idAt(Date.now() - 31 * DAY)), 410, "cover_draft_expired");
    refused(await photo(id, "ov1", idAt(Date.now() - 31 * DAY)), 410, "cover_draft_expired");
    expect(drafts()).toBe(0);
  });

  it("removes the record when the draft is attached, deleted or expires", async () => {
    const id = await page("Cleanup");
    const attached = timeOrderedId();
    const first = ok(await upload(id, attached));
    await setCover(id, first.cover);
    expect(value("SELECT count(*) FROM mobile_cover_drafts WHERE operation_id = ?", attached)).toBe(0);

    const deleted = timeOrderedId();
    const second = ok(await upload(id, deleted));
    app.db.$client.prepare("DELETE FROM attachments WHERE id = ?").run(second.cover.split("/").at(-1));
    expect(value("SELECT count(*) FROM mobile_cover_drafts WHERE operation_id = ?", deleted)).toBe(0);

    const expired = timeOrderedId();
    ok(await upload(id, expired));
    await expireCoverDrafts(app, Date.now() + 31 * DAY);
    expect(value("SELECT count(*) FROM mobile_cover_drafts WHERE operation_id = ?", expired)).toBe(0);
    expect(drafts()).toBe(0);
  });

  it("replays a copied library photo without asking the library again", async () => {
    const id = await page("Photo");
    const operationId = timeOrderedId();
    const first = ok(await photo(id, "ov1", operationId));
    expect(first).toMatchObject({ copied: true, credit: { source: "openverse" } });
    const calls = libs.calls.length;
    expect(ok(await photo(id, "ov1", operationId))).toEqual(first);
    expect(libs.calls.length).toBe(calls);
    expect(drafts()).toBe(1);
    refused(await photo(id, "ov3", operationId), 409, "id_reused");
    refused(await upload(id, operationId), 409, "id_reused");
  });

  it("keeps the behaviour of an older app that sends no operation ID", async () => {
    const id = await page("Older app");
    const first = ok(await upload(id));
    const second = ok(await upload(id));
    expect(second.cover).not.toBe(first.cover);
    expect(drafts()).toBe(2);
    expect(value("SELECT count(*) FROM mobile_cover_drafts WHERE operation_id IS NOT NULL")).toBe(0);
    for (let i = 2; i < MAX_COVER_DRAFTS_PER_DEVICE; i++) ok(await upload(id));
    refused(await upload(id), 429, "cover_draft_limit");
    refused(await photo(id, "ov1"), 429, "cover_draft_limit");
  });

  it("refuses an operation ID that is not a lowercase UUIDv7", async () => {
    const id = await page("Bad ID");
    refused(await upload(id, "not-an-id"), 400, "invalid_input");
    refused(await upload(id, timeOrderedId().toUpperCase()), 400, "invalid_input");
  });
});

describe("the cover upload ceiling in discovery", () => {
  async function ceiling() {
    const discovery = mobileDiscoverySchema.parse(ok(await anon.get("/api/mobile/discovery")));
    expect(discovery.operations.assets?.coverReplay).toBe(true);
    return discovery.operations.assets!.coverUploadMaxBytes!;
  }
  const padded = (size: number) => Buffer.concat([png, Buffer.alloc(size - png.length)]);

  it.each([["1"], ["2"], ["0.5"]])("announces exactly what the route takes with MAX_UPLOAD_MB=%s", async (mb) => {
    await stop();
    await start({ MAX_UPLOAD_MB: mb });
    const max = await ceiling();
    expect(max).toBe(Math.floor(Number(mb) * 1024 * 1024));
    const id = await page("Ceiling");
    ok(await upload(id, undefined, padded(max)));
    refused(await upload(id, undefined, padded(max + 1)), 413, "too_large");
  });

  it.each([["Infinity"], ["9000000000"]])("leaves the ceiling out and keeps discovery up with MAX_UPLOAD_MB=%s", async (mb) => {
    await stop();
    await start({ MAX_UPLOAD_MB: mb });
    const discovery = mobileDiscoverySchema.parse(ok(await anon.get("/api/mobile/discovery")));
    expect(discovery.operations.assets?.coverReplay).toBe(true);
    expect(discovery.operations.assets).not.toHaveProperty("coverUploadMaxBytes");
    // The route keeps taking pictures as it did before the ceiling was announced.
    ok(await upload(await page("Unlimited"), undefined, padded(1024 * 1024 + 1)));
  });
});
