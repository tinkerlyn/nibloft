import { DocumentDrafts } from "../document/drafts";
import { DocumentEditing } from "../document/edit/editing";
import { documentRemoteWire } from "../document/edit/remote";
import { documentUpdateWire } from "../document/edit/send";
import type { EditingHold } from "../downloads/queue";
import { newUuid } from "../ink/sync/uuid";
import { pendingFileInk, pendingSurfaceInk } from "../ink/sync/migration";
import { pendingFileWork } from "../file/queue";
import { pendingFileCellWork } from "../database/files/uploads";
import { pendingCaptureWork } from "../capture/queue";
import { CryptoDigestAlgorithm, digest, getRandomValues, randomUUID } from "expo-crypto";
import { AppState } from "react-native";
import { AccountRecovery, type RecoveryIntent } from "../account/recovery/flow";
import { fileJournal } from "../account/recovery/native";
import { DatabaseModel } from "../database/model";
import { databaseTransport } from "../database/model/wire";
import type { AccountRecoveryReason } from "../connection/client";
import { connection, onConnectionPathChanged, partitionId } from "../connection/runtime";
import { nativeCellDrafts } from "../database/nativeDrafts";
import { accountKey, isReauthentication, profileKey, type AccountIdentity, type ConnectionState, type DeletedAccountRecoveryReason } from "../connection/types";
import { pluginsForProfile } from "../plugins/fallback/catalog";
import { countUnfinishedImports, endImports } from "../import/native";
import { expoReplicaFiles, replicaStorage } from "../storage/expo";
import { child } from "../storage/layout";
import { retireAccountNotifications } from "../notifications/cleanup";
import { Queue } from "../storage/transaction";
import { SyncEngine } from "./engine";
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
  ending: boolean;
  coverUsers: number;
  probeDelay: number;
  probeAt: number;
};

type RecoveryNotice = { identity: AccountIdentity; unfinishedImports?: number; phase: "choice" | "confirm" | "reauth" | "deferred" };
const slots = new Map<string, Slot>();
const recoveryNotices = new Map<string, RecoveryNotice>();
const listeners = new Set<() => void>();
let notices: RecoveryNotice[] = [];
let foreground = AppState.currentState !== "background";
let available = true;

function slotFor(identity: AccountIdentity): Slot {
  const key = accountKey(identity);
  let slot = slots.get(key);
  if (!slot) {
    slot = {
      recovery: partitionId(identity).then((partition) => new AccountRecovery(replicaStorage, replicaIdentity(identity), fileJournal(partition))),
      queue: new Queue(),
      ending: false,
      coverUsers: 0,
      probeDelay: 5_000,
      probeAt: 0,
    };
    slots.set(key, slot);
  }
  return slot;
}

function replicaIdentity(identity: AccountIdentity) {
  return { canonicalOrigin: identity.issuer, instanceId: identity.instanceId, accountId: identity.userId };
}

function notice(identity: AccountIdentity, intent?: RecoveryIntent | null) {
  const key = accountKey(identity);
  const phase = intent?.deferred ? "deferred" : intent?.phase;
  if (phase === "choice" || phase === "confirm" || phase === "reauth" || phase === "deferred")
    recoveryNotices.set(key, { identity, phase, unfinishedImports: intent?.unfinishedImports });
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
      discussionNetwork: () => ({ available: foreground && available && !slot.ending && slot.state === "online" }),
      coverPreparationAllowed: () => foreground && available && !slot.ending && slot.coverUsers > 0,
      coverPreparationFinished: () => updateAccount(identity, slot.state ?? "online"),
    });
    const engine = slot.engine;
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
    });
  }
  return slot.engine;
}

export async function openAccountDatabaseModel(identity: AccountIdentity): Promise<DatabaseModel> {
  await openAccountSync(identity);
  return slotFor(identity).database!;
}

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
  const name = connection.getSnapshot().accounts.find((entry) => accountKey(entry.identity) === accountKey(identity))?.displayName ?? "";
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
      tracking: { user: { id: identity.userId, name }, now: Date.now },
      refresh: async () => slot.engine?.syncTaskChanges(),
    },
    identity.issuer,
  );
  slot.editing = { engine, downloads, value };
  return value;
}

function closeDocumentEditing(slot: Slot) {
  slot.editing?.value.destroy();
  slot.editing = undefined;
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
  slot.engine?.freeze();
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
  if (reason === "sign_out" || reason === "session_revoked") await recovery.begin(reason);
  await dismissed;
  // Persist the intent before connection discards credentials. A request may
  // have invoked this hook, so wait for that request only after the hook returns.
  const replica = slot.engine || isReauthentication(reason) ? await replicaStorage.open(replicaIdentity(identity)) : undefined;
  await recovery.begin(reason, replica, await countUnfinishedImports(identity));
  await endImports(identity, isReauthentication(reason));
  await retireAccountNotifications(identity);
}

connection.configureAccountRecovery(beginRecovery);

