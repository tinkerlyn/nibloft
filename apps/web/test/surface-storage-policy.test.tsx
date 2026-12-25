import { t } from "@nibloft/shared";
import { bytesToBase64, encodeStroke, type SurfaceMutation, type SurfaceOperation } from "@nibloft/surface";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import { removeTestTempDir } from "../../../scripts/test-temp.mjs";
import { patchPolicy } from "../../server/src/policy";
import { inviteUser, makeApp, setupAdmin } from "../../server/test/helpers";
import { StorageLimitNotice } from "../src/surface/StorageLimitNotice";
import { uuidv7 } from "../src/surface/ids";
import { SyncedSurfaceStore } from "../src/surface/sync/engine";
import { memoryStorage } from "../src/surface/sync/storage";
import { httpSurfaceTransport } from "../src/surface/sync/transport";

type SurfaceType = "notebook" | "whiteboard";
const quotaRefusal = { outcome: "rejected", status: 413, error: "storage_limit" };
const packedStroke = bytesToBase64(
  encodeStroke({
    ink: "pen",
    width: 3,
    color: "default",
    blend: "normal",
    t0: 0,
    points: [
      { x: 2, y: 1, w: 3, dt: 0 },
      { x: 7, y: 5, w: 2, dt: 15 },
    ],
  }),
);
const expectOk = (response: { statusCode: number; body: string }) => expect(response.statusCode, response.body).toBe(200);
const cleanup: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  vi.unstubAllGlobals();
  for (const close of cleanup.splice(0).reverse()) await close();
});

async function fixture(type: SurfaceType, shared = false) {
  const app = await makeApp();
  cleanup.push(async () => {
    await app.close();
    app.db.$client.close();
    await removeTestTempDir(app.config.dataDir);
  });
  const owner = await setupAdmin(app);
  const workspaceId = await owner.personalWorkspace();
  expectOk(await owner.put("/api/admin/settings", { pageTypes: { notebook: true, whiteboard: true } }));
  const created = await owner.post("/api/pages", { workspaceId, pageType: type, title: type });
  expectOk(created);
  const pageId: string = created.json().page.id;
  const route = `/api/pages/${pageId}`;
  const browser = shared ? await inviteUser(app, owner, { name: "Editor", email: "editor@example.test", password: "editor-test-password" }) : owner;
  const accountId = await browser.id();
  const grantEdit = () => owner.put(`${route}/shares`, { userId: accountId, role: "editor" });
  const revoke = () => owner.delete(`${route}/shares/${accountId}`);
  if (shared) expectOk(await grantEdit());
  const operations: SurfaceOperation[] = [];
  const responses: unknown[] = [];
  const storage = memoryStorage();
  /** Another server's reason for its storage refusals. */
  const server: { reason?: string } = {};

  // Use the browser's real HTTP transport and the server's real routes without starting a listener.
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    if (url !== "/api/auth/me" && !url.startsWith(`${route}/surface`)) throw new Error(`Unexpected request: ${url}`);
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    const response = await browser.request(init?.method ?? "GET", url, body, Object.fromEntries(new Headers(init?.headers)));
    let text = response.body;
    if (url === `${route}/surface/ops`) {
      operations.push(...body.operations);
      expectOk(response);
      const reply = response.json();
      responses.push(...reply.results);
      if (server.reason) {
        for (const result of reply.results) if (result.error === "storage_limit") result.reason = server.reason;
        text = JSON.stringify(reply);
      }
    }
    return new Response(response.statusCode === 304 ? null : text, {
      status: response.statusCode,
      headers: typeof response.headers.etag === "string" ? { etag: response.headers.etag } : undefined,
    });
  });

  async function open() {
    const store = new SyncedSurfaceStore({ pageId, type, accountId, storage, transport: httpSurfaceTransport(pageId) });
    cleanup.push(store.stop);
    await store.start();
    return store;
  }
  const store = await open();
  const scope = store.getScopes()[0]!;
  store.loadScope(scope.id);
  await store.refresh();
  const stroke = (): Extract<SurfaceMutation, { op: "create" }> => ({
    op: "create",
    item: { id: uuidv7(), scopeId: scope.id, type: "stroke", order: "a0", payload: { data: packedStroke } },
  });
  let revision = 0;
  const setLimit = (storageBytes: number) => patchPolicy(app.db, { kind: "instance" }, revision++, { limits: { storageBytes } });
  const notice = (surface = store) => renderToStaticMarkup(<StorageLimitNotice store={surface} status={surface.getStatus()} />);
  const journal = () => storage.transact((state) => state).then((state) => state.journal);
  return { server, grantEdit, revoke, store, scope, stroke, setLimit, operations, responses, notice, journal, open };
}

