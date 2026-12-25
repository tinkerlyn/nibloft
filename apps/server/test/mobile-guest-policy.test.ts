import { randomUUID } from "node:crypto";
import type { ServerResponse } from "node:http";
import type { FastifyInstance } from "fastify";
import { mobileCatalogChangesSchema, mobileCatalogSnapshotSchema, mobileLibraryLinksPageSchema } from "@nibloft/shared";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { pages, reminders, teams, workspaceOwnership } from "../src/db/schema.js";
import { installGuestPolicyJournal } from "../src/guest-policy-sql.js";
import { libraryLinkIndexer } from "../src/mobile/library/link-index.js";
import { patchPolicy, readPolicy, workspaceScope } from "../src/policy.js";
import { catalogGuest, catalogMember, catalogSpace, ok } from "./fixtures/mobile-catalog.js";
import { advanceCatalogDigestWindow, applyChanges, baselineOf, changesPath, ordered, snapshotPath, type Replica } from "./fixtures/mobile-changes.js";
import { Client, makeApp, setupAdmin } from "./helpers.js";
import { bearer, signInDevice } from "./mobile-session-helpers.js";

let app: FastifyInstance;
let admin: Client;
let anon: Client;

beforeEach(async () => {
  app = await makeApp();
  admin = await setupAdmin(app);
  anon = new Client(app);
});

afterEach(async () => {
  vi.restoreAllMocks();
  await app.close();
  app.db.$client.close();
});

const signIn = async (browser: Client) => bearer((await signInDevice(anon, browser)).access_token);
const share = async (id: string, browser: Client) => ok(await admin.put(`/api/pages/${id}/shares`, { userId: await browser.id(), role: "editor" }));
const projection = { sidebarVersion: 2, libraryMetadata: 1, extendedRevisions: true } as const;
const query = "sidebarVersion=2&libraryMetadata=1&extendedRevisions=1";
const getSnapshot = (auth: Record<string, string>, suffix = "") => anon.request("GET", `${snapshotPath}?${query}${suffix}`, undefined, auth);
const snapshot = async (auth: Record<string, string>) => mobileCatalogSnapshotSchema.parse(ok(await getSnapshot(auth)));

