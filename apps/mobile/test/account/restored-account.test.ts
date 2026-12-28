import { createHash, randomBytes } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import type { RecoveryIntent } from "../../src/account/recovery/flow";
import { apiError } from "../../src/connection/errors";
import { accountKey, type AccountIdentity } from "../../src/connection/types";
import { DocumentDrafts } from "../../src/document/drafts";
import { readPendingRows } from "../../src/document/edit/journal";
import type { MobileCatalogEntry } from "../../src/reuse/contracts";
import type { Replica } from "../../src/storage";
import { SyncEngine, type SyncTransport } from "../../src/sync";
import { replaceCatalog } from "../../src/sync/catalog";
import type { CommandDraft } from "../../src/sync/types";
import {
  account,
  type App,
  deletedSession,
  deletedWithLockedEdit,
  disprove,
  type Ipad,
  ipad,
  lockedWork,
  neighbour,
  ownPage,
  session,
  sidebar,
  signedIn,
  signIn,
  stillLocked,
  stored,
  teamPage,
  watermark,
} from "./deleted-account-fixture";

// Longer limits: this file is known to stop at the usual ones when several test suites run on the machine at once.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

/**
 * An account deleted from this iPad that the server has again, for example after it was restored from a backup. A new
 * sign-in brings the account back. What its cleanup had to lock stays locked until the server confirms each page.
 */
const key = accountKey(account);
const generation = "a".repeat(32);
const revision = "0.0." + "a".repeat(64) + "." + "b".repeat(64);
const team = { type: "space", id: "team", name: "Team", kind: "shared", icon: null, role: "editor", order: 0 } as const;
const journal = (device: Ipad) => JSON.parse(device.journals.get(key) ?? "null") as RecoveryIntent | null;
const connected = (app: App, identity: AccountIdentity = account) =>
  app.client.getSnapshot().accounts.find((entry) => accountKey(entry.identity) === accountKey(identity));

/** The restored server as the account's sync sees it. The team's page is gone from it until `share`. */
function restoredCloud() {
  const state = { frames: [ownPage, sidebar] as MobileCatalogEntry[], seq: 10, session: "restored-session", now: 5_000 };
  const sent: { type: string; id?: string }[] = [];
  const mark = () => watermark(state.frames, String(state.seq));
  const revisions = vi.fn<SyncTransport["revisions"]>(async (id) => {
    const target = state.frames.find((entry) => entry.type === "page" && entry.id === id);
    if (target?.type !== "page") throw apiError(404, { error: "not_found" });
    const field = (value: string | null | { parentId: string | null; workspaceId: string }) => ({ revision, value });
    return {
      id,
      incarnation: generation,
      revision,
      fields: {
        title: field(target.title),
        location: field({ parentId: target.parentId, workspaceId: target.workspaceId }),
        lifecycle: field(null),
        pageType: field(target.pageType),
      },
    };
  });
  const transport: SyncTransport = {
    session: async () => state.session,
    snapshot: async () => ({ entries: state.frames, watermark: mark(), nextCursor: null }),
    changes: async (input) => {
      if (("cursor" in input ? input.cursor.position : input.watermark.seq) !== String(state.seq)) {
        throw apiError(409, { error: "catalog_changes_reset", reason: "cursor_pruned" });
      }
      return { changes: [], watermark: mark(), cursor: { stream: "catalog", generation, position: String(state.seq) }, more: false, fingerprintVersion: 1 };
    },
    revisions,
    commands: async ({ commands }) => {
      for (const { type, payload } of commands) sent.push({ type, ...("id" in payload && typeof payload.id === "string" && { id: payload.id }) });
      return { incarnation: generation, outcomes: [] };
    },
  };
  return {
    state,
    sent,
    transport,
    share() {
      Object.assign(state, { frames: [teamPage, ownPage, team, sidebar], seq: state.seq + 1 });
    },
  };
}
type Cloud = ReturnType<typeof restoredCloud>;