it.each(["notebook", "whiteboard"] as const)("parks a real %s quota refusal and retries the same operation only on request", async (type) => {
  const { store, scope, stroke, setLimit, operations, responses, notice, open } = await fixture(type);
  setLimit(0);
  const drawing = stroke();
  expect(await store.commit([drawing])).toEqual({ outcome: "rejected", error: "storage_limit", reason: "instance_limit" });
  expect(responses).toMatchObject([quotaRefusal]);
  expect(notice()).toContain(t("policy.storage.instanceLimit"));
  expect(notice()).toContain(t("surfaceSync.retry"));
  expect(notice()).toContain(t("surfaceSync.discard"));
  expect(store.getItem(drawing.item.id)).toBeUndefined();
  const first = operations[0];

  // Independent writes keep syncing under the same cap.
  const independent: SurfaceMutation =
    type === "notebook"
      ? { op: "addScope", scope: { id: uuidv7(), kind: "sheet", order: "a1", height: 1414.2, paper: { kind: "ruled" } } }
      : {
          op: "create",
          item: { id: uuidv7(), scopeId: scope.id, order: "a1", type: "text", payload: { x: 0, y: 0, text: "Note", size: 20, color: "default" } },
        };
  expect(await store.commit([independent])).toMatchObject({ outcome: "applied" });
  expect(operations).toHaveLength(2);
  store.stop();

  const reopened = await open();
  expect(notice(reopened)).toContain(t("policy.storage.instanceLimit"));
  expect(operations).toHaveLength(2);
  await reopened.retryStorageRefusals();
  expect(operations).toHaveLength(3);
  expect(operations[2]).toEqual(first);
  expect(responses[2]).toMatchObject(quotaRefusal);
  expect(notice(reopened)).toContain(t("policy.storage.instanceLimit"));

  setLimit(4096);
  await reopened.refresh();
  expect(operations).toHaveLength(3);
  await reopened.retryStorageRefusals();
  expect(operations).toHaveLength(4);
  expect(operations[3]).toEqual(first);
  expect(reopened.getItem(drawing.item.id)).toBeDefined();
  expect(notice(reopened)).toBe("");
  expect(independent.op === "create" ? reopened.getItem(independent.item.id) : reopened.getScope(independent.scope.id)).toBeDefined();
});

it("falls back to the general message for unknown and different reasons", async () => {
  const { server, store, stroke, setLimit, notice } = await fixture("whiteboard");
  setLimit(0);
  server.reason = "future_limit";
  expect(await store.commit([stroke()])).toEqual({ outcome: "rejected", error: "storage_limit" });
  expect(notice()).toContain(t("policy.storageLimit"));
  await store.discardStorageRefusals();

  server.reason = "member_allocation";
  expect(await store.commit([stroke()])).toMatchObject({ reason: "member_allocation" });
  expect(notice()).toContain(t("policy.storage.memberAllocation"));
  server.reason = "pool_limit";
  expect(await store.commit([stroke()])).toMatchObject({ reason: "pool_limit" });
  expect(notice()).toContain(t("policy.storageLimit"));
});

it("forgets the reason, but not the drawing, when page access ends", async () => {
  const { server, grantEdit, revoke, store, stroke, setLimit, operations, notice, journal } = await fixture("whiteboard", true);
  setLimit(0);
  server.reason = "pool_limit";
  expect(await store.commit([stroke()])).toMatchObject({ error: "storage_limit", reason: "pool_limit" });
  expect(JSON.stringify(store.recoveryExport(true))).not.toContain("pool_limit");
  const refused = operations.at(-1)!.opId;
  const sent = operations.length;
  expectOk(await revoke());
  await store.retryStorageRefusals();
  expect(notice()).toBe("");
  const held = (await journal()).get(refused);
  expect(held).toMatchObject({ heldForAccess: true, failure: { error: "storage_limit" } });
  expect(JSON.stringify(held)).not.toContain("pool_limit");

  expectOk(await grantEdit());
  await store.refresh();
  expect(notice()).toContain(t("policy.storageLimit"));
  expect(operations).toHaveLength(sent);
});

it("discards only quota refusals and locks pending work when retry finds that page access ended", async () => {
  const { store, grantEdit, revoke, stroke, setLimit, operations, notice, journal } = await fixture("whiteboard", true);
  setLimit(0);
  expect(await store.commit([{ op: "delete", id: uuidv7(), baseRev: 1 }])).toMatchObject({ error: "not_found" });
  expect(await store.commit([stroke()])).toMatchObject({ error: "storage_limit" });
  const unrelated = store.getRecovery()[0]!.operation.opId;
  await store.discardStorageRefusals();
  expect([...(await journal()).keys()]).toEqual([unrelated]);
  expect(notice()).toBe("");

  expect(await store.commit([stroke()])).toMatchObject({ error: "storage_limit" });
  const refused = operations.at(-1)!.opId;
  const sent = operations.length;
  expectOk(await revoke());
  await store.retryStorageRefusals();
  expect(operations).toHaveLength(sent);
  expect(store.getStatus().error).toBe("access");
  expect((await journal()).get(refused)).toMatchObject({ heldForAccess: true, failure: { error: "storage_limit" } });
  expect(notice()).toBe("");
  expect(store.getRecovery()).toEqual([]);
  expect(store.recoveryExport(true).gestures).toEqual([]);
  await store.discardStorageRefusals();
  await store.discardRecovery();
  expect([...(await journal()).keys()]).toEqual([unrelated, refused]);

  expectOk(await grantEdit());
  await store.refresh();
  expect(operations).toHaveLength(sent);
  expect(store.getRecovery().map((entry) => entry.operation.opId)).toEqual([unrelated]);
  expect(notice()).toContain(t("policy.storageLimit"));
  setLimit(4096);
  await store.retryStorageRefusals();
  expect(operations).toHaveLength(sent + 1);
  expect(operations.at(-1)?.opId).toBe(refused);
  expect(notice()).toBe("");
});
