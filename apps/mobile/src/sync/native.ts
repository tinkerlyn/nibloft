import { DocumentDrafts } from "../document/drafts";
import { DocumentEditing } from "../document/edit/editing";
import { itemSearch } from "../document/edit/items";
import { documentRemoteWire } from "../document/edit/remote";
import { documentUpdateWire } from "../document/edit/send";
import { linkedPagesOnServer } from "../document/servedLinks";
import { personColor } from "../document/live/presence";
import { liveRoutes } from "../document/live/protocol";
import type { EditingHold } from "../downloads/queue";
import { newUuid } from "../ink/sync/uuid";
import { pendingFileInk, pendingSurfaceInk } from "../ink/sync/migration";
import { pendingFileWork } from "../file/queue";
import { uploadTransport } from "../database/files/transport";
import { pendingFileCellWork } from "../database/files/uploads";
import { pendingCaptureWork } from "../capture/queue";
import { CryptoDigestAlgorithm, digest, getRandomValues, randomUUID } from "expo-crypto";
import { AppState } from "react-native";
import { AccountRecovery, type RecoveryIntent } from "../account/recovery/flow";
import { fileJournal } from "../account/recovery/native";
import { followRemoval, type RemovalOutcome } from "../account/deletion/outcome";
import { DatabaseModel } from "../database/model";
import { databaseTransport } from "../database/model/wire";
import type { AccountRecoveryReason } from "../connection/client";
import { connection, onConnectionPathChanged, partitionId } from "../connection/runtime";
import { nativeCellDrafts } from "../database/nativeDrafts";
import { accountKey, isReauthentication, profileKey, type AccountIdentity, type ConnectionState, type DeletedAccountRecoveryReason } from "../connection/types";
import { pluginsForProfile } from "../plugins/fallback/catalog";
import { sidebarOffline } from "../sidebar/connectivity";
import { countUnfinishedImports, endImports } from "../import/native";
import { expoReplicaFiles, replicaStorage } from "../storage/expo";
import { child } from "../storage/layout";
import { retireAccountNotifications } from "../notifications/cleanup";
import { Queue } from "../storage/transaction";
import { preparing, SyncEngine } from "./engine";
import { Probe } from "./probe";
import { pendingSyncWork } from "./outbox";
import { pendingDocumentEdits } from "../document/edit/access";
import { connectionTransport } from "./wire";
import { nibloftCore } from "../../modules/nibloft-core";

replicaStorage.registerUnsentWork(pendingSyncWork);
replicaStorage.registerUnsentWork(pendingDocumentEdits);
replicaStorage.registerUnsentWork(pendingFileWork);
replicaStorage.registerUnsentWork(pendingFileCellWork);
replicaStorage.registerUnsentWork(pendingCaptureWork);
// Sign-out can resume on launch before any ink view has loaded.
replicaStorage.registerUnsentWork(pendingSurfaceInk);
replicaStorage.registerUnsentWork(pendingFileInk);

type Slot = {
  state?: ConnectionState;
  engine?: SyncEngine;
  database?: DatabaseModel;
  documents?: DocumentDrafts;
  /** The editor screen's sessions, for the engine and download queue they were opened with. */
  editing?: { engine: SyncEngine; downloads: { holdForEditing(pageId: string, hold?: EditingHold): () => void }; value: DocumentEditing };
  recovery: Promise<AccountRecovery>;
  queue: Queue;
  timer?: ReturnType<typeof setTimeout>;
  deletionTimer?: ReturnType<typeof setTimeout>;
  recoveryTimer?: ReturnType<typeof setTimeout>;
  ending: boolean;
  coverUsers: number;
  /** When the server is asked whether it is back, while the account is offline. */
  probe: Probe;
};

export type RecoveryNotice = {
  identity: AccountIdentity;
  unfinishedImports?: number;
  phase: "choice" | "confirm" | "reauth" | "deferred";
  locked?: true;
  /** All that is left is locked, so an export would have nothing in it. */
  nothingToExport?: true;
  /**
   * What is locked, or what could be exported, can't be read right now. `locked` is then only the last known answer.
   * Offer neither an export nor a discard: it is read again shortly, and after the person's next answer.
   */
  unchecked?: true;
};
const slots = new Map<string, Slot>();
const recoveryNotices = new Map<string, RecoveryNotice>();
const listeners = new Set<() => void>();
let notices: RecoveryNotice[] = [];
let foreground = AppState.currentState !== "background";
/** Not merely behind the app switcher or a system sheet, where `foreground` is false too: live rooms last until then. */
let background = !foreground;
let available = true;