function openEngine(replica: Replica, transport: SyncTransport, now: () => number) {
  return SyncEngine.open(replica, { transport, randomBytes, now, digest: async (value) => createHash("sha256").update(value).digest() });
}

/** Opens the account again after its sign-in, as `updateAccount` in sync/native.ts does. */
async function reopen(app: App, cloud: Cloud) {
  expect(connected(app)).toMatchObject({ state: "online" });
  const replica = await app.open(account);
  const engine = openEngine(replica, cloud.transport, () => cloud.state.now);
  engine.freeze();
  const resumed = await app.recovery(account).resumeAfterSignIn(stored(account), engine);
  return { replica, engine, resumed };
}

const newId = () => randomBytes(16).toString("hex");
function draftsOf(replica: Replica, cloud: Cloud) {
  const sent: string[] = [];
  const drafts = new DocumentDrafts(
    replica,
    () => true,
    newId,
    () => true,
    () => cloud.state.now,
    () => cloud.state.now,
  );
  const flush = async () => {
    cloud.state.now += 61_000;
    await drafts.sender.flush({
      online: () => true,
      wire: {
        send: async (pageId, _generation, updates, beforeSend) => {
          const guard = await beforeSend();
          const send = async () => void sent.push(...updates.map(({ id }) => pageId + "/" + id));
          await (guard ? guard(send) : send());
        },
        snapshot: async () => {
          throw apiError(404, { error: "not_found" });
        },
      },
    });
  };
  return { drafts, sent, flush };
}

/** The locked typing is as it was: not shown, copied, exported, discarded or sent. */
async function expectStillHeld(app: App, replica: Replica, cloud: Cloud) {
  expect(await lockedWork(app, account)).toEqual(stillLocked);
  const { drafts, sent, flush } = draftsOf(replica, cloud);
  expect(await drafts.read(teamPage.id)).toBeUndefined();
  expect(await replica.readSnapshot((tx) => readPendingRows(tx, teamPage.id))).toEqual([]);
  await expect(drafts.discard(teamPage.id)).rejects.toMatchObject({ code: "forbidden" });
  await flush();
  expect(sent.filter((row) => row.startsWith(teamPage.id))).toEqual([]);
  const share = vi.fn(async (_content: string) => true);
  await app.recovery(account).exportBeforeDeletion(share, String);
  for (const [content] of share.mock.calls) expect(content).not.toContain(teamPage.id);
  await expect(app.manager.delete(stored(account), { discardUnsent: true })).rejects.toMatchObject({ code: "pending-work" });
  expect(await app.client.confirmsAccountDeletion(account)).toBe(false);
  expect(await app.recovery(account).reviewErase()).toBe(false);
  await expect(app.recovery(account).eraseLocked()).rejects.toThrow("Review erasing");
  expect(await lockedWork(app, account)).toEqual(stillLocked);
}

/** Nobody is signed in, nothing was removed, and the cleanup is still journaled. */
async function expectRefused(device: Ipad, app: App) {
  expect(device.entry(account)).toMatchObject({ deletionIntent: "confirmed" });
  expect(device.keychain.get(key)?.authorizationId).toBeUndefined();
  expect(connected(app)?.state).not.toBe("online");
  expect(await lockedWork(app, account)).toEqual(stillLocked);
}

