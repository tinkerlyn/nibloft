import { randomBytes, randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { AccountRecovery, type RecoveryIntent } from "../../src/account/recovery/flow";
import type { RequestOptions, RequestResult } from "../../src/connection/client";
import { apiError, ConnectionError } from "../../src/connection/errors";
import { appendDocumentEdit, mergeUndispatched, prependDocumentEdit, renumberDocumentEdit } from "../../src/document/edit/journal";
import { releaseDocumentEdits } from "../../src/policy/document-access";
import type { Replica } from "../../src/storage";
import type { PageFrame } from "../../src/sync/types";
import { recoveryClient } from "../../src/teams/recovery/client";
import {
  actOnDocument,
  bindDocumentEdit,
  listLockedDocuments,
  mergeDocumentBindings,
  prepareDocumentRecovery,
  type Authorship,
  type EnteredSpan,
  type LockedDocument,
  type RecoveredDocument,
} from "../../src/teams/recovery/document";
import { author, cleanup, device, recheckDocumentGrant } from "../document/edit/access-fixture";
import { untold } from "../document/edit/record-fixture";
import { generation, identity as stored, page } from "../downloads/fixtures";

vi.setConfig({ testTimeout: 20_000 }); // These tests build replicas: a second or more each, and longer on a busy machine.
vi.mock("expo-crypto", () => ({ getRandomValues: (bytes: Uint8Array) => bytes.set(randomBytes(bytes.length)) }));

const { canonicalOrigin: issuer, instanceId, accountId: userId } = stored;
const identity = { issuer, instanceId, userId };
const THEIRS = "Their words";
const workspaceId = "w";
const team = (scopeId = randomUUID()) => ({ instanceId, teamId: "team", workspaceId, scopeId });

/** What `Authorship` will read from the record each edit is stored with. Here the test notes it as it makes the edit. */
const record = new Map<string, readonly EnteredSpan[]>();
const authorship: Authorship = function* () {
  yield* [];
  return record;
};
const nothing: Authorship = function* () {
  yield* [];
  return new Map();
};

async function setup() {
  const d = await device([page("p"), page("q")], { team: true });
  const scope = team();
  const admission = (pageId = "p", rest: object = {}) => ({ scope, session: d.session(), pageId, current: () => true, ...rest });
  /** One edit as the editor stores it. `own`: the stretches the person entered; `bound`: false for one of an earlier build. */
  async function edit(
    typed: string,
    { own = [{ from: 0, to: typed.length }] as EnteredSpan[] | null, bound = true, pageId = "p", bind = {}, server = false } = {},
  ) {
    const operationId = d.newId();
    if (own) record.set(operationId, own);
    await d.replica.write(function* (tx) {
      const update = author().append(typed || THEIRS);
      yield* appendDocumentEdit(tx, { pageId, session: d.session(), generation: d.generation(), update, typed, record: untold(typed), server, operationId });
      if (bound) yield* bindDocumentEdit(tx, d.replica, admission(pageId, bind), operationId);
    });
    return operationId;
  }
  /** The account is taken out of the team: the catalog lists neither page any more. */
  const remove = () => d.publish([]);
  const list = (replica: Replica = d.replica, account = identity, proof = authorship) =>
    replica.readSnapshot((tx) => listLockedDocuments(tx, replica, account, proof));
  const only = async (replica?: Replica) => {
    const drafts = await list(replica);
    expect(drafts).toHaveLength(1);
    return drafts[0]!;
  };
  const bindings = () =>
    d.replica.read<{ operation_id: string; draft_ref: string | null }>("SELECT operation_id, draft_ref FROM team_document_edits ORDER BY rowid");
  /** Everything the page's lock and unsent work consist of. */
  const kept = async (replica: Replica = d.replica) => [
    await replica.read("SELECT * FROM document_edit_holds ORDER BY page_id"),
    await replica.read("SELECT * FROM document_updates ORDER BY sequence"),
    await replica.read("SELECT * FROM document_edits ORDER BY operation_id"),
  ];
  return { d, scope, admission, edit, remove, list, only, bindings, kept };
}
type Setup = Awaited<ReturnType<typeof setup>>;

/** The server's recovery routes: one decision for each batch it was asked about. */
function server(d: Setup["d"], options: { user?: string; session?: string } = {}) {
  const state = { decision: "approved", failure: undefined as Error | undefined, online: true, clock: 0, during: async (_path: string) => {} };
  const requests: { path: string; body: Record<string, unknown> }[] = [];
  const asked = new Map<string, string>();
  const controller = new AbortController();
  const assertOnline = () => {
    if (!state.online) throw new ConnectionError("cancelled");
  };
  const request = async <T>(path: string, init?: RequestOptions): Promise<RequestResult<T>> => {
    const body = (init?.body ?? {}) as Record<string, unknown>;
    const name = path.split("/").at(-1)!;
    requests.push({ path: name, body });
    await state.during(name);
    if (name === "current")
      return {
        status: 200,
        notModified: false,
        data: { user: { id: options.user ?? userId, role: "member" }, session: { id: options.session ?? d.session() } } as T,
      };
    if (state.failure) throw state.failure;
    const key = JSON.stringify(body);
    if (name === "request") {
      if (!asked.has(key)) asked.set(key, randomUUID());
      return { status: 200, notModified: false, data: { requestId: asked.get(key) } as T };
    }
    if (!asked.has(key)) throw apiError(404, { error: "not_found" });
    return { status: 200, notModified: false, data: { state: state.decision } as T };
  };
  const api = recoveryClient(request, identity, controller.signal, assertOnline);
  const released: RecoveredDocument[] = [];
  const act = (
    draft: LockedDocument,
    action: "request" | "check" | "release",
    over: { replica?: Replica; account?: typeof identity; proof?: Authorship; release?: () => Promise<void> } = {},
  ) =>
    actOnDocument(over.replica ?? d.replica, api, over.account ?? identity, over.proof ?? authorship, draft, action, {
      assertOnline,
      newRef: randomUUID,
      now: () => state.clock,
      release: over.release ?? (async (recovered) => void released.push(recovered)),
    });
  return { state, requests, released, act };
}
const unavailable = { code: "cancelled" };

/** An edit typed, the account removed, and the batch asked about. */
async function requested() {
  const s = await setup();
  const operationId = await s.edit("My words");
  await s.remove();
  const cloud = server(s.d);
  expect(await cloud.act(await s.only(), "request")).toBe("requested");
  return { ...s, operationId, cloud, draft: await s.only() };
}

it("releases the person's own text of the approved batch once, sends nothing and leaves the page locked as it was", async () => {
  const s = await setup();
  const { d, edit } = s;
  await edit("Older words", { bound: false });
  await edit("Hello");
  await edit(` ${THEIRS} world`, { own: [{ from: THEIRS.length + 1, to: THEIRS.length + 7 }] });
  await edit(THEIRS, { own: null });
  await edit("", { own: null });
  await edit("Bye", {});
  await s.remove();
  const before = await s.kept();
  const cloud = server(d);
  expect(await s.only()).toEqual({ pageId: "p", scopeId: s.scope.scopeId });
  expect(await cloud.act(await s.only(), "request")).toBe("requested");
  const draft = await s.only();
  expect(await cloud.act(draft, "check")).toBe("approved");
  expect(cloud.released).toEqual([]);
  expect(await cloud.act(draft, "release")).toBe("released");
  expect(cloud.released).toEqual([{ text: "Hello\n world\nBye", partial: true }]);
  // The server is told the batch's own reference and the scope, and nothing of the page or its text.
  const binding = { ...s.scope, draftRef: draft.ref };
  expect(cloud.requests.filter(({ path }) => path !== "current")).toEqual([
    { path: "request", body: binding },
    { path: "check", body: binding },
    { path: "check", body: binding },
  ]);
  expect(await s.kept()).toEqual(before);
  await d.flush();
  expect(d.requests).toEqual([]);
  expect(await d.drafts.read("p")).toBeUndefined();
  await expect(d.drafts.discard("p")).rejects.toMatchObject({ code: "forbidden" });
  await expect(cloud.act(draft, "release")).rejects.toMatchObject(unavailable);
  expect(cloud.released).toHaveLength(1);
});

it("joins edits typed one after another, and says nothing is left out when nothing is", async () => {
  const s = await setup();
  for (const text of ["Call", " Anna", "\n", "at 5"]) await s.edit(text);
  await s.edit("", { own: null });
  await s.remove();
  const cloud = server(s.d);
  await cloud.act(await s.only(), "request");
  await cloud.act(await s.only(), "release");
  expect(cloud.released).toEqual([{ text: "Call Anna\nat 5", partial: false }]);
});

describe("text whose origin is not proven stays locked", () => {
  it.each<[string, { own?: EnteredSpan[] | null; bound?: boolean }]>([
    ["pasted, moved or brought back: the record names no entered text", { own: [] }],
    ["an edit without a record", { own: null }],
    ["an edit of an earlier build, never bound to a scope", { bound: false }],
    ["a record that reaches past the text", { own: [{ from: 0, to: 99 }] }],
    [
      "a record whose stretches overlap",
      {
        own: [
          { from: 0, to: 3 },
          { from: 2, to: 5 },
        ],
      },
    ],
    [
      "a record out of order",
      {
        own: [
          { from: 3, to: 5 },
          { from: 0, to: 2 },
        ],
      },
    ],
    ["an empty stretch", { own: [{ from: 1, to: 1 }] }],
    ["a position that is no whole number", { own: [{ from: 0.5, to: 2 }] }],
  ])("%s", async (_name, options) => {
    const s = await setup();
    await s.edit(THEIRS, options);
    await s.remove();
    expect(await s.list()).toEqual([]);
    const cloud = server(s.d);
    await expect(cloud.act({ pageId: "p", scopeId: s.scope.scopeId }, "request")).rejects.toMatchObject(unavailable);
    expect(cloud.requests.map(({ path }) => path)).toEqual(["current"]);
  });

  it("half of a character, and spaces alone", async () => {
    const s = await setup();
    await s.edit("a😀b", { own: [{ from: 0, to: 2 }] });
    await s.edit("  \n");
    await s.remove();
    expect(await s.list()).toEqual([]);
  });

  it("everything, while nothing records who entered text", async () => {
    const s = await requested();
    expect(await s.list(undefined, undefined, nothing)).toEqual([]);
    await expect(s.cloud.act(s.draft, "release", { proof: nothing })).rejects.toMatchObject(unavailable);
    expect(s.cloud.released).toEqual([]);
  });

  it("a draft's text beside it, which the release says", async () => {
    const s = await setup();
    await s.edit("Mine");
    await s.d.replica.write((tx) =>
      tx.run(
        { table: "sync_detached_updates", key: "p" },
        "INSERT INTO sync_detached_updates(page_id, operation_id, bytes) VALUES ('p', 'recovered-text', x'00')",
      ),
    );
    await s.remove();
    const cloud = server(s.d);
    await cloud.act(await s.only(), "request");
    await cloud.act(await s.only(), "release");
    expect(cloud.released).toEqual([{ text: "Mine", partial: true }]);
  });
});

describe("an approval", () => {
  it.each(["pending", "denied"])("releases nothing while it is %s", async (decision) => {
    const { cloud, draft } = await requested();
    cloud.state.decision = decision;
    expect(await cloud.act(draft, "release")).toBe(decision);
    expect(cloud.released).toEqual([]);
  });

  it.each([
    ["the server does not know it, as after a new restore or a return to the team", apiError(404, { error: "not_found" })],
    ["the server has no such route", apiError(405, { error: "method_not_allowed" })],
    ["the server cannot be reached", new ConnectionError("offline")],
  ])("releases nothing when %s", async (_name, failure) => {
    const { cloud, draft } = await requested();
    cloud.state.failure = failure;
    await expect(cloud.act(draft, "release")).rejects.toBeInstanceOf(ConnectionError);
    expect(cloud.released).toEqual([]);
    cloud.state.failure = undefined;
    expect(await cloud.act(draft, "release")).toBe("released");
  });

  it("is of one batch: a reference the server was not asked about, or another page's, releases nothing", async () => {
    const s = await requested();
    await expect(s.cloud.act({ ...s.draft, ref: randomUUID() }, "release")).rejects.toMatchObject(unavailable);
    await expect(s.cloud.act({ ...s.draft, pageId: "q" }, "release")).rejects.toMatchObject(unavailable);
    await expect(s.cloud.act({ ...s.draft, scopeId: randomUUID() }, "release")).rejects.toMatchObject(unavailable);
    await expect(s.cloud.act({ pageId: "p", scopeId: s.draft.scopeId }, "release")).rejects.toMatchObject(unavailable);
    expect(s.cloud.requests.filter(({ path }) => path === "check")).toEqual([]);
  });

  it("is of one account, instance and device session", async () => {
    const s = await requested();
    const other = { ...identity, userId: "someone-else" };
    await expect(s.cloud.act(s.draft, "release", { account: other })).rejects.toMatchObject(unavailable);
    await expect(server(s.d, { user: other.userId }).act(s.draft, "release")).rejects.toBeInstanceOf(ConnectionError);
    await expect(server(s.d, { session: "another-session" }).act(s.draft, "release")).rejects.toMatchObject(unavailable);
    expect(await s.list(undefined, other)).toEqual([]);
    expect(await s.list(undefined, { ...identity, instanceId: "f".repeat(32) })).toEqual([]);
  });

  it("is used once, also by two taps at once, and another use takes a new decision", async () => {
    const { cloud, draft, only } = await requested();
    const results = await Promise.allSettled([cloud.act(draft, "release"), cloud.act(draft, "release")]);
    expect(results.filter(({ status }) => status === "fulfilled")).toHaveLength(1);
    expect(cloud.released).toHaveLength(1);
    const again = await only();
    expect(again).not.toHaveProperty("ref");
    await cloud.act(again, "request");
    const next = await only();
    expect(next.ref).not.toBe(draft.ref);
    expect(await cloud.act(next, "release")).toBe("released");
  });

  it("counts as used when handing the text over fails", async () => {
    const { cloud, draft } = await requested();
    const failure = new Error("The clipboard is not available.");
    await expect(cloud.act(draft, "release", { release: async () => Promise.reject(failure) })).rejects.toBe(failure);
    await expect(cloud.act(draft, "release")).rejects.toMatchObject(unavailable);
    expect(cloud.released).toEqual([]);
  });

  it("asks the server about the same batch again after a lost reply", async () => {
    const s = await setup();
    await s.edit("Mine");
    await s.remove();
    const cloud = server(s.d);
    cloud.state.failure = new ConnectionError("timeout", { delivery: "unknown" });
    await expect(cloud.act(await s.only(), "request")).rejects.toMatchObject({ code: "timeout" });
    const { ref } = await s.only();
    expect(ref).toBeDefined();
    cloud.state.failure = undefined;
    await cloud.act(await s.only(), "request");
    expect(new Set(cloud.requests.filter(({ path }) => path === "request").map(({ body }) => body.draftRef))).toEqual(new Set([ref]));
  });

  it.each<[string, (s: Awaited<ReturnType<typeof requested>>) => unknown]>([
    ["the app goes offline or to the background", ({ cloud }) => (cloud.state.online = false)],
    ["the reply takes too long to be used", ({ cloud }) => (cloud.state.clock += 10_001)],
    ["the catalog changes", ({ d }) => d.publish([page("q")])],
    ["the lock ends", ({ d }) => d.replica.write((tx) => releaseDocumentEdits(tx, "p"))],
    [
      "the account's recovery begins",
      ({ d }) => d.replica.write((tx) => tx.run({ table: "sync_recovery" }, "INSERT INTO sync_recovery VALUES (1, 'sign_out', 'purge')")),
    ],
    ["an edit changes", ({ d }) => d.replica.write((tx) => tx.run({ table: "document_edits", key: "p" }, "UPDATE document_edits SET typed = typed || '!'"))],
  ])("releases nothing when, as the server answers, %s", async (_name, change) => {
    const s = await requested();
    s.cloud.state.during = async (path) => {
      if (path === "check") await change(s);
    };
    await expect(s.cloud.act(s.draft, "release")).rejects.toMatchObject(unavailable);
    expect(s.cloud.released).toEqual([]);
  });
});

describe("a batch, once asked about,", () => {
  it.each<[string, (s: Awaited<ReturnType<typeof requested>>) => string, unknown[]]>([
    ["typed text", () => "UPDATE document_edits SET typed = 'Changed'", []],
    ["generation", () => "UPDATE document_edits SET generation = 'other'", []],
    ["ID", () => "UPDATE document_edits SET operation_id = 'renamed'", []],
    ["place in the journal", () => "DELETE FROM document_edits", []],
  ])("ends when an edit in it changes its %s", async (_name, sql) => {
    const s = await requested();
    await s.d.replica.write((tx) => tx.run({ table: "document_edits", key: "p" }, sql(s)));
    expect(await s.bindings()).toEqual([]);
    expect(await s.list()).toEqual([]);
    await expect(s.cloud.act(s.draft, "release")).rejects.toMatchObject(unavailable);
  });

  it("ends when one of its edits goes: what is left needs its own decision", async () => {
    const s = await setup();
    const first = await s.edit("One");
    await s.edit("Two");
    await s.remove();
    const cloud = server(s.d);
    await cloud.act(await s.only(), "request");
    const draft = await s.only();
    await s.d.replica.write((tx) => tx.run({ table: "document_edits", key: "p" }, "DELETE FROM document_edits WHERE operation_id = ?", [first]));
    await expect(cloud.act(draft, "release")).rejects.toMatchObject(unavailable);
    const left = await s.only();
    expect(left).not.toHaveProperty("ref");
    await cloud.act(left, "request");
    const next = await s.only();
    expect(next.ref).not.toBe(draft.ref);
    expect(await cloud.act(next, "release")).toBe("released");
    expect(cloud.released.map(({ text }) => text)).toEqual(["Two"]);
  });

  it.each(["generation", "workspace_id"])("is not offered under a lock of another %s", async (column) => {
    const s = await requested();
    await s.d.replica.write((tx) => tx.run({ table: "document_edit_holds", key: "p" }, `UPDATE document_edit_holds SET ${column} = 'other'`));
    expect(await s.list()).toEqual([]);
    await expect(s.cloud.act(s.draft, "release")).rejects.toMatchObject(unavailable);
  });

  it("takes in no edit bound to the same scope later", async () => {
    const s = await requested();
    // No code writes an edit under a lock. Were one there, the batch the owner approved would still be the old one.
    await s.d.replica.write(function* (tx) {
      yield* tx.run(
        { table: "document_edits", key: "p" },
        "INSERT INTO document_edits(operation_id, page_id, session, generation, typed) SELECT 'late', page_id, session, generation, 'Late' FROM document_edits",
      );
      yield* tx.run(
        { table: "team_document_edits", key: "p" },
        `INSERT INTO team_document_edits SELECT 'late', page_id, account_id, instance_id, team_id, workspace_id, scope_id, generation, NULL FROM team_document_edits`,
      );
    });
    expect(await s.cloud.act(s.draft, "release")).toBe("released");
    expect(s.cloud.released.map(({ text }) => text)).toEqual(["My words"]);
  });
});

describe("when access returns", () => {
  it("the edits are sent as ever, and a decision made before counts for nothing", async () => {
    const s = await requested();
    await s.d.publish([page("p")]);
    await recheckDocumentGrant(s.d.replica, page("p"));
    expect(await s.list()).toEqual([]);
    expect(await s.d.replica.read("SELECT * FROM team_document_batches")).toEqual([]);
    await expect(s.cloud.act(s.draft, "release")).rejects.toMatchObject(unavailable);
    // Taken away again before the edit was sent: the old reference is gone, and the batch needs its own decision.
    await s.remove();
    expect(await s.only()).not.toHaveProperty("ref");
    await expect(s.cloud.act(s.draft, "release")).rejects.toMatchObject(unavailable);
    expect(s.cloud.released).toEqual([]);
  });

  it("an edit that was sent leaves no binding", async () => {
    const s = await setup();
    await s.edit("Mine");
    expect(await s.bindings()).toHaveLength(1);
    await s.d.flush();
    expect(s.d.requests).toHaveLength(1);
    expect(await s.bindings()).toEqual([]);
  });
});

describe("the text survives, for its own account only,", () => {
  it("a kill before and after the request, and the use of the approval", async () => {
    const s = await requested();
    const before = await s.kept();
    const relaunch = async (replica: Replica) => {
      await replica.close();
      const next = await s.d.manager.open(stored);
      cleanup.push(() => next.close().catch(() => undefined));
      return next;
    };
    let replica = await relaunch(s.d.replica);
    expect(await s.only(replica)).toEqual(s.draft);
    expect(await s.cloud.act(s.draft, "release", { replica })).toBe("released");
    replica = await relaunch(replica);
    await expect(s.cloud.act(s.draft, "release", { replica })).rejects.toMatchObject(unavailable);
    expect(await s.kept(replica)).toEqual(before);
    expect(s.cloud.released).toHaveLength(1);
  });

  it("signing out, another account on the same iPad, and signing in again", async () => {
    const s = await requested();
    const before = await s.kept();
    let saved: RecoveryIntent | null = null;
    const recovery = new AccountRecovery(s.d.manager, stored, {
      load: async () => saved,
      save: async (intent) => void (saved = intent),
      remove: async () => void (saved = null),
    });
    await recovery.begin("sign_out", s.d.replica);
    expect(await recovery.finish()).toBe(false);
    expect(await s.list()).toEqual([]);
    await expect(s.cloud.act(s.draft, "release")).rejects.toMatchObject(unavailable);

    const account = { ...stored, accountId: "someone-else" };
    const other = await s.d.manager.open(account);
    cleanup.push(() => other.close());
    expect(await s.list(other, { ...identity, userId: account.accountId })).toEqual([]);
    expect(await other.read("SELECT * FROM team_document_edits")).toEqual([]);
    expect(await other.read("SELECT * FROM document_updates")).toEqual([]);

    // The same account in a new device session, still outside the team.
    await s.d.replica.write((tx) => tx.run({ table: "sync_recovery" }, "DELETE FROM sync_recovery"));
    await s.d.publish([], { session: "next-session" });
    expect(await s.kept()).toEqual(before);
    expect(await s.only()).toEqual(s.draft);
    expect(await s.cloud.act(s.draft, "release")).toBe("released");
    expect(s.cloud.released).toEqual([{ text: "My words", partial: false }]);
  });

  it("a restore of the server to another generation, where the batch stays locked", async () => {
    const s = await requested();
    await s.d.publish([], { generation: "c".repeat(32) });
    expect(await s.list()).toEqual([]);
    await expect(s.cloud.act(s.draft, "release")).rejects.toMatchObject(unavailable);
    expect((await s.kept())[1]).toHaveLength(1);
  });
});

describe("an edit is bound", () => {
  const cases: [string, Partial<PageFrame> | undefined, object][] = [
    ["the page is locked", { locked: true } as Partial<PageFrame>, {}],
    ["the account may only read it", { role: "viewer" }, {}],
    ["the scope is of another space", undefined, { scope: { ...team(), workspaceId: "other" } }],
    ["the scope is of another instance", undefined, { scope: { ...team(), instanceId: "f".repeat(32) } }],
    ["the session changed", undefined, { session: "another-session" }],
    ["the scope was not confirmed recently", undefined, { current: () => false }],
  ];
  it.each(cases)("not when %s; it is stored all the same", async (_name, frame, bind) => {
    const s = await setup();
    if (frame) await s.d.publish([{ ...page("p"), ...frame }]);
    await s.edit("Mine", { bind });
    expect(await s.bindings()).toEqual([]);
    expect(await s.d.replica.read("SELECT typed FROM document_edits")).toEqual([{ typed: "Mine" }]);
  });

  it("not when it carries what the server lost, when it was sent before, or while its page is locked", async () => {
    const s = await setup();
    await s.edit("", { server: true });
    const sent = await s.edit("Sent", { bound: false });
    await s.d.replica.write((tx) => tx.run({ table: "document_edits", key: "p" }, "UPDATE document_edits SET dispatched = 1 WHERE operation_id = ?", [sent]));
    const waiting = await s.edit("Waiting", { bound: false });
    await s.d.replica.write((tx) => bindDocumentEdit(tx, s.d.replica, s.admission(), sent));
    await s.remove();
    await s.d.replica.write((tx) => bindDocumentEdit(tx, s.d.replica, s.admission(), waiting));
    expect(await s.bindings()).toEqual([]);
  });

  it("through a new ID, a new order and a merge, but not a merge with one that is not bound", async () => {
    const s = await setup();
    const [first, second] = [await s.edit("One"), await s.edit(" two")];
    const renamed = s.d.newId();
    await s.d.replica.write(function* (tx) {
      yield* renumberDocumentEdit(tx, "p", first, renamed);
      const repair = { pageId: "p", session: s.d.session(), generation, update: author().append(THEIRS), typed: "", record: untold(), operationId: s.d.newId() };
      yield* prependDocumentEdit(tx, repair);
    });
    expect((await s.bindings()).map(({ operation_id }) => operation_id)).toEqual([renamed, second]);

    const merge = async (from: string[], to: string) =>
      s.d.replica.write(function* (tx) {
        yield* mergeDocumentBindings(tx, "p", from, to);
        const rows = JSON.stringify(from);
        yield* tx.run({ table: "document_edits", key: "p" }, "DELETE FROM document_edits WHERE operation_id IN (SELECT value FROM json_each(?))", [rows]);
      });
    await merge([renamed, second], "merged");
    expect((await s.bindings()).map(({ operation_id }) => operation_id)).toEqual(["merged"]);
    const unbound = await s.edit("Older", { bound: false });
    await merge(["merged", unbound], "mixed");
    // "merged" has no journal row of its own here, so it stands; the row made of both is not bound.
    expect((await s.bindings()).map(({ operation_id }) => operation_id)).toEqual(["merged"]);
  });

  it("known gap until the journal carries it over: edits the sender merges lose their binding and stay locked", async () => {
    const s = await setup();
    const writer = author();
    await s.d.replica.write(function* (tx) {
      for (const typed of ["One", "Two"]) {
        const operationId = s.d.newId();
        yield* appendDocumentEdit(tx, { pageId: "p", session: s.d.session(), generation, update: writer.append(typed), typed, record: untold(typed), operationId });
        yield* bindDocumentEdit(tx, s.d.replica, s.admission(), operationId);
      }
    });
    expect(await s.bindings()).toHaveLength(2);
    expect(await s.d.replica.write((tx) => mergeUndispatched(tx, "p", s.d.newId))).toBe(1);
    expect(await s.bindings()).toEqual([]);
  });
});

it("gets a scope only for the session the edits are typed in, and for a page of that space", async () => {
  const issued = team();
  const calls: string[] = [];
  const request = async <T>(path: string): Promise<RequestResult<T>> => {
    calls.push(path.split("/").at(-1)!);
    const data = path.endsWith("/current")
      ? { user: { id: userId, role: "member" }, session: { id: "session" } }
      : path.endsWith("/scope")
        ? issued
        : { incarnation: generation, pages: [] };
    return { status: 200, notModified: false, data: data as T };
  };
  const api = recoveryClient(request, identity, new AbortController().signal, () => {});
  await expect(prepareDocumentRecovery(api, "p", workspaceId, { session: "another", generation })).rejects.toMatchObject(unavailable);
  expect(calls).toEqual(["current"]);
  await expect(prepareDocumentRecovery(api, "p", workspaceId, { session: "session", generation })).rejects.toBeInstanceOf(Error);
  expect(calls).toEqual(["current", "current", "scope", "revisions"]);
});