export async function recoveryAction(identity: AccountIdentity, action: (recovery: AccountRecovery) => Promise<unknown>) {
  const slot = slotFor(identity);
  return slot.queue.add(async () => {
    const recovery = await slot.recovery;
    const previous = await recovery.getIntent();
    await action(recovery);
    const intent = await recovery.getIntent();
    if (!intent) {
      slot.engine = undefined;
      slot.database = undefined;
      slot.ending = false;
    }
    notice(identity, intent);
    if (!intent && previous?.reason === "account_deleted_recovered") {
      await connection.finishAccountDeletion(identity);
      return true;
    }
    return false;
  });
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

export function finishDeletedAccount(identity: AccountIdentity, reason: DeletedAccountRecoveryReason) {
  const slot = slotFor(identity);
  slot.ending = true;
  slot.engine?.freeze();
  closeDocumentEditing(slot);
  clearTimeout(slot.timer);
  return slot.queue.add(async () => {
    const recovery = await slot.recovery;
    const unfinishedImports = await countUnfinishedImports(identity);
    await recovery.begin(reason, undefined, unfinishedImports);
    await endImports(identity);
    await slot.engine?.drain();
    const finished = await recovery.finish();
    if (finished) {
      slot.engine = undefined;
      slot.ending = false;
    }
    notice(identity, await recovery.getIntent());
    return finished;
  });
}

export function wakeAccountSync(identity: AccountIdentity) {
  const slot = slotFor(identity);
  slot.probeAt = 0;
  slot.probeDelay = 5_000;
  updateAccount(identity, slot.state ?? "online");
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
        if (intent.phase === "reauth") {
          notice(identity, intent);
          if (state !== "signed_out" && state !== "needs_sign_in" && state !== "server_identity_changed" && foreground && available) {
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
        } else {
          // Recover a restart before the credential was retired, but keep a session signed in since.
          if (await recovery.credentialToRetire(state)) await connection.signOut(identity);
          if (await recovery.finish()) {
            slot.engine = undefined;
            slot.database = undefined;
            slot.ending = false;
          }
        }
        notice(identity, await recovery.getIntent());
        return;
      }
      if (!foreground || !available || state === "signed_out" || state === "needs_sign_in" || state === "server_identity_changed") return;
      const engine = await openAccountSync(identity);
      if (slot.state === "offline") {
        if (Date.now() >= slot.probeAt) {
          await connection.checkAccount(identity).catch(() => undefined);
          slot.probeAt = Date.now() + slot.probeDelay;
          slot.probeDelay = Math.min(60_000, slot.probeDelay * 2);
        }
        if (slot.state === "offline") {
          slot.timer = setTimeout(() => updateAccount(identity, slot.state ?? state), Math.max(100, slot.probeAt - Date.now()));
          return;
        }
      }
      slot.probeAt = 0;
      slot.probeDelay = 5_000;
      const result = await (justSignedIn ? engine.signedIn() : engine.sync());
      if (slot.ending || !foreground) return;
      if (result.phase === "idle" || (result.phase === "retry" && result.reason === "cover_preparation")) {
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

export function startAccountSync() {
  let previous = new Map<string, ConnectionState>();
  const check = (changedOnly: boolean) => {
    const current = new Map<string, ConnectionState>();
    for (const { identity, state, recoveryPending } of connection.getSnapshot().accounts) {
      const key = accountKey(identity);
      current.set(key, state);
      const old = previous.get(key);
      const slot = slots.get(key);
      if (slot) {
        slot.state = state;
        if (!changedOnly || state === "online") {
          slot.probeAt = 0;
          slot.probeDelay = 5_000;
        }
      }
      if (!changedOnly || old === undefined || recoveryPending || ((state === "online" || state === "signed_out" || state === "needs_sign_in") && old !== state)) {
        updateAccount(identity, state);
      }
    }
    previous = current;
  };
  const unsubscribe = connection.subscribe(() => check(true));
  const authorize = connection.subscribeAuthorization((identity) => updateAccount(identity, "online", true));
  const app = AppState.addEventListener("change", (state) => {
    foreground = state === "active";
    if (!foreground) for (const slot of slots.values()) slot.engine?.libraryLinks?.stop();
    if (foreground) {
      void replicaStorage.initialize().catch(() => undefined);
      // Document sends that were backing off, or waiting for the clocks to agree, are tried again at once.
      for (const slot of slots.values()) {
        slot.documents?.sender.resume();
        slot.editing?.value.sessions.resume();
      }
      check(false);
    } else
      for (const slot of slots.values()) {
        slot.engine?.suspendCoverPreparation();
        // Commit queued editor updates and send them while the app still runs.
        void slot.documents?.background().catch(() => undefined);
      }
  });
  const network = onConnectionPathChanged((connected) => {
    available = connected;
    if (connected) {
      for (const slot of slots.values()) {
        slot.documents?.sender.resume();
        slot.editing?.value.sessions.resume();
      }
      check(false);
    } else for (const slot of slots.values()) {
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
    app.remove();
    network.remove();
    for (const slot of slots.values()) {
      clearTimeout(slot.timer);
      slot.engine?.suspendCoverPreparation();
    }
  };
}