describe("signing in to a restored account whose cleanup stopped at locked work", () => {
  it("brings the account back without unlocking anything, until the server confirms the page", async () => {
    const { device, app } = await deletedWithLockedEdit();
    expect(connected(app)).toMatchObject({ state: "signed_out", deletionIntent: "confirmed" });
    expect(await signIn(app)).toMatchObject({ kind: "signedIn", account });
    expect(connected(app)).toEqual({ identity: account, state: "online", displayName: "Person" });
    expect(device.entry(account)).toEqual({ identity: account, status: "active", displayName: "Person" });
    expect(device.keychain.get(key)).toMatchObject({ accessToken: "new-access" });
    await app.client.checkAccount(account);
    // The sign-in alone changes nothing about the work, also when the app stops here.
    expect(journal(device)).toMatchObject({ phase: "choice", locked: true });
    await expectStillHeld(app, await app.open(account), restoredCloud());
    await app.quit();

    const cloud = restoredCloud();
    const next = device.launch();
    await next.client.checkAccount(account);
    expect(device.entry(account)).toMatchObject({ status: "active" });
    const first = await reopen(next, cloud);
    expect(first.resumed).toBe(true);
    expect(device.journals.has(key)).toBe(false);
    expect(await first.replica.read("SELECT * FROM sync_recovery")).toEqual([]);
    expect(await first.engine.sync()).toEqual({ phase: "idle" });
    expect((await first.engine.readPageTree()).sidebar).toMatchObject({ homePageId: ownPage.id });
    await expectStillHeld(next, first.replica, cloud);
    await next.quit();

    // Without a new grant, a restart of the signed-in account changes nothing either.
    const third = device.launch();
    await third.client.initialize();
    const replica = await third.open(account);
    const engine = openEngine(replica, cloud.transport, () => cloud.state.now);
    expect(await engine.sync()).toEqual({ phase: "idle" });
    await expectStillHeld(third, replica, cloud);

    cloud.share();
    cloud.state.now += 60_000;
    expect(await engine.sync()).toEqual({ phase: "idle" });
    expect(await engine.sync()).toEqual({ phase: "idle" });
    expect(await lockedWork(third, account)).toEqual({ ...stillLocked, holds: [] });
    expect(await lockedWork(third, neighbour)).toEqual(stillLocked);
  });

  it.each([
    ["was put off", async (app: App) => void (await app.recovery(account).decideLater())],
    ["has its erase confirmation open", async (app: App) => void expect(await app.recovery(account).reviewErase()).toBe(true)],
    ["was already disproved by a sign-in that expected another account", disprove],
    ["ran its cleanup again", async (app: App) => void expect(await app.deletion.resume(account)).toBe("recovery")],
    [
      "was disproved, and then ran its cleanup again",
      async (app: App) => {
        await disprove(app);
        expect(await app.deletion.resume(account)).toBe("recovery");
      },
    ],
  ])("works when the choice %s", async (_name, prepare) => {
    const { device, app } = await deletedWithLockedEdit();
    await prepare(app);
    expect(await signIn(app)).toMatchObject({ kind: "signedIn" });
    const cloud = restoredCloud();
    const { resumed, replica } = await reopen(app, cloud);
    expect(resumed).toBe(true);
    expect(device.journals.has(key)).toBe(false);
    await expectStillHeld(app, replica, cloud);
  });

  it("stays put off when its cleanup runs again after the disproof", async () => {
    const { device, app } = await deletedWithLockedEdit();
    await app.recovery(account).decideLater();
    const before = journal(device)!;
    await disprove(app);
    expect(await app.deletion.resume(account)).toBe("recovery");
    expect(journal(device)).toEqual({ ...before, reason: "account_deleted_recovered" });
  });

  it("resumes a choice journaled before the ended session was recorded with it", async () => {
    const { device, app } = await deletedWithLockedEdit();
    const { expiredSession: _expiredSession, ...older } = journal(device)!;
    device.journals.set(key, JSON.stringify(older));
    await signIn(app);
    expect((await reopen(app, restoredCloud())).resumed).toBe(true);
  });

  it("drops the discard reviewed for the deletion, which the next launch would otherwise run", async () => {
    const { device, app } = await deletedWithLockedEdit(true);
    await disprove(app);
    // An older build kept it with the disproof, and an interrupted hook left the recovery to start again.
    device.editEntry({ deletionDiscardReviewed: true, recoveryPending: "account_deleted" });
    await app.quit();
    const next = device.launch();
    expect(await next.deletion.resume(account)).toBe("recovery");
    expect(journal(device)).toMatchObject({ reason: "account_deleted_recovered", phase: "choice" });
    expect(await signIn(next)).toMatchObject({ kind: "signedIn" });
    expect(device.entry(account)).toEqual({ identity: account, status: "active", displayName: "Person" });
    expect(connected(next)?.recoveryPending).toBeUndefined();
    const { resumed, replica } = await reopen(next, restoredCloud());
    expect(resumed).toBe(true);
    const own = await replica.read<{ bytes: Uint8Array }>(
      "SELECT bytes FROM document_updates WHERE page_id = ?1 UNION SELECT bytes FROM sync_detached_updates WHERE page_id = ?1",
      [ownPage.id],
    );
    expect(own.some(({ bytes }) => Buffer.from(bytes).includes("Own typing"))).toBe(true);
    expect(await lockedWork(next, account)).toEqual(stillLocked);
  });

  it("keeps the account locked for sync while the new session's catalog can't be read, and tries again", async () => {
    const { device, app } = await deletedWithLockedEdit();
    await signIn(app);
    const cloud = restoredCloud();
    const { snapshot } = cloud.transport;
    cloud.transport.snapshot = async () => {
      throw apiError(503, { error: "unavailable" });
    };
    await expect(reopen(app, cloud)).rejects.toBeInstanceOf(Error);
    expect(journal(device)).toMatchObject({ phase: "choice", locked: true });
    expect(await (await app.open(account)).read("SELECT phase FROM sync_recovery")).toEqual([{ phase: "choice" }]);
    await expectStillHeld(app, await app.open(account), cloud);
    cloud.transport.snapshot = snapshot;
    expect((await reopen(app, cloud)).resumed).toBe(true);
    await expectStillHeld(app, await app.open(account), cloud);
  });
});

