import { useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { Alert } from "react-native";
import type { useAccountProfile } from "../account/profile/current";
import type { AccountConnection, AccountIdentity } from "../connection/types";
import { useDownloadQueue } from "../downloads/context";
import { foreground, observeForeground } from "../downloads/foreground";
import { downloadHierarchy } from "../downloads/hierarchy";
import type { DownloadFrame, DownloadView } from "../downloads/model";
import type { DownloadQueue } from "../downloads/queue";
import { readableRows } from "../downloads/store";
import type { Locale } from "../reuse/i18n";
import type { Target, Translate } from "../sidebar/model";
import type { PageTree } from "../sync/view";
import { replicaStorage } from "../storage/expo";
import type { PaneId } from "../tabs/model";
import { downloadButton, hasProblem, pageDownload, type DownloadTarget } from "./pageDownload";

const idle = () => () => {};

/** The shell's fallback reader only needs the two visible page statuses, never the whole queue. */
export function usePaneStatus(target?: Target) {
  const queue = useDownloadQueue();
  return useSyncExternalStore(queue?.subscribeStatuses ?? idle, () => (target?.type === "page" ? queue?.getStatuses().get(target.id) : undefined));
}

// Use the same current, unscoped source grant as pin(). A row title can also
// come from a linked view, an optimistic edit or a single-row load.
function useProjectedRow(identity: AccountIdentity, queue?: DownloadQueue, id?: string, database?: string) {
  const { issuer, instanceId, userId } = identity;
  const scope = useMemo(() => ({}), [issuer, instanceId, userId, queue, id, database]);
  const [grant, setGrant] = useState<{ scope: object; frame: DownloadFrame; current(): boolean }>();
  useLayoutEffect(() => {
    if (!database || !id || !queue || queue.foregroundPause() === "account") return;
    let current = true;
    let revision = 0;
    let stop: (() => void) | undefined;
    async function watch(databaseId: string, rowId: string) {
      const replica = await replicaStorage.open({ canonicalOrigin: issuer, instanceId, accountId: userId });
      if (!current || replica.restoredFromBackup) return;
      async function read() {
        const version = ++revision;
        const [frame] = await replica
          .read<Omit<DownloadFrame, "partial">>(
            `SELECT r.subject AS id, 'row' AS kind, r.body->>'$.row.pageType' AS pageType,
                  db.frame->>'workspaceId' AS workspaceId, r.body->>'$.row.title' AS title, 1 AS retentionOnly
           ${readableRows} AND s.database_id = ? AND r.subject = ? AND NOT EXISTS (SELECT 1 FROM sync_recovery) LIMIT 1`,
            [databaseId, rowId],
          )
          .catch(() => []);
        if (!current || revision !== version) return;
        setGrant(frame ? { scope, frame, current: () => current && revision === version && !replica.restoredFromBackup } : undefined);
      }
      stop = replica.subscribe(({ changes }) => {
        if (changes.some(({ table }) => ["database_frames", "database_selections", "sync_frames", "sync_catalog", "sync_recovery"].includes(table)))
          void read();
      });
      await read();
    }
    void watch(database, id).catch(() => {
      if (current) setGrant(undefined);
    });
    return () => {
      current = false;
      stop?.();
    };
  }, [scope, queue, issuer, instanceId, userId, id, database]);
  return grant?.scope === scope ? grant : undefined;
}

type Options = {
  account: AccountConnection;
  tree: PageTree;
  signedGuest?: boolean;
  signed: ReturnType<typeof useAccountProfile>;
  grantsCurrent(): boolean;
  visible: boolean;
  target?: DownloadTarget;
  pane: PaneId;
  tab: string;
  entry: Target;
  title: string;
  locale: Locale;
  t: Translate;
  openOffline(): void;
};

let nextToken = 0;

export function usePageDownload({
  account,
  tree,
  signedGuest,
  signed,
  grantsCurrent,
  visible,
  target,
  pane,
  tab,
  entry,
  title,
  locale,
  t,
  openOffline,
}: Options) {
  const controller = useDownloadQueue();
  const active = useSyncExternalStore(observeForeground, foreground);
  const allowed = active && visible && !account.recoveryPending && !account.deletionIntent && ["offline", "online", "connecting"].includes(account.state);
  const queue = allowed && target ? controller : undefined;
  const available = useSyncExternalStore(queue?.subscribe ?? idle, () => !!queue && queue.foregroundPause() !== "account");
  const id = target?.id;
  const projection = target?.projection;
  const grant = target?.grant;
  const row = useProjectedRow(account.identity, available ? queue : undefined, id, projection);
  const projected = row?.frame;
  // Snapshot equality is about this button. Unrelated progress, cache sizes and
  // newly allocated queue maps must not rerender AppShell or rebuild its menus.
  const snapshot = useMemo(() => {
    let last: ReturnType<typeof pageDownload>;
    let cached: (Pick<DownloadView, "catalog" | "catalogSpaces"> & Pick<ReturnType<typeof downloadHierarchy>, "nodes">) | undefined;
    return () => {
      if (!available || !queue || !id || !grant || queue.foregroundPause() === "account") return;
      const view = queue.getSnapshot();
      const { catalog, catalogSpaces } = view;
      // Use Settings' grant checks without subscribing to all database rows.
      // Byte progress reuses the same catalog and never walks the tree.
      if (cached?.catalog !== catalog || cached.catalogSpaces !== catalogSpaces) {
        const rows = projection && projected ? [{ ...projected, parentId: projection, after: null }] : [];
        const { nodes } = downloadHierarchy({ tree, rows }, view, signedGuest, t);
        cached = { catalog, catalogSpaces, nodes };
      }
      const next = pageDownload(view, { id, projection, grant }, cached.nodes);
      if (JSON.stringify(next) !== JSON.stringify(last)) last = next;
      return last;
    };
  }, [available, queue, id, projection, projected, grant, tree, signedGuest, t]);
  const state = useSyncExternalStore(queue?.subscribe ?? idle, snapshot);
  const exact = state?.exact;
  const inherited = state?.inherited;
  // Capture an opaque event identity, including a return to the same tab.
  // Progress changes leave the gesture valid, selection changes invalidate it.
  const authorized = !!state;
  const { issuer, instanceId, userId } = account.identity;
  const membership = tree.spaces.find(({ space }) => space.id === grant?.workspaceId)?.space;
  const permission = JSON.stringify([
    grant?.role,
    grant?.workspaceId,
    grant?.parentId,
    grant?.kind,
    grant?.pageType,
    grant?.tree?.section,
    grant?.tree?.sharedGrant,
    membership?.role,
    projected?.workspaceId,
    projected?.pageType,
  ]);
  const scope = useMemo(() => ({}), [issuer, instanceId, userId, queue, pane, tab, entry, id, projection, authorized, permission, signed]);
  const token = useMemo(() => String(++nextToken), [scope, exact, inherited]);
  const button = state && { ...downloadButton(state, title, t, locale), token };
  type Request = { scope: object; on: boolean; committed?: DownloadView["pins"] };
  const pending = useRef<Request | undefined>(undefined);
  const prompt = useRef<string | undefined>(undefined);
  const [announced, setAnnounced] = useState<string>();
  const live = useRef<{ token: string; grantsCurrent(): boolean } | undefined>(undefined);
  useLayoutEffect(() => {
    live.current = { token, grantsCurrent: () => grantsCurrent() && (!projection || !!row?.current()) };
    // pin() resolves at the SQLite write. Wait for the published selection
    // before accepting another toggle or announcing a result to this pane.
    if (pending.current?.scope !== scope) pending.current = undefined;
    if (pending.current && pending.current.on === exact) {
      pending.current = undefined;
      setAnnounced(token);
    }
    return () => {
      live.current = undefined;
    };
  }, [scope, token, exact, grantsCurrent, projection, row]);

  function valid() {
    if (live.current?.token !== token || !live.current.grantsCurrent() || !foreground() || !state) return false;
    const latest = snapshot();
    return latest && latest.exact === exact && latest.inherited === inherited;
  }

  function saving() {
    // Another window can undo the selection before React observes it.
    // Once a fresh pins list is published, that window's choice wins.
    const request = pending.current;
    return request && (!request.committed || request.committed === queue?.getSnapshot().pins);
  }

  async function toggle() {
    if (!queue || !id || !valid() || saving()) return;
    const request: Request = { scope, on: !exact };
    pending.current = request;
    try {
      await queue.pin({ kind: "page", id }, request.on);
      request.committed = queue.getSnapshot().pins;
    } catch {
      if (pending.current !== request) return;
      pending.current = undefined;
      if (valid()) Alert.alert(t("mobileDownloads.saveError"));
    }
  }

  async function retry() {
    if (!queue || !id) return;
    try {
      await queue.retry(id);
    } catch {
      if (valid()) Alert.alert(t("mobileDownloads.saveError"));
    }
  }

  function press(eventToken?: string, manage = false) {
    if (!button || !state || token !== eventToken || !valid()) return;
    if (manage) return openOffline();
    const problem = hasProblem(state);
    if (problem || (!exact && inherited)) {
      if (saving() || prompt.current === token) return;
      prompt.current = token;
      const choice = (run?: () => void) => () => {
        if (prompt.current !== token) return;
        prompt.current = undefined;
        if (valid()) run?.();
      };
      if (problem)
        return Alert.alert(title, [button.value, button.hint].filter(Boolean).join("\n\n"), [
          ...(state.supported ? [{ text: t("common.tryAgain"), onPress: choice(retry) }] : []),
          { text: button.manage, onPress: choice(openOffline) },
          ...(exact
            ? [{ text: t(inherited ? "mobilePageOffline.stop" : "mobileDownloads.unpin"), style: "destructive" as const, onPress: choice(toggle) }]
            : []),
          { text: t("common.cancel"), style: "cancel", onPress: choice() },
        ]);
      Alert.alert(title, button.value, [
        { text: t("mobilePageOffline.independent"), onPress: choice(toggle) },
        { text: button.manage, onPress: choice(openOffline) },
        { text: t("common.cancel"), style: "cancel", onPress: choice() },
      ]);
    } else void toggle();
  }
  // Announce the selection change once. Leave live progress to the button so
  // a toast cannot keep reporting "queued" after the page is already ready.
  const notice =
    announced === token && state && button
      ? {
          token,
          message: !exact
            ? t(inherited ? "mobilePageOffline.space" : "mobileDownloads.unpinHelp")
            : !state.supported
              ? button.value
              : t(inherited ? "mobilePageOffline.both" : "mobilePageOffline.selected"),
        }
      : undefined;
  return { button, press, notice };
}
