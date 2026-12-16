import type { SidebarItem } from "../../reuse/account";
import Constants from "expo-constants";
import { getRandomValues } from "expo-crypto";
import { AppState } from "react-native";
import { nibloftAbout } from "../../../modules/nibloft-about";
import { connectionKeychain } from "../../../modules/connection-keychain";
import { accountKey, connection, type AccountIdentity, type ServerProfile } from "../../connection";
import { onConnectionPathChanged } from "../../connection/runtime";
import { replicaStorage } from "../../storage/expo";
import { Queue } from "../../storage/transaction";
import { initialPreferences, type Field, type PreferenceEdit, type PreferenceSnapshot } from "./model";
import { SqlitePreferences } from "./queue";
import { PreferenceRetry } from "./retry";
import { preferenceApi, preferenceCommandId, PreferenceSync } from "./sync";

const selectionKey = "active-account-preferences-v1";
const selectionChanges = new Queue();
export const readAccountSelection = () => connectionKeychain.readCredential(selectionKey);
export const saveAccountSelection = (identity: AccountIdentity) =>
  selectionChanges.add(() => connectionKeychain.writeCredential(selectionKey, accountKey(identity)));

export function clearAccountSelection(identity: AccountIdentity) {
  return selectionChanges.add(async () => {
    if ((await readAccountSelection()) === accountKey(identity)) await connectionKeychain.removeCredential(selectionKey);
  });
}

replicaStorage.registerUnsentWork({
  owner: "A03",
  query: "SELECT 1 FROM preference_commands LIMIT 1",
  salvage: [{ table: "preference_commands", columns: ["command", "lineage", "incarnation", "parked_version"] }],
});

export type PreferenceView = {
  preferences: PreferenceSnapshot;
  store?: SqlitePreferences;
  error?: unknown;
  updateNeeded?: boolean;
};

const emptyView: PreferenceView = { preferences: initialPreferences };
export const emptyPreferenceView = () => emptyView;
export const subscribeEmpty = () => () => {};

const nextId = () => preferenceCommandId(Date.now(), getRandomValues(new Uint8Array(16)));
const appVersion = [Constants.expoConfig?.version, nibloftAbout.buildNumber()];
const supportsPreferences = (profile: ServerProfile) => profile.descriptor.operations.accountAdmin?.preferences === true;
const syncVersion = (profile: ServerProfile) =>
  JSON.stringify([...appVersion, profile.descriptor.version, profile.contractVersion, supportsPreferences(profile)]);

export class PreferenceSession {
  private view = emptyView;
  private readonly listeners = new Set<() => void>();
  private stop?: () => void;
  private wake?: (reset?: boolean, discovery?: boolean) => void;
  private lastRefresh?: Promise<void>;

  constructor(
    private readonly identity: AccountIdentity,
    private profile: ServerProfile,
  ) {}

  getSnapshot = () => this.view;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  private publish(update: Partial<PreferenceView>) {
    this.view = { ...this.view, ...update };
    for (const listener of this.listeners) listener();
  }

  setProfile(profile: ServerProfile) {
    const changed = syncVersion(profile) !== syncVersion(this.profile);
    this.profile = profile;
    if (changed) this.wake?.(true);
  }

