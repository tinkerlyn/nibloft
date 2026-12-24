import { randomUUID } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { removeTestTempDir } from "../../../../scripts/test-temp.mjs";
import { ConnectionError } from "../../src/connection/errors";
import type { RequestOptions, RequestResult } from "../../src/connection/client";
import { FileInkSync } from "../../src/ink/sync/annotations";
import { bytesToBase64, encodeStroke, type Stroke } from "../../src/reuse/surface";
import { recoverySvg } from "../../src/teams/recovery/stroke";
import { inkAnchorSchema } from "../../src/reuse/content";
import type { Replica } from "../../src/storage";
import { purgeInk } from "../../src/ink/sync/cache";
import { holdEdit } from "../../src/policy/pending";
import { ReplicaManager } from "../../src/storage/manager";
import { actOnStroke } from "../../src/teams/recovery/actions";
import { recoveryClient } from "../../src/teams/recovery/client";
import { bindNewInk, freshStroke, listLockedInk, type InkAdmission } from "../../src/teams/recovery/journal";
import type { InkCommit } from "../../src/ink/store";
import { nodeFiles, nodeSql } from "../storage/node-driver";

vi.mock("expo-crypto", () => ({ getRandomValues: (buffer: Uint8Array<ArrayBuffer>) => globalThis.crypto.getRandomValues(buffer) }));

const issuer = "https://nibloft.example.test";
const instanceId = "a".repeat(32);
const identity = { issuer, instanceId, userId: "member" };
const session = "device-session";
const pageId = "private-pdf";
const workspaceId = "private-workspace";
const itemId = randomUUID();
const fileId = "private-attachment";
const target = { kind: "file", incarnation: "test-incarnation", fileId, sha256: "b".repeat(64) } as const;
const value = {
  color: "red",
  kind: "ink",
  anchor: {
    v: 1,
    pages: [{ page: 73 }],
    strokes: [
      {
        tool: "pen",
        color: "blue",
        width: 0.003,
        points: [
          [0.35, 0.6, 0.4],
          [0.37, 0.63, 0.6],
        ],
      },
    ],
    native: { format: "pencilkit", data: "cHJpdmF0ZQ==" },
  },
};
const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const stop of cleanup.splice(0).reverse()) await stop();
});

async function fixture(beforeLock?: (replica: Replica, proof: InkAdmission) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), "nibloft-team-ink-"));
  cleanup.push(() => removeTestTempDir(root));
  const manager = new ReplicaManager(nodeSql, nodeFiles(root));
  const open = async (accountId = identity.userId) => {
    const replica = await manager.open({ canonicalOrigin: issuer, instanceId, accountId });
    cleanup.push(() => replica.close());
    return replica;
  };
  const replica = await open();
  const scope = { instanceId, teamId: "team", workspaceId, scopeId: randomUUID() };
  const admission: InkAdmission = { scope, draftRef: randomUUID(), session, pageId, itemId, target, current: () => true };
  await replica.write(function* (tx) {
    yield* tx.run({ table: "sync_catalog" }, "INSERT INTO sync_catalog VALUES(1, ?, NULL, ?, NULL)", [
      JSON.stringify({ incarnation: target.incarnation }),
      session,
    ]);
    for (const [key, frame] of [
      ["space:" + workspaceId, { id: workspaceId, role: "editor" }],
      ["page:" + pageId, { id: pageId, workspaceId, role: "editor", kind: "page", pageType: "file" }],
    ] as const) {
      yield* tx.run({ table: "sync_frames", key }, "INSERT INTO sync_frames VALUES (?, ?)", [key, JSON.stringify(frame)]);
    }
    yield* tx.run({ table: "file_ink_reads" }, "INSERT INTO file_ink_reads VALUES (?, ?, NULL, ?, ?)", [pageId, target.incarnation, fileId, target.sha256]);
    for (const id of ["legacy", "original"]) {
      yield* tx.run(
        { table: "file_ink_commands" },
        "INSERT INTO file_ink_commands(id,page_id,annotation_id,type,value,created_at) VALUES (?,?,?,'create',?,1)",
        [id, pageId, id === "original" ? itemId : randomUUID(), JSON.stringify(value)],
      );
      if (id === "original") yield* bindNewInk(tx, replica, admission, id);
    }
  });
  const list = (db = replica) => db.readSnapshot((tx) => listLockedInk(tx, db, instanceId));
  expect(await list()).toEqual([]);
  await beforeLock?.(replica, admission);
  await replica.write(function* (tx) {
    yield* holdEdit(tx, "ink", pageId);
    yield* purgeInk(tx, pageId);
    yield* tx.run({ table: "sync_frames", key: "page:" + pageId }, "DELETE FROM sync_frames WHERE key = ?", ["page:" + pageId]);
  });
  const [draft] = await list();
  expect(draft?.binding).toEqual({ ...scope, draftRef: admission.draftRef });
  return { replica, open, draft: draft!, list };
}