describe("other unsent work of a restored account", () => {
  const rename = (id: string, title: string): CommandDraft => ({ type: "page.rename", payload: { id, title }, base: { title: revision }, dependsOn: [] });
  const gone = { ...ownPage, id: "gone-page", title: "Not in the backup" } as const;

  /** Renames of a team page, of the person's own page and of one the restored server doesn't have, all unsent. */
  async function deletedWithRenames() {
    const device = await ipad();
    const app = device.launch();
    const replica = await app.open(account);
    const all: MobileCatalogEntry[] = [teamPage, ownPage, gone, team, sidebar];
    await replaceCatalog(replica, session, watermark(all, "1"), all, 1_000);
    const cloud = restoredCloud();
    Object.assign(cloud.state, { frames: all, session });
    const engine = openEngine(replica, cloud.transport, () => 1_000);
    for (const { id } of [teamPage, ownPage, gone]) await engine.enqueue(rename(id, "Renamed " + id), {}, await engine.revisions(id));
    engine.freeze();
    const kept: MobileCatalogEntry[] = [ownPage, gone, sidebar];
    await replaceCatalog(replica, session, watermark(kept, "2"), kept, 2_000);
    expect(await app.deleteAccount()).toBe("recovery");
    await app.quit();
    return { app: device.launch() };
  }

  it("waits for the new session's access to each page, and is not shown before that", async () => {
    const { app } = await deletedWithRenames();
    expect(await signIn(app)).toMatchObject({ kind: "signedIn" });
    const cloud = restoredCloud();
    const { resumed, engine } = await reopen(app, cloud);
    expect(resumed).toBe(true);
    await engine.sync();
    const sent = () => [...new Set(cloud.sent.map(({ id }) => id))].sort();
    const listed = async () => (await engine.readNotSent()).map(({ command }) => "id" in command.payload && command.payload.id);
    expect(sent()).toEqual([ownPage.id]);
    // Whose page this was can't be told any more, so it is locked like the team's.
    expect(await listed()).toEqual([]);
    cloud.share();
    cloud.state.frames.push(gone);
    cloud.state.now += 60_000;
    await engine.sync();
    await engine.sync();
    expect(sent()).toEqual([gone.id, ownPage.id, teamPage.id]);
  });
});