it("reconciles an offline guest through owner and instance policy changes without exposing frozen frames", async () => {
  const restricted = await catalogSpace(admin, "Scoped space");
  const other = await catalogSpace(admin, "Unrelated space");
  const teamId = randomUUID();
  app.db.insert(teams).values({ id: teamId, name: "Team owner" }).run();
  app.db.insert(workspaceOwnership).values({ workspaceId: restricted, teamId }).run();
  const privateRoot = await admin.createPage(restricted, "Restricted root");
  const outsideRoot = await admin.createPage(other, "Outside root");
  const privateChild = "restricted-inherited";
  const outsideChild = "outside-inherited";
  app.db
    .insert(pages)
    .values([
      { id: privateChild, title: "Restricted inherited title", workspaceId: restricted, parentId: outsideRoot },
      { id: outsideChild, title: "Outside inherited title", workspaceId: other, parentId: privateRoot },
    ])
    .run();
  const guest = await catalogGuest(app, admin, privateRoot);
  await share(privateRoot, guest);
  await share(outsideRoot, guest);
  ok(await guest.put(`/api/favorites/${privateRoot}`, {}));
  ok(await guest.get(`/api/pages/${privateChild}`));
  const member = await catalogMember(app, admin, "Member");
  ok(await admin.put(`/api/workspaces/${restricted}/members`, { userId: await member.id(), role: "viewer" }));
  const auth = await signIn(guest);
  const memberAuth = await signIn(member);
  const initial = await snapshot(auth);
  expect(
    initial.entries
      .filter((entry) => entry.type === "page")
      .map((entry) => entry.id)
      .sort(),
  ).toEqual([privateRoot, outsideRoot, privateChild, outsideChild].sort());
  const frozen = mobileCatalogSnapshotSchema.parse(ok(await getSnapshot(auth, "&limit=1")));
  const memberFrozen = mobileCatalogSnapshotSchema.parse(ok(await getSnapshot(memberAuth, "&limit=1")));
  expect(frozen.nextCursor).toBeTruthy();
  expect(memberFrozen.nextCursor).toBeTruthy();

  const key = ok(await admin.post("/api/admin/machine-keys", { name: "Operator", scope: { kind: "instance" }, actions: ["policy:write"] })).secret;
  const setPolicy = async (path: string, revision: number, guests: boolean | null) =>
    ok(
      await anon.request("PATCH", `/api/machine/v1/${path}/policy`, { features: { guests } }, { authorization: `Bearer ${key}`, "if-match": `"${revision}"` }),
    );
  const pull = async (base: Replica) => {
    advanceCatalogDigestWindow();
    return mobileCatalogChangesSchema.parse(
      ok(
        await anon.post(
          changesPath,
          {
            ...projection,
            watermark: base.watermark,
            baseline: baselineOf(base.entries),
            fingerprintVersion: 1,
          },
          auth,
        ),
      ),
    );
  };
  const revisions = async () =>
    ok(
      await anon.post(
        "/api/mobile/v1/catalog/revisions",
        {
          ids: [privateRoot, privateChild, outsideRoot, outsideChild],
          extendedRevisions: true,
        },
        auth,
      ),
    ).pages.map(({ id }: { id: string }) => id);
  expect(await revisions()).toEqual([privateRoot, privateChild, outsideRoot, outsideChild]);

  ok(await admin.patch(`/api/pages/${privateRoot}`, { icon: "📕" }));
  ok(await admin.patch(`/api/pages/${privateChild}`, { icon: "📗" }));
  const pending = mobileCatalogChangesSchema.parse(
    ok(
      await anon.post(
        changesPath,
        {
          ...projection,
          watermark: initial.watermark,
          baseline: baselineOf(initial.entries),
          fingerprintVersion: 1,
          limit: 1,
        },
        auth,
      ),
    ),
  );
  expect(pending.more).toBe(true);
  await setPolicy(`teams/${teamId}`, 0, false);
  const continuation = await getSnapshot(auth, `&cursor=${frozen.nextCursor}`);
  expect(continuation.statusCode).toBe(409);
  expect(continuation.json().reason).toBe("grants_changed");
  const pendingContinuation = await anon.post(changesPath, { ...projection, cursor: pending.cursor, fingerprintVersion: 1, limit: 1 }, auth);
  expect(pendingContinuation.statusCode).toBe(409);
  expect(pendingContinuation.json().reason).toBe("batch_changed");
  expect((await getSnapshot(memberAuth, `&cursor=${memberFrozen.nextCursor}`)).statusCode).toBe(200);
  const denied = await pull(initial);
  expect(denied.more).toBe(false);
  const deniedEntries = applyChanges(initial.entries, denied.changes);
  expect(deniedEntries).toContainEqual(expect.objectContaining({ type: "page", id: outsideChild, parentId: null }));
  for (const id of [privateRoot, privateChild, restricted, "Restricted root", "Restricted inherited title"]) {
    expect(JSON.stringify(deniedEntries)).not.toContain(id);
    expect(JSON.stringify(denied.changes)).not.toContain(id);
  }
  expect(await revisions()).toEqual([outsideRoot, outsideChild]);
  const fresh = await snapshot(auth);
  expect(ordered(fresh.entries)).toEqual(ordered(deniedEntries));
  expect((await guest.get(`/api/pages/${privateChild}`)).statusCode).toBe(404);
  expect((await guest.get(`/api/pages/${outsideChild}`)).statusCode).toBe(200);

  await setPolicy("instance", 0, false);
  await setPolicy(`teams/${teamId}`, 1, true);
  const deniedByInstance = await pull(fresh);
  const empty = { entries: applyChanges(fresh.entries, deniedByInstance.changes), watermark: deniedByInstance.watermark! };
  expect(empty.entries.map(({ type }) => type)).toEqual(["sidebar"]);
  expect(await revisions()).toEqual([]);
  expect((await snapshot(memberAuth)).entries).toContainEqual(expect.objectContaining({ type: "page", id: privateRoot }));

  await setPolicy("instance", 1, null);
  const restored = await pull(empty);
  expect(restored.more).toBe(false);
  const restoredEntries = applyChanges(empty.entries, restored.changes);
  expect(restoredEntries).toContainEqual(expect.objectContaining({ type: "page", id: privateRoot, icon: "📕" }));
  expect(restoredEntries).toContainEqual(expect.objectContaining({ type: "page", id: privateChild, icon: "📗" }));
  expect(ordered(restoredEntries)).toEqual(ordered((await snapshot(auth)).entries));
  expect(await revisions()).toEqual([privateRoot, privateChild, outsideRoot, outsideChild]);
});