function sessionAPI(check: () => Promise<unknown>, registration = session, user = identity.userId) {
  const controller = new AbortController();
  const requests: { path: string; body: unknown }[] = [];
  const request = async <T>(path: string, options?: RequestOptions): Promise<RequestResult<T>> => {
    requests.push({ path, body: options?.body });
    const data = path.endsWith("/sessions/current")
      ? { user: { id: user, role: "member" }, session: { id: registration } }
      : path.endsWith("/request")
        ? { requestId: randomUUID() }
        : await check();
    return { status: 200, notModified: false, data: data as T };
  };
  const current = () => {
    if (controller.signal.aborted) throw new ConnectionError("cancelled");
  };
  const api = recoveryClient(request, identity, controller.signal, current);
  return { api, controller, requests, current };
}

const checkApproved = async () => ({ state: "approved" });
const stage = () => ({ release: vi.fn(async () => true), remove: vi.fn(async () => undefined) });

it("binds only the newly journaled stroke and resumes an approved request on the same registration after restart", async () => {
  const { replica, open, draft, list } = await fixture();
  await replica.close();
  const restarted = await open();
  const copied = await open("different-member");
  expect(await list(copied)).toEqual([]);
  expect(await list(restarted)).toEqual([draft]);
  const { api, current, requests } = sessionAPI(checkApproved);
  const local = stage();
  const prepare = vi.fn(async (svg: string) => {
    expect(svg).toMatch(/^<svg .* viewBox="0 0 .*"><path fill="#60a5fa"/);
    expect(svg).not.toContain(fileId);
    expect(svg).not.toContain(itemId);
    expect(svg).not.toContain(value.anchor.native.data);
    return local;
  });
  expect(await actOnStroke(restarted, api, draft, "request", current, prepare)).toBe("requested");
  expect(prepare).not.toHaveBeenCalled();
  expect(await actOnStroke(restarted, api, draft, "save", current, prepare)).toBe("saved");
  expect(local.release).toHaveBeenCalledOnce();
  expect(local.remove).toHaveBeenCalledOnce();
  expect(requests.filter(({ path }) => path.endsWith("/check"))).toHaveLength(2);
  for (const { body } of requests.filter(({ path }) => path.includes("draft-recovery"))) expect(body).toEqual(draft.binding);
  expect(await restarted.read("SELECT id, value FROM file_ink_commands ORDER BY sequence")).toEqual(
    ["legacy", "original"].map((id) => ({ id, value: JSON.stringify(value) })),
  );
});

it.each(["pending", "denied", "unsupported", "offline"])("releases no ink when a live decision is %s", async (state) => {
  const { replica, draft } = await fixture();
  const { api, current } = sessionAPI(async () => {
    if (state === "unsupported" || state === "offline") throw new ConnectionError(state === "offline" ? "offline" : "forbidden");
    return { state };
  });
  const prepare = vi.fn(async () => stage());
  const attempt = actOnStroke(replica, api, draft, "save", current, prepare);
  if (state === "pending" || state === "denied") expect(await attempt).toBe(state);
  else await expect(attempt).rejects.toBeInstanceOf(ConnectionError);
  expect(prepare).not.toHaveBeenCalled();
});

it.each(["disconnect", "edit", "decision"])("fences an in-flight save after a %s change", async (change) => {
  const { replica, draft, list } = await fixture();
  const local = stage();
  let checks = 0;
  const { api, controller, current } = sessionAPI(async () => {
    if (++checks === 2) {
      if (change === "disconnect") controller.abort();
      if (change === "edit")
        await replica.write(function* (tx) {
          yield* tx.run({ table: "file_ink_commands", key: "original" }, "UPDATE file_ink_commands SET value = value || ' ' WHERE id = 'original'");
        });
      if (change === "decision") return { state: "denied" };
    }
    return { state: "approved" };
  });
  const result = actOnStroke(replica, api, draft, "save", current, async () => local);
  if (change === "decision") expect(await result).toBe("denied");
  else await expect(result).rejects.toBeInstanceOf(ConnectionError);
  expect(local.release).not.toHaveBeenCalled();
  expect(local.remove).toHaveBeenCalledOnce();
  expect(await list()).toEqual(change === "edit" ? [] : [draft]);
});

it("rejects a different account and a replacement device session before checking a draft", async () => {
  const { replica, draft } = await fixture();
  for (const [registration, user] of [
    [session, "different-member"],
    ["replacement-registration", identity.userId],
  ] as const) {
    const { api, current, requests } = sessionAPI(checkApproved, registration, user);
    await expect(actOnStroke(replica, api, draft, "check", current, async () => stage())).rejects.toBeInstanceOf(ConnectionError);
    expect(requests).toHaveLength(1);
  }
});