describe("a sign-in that may not go through yet", () => {
  it.each([
    ["the data was still to be removed", (intent: RecoveryIntent) => ({ ...intent, phase: "purge" as const, locked: undefined })],
    ["the reviewed discard was still to run", (intent: RecoveryIntent) => ({ ...intent, phase: "discard" as const, locked: undefined })],
    ["an erase was confirmed", (intent: RecoveryIntent) => ({ ...intent, phase: "erase" as const, eraseConsent: stored(account) })],
    ["the data was erased, and only the account was left", (intent: RecoveryIntent) => ({ ...intent, phase: "erase" as const, erased: true as const })],
    ["a consent to erase was left in the choice", (intent: RecoveryIntent) => ({ ...intent, eraseConsent: stored(account) })],
    ["the choice was not scrubbed yet", ({ documentScrubbed: _documentScrubbed, ...intent }: RecoveryIntent) => intent],
    ["the choice was not known to be locked", (intent: RecoveryIntent) => ({ ...intent, locked: undefined })],
    ["the recovery was not journaled yet", () => null],
  ])("is refused while %s", async (_name, change) => {
    const { device, app } = await deletedWithLockedEdit();
    const intent = change(journal(device)!);
    if (intent) device.journals.set(key, JSON.stringify(intent));
    else device.journals.delete(key);
    await expect(signIn(app)).rejects.toMatchObject({ code: "locked" });
    await expectRefused(device, app);
    expect(journal(device)).toEqual(intent && JSON.parse(JSON.stringify(intent)));
  });

  it("is refused while the recovery journal can't be read, and goes through after that", async () => {
    const { device, app } = await deletedWithLockedEdit();
    device.broken.journal = true;
    await expect(signIn(app)).rejects.toMatchObject({ code: "locked" });
    await expectRefused(device, app);
    device.broken.journal = false;
    expect(await signIn(app)).toMatchObject({ kind: "signedIn" });
  });

  it("is refused while the deleted account is still listed as signed in", async () => {
    const { device, app } = await deletedWithLockedEdit();
    await app.quit();
    device.editEntry({ status: "active" });
    const next = device.launch();
    await expect(signIn(next)).rejects.toMatchObject({ code: "locked" });
    await expectRefused(device, next);
    expect(await next.deletion.resume(account)).toBe("recovery");
    expect(await signIn(next)).toMatchObject({ kind: "signedIn" });
  });

  it("never signs in to another account's data", async () => {
    const { device, app } = await deletedWithLockedEdit();
    const before = device.keychain.get(accountKey(neighbour));
    await disprove(app);
    await expectRefused(device, app);
    expect(device.keychain.get(accountKey(neighbour))).toEqual(before);
    expect(device.entry(neighbour)).toEqual({ identity: neighbour, status: "active" });
    expect(await lockedWork(app, neighbour)).toEqual(stillLocked);
  });

  it.each(["catalog", "keychain"] as const)("leaves the account as it was when the %s can't be written, and goes through after that", async (part) => {
    const { device, app } = await deletedWithLockedEdit();
    device.broken[part] = true;
    await expect(signIn(app)).rejects.toThrow("Injected storage failure");
    await expectRefused(device, app);
    expect(await app.client.confirmsAccountDeletion(account)).toBe(false);
    device.broken[part] = false;
    await app.quit();
    const next = device.launch();
    expect(await signIn(next)).toMatchObject({ kind: "signedIn" });
    expect(device.entry(account)).toEqual({ identity: account, status: "active", displayName: "Person" });
    expect((await reopen(next, restoredCloud())).resumed).toBe(true);
  });
});