function slotFor(identity: AccountIdentity): Slot {
  const key = accountKey(identity);
  let slot = slots.get(key);
  if (!slot) {
    slot = {
      recovery: partitionId(identity).then(
        (partition) =>
          new AccountRecovery(
            replicaStorage,
            replicaIdentity(identity),
            fileJournal(partition),
            () => connection.confirmsAccountDeletion(identity),
            () => connection.finishAccountDeletion(identity),
          ),
      ),
      queue: new Queue(),
      ending: false,
      coverUsers: 0,
      probe: new Probe(),
    };
    slots.set(key, slot);
  }
  return slot;
}

function replicaIdentity(identity: AccountIdentity) {
  return { canonicalOrigin: identity.issuer, instanceId: identity.instanceId, accountId: identity.userId };
}

/** Reads the account's locks again and shows what is left to decide. Runs in the account's queue. */
async function publishNotice(identity: AccountIdentity, recovery: AccountRecovery) {
  const slot = slotFor(identity);
  clearTimeout(slot.recoveryTimer);
  const previous = await recovery.getIntent();
  let intent = previous;
  let exports: Pick<RecoveryNotice, "nothingToExport" | "unchecked"> = {};
  if (previous?.phase === "choice" || previous?.phase === "confirm") {
    try {
      intent = await recovery.reconcile();
      if (intent?.locked && intent.phase === "choice" && !intent.deferred && !(await recovery.hasExportableWork())) exports = { nothingToExport: true };
    } catch {
      intent = await recovery.getIntent();
      exports = { unchecked: true };
      checkRecoveryLater(identity);
    }
    // Nothing was locked any more and nothing unsent was left, so recovery is over.
    if (!intent) endSlotRecovery(slot);
  }
  notice(identity, intent, exports);
}

function checkRecoveryLater(identity: AccountIdentity) {
  const slot = slotFor(identity);
  clearTimeout(slot.recoveryTimer);
  slot.recoveryTimer = setTimeout(() => {
    // Coming back to the app reads it again too.
    if (foreground) void recoveryAction(identity, (recovery) => recovery.finish()).catch(() => checkRecoveryLater(identity));
  }, 5_000);
}

function endSlotRecovery(slot: Slot) {
  slot.engine = undefined;
  slot.database = undefined;
  slot.ending = false;
}

function notice(identity: AccountIdentity, intent?: RecoveryIntent | null, exports: Pick<RecoveryNotice, "nothingToExport" | "unchecked"> = {}) {
  const key = accountKey(identity);
  const phase = intent?.deferred ? "deferred" : intent?.phase;
  if (phase === "choice" || phase === "confirm" || phase === "reauth" || phase === "deferred")
    recoveryNotices.set(key, {
      identity,
      phase,
      unfinishedImports: intent?.unfinishedImports,
      ...(intent?.locked && { locked: true }),
      ...exports,
    });
  else if (!recoveryNotices.delete(key)) return;

  notices = [...recoveryNotices.values()];
  for (const listener of listeners) listener();
}