it("invalidates guest Library links and badge counts and limits live hints to current access", async () => {
  const space = await catalogSpace(admin, "Guest shares");
  const root = await admin.createPage(space, "Shared");
  const child = await admin.createPage(space, "Child", root);
  const guest = await catalogGuest(app, admin, root);
  const guestId = await guest.id();
  const auth = await signIn(guest);
  const library = async (cursor?: unknown) => mobileLibraryLinksPageSchema.parse(ok(await anon.post("/api/mobile/v1/library/links", { cursor }, auth)));
  const badge = async () => ok(await anon.post("/api/mobile/v1/personal/snapshot", { reminderBadge: true }, auth)).reminderBadge;
  app.db
    .insert(reminders)
    .values({ id: "due", mentionId: "due", pageId: child, userId: guestId, date: "2026-01-01", remindAt: new Date(1) })
    .run();
  libraryLinkIndexer(app.db)(100_000, Infinity);
  const links = await library();
  expect(links.more).toBe(false);
  expect(links.changes).toContainEqual(expect.objectContaining({ op: "upsert", link: expect.objectContaining({ source: root, target: child }) }));
  expect(await badge()).toBe(1);
  app.liveEvents.flush();
  const hints: unknown[] = [];
  const memberHints: unknown[] = [];
  const connect = (userId: string, into: unknown[]) =>
    app.liveEvents.connect(userId, {
      write: (frame: string) => void into.push(JSON.parse(frame.slice(6))),
      end() {},
    } as unknown as ServerResponse);
  connect(guestId, hints);
  connect(await admin.id(), memberHints);
  const scope = workspaceScope(app.db, space);
  expect(scope).toEqual({ kind: "account", id: await admin.id() });
  const setGuests = (enabled: boolean | null) => patchPolicy(app.db, scope, readPolicy(app.db, scope).revision, { features: { guests: enabled } });
  setGuests(false);
  ok(await admin.patch(`/api/pages/${root}`, { title: "Changed while hidden", locked: true }));
  app.liveEvents.flush();
  expect(hints).toEqual([{ type: "access" }]);
  expect(memberHints).toContainEqual({ type: "pages", workspaceId: space });
  expect(await badge()).toBe(0);
  const gone = await library(links.cursor);
  expect(gone.revalidating).toBe(true);
  expect(gone.changes).toEqual(links.changes.map((op) => ({ op: "remove", id: op.op === "upsert" ? op.link.id : op.id })));
  expect(JSON.stringify(gone)).not.toContain(child);

  setGuests(null);
  ok(await admin.patch(`/api/pages/${child}`, { title: "Changed after restoration" }));
  app.liveEvents.flush();
  expect(hints.slice(1)).toEqual([{ type: "pages", workspaceId: space }, { type: "access" }]);
  expect(await badge()).toBe(1);
  expect((await library(gone.cursor)).changes).toEqual(links.changes);
});

it("rechecks a legacy space when the direct owner determining its policy changes", async () => {
  const space = await catalogSpace(admin, "Legacy space");
  const page = await admin.createPage(space, "Shared page");
  const successor = await catalogMember(app, admin, "Successor");
  const successorId = await successor.id();
  ok(await admin.put(`/api/workspaces/${space}/members`, { userId: successorId, role: "owner" }));
  const guest = await catalogGuest(app, admin, page);
  const auth = await signIn(guest);
  patchPolicy(app.db, { kind: "account", id: successorId }, 0, { features: { guests: false } });
  const initial = mobileCatalogSnapshotSchema.parse(ok(await getSnapshot(auth, "&limit=1")));
  expect(initial.nextCursor).toBeTruthy();

  ok(await admin.put(`/api/workspaces/${space}/members`, { userId: await admin.id(), role: "editor" }));
  const continuation = await getSnapshot(auth, `&cursor=${initial.nextCursor}`);
  expect(continuation.statusCode).toBe(409);
  expect(continuation.json().reason).toBe("grants_changed");
  expect((await snapshot(auth)).entries.map(({ type }) => type)).toEqual(["sidebar"]);
});

it("reconciles an offline reader when an existing denial predates the guest journal", async () => {
  const space = await catalogSpace(admin, "Existing policy space");
  const page = await admin.createPage(space, "Shared before the upgrade");
  const guest = await catalogGuest(app, admin, page);
  const auth = await signIn(guest);
  const initial = await snapshot(auth);
  expect(initial.entries).toContainEqual(expect.objectContaining({ type: "page", id: page }));

  app.db.$client.exec("DROP TRIGGER temp.guest_policy_journal_insert");
  patchPolicy(app.db, workspaceScope(app.db, space), 0, { features: { guests: false } });
  installGuestPolicyJournal(app.db);

  const response = await anon.post(
    changesPath,
    {
      ...projection,
      watermark: initial.watermark,
      baseline: baselineOf(initial.entries),
      fingerprintVersion: 1,
    },
    auth,
  );
  const delta = mobileCatalogChangesSchema.parse(ok(response));
  expect(applyChanges(initial.entries, delta.changes).map(({ type }) => type)).toEqual(["sidebar"]);
});