  start() {
    this.stop?.();
    const abort = new AbortController();
    const { signal } = abort;
    const { issuer, instanceId, userId } = this.identity;
    let cleanup = () => {};
    this.stop = () => {
      abort.abort();
      cleanup();
      this.wake = undefined;
    };
    void replicaStorage
      .open({ canonicalOrigin: issuer, instanceId, accountId: userId })
      .then(async (replica) => {
        if (signal.aborted) return;
        const store = new SqlitePreferences(replica, nextId);
        const sync = new PreferenceSync(store, preferenceApi(connection.forAccount(this.identity).request));
        const backoff = new PreferenceRetry();
        let timer: ReturnType<typeof setTimeout> | undefined;
        let running = false;
        let rerun = false;
        let resetNext = false;
        let probe = false;
        let readRevision = 0;
        const refresh = async () => {
          const revision = ++readRevision;
          const preferences = await store.snapshot();
          if (signal.aborted || revision !== readRevision) return;
          // A receipt often changes only the pending count. Keep the shell's
          // memoized sidebar model when the visible destinations didn't change.
          const previous = this.view.preferences.values.sidebarHidden;
          const hidden = preferences.values.sidebarHidden;
          if (hidden.length === previous.length && hidden.every((item, index) => item === previous[index])) preferences.values.sidebarHidden = previous;
          const order = this.view.preferences.shortcutOrder;
          if (preferences.shortcutOrder.every((item, index) => item === order[index])) preferences.shortcutOrder = order;
          this.publish({ store, preferences });
        };

        const reconcile = async () => {
          if (probe) {
            const profile = await connection.checkServerProfile(this.identity);
            probe = false;
            this.profile = profile;
          }
          if (signal.aborted) return;
          const supported = supportsPreferences(this.profile);
          if (this.view.updateNeeded !== !supported) this.publish({ updateNeeded: !supported });
          if (!supported) return;
          await sync.run(signal, syncVersion(this.profile));
        };

        const wake = (reset = false, discovery = false) => {
          if (signal.aborted) return;
          if (reset) {
            clearTimeout(timer);
            timer = undefined;
            backoff.reset();
          }
          probe ||= discovery;
          if (timer || AppState.currentState === "background") return;
          if (running) {
            rerun = true;
            resetNext ||= reset;
            return;
          }
          running = true;
          void reconcile()
            .then(
              () => {
                if (signal.aborted) return;
                backoff.reset();
                if (this.view.error) this.publish({ error: undefined });
              },
              (error: unknown) => {
                if (signal.aborted) return;
                this.publish({ error });
                const wait = backoff.failure(error);
                if (wait !== undefined)
                  timer = setTimeout(() => {
                    timer = undefined;
                    wake();
                  }, wait);
              },
            )
            .finally(() => {
              running = false;
              if (rerun) {
                rerun = false;
                const reset = resetNext;
                resetNext = false;
                wake(reset);
              }
            });
        };
        this.wake = wake;
        const unsubscribe = store.subscribe(() => {
          this.lastRefresh = refresh().catch((error: unknown) => {
            if (!signal.aborted) this.publish({ error });
          });
        });
        const network = onConnectionPathChanged((available) => {
          if (available) wake(true, true);
        });
        const app = AppState.addEventListener("change", (state) => {
          if (state === "active") wake(true, true);
        });
        const stopAuthorization = connection.subscribeAuthorization((identity) => {
          if (accountKey(identity) === accountKey(this.identity)) wake(true);
        });
        const discoveryTimer = setInterval(() => {
          if (this.view.updateNeeded || Object.values(this.view.preferences.notices).includes("parked")) wake(false, true);
        }, 60_000);
        cleanup = () => {
          clearInterval(discoveryTimer);
          stopAuthorization();
          unsubscribe();
          network.remove();
          app.remove();
          clearTimeout(timer);
        };
        await refresh();
        wake();
      })
      .catch((error: unknown) => {
        if (!signal.aborted) this.publish({ error });
      });
  }

  dispose() {
    this.stop?.();
  }

  retry = () => {
    if (this.wake) this.wake(true, true);
    else this.start();
  };

  async retryField(field: Field) {
    await this.view.store?.retryField(field);
    this.wake?.(true);
  }

  async edit(edit: PreferenceEdit) {
    await this.view.store?.enqueue(nextId(), edit);
    this.wake?.();
  }

  async setSidebar(item: SidebarItem, show: boolean) {
    await this.view.store?.setSidebar(nextId(), item, show);
    this.wake?.();
    // The replica notifies subscribers before resolving the write. A subsequent
    // commit can supersede that read, so wait for the one that actually publishes.
    let read: Promise<void> | undefined;
    do {
      read = this.lastRefresh;
      await read;
    } while (read !== this.lastRefresh);
  }
}