it("does not retrofit old, interrupted, grouped, scripted or replacement gestures", () => {
  const item = { id: itemId, payload: { data: "unused" } };
  const stroke: InkCommit = { id: "gesture", kind: "stroke", scripted: false, recoveryBeganAtMs: 21, endedAtMs: 99, edits: [{ items: [item] }] };
  expect(freshStroke(stroke, 20)).toEqual(item);
  for (const commit of [
    { ...stroke, recoveryBeganAtMs: undefined },
    { ...stroke, recoveryBeganAtMs: 19 },
    { ...stroke, scripted: true },
    { ...stroke, edits: [{ items: [item, item] }] },
    { ...stroke, edits: [{ replace: "old", items: [item] }] },
    { ...stroke, edits: [{ restore: "old", items: [item] }] },
    { ...stroke, kind: "undo" as const },
  ])
    expect(freshStroke(commit, 20)).toBeUndefined();
});

it("retires the reference after observing a different attachment, even if the old attachment comes back", async () => {
  const { replica, list } = await fixture();
  for (const id of ["changed-attachment", fileId]) {
    await replica.write(function* (tx) {
      yield* tx.run({ table: "file_ink_reads", key: pageId }, "INSERT OR REPLACE INTO file_ink_reads VALUES (?, ?, NULL, ?, ?)", [
        pageId,
        target.incarnation,
        id,
        target.sha256,
      ]);
    });
  }
  expect(await list()).toEqual([]);
  expect(await replica.read("SELECT id FROM file_ink_commands ORDER BY sequence")).toEqual([{ id: "legacy" }, { id: "original" }]);
});

it("takes the local recovery action away when a separate edit grant is restored", async () => {
  const { replica, draft, list } = await fixture();
  await replica.write(function* (tx) {
    yield* tx.run({ table: "sync_frames", key: "page:" + pageId }, "INSERT INTO sync_frames VALUES (?, ?)", [
      "page:" + pageId,
      JSON.stringify({ id: pageId, workspaceId, role: "editor", kind: "page", pageType: "file" }),
    ]);
    yield* holdEdit(tx, "ink", pageId, false);
  });
  expect(await list()).toEqual([]);
  const { api, current, requests } = sessionAPI(checkApproved);
  await expect(actOnStroke(replica, api, draft, "save", current, async () => stage())).rejects.toBeInstanceOf(ConnectionError);
  expect(requests.map(({ path }) => path)).toEqual(["/api/mobile/v1/sessions/current"]);
});

it("journals a new PDF stroke and binds only the command admitted by its native commit", async () => {
  const authorItemId = randomUUID();
  const draftRef = randomUUID();
  const read = vi.fn(async () => {
    throw new Error("No replay during journaling or recovery.");
  });
  const { replica, list } = await fixture(async (db, proof) => {
    const engine = new FileInkSync(db, pageId, { incarnation: async () => target.incarnation, read, write: read });
    const ink = { color: "red" as const, anchor: inkAnchorSchema.parse(value.anchor) };
    await engine.commit([{ items: [{ id: authorItemId, ...ink }] }], { ...proof, itemId: authorItemId, draftRef });
    await engine.commit([{ items: [{ id: randomUUID(), ...ink }] }]);
  });
  const drafts = await list();
  expect(drafts).toHaveLength(2);
  const stroke = drafts.find(({ binding }) => binding.draftRef === draftRef)!;
  const { api, current } = sessionAPI(checkApproved);
  expect(await actOnStroke(replica, api, stroke, "save", current, async () => stage())).toBe("saved");
  expect(await replica.read("SELECT id FROM file_ink_commands")).toHaveLength(4);
  expect(read).not.toHaveBeenCalled();
});

it("renders an isolated surface stroke without its destination, and rejects grouped and mixed operations", () => {
  const shape: Stroke = {
    ink: "pen",
    color: "red",
    width: 3,
    blend: "normal",
    t0: 0,
    points: [
      { x: 200, y: 300, dt: 0, w: 3 },
      { x: 210, y: 310, dt: 1, w: 3 },
    ],
  };
  const scope = "confidential-sheet";
  const mutation = (stroke: Stroke) => ({
    op: "create",
    item: { type: "stroke", id: itemId, scopeId: scope, payload: { data: bytesToBase64(encodeStroke(stroke)) } },
  });
  const svg = recoverySvg("surface", JSON.stringify([mutation(shape)]), itemId, scope);
  expect(svg).toContain('viewBox="0 0 13 13"');
  expect(svg).not.toContain(scope);
  expect(svg).not.toContain(itemId);
  expect(() => recoverySvg("surface", JSON.stringify([mutation({ ...shape, group: 2 })]), itemId, scope)).toThrow();
  expect(() => recoverySvg("surface", JSON.stringify([mutation(shape), { op: "delete", id: "another" }]), itemId, scope)).toThrow();
});