export const getRecoverySnapshot = () => notices;
export function subscribeRecovery(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export const nativePageId = randomUUID;

export function retainCoverPreparation(identity: AccountIdentity) {
  const slot = slotFor(identity);
  if (++slot.coverUsers === 1 && foreground && available) updateAccount(identity, slot.state ?? "online");
  return () => {
    if (--slot.coverUsers === 0) slot.engine?.suspendCoverPreparation();
  };
}

export async function openAccountSync(identity: AccountIdentity): Promise<SyncEngine> {
  const slot = slotFor(identity);
  if (
    slot.ending ||
    connection.getSnapshot().accounts.some((entry) => accountKey(entry.identity) === accountKey(identity) && entry.recoveryPending) ||
    (await (await slot.recovery).getIntent())
  )
    throw new Error("Finish account recovery before opening sync.");
  const engine = await accountEngine(identity, slot);
  if (slot.ending) throw new Error("Finish account recovery before opening sync.");
  await engine.checkPolicyDeadlines();
  if (slot.ending) throw new Error("Finish account recovery before opening sync.");
  void engine.resumeSearch().catch(() => undefined);
  return engine;
}

async function accountEngine(identity: AccountIdentity, slot: Slot): Promise<SyncEngine> {
  if (!slot.engine) {
    const replica = await replicaStorage.open(replicaIdentity(identity));
    slot.engine = SyncEngine.open(replica, {
      transport: connectionTransport(connection, identity),
      digest: async (value) => new Uint8Array(await digest(CryptoDigestAlgorithm.SHA256, new TextEncoder().encode(value))),
      randomBytes: (length) => getRandomValues(new Uint8Array(length)),
      timerRecoveryRef: randomUUID,
      discussionNetwork: () => ({ available: foreground && available && !slot.ending && slot.state === "online" }),
      coverPreparationAllowed: () => foreground && available && !slot.ending && slot.coverUsers > 0,
      coverPreparationFinished: () => updateAccount(identity, slot.state ?? "online"),
      commentUploads: uploadTransport(connection, identity),
    });
    const engine = slot.engine;
    replica.subscribe(({ changes }) => {
      if (slot.engine === engine && changes.some(({ table }) => table === "sync_outbox")) askSooner(identity, slot);
    });
    const canRead = () => !slot.ending && slot.engine === engine;
    slot.documents = new DocumentDrafts(replica, () => canRead() && !replica.restoredFromBackup, newUuid, () =>
      connection.getSnapshot().profiles.some(({ profile }) => profileKey(profile) === profileKey(identity) &&
        profile.descriptor.operations.documents?.updates === true));
    slot.documents.sender.attach({
      wire: documentUpdateWire(connection, identity),
      online: documentsOnline(identity, slot),
      backgroundOnline: documentsOnline(identity, slot, true),
      refresh: async () => slot.engine?.syncTaskChanges(),
      strict: () => connection.getSnapshot().profiles.some(({ profile }) => profileKey(profile) === profileKey(identity) &&
        profile.descriptor.operations.documents?.strictUpdates === true),
      refreshDiscovery: () => connection.checkServerProfile(identity),
    });
    tellOffline(accountKey(identity));
    slot.database = new DatabaseModel(replica, {
      accountId: identity.userId,
      sync: engine,
      transport: databaseTransport(connection, identity),
      canRead,
      offlineNotebook: () => connection.getSnapshot().profiles.some(({ profile }) =>
        profileKey(profile) === profileKey(identity) && profile.descriptor.operations.commands?.offlineNotebook === true),
      refreshWhileOnline: () => {
        if (!foreground || !available) return false;
        const account = connection.getSnapshot().accounts.find((entry) => accountKey(entry.identity) === accountKey(identity));
        if (!account || account.recoveryPending || account.deletionIntent === "confirmed" || account.state !== "online") return false;
        return true;
      },
      plugins: () => pluginsForProfile(connection.getSnapshot().profiles.find(({ profile }) => profileKey(profile) === profileKey(identity))),
      cellDraft: nativeCellDrafts(replica, canRead),
      newId: newUuid,
    });
  }
  return slot.engine;
}

export async function openAccountDatabaseModel(identity: AccountIdentity): Promise<DatabaseModel> {
  await openAccountSync(identity);
  return slotFor(identity).database!;
}

/** What the server says of pages that a page links to and this iPad doesn't have. */
export const askLinkedPages = (identity: AccountIdentity, pageId: string, ids: readonly string[], signal?: AbortSignal) =>
  linkedPagesOnServer(connection, identity, pageId, ids, signal);

export async function openDocumentDrafts(identity: AccountIdentity) {
  await openAccountSync(identity);
  return slotFor(identity).documents!;
}

/**
 * The account's editing sessions for the editor screen, sharing the account's sender and request budget. They close
 * when the account's sync closes (sign-out, recovery, deletion) or another download queue takes over.
 */
export async function openDocumentEditing(identity: AccountIdentity, downloads: { holdForEditing(pageId: string, hold?: EditingHold): () => void }) {
  const engine = await openAccountSync(identity);
  const slot = slotFor(identity);
  if (slot.editing?.engine === engine && slot.editing.downloads === downloads) return slot.editing.value;
  const replica = await replicaStorage.open(replicaIdentity(identity));
  if (slot.ending || slot.engine !== engine || !slot.documents) throw new Error("Finish account recovery before opening sync.");
  if (slot.editing?.engine === engine && slot.editing.downloads === downloads) return slot.editing.value;
  closeDocumentEditing(slot);
  const displayName = () => connection.getSnapshot().accounts.find((entry) => accountKey(entry.identity) === accountKey(identity))?.displayName ?? "";
  const connected = documentsOnline(identity, slot, true);
  const value = new DocumentEditing(
    {
      replica,
      drafts: slot.documents,
      downloads,
      wire: documentRemoteWire(connection, identity),
      // Not `restoredFromBackup`: a restored replica's sessions open read-only as `restored`, saying why.
      available: () => !slot.ending && slot.engine === engine,
      active: documentsOnline(identity, slot),
      newId: newUuid,
      tracking: { user: { id: identity.userId, name: displayName() }, now: Date.now },
      refresh: async () => slot.engine?.syncTaskChanges(),
      people: (pageId) => engine.taskAssignees.load(pageId),
      items: () => itemSearch(() => openAccountDatabaseModel(identity)),
    },
    identity.issuer,
    {
      discovery: () => {
        const profile = connection.getSnapshot().profiles.find((entry) => profileKey(entry.profile) === profileKey(identity))?.profile;
        return liveRoutes(profile?.descriptor.operations.documents);
      },
      online: () => !background && connected(),
      connect: async (path, options) => (await connection.pinAccount(identity)).openSocket(path, options),
      user: () => ({ name: displayName() || "?", color: personColor(identity.userId) }),
      digest: async (text) => new Uint8Array(await digest(CryptoDigestAlgorithm.SHA256, new TextEncoder().encode(text))),
      randomBytes: (length) => getRandomValues(new Uint8Array(length)),
      refresh: async () => slot.engine?.syncTaskChanges(),
    },
  );
  slot.editing = { engine, downloads, value };
  return value;
}

function closeDocumentEditing(slot: Slot) {
  slot.editing?.value.destroy();
  slot.editing = undefined;
}

/** Tells the account's drafts whether it is offline, as the sidebar shows it, for what a page says of its unsent edits. */
function tellOffline(key: string) {
  const account = connection.getSnapshot().accounts.find(({ identity }) => accountKey(identity) === key);
  if (account) slots.get(key)?.documents?.setOffline(sidebarOffline(account.state, available));
}

function documentsOnline(identity: AccountIdentity, slot: Slot, background = false) {
  return () => (background || foreground) && available && !slot.ending && connection.getSnapshot().accounts.some(
    (entry) => accountKey(entry.identity) === accountKey(identity) && entry.state === "online" && !entry.recoveryPending && !entry.deletionIntent,
  );
}

/** Sends every page's local Document rows now, through the account's one sender. */
export function flushDocumentDrafts(identity: AccountIdentity) {
  const slot = slotFor(identity);
  if (!documentsOnline(identity, slot)()) return;
  return slot.documents?.sender.flush();
}

async function beginRecovery(identity: AccountIdentity, reason: AccountRecoveryReason) {
  const slot = slotFor(identity);
  slot.ending = true;
  slot.engine?.freeze(reason === "sign_out");
  closeDocumentEditing(slot);
  clearTimeout(slot.timer);
  const dismissed = nibloftCore.dismissDatabaseFile(accountKey(identity));
  // Awaited below; this only keeps an early failure from being reported as unhandled.
  dismissed.catch(() => undefined);
  const recovery = await slot.recovery;
  // Journal why the account ends before any step that can fail. If this hook fails and the
  // connection then cannot save its catalog either, the next launch only knows that the
  // credential is gone and would ask for a new sign-in instead of offering the unsent work.
  // An expired session needs that sign-in anyway, and a deleted account's reason is already
  // in its deletion record, so only these two reasons are journaled this early.
  try {
    if (reason === "sign_out" || reason === "session_revoked") await recovery.begin(reason);
    await dismissed;
    // Persist the intent before connection discards credentials. A request may
    // have invoked this hook, so wait for that request only after the hook returns.
    const replica = slot.engine || isReauthentication(reason) ? await replicaStorage.open(replicaIdentity(identity)) : undefined;
    await recovery.begin(reason, replica, await countUnfinishedImports(identity));
  } finally {
    if (reason === "sign_out") slot.engine?.endPolicySession();
  }
  await endImports(identity, isReauthentication(reason));
  await retireAccountNotifications(identity);
}

connection.configureAccountRecovery(beginRecovery, async (identity) => (await slotFor(identity).recovery).settledAtLockedChoice());

/** Resolves with what to tell the person when the action removed the account from this iPad. */
export async function recoveryAction(identity: AccountIdentity, action: (recovery: AccountRecovery) => Promise<unknown>): Promise<RemovalOutcome | undefined> {
  const slot = slotFor(identity);
  return slot.queue.add(async () => {
    const removal = followRemoval(connection, identity);
    try {
      return (await removesAccount(identity, slot, action)) ? removal.outcome() : undefined;
    } finally {
      removal.stop();
    }
  });
}

async function removesAccount(identity: AccountIdentity, slot: Slot, action: (recovery: AccountRecovery) => Promise<unknown>) {
  const recovery = await slot.recovery;
  const previous = await recovery.getIntent();
  await action(recovery);
  if (!(await recovery.getIntent())) endSlotRecovery(slot);
  await publishNotice(identity, recovery);
  const intent = await recovery.getIntent();
  const entry = connection.getSnapshot().accounts.find((candidate) => accountKey(candidate.identity) === accountKey(identity));
  return (
    !intent &&
    !!previous &&
    (previous.reason === "account_deleted_recovered" ||
      // An erase or a discard that recovery finished has already removed the deleted account.
      !entry ||
      // Nothing is left of a deletion requested here, even one the server no longer confirms. Until its entry goes, the
      // account can't sign in again.
      (entry.deletionIntent === "confirmed" && entry.state === "signed_out") ||
      (await connection.confirmsAccountDeletion(identity))) &&
    connection.finishAccountDeletion(identity)
  );
}

export async function deletionWorkCounts(identity: AccountIdentity) {
  const recovery = await slotFor(identity).recovery;
  const [counts, unfinishedImports] = await Promise.all([recovery.deletionCounts(), countUnfinishedImports(identity)]);
  return { ...counts, unfinishedImports };
}

export async function subscribeDeletionWork(identity: AccountIdentity, listener: () => void) {
  const replica = await replicaStorage.open(replicaIdentity(identity));
  return replica.subscribe(listener);
}

export function exportDeletionWork(identity: AccountIdentity, ...args: Parameters<AccountRecovery["exportBeforeDeletion"]>) {
  const slot = slotFor(identity);
  return slot.queue.add(async () => (await slot.recovery).exportBeforeDeletion(...args));
}

/**
 * Removes a deleted account's data, or stops at work that needs a decision. Resolves with whether it is gone. It changes
 * nothing for an account that has signed in again since the caller read its deletion: the work belongs to that session.
 */
export async function finishDeletedAccount(identity: AccountIdentity, reason: DeletedAccountRecoveryReason): Promise<boolean> {
  const deleted = () =>
    connection.getSnapshot().accounts.some((entry) => accountKey(entry.identity) === accountKey(identity) && entry.deletionIntent === "confirmed");
  if (!deleted()) return false;
  const slot = slotFor(identity);
  slot.ending = true;
  slot.engine?.freeze();
  closeDocumentEditing(slot);
  clearTimeout(slot.timer);
  return slot.queue.add(async () => {
    const recovery = await slot.recovery;
    // That sign-in's own turn in this queue is next, and it opens the account again.
    if (!deleted()) return false;
    const unfinishedImports = await countUnfinishedImports(identity);
    await recovery.begin(reason, undefined, unfinishedImports);
    await endImports(identity);
    await slot.engine?.drain();
    const finished = await recovery.finish();
    if (finished) {
      slot.engine = undefined;
      slot.ending = false;
    }
    await publishNotice(identity, recovery);
    return finished;
  });
}

export function wakeAccountSync(identity: AccountIdentity) {
  const slot = slotFor(identity);
  slot.probe.reset();
  updateAccount(identity, slot.state ?? "online");
}

/** Something was sent or saved while the server is away: it is asked now whether it is back. */
function askSooner(identity: AccountIdentity, slot: Slot) {
  if (slot.state === "offline" && foreground && available && !slot.ending && slot.probe.sooner()) updateAccount(identity, slot.state);
}

function updateAccount(identity: AccountIdentity, state: ConnectionState, justSignedIn = false) {
  const slot = slotFor(identity);
  clearTimeout(slot.timer);
  slot.state = state;
  void slot.queue
    .add(async () => {
      clearTimeout(slot.timer);
      const recovery = await slot.recovery;
      const account = connection.getSnapshot().accounts.find((entry) => accountKey(entry.identity) === accountKey(identity));
      // Deletion recovery must use the recorded confirmation source before any purge.
      if (account?.deletionIntent === "confirmed") return;
      const pending = account?.recoveryPending;
      if (pending) {
        await beginRecovery(identity, pending);
        await connection.acknowledgeAccountRecovery(identity, pending);
      }
      const intent = await recovery.getIntent();
      if (intent) {
        slot.ending = true;
        slot.engine?.freeze();
        closeDocumentEditing(slot);
        await slot.engine?.drain();
        if (intent.phase === "reauth" || intent.phase === "choice") {
          await publishNotice(identity, recovery);
          if (state !== "signed_out" && state !== "needs_sign_in" && state !== "server_identity_changed" && foreground && available && (await recovery.getIntent())) {
            const engine = await accountEngine(identity, slot);
            engine.freeze();
            if (await recovery.resumeAfterSignIn(replicaIdentity(identity), engine)) {
              slot.ending = false;
              notice(identity);
              const result = engine.getSnapshot();
              const wait = result.phase === "retry" ? Math.max(100, result.retryAt - Date.now()) : 30_000;
              slot.timer = setTimeout(() => updateAccount(identity, slot.state ?? state), Math.min(2_147_483_647, wait));
              return;
            }
          }
        }
        let finished = false;
        if (intent.phase !== "reauth") {
          // Recover a restart before the credential was retired, but keep a session signed in since.
          // One that is kept to settle whether the account was deleted has already ended.
          if (await recovery.credentialToRetire(account?.deletionUnsettled ? "needs_sign_in" : state)) await connection.signOut(identity);
          finished = await recovery.finish();
          if (finished) endSlotRecovery(slot);
        }
        await publishNotice(identity, recovery);
        // Only the last step was missing: of a deleted account's erase, or of a choice with nothing left to decide. The
        // account can have signed in again since.
        if (finished && (intent.erased || intent.phase === "choice") && state !== "signed_out" && state !== "needs_sign_in" && state !== "server_identity_changed")
          updateAccount(identity, state);
        return;
      }
      if (!foreground || !available || state === "signed_out" || state === "needs_sign_in" || state === "server_identity_changed") return;
      const engine = await openAccountSync(identity);
      if (slot.state === "offline") {
        if (Date.now() >= slot.probe.at) {
          await connection.checkAccount(identity).catch(() => undefined);
          slot.probe.tried(Date.now());
        }
        if (slot.state === "offline") {
          slot.timer = setTimeout(() => updateAccount(identity, slot.state ?? state), Math.max(100, slot.probe.at - Date.now()));
          return;
        }
      }
      slot.probe.reset();
      const result = await (justSignedIn ? engine.signedIn() : engine.sync());
      if (slot.ending || !foreground) return;
      if (result.phase === "idle" || (result.phase === "retry" && preparing.has(result.reason))) {
        slot.database?.setClock();
        void slot.database?.refreshFollowed().catch(() => undefined);
        void flushDocumentDrafts(identity)?.catch(() => undefined);
      }
      if (result.phase === "retry") {
        const wait = Math.max(100, Math.min(2_147_483_647, result.retryAt - Date.now()));
        slot.timer = setTimeout(() => updateAccount(identity, slot.state ?? state), wait);
      } else if (result.phase === "idle") {
        slot.timer = setTimeout(() => updateAccount(identity, slot.state ?? state), 30_000);
      }
    })
    .catch(() => {
      if (foreground && available) slot.timer = setTimeout(() => updateAccount(identity, slot.state ?? state), 5_000);
    });
}

/** Asks, while the app is in use, whether an ended account was deleted, until the connection has settled it. */
function settleDeletion(identity: AccountIdentity) {
  const slot = slotFor(identity);
  clearTimeout(slot.deletionTimer);
  if (!foreground || !available) return;
  void connection
    .settleAccountDeletion(identity)
    .then((wait) => {
      if (wait === undefined) return;
      clearTimeout(slot.deletionTimer);
      slot.deletionTimer = setTimeout(() => settleDeletion(identity), Math.min(2_147_483_647, Math.max(100, wait)));
    })
    .catch(() => undefined);
}

export function startAccountSync() {
  let previous = new Map<string, ConnectionState>();
  const check = (changedOnly: boolean) => {
    const current = new Map<string, ConnectionState>();
    for (const { identity, state, recoveryPending, deletionUnsettled } of connection.getSnapshot().accounts) {
      const key = accountKey(identity);
      current.set(key, state);
      const old = previous.get(key);
      const slot = slots.get(key);
      if (slot) {
        slot.state = state;
        tellOffline(key);
        if (old !== state) {
          if (state === "online") slot.editing?.value.live?.wake();
          else slot.editing?.value.live?.changed();
          if (state === "server_identity_changed") void slot.engine?.losePolicyAccess().catch(() => undefined);
          else slot.engine?.invalidatePolicy();
        }
        slot.database?.readinessChanged();
        if (!changedOnly || state === "online") {
          slot.probe.reset();
        } else if (state === "offline" && old === "online") {
          // It just didn't answer. The waits begin now, not when the next regular sync would have been.
          slot.probe.tried(Date.now());
        }
      }
      if (!changedOnly || old === undefined || recoveryPending || ((state === "online" || state === "offline" || state === "signed_out" || state === "needs_sign_in") && old !== state)) {
        updateAccount(identity, state);
        if (deletionUnsettled) settleDeletion(identity);
      }
    }
    previous = current;
  };
  const unsubscribe = connection.subscribe(() => check(true));
  const authorize = connection.subscribeAuthorization((identity) => {
    slotFor(identity).engine?.endPolicySession();
    updateAccount(identity, "online", true);
  });
  const renewed = connection.subscribeBearerRenewal((identity) => updateAccount(identity, slotFor(identity).state ?? "online"));
  const app = AppState.addEventListener("change", (state) => {
    const wasForeground = foreground;
    foreground = state === "active";
    background = state === "background";
    if (!foreground) for (const slot of slots.values()) slot.engine?.libraryLinks?.stop();
    if (foreground) {
      if (!wasForeground) for (const slot of slots.values()) {
        slot.engine?.invalidatePolicy();
        void slot.engine?.checkPolicyDeadlines().catch(() => undefined);
      }
      void replicaStorage.initialize().catch(() => undefined);
      // Document sends that were backing off, or waiting for the clocks to agree, are tried again at once.
      for (const slot of slots.values()) {
        slot.documents?.sender.resume();
        slot.editing?.value.sessions.resume();
        slot.editing?.value.live?.wake();
      }
      check(false);
    } else
      for (const slot of slots.values()) {
        // In the background the rooms close, and with them the person's name and caret leave the page.
        slot.editing?.value.live?.changed();
        slot.database?.readinessChanged();
        slot.engine?.suspendCoverPreparation();
        // Commit queued editor updates and send them while the app still runs.
        void slot.documents?.background().catch(() => undefined);
      }
  });
  const network = onConnectionPathChanged((connected) => {
    if (available !== connected) for (const slot of slots.values()) slot.engine?.invalidatePolicy();
    available = connected;
    for (const key of slots.keys()) tellOffline(key);
    if (connected) {
      for (const slot of slots.values()) {
        slot.documents?.sender.resume();
        slot.editing?.value.sessions.resume();
        slot.editing?.value.live?.wake();
      }
      check(false);
    } else for (const slot of slots.values()) {
      slot.editing?.value.live?.changed();
      slot.database?.readinessChanged();
      slot.engine?.suspendCoverPreparation();
      slot.engine?.libraryLinks?.stop();
    }
  });
  void expoReplicaFiles
    .root()
    .then((root) => expoReplicaFiles.remove(child(root, "recovery-exports")))
    .catch(() => undefined);
  void replicaStorage.initialize().catch(() => undefined);
  void connection
    .initialize()
    .then(() => check(false))
    .catch(() => undefined);
  return () => {
    unsubscribe();
    authorize();
    renewed();
    app.remove();
    network.remove();
    for (const slot of slots.values()) {
      clearTimeout(slot.timer);
      clearTimeout(slot.deletionTimer);
      clearTimeout(slot.recoveryTimer);
      slot.engine?.suspendCoverPreparation();
    }
  };
}