describe("a cleanup that meets the new sign-in", () => {
  it("does not touch the account when it was started before", async () => {
    const { device, app } = await deletedWithLockedEdit();
    const pinned = await app.client.pinAccountDeletion(account);
    expect(await pinned.intent()).toBe("confirmed");
    await signIn(app);
    const before = device.keychain.get(key);
    await expect(pinned.end("confirmed")).rejects.toMatchObject({ code: "cancelled" });
    await expect(app.deletion.resume(account)).rejects.toMatchObject({ code: "cancelled" });
    expect(await app.client.finishAccountDeletion(account)).toBe(false);
    expect(device.keychain.get(key)).toEqual(before);
    expect(device.entry(account)).toMatchObject({ status: "active" });
    expect(await lockedWork(app, account)).toEqual(stillLocked);
  });

  it("does not say that the account is gone when it signed in while recovery ran", async () => {
    const { app } = await deletedWithLockedEdit();
    const recovery = app.recovery(account);
    vi.spyOn(recovery, "finish").mockImplementationOnce(async () => {
      await signIn(app);
      return true;
    });
    expect(await app.deletion.resume(account)).toBe("recovery");
    expect(connected(app)).toMatchObject({ state: "online" });
  });

  it("puts back an erase that storage had not committed when the sign-in was allowed", async () => {
    const { device, app } = await deletedWithLockedEdit();
    const recovery = app.recovery(account);
    expect(await recovery.reviewErase()).toBe(true);
    const remove = app.manager.delete.bind(app.manager);
    vi.spyOn(app.manager, "delete").mockImplementationOnce(async (...args) => {
      // The person confirmed first, so the journal says so and the sign-in has to wait.
      await expect(signIn(app)).rejects.toMatchObject({ code: "locked" });
      return remove(...args);
    });
    expect(await recovery.eraseLocked()).toBe(false);
    expect(journal(device)).toMatchObject({ phase: "choice", locked: true });
    expect(journal(device)?.eraseConsent).toBeUndefined();
    expect(await lockedWork(app, account)).toEqual(stillLocked);
    expect(await signIn(app)).toMatchObject({ kind: "signedIn" });
  });
});

describe("deleting the restored account again", () => {
  it("needs its own confirmation, and then erases only when asked", async () => {
    const { device, app } = await deletedWithLockedEdit();
    expect(await app.recovery(account).reviewErase()).toBe(true);
    await signIn(app);
    const cloud = restoredCloud();
    const { replica } = await reopen(app, cloud);
    await expectStillHeld(app, replica, cloud);
    expect(await app.deleteAccount()).toBe("recovery");
    expect(device.entry(account)).toMatchObject({ status: "signed_out", deletionIntent: "confirmed" });
    expect(device.entry(account)?.deletionDisproved).toBeUndefined();
    const recovery = app.recovery(account);
    expect(await app.client.confirmsAccountDeletion(account)).toBe(true);
    // The confirmation opened for the first deletion is long gone.
    await expect(recovery.eraseLocked()).rejects.toThrow("Review erasing");
    expect(await lockedWork(app, account)).toEqual(stillLocked);
    expect(await recovery.reviewErase()).toBe(true);
    expect(await recovery.eraseLocked()).toBe(true);
    expect(device.entry(account)).toBeUndefined();
    expect(await lockedWork(app, neighbour)).toEqual(stillLocked);
  });

  it("is heard from another device too, before the account's work was opened again", async () => {
    const { device, app } = await deletedWithLockedEdit();
    await signIn(app);
    device.server.session = deletedSession;
    await expect(app.client.checkAccount(account)).rejects.toMatchObject({ code: "session_revoked" });
    expect(device.entry(account)).toMatchObject({ status: "needs_sign_in", deletedElsewhere: true });
    expect(await app.recovery(account).finish()).toBe(false);
    expect(journal(device)).toMatchObject({ phase: "choice", locked: true });
    expect(await app.recovery(account).reviewErase()).toBe(true);
    await app.recovery(account).cancelErase();
    device.server.session = signedIn;
    expect(await signIn(app)).toMatchObject({ kind: "signedIn" });
    expect((await reopen(app, restoredCloud())).resumed).toBe(true);
    expect(await lockedWork(app, account)).toEqual(stillLocked);
  });
});
