import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { ActivityIndicator, AppState, Pressable, StyleSheet, Text, View } from "react-native";
import { uuid } from "expo";
import type { AccountIdentity } from "../connection/types";
import { colors, syncStatus, type Scheme } from "../design/tokens";
import { useDownloadQueue, usePageReadiness } from "../downloads/context";
import type { Translate } from "../sidebar/model";
import type { SurfaceScope } from "../reuse/surface";
import { claimInkCommit, useInkChannel } from "./channel";
import { InkUpdateQueue, NativeFeed } from "./feed";
import type { InkCommit, InkItem, InkUpdate } from "./store";
import type { FileInkSync } from "./sync/annotations";
import { fileInkSync, INK_POLL_MS, isTransient, surfaceSync } from "./sync/runtime";
import { strokeItems, type SurfaceInkSync } from "./sync/surface";
import { PDFInkView, SurfaceInkView, type StudyTool } from "./views";

/**
 * Notebook, Whiteboard and File pages on iPad: the native PencilKit views with Apple's tool picker, fed by the
 * offline-first ink engines of ./sync. A finished gesture is journalled on this iPad before anything is sent; the
 * page pulls every five seconds while it is open and in front (SURFACE_SYNC.md "Change notification"). Saving is
 * silent, offline included: the page only speaks up when work could not be kept or cannot be sent without help.
 */

type PageProps = { identity: AccountIdentity; pageId: string; scheme: Scheme; t: Translate; focused?: boolean };
type SyncState = { offline: boolean; error?: string };

/** The strings of the tool picker's accessory and of undo, from the shared catalogue. `settles`: updates acknowledge commits. */
function paletteConfig(kind: "notebook" | "whiteboard" | "file", t: Translate, editable: boolean) {
  const labels = { undo: t("ink.undo"), redo: t("ink.redo"), fingerDrawing: t("ink.fingerDrawing"), undoDropped: t("ink.undoDropped") };
  return JSON.stringify({ kind, labels, editable, settles: true });
}

const unusedTool: StudyTool = { mode: "pen", color: "default", annotationColor: "blue", width: 2 };
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

function useResolved<T>(load: () => Promise<T>, deps: readonly unknown[]): { value?: T; error?: string } {
  const [state, setState] = useState<{ value?: T; error?: string }>({});
  useEffect(() => {
    let active = true;
    setState({});
    load().then(
      (value) => active && setState({ value }),
      (error: unknown) => active && setState({ error: message(error) }),
    );
    return () => {
      active = false;
    };
  }, deps);
  return state;
}

/** Pull and send now, then every five seconds while the app is in front. */
function useSyncLoop(sync: () => Promise<void>): [SyncState, () => void] {
  const [state, setState] = useState<SyncState>({ offline: false });
  const run = useCallback(() => {
    if (AppState.currentState !== "active") return;
    sync().then(
      () => setState((current) => (current.offline || current.error ? { offline: false } : current)),
      (error: unknown) => setState(isTransient(error) ? { offline: true } : { offline: false, error: message(error) }),
    );
  }, [sync]);
  useEffect(() => {
    run();
    const timer = setInterval(run, INK_POLL_MS);
    const subscription = AppState.addEventListener("change", (next) => next === "active" && run());
    return () => {
      clearInterval(timer);
      subscription.remove();
    };
  }, [run]);
  return [state, run];
}

type FeedOptions = {
  /** The engine's items for this view, read when it publishes and when a commit settles. */
  source: () => readonly InkItem[];
  subscribe: (listener: () => void) => () => void;
  /** Journals a commit's edits; resolves once they are durable on this iPad. Rejects with the message to show when the commit is not kept. */
  journal: (commit: InkCommit) => Promise<unknown>;
  onJournalled: () => void;
  /** A commit was not kept. Also called for a commit flushed after this view unmounted, while the page is open. */
  onError: (message: string) => void;
};

/**
 * What one mounted native view is told (./feed.ts), and where its commits go. The feed lives exactly as long as the
 * view: a remounted view (another sheet) starts from its own snapshot, never from another view's last update.
 * Every update not yet rendered is passed on in order, so an acknowledgement never hides a snapshot.
 *
 * The view's own commits win in what it shows until the engine has journalled or refused them: every snapshot of the
 * engine's items has them applied on top, so a pull that lands first never brings back an erased stroke or hides a
 * new one. Once journalled, the engine's items include them (queued operations apply over the server's items).
 */
function useInkFeed({ source, subscribe, journal, onJournalled, onError }: FeedOptions) {
  const [state] = useState(() => {
    const feed = new NativeFeed(() => uuid.v4(), source);
    const queue = new InkUpdateQueue();
    const first = feed.refresh();
    return { feed, queue, initial: first ? queue.push(first) : [] };
  });
  const { feed, queue } = state;
  const [updates, setUpdates] = useState<readonly InkUpdate[]>(state.initial);
  const push = useCallback((update: InkUpdate | undefined) => update && setUpdates(queue.push(update)), [queue]);
  useEffect(() => queue.delivered(updates), [queue, updates]);
  useEffect(() => {
    push(feed.refresh());
    return subscribe(() => push(feed.refresh()));
  }, [feed, subscribe, push]);

  const latest = useRef({ journal, onJournalled, onError });
  latest.current = { journal, onJournalled, onError };
  const onCommit = useCallback(
    (commit: InkCommit) => {
      feed.committed(commit);
      latest.current.journal(commit).then(
        () => {
          push(feed.settle(commit.id, false));
          latest.current.onJournalled();
        },
        (error: unknown) => {
          push(feed.settle(commit.id, true));
          latest.current.onError(message(error));
        },
      );
    },
    [feed, push],
  );
  // A commit flushed after this view unmounted: the journal alone keeps it, and the engine publishes it to every view
  // still mounted. A refusal is shown by the page if it is still open (another sheet) and logged either way.
  const keep = useCallback((commit: InkCommit) => {
    const { journal: write, onJournalled: sent, onError: refused } = latest.current;
    write(commit).then(sent, (error: unknown) => {
      console.warn("Ink flushed by a closed view was not kept", message(error));
      refused(message(error));
    });
  }, []);
  const channel = useInkChannel(keep, onCommit);
  // A commit can arrive twice: as the view's event and, when the view leaves the screen before JavaScript confirmed
  // it, again through the channel (InkViewModel.swift `detach`). Each is kept once.
  const live = useCallback(
    (commit: InkCommit) => {
      if (claimInkCommit(channel, commit.id)) onCommit(commit);
    },
    [channel, onCommit],
  );
  return { updates, onCommit: live, channel };
}

/**
 * A sync failure that retrying will not fix (not being offline or throttled), or operations the server refused.
 * Saving, syncing and being offline are never shown; they need nothing from the user.
 */
function Unsaved({ scheme, t, failed, error }: { scheme: Scheme; t: Translate; failed: number; error?: string }) {
  if (!failed && !error) return null;
  return (
    <View style={[styles.notice, { backgroundColor: colors.fillSecondary[scheme] }]} accessibilityRole="text" accessibilityHint={error}>
      <Text style={[styles.noticeText, { color: colors.labelSecondary[scheme] }]}>{t(failed ? "notebook.conflict" : "ink.notSynced")}</Text>
    </View>
  );
}

function Centered({ scheme, children }: { scheme: Scheme; children?: string }) {
  return (
    <View style={styles.center}>
      {children ? <Text style={[styles.message, { color: colors.labelSecondary[scheme] }]}>{children}</Text> : <ActivityIndicator />}
    </View>
  );
}

export function SurfaceInkPage({ board, ...props }: PageProps & { board: boolean }) {
  const { identity, pageId, scheme, t } = props;
  const engine = useResolved(() => surfaceSync(identity, pageId), [identity, pageId]);
  if (engine.error) return <Centered scheme={scheme}>{engine.error}</Centered>;
  if (!engine.value) return <Centered scheme={scheme}>{t(board ? "whiteboard.loading" : "notebook.loading")}</Centered>;
  return <SurfaceBody key={pageId} engine={engine.value} board={board} {...props} />;
}

function SurfaceBody({ engine, board, scheme, t, focused = true }: PageProps & { engine: SurfaceInkSync; board: boolean }) {
  const snapshot = useSyncExternalStore(engine.subscribe, engine.getSnapshot);
  const sync = useCallback(() => engine.sync(), [engine]);
  const [state, syncNow] = useSyncLoop(sync);
  const scopes = useMemo(() => snapshot.scopes.filter((scope) => scope.kind === (board ? "board" : "sheet")), [snapshot.scopes, board]);
  const [sheetId, setSheetId] = useState<string>();
  const index = Math.max(
    0,
    scopes.findIndex((scope) => scope.id === sheetId),
  );
  const scope = scopes[index];
  const [notice, setNotice] = useState<string>();
  const dark = scheme === "dark";

  if (!scope) {
    if (!snapshot.manifest && !state.offline && !state.error)
      return <Centered scheme={scheme}>{t(board ? "whiteboard.loading" : "notebook.loading")}</Centered>;
    return <Centered scheme={scheme}>{state.error ?? t(board ? "whiteboard.missing" : "notebook.offline")}</Centered>;
  }
  const count = strokeItems(snapshot.items, scope.id).length;
  return (
    <View style={[styles.page, { backgroundColor: board ? (dark ? "#18181b" : "#ffffff") : colors.fillSecondary[scheme] }]}>
      <SurfaceCanvas
        key={scope.id}
        engine={engine}
        scope={scope}
        board={board}
        dark={dark}
        focused={focused}
        palette={paletteConfig(board ? "whiteboard" : "notebook", t, snapshot.editable)}
        label={board ? t("whiteboard.label", { count }) : t("notebook.sheetOf", { index: index + 1, total: scopes.length })}
        onJournalled={syncNow}
        onError={setNotice}
      />
      <View style={styles.overlay} pointerEvents="box-none">
        <Unsaved scheme={scheme} t={t} failed={snapshot.failed} error={state.error} />
        {!snapshot.editable && (
          <View style={[styles.pill, { backgroundColor: syncStatus.syncing.background[scheme] }]}>
            <Text style={[styles.pillText, { color: syncStatus.syncing.label[scheme] }]}>{t(board ? "whiteboard.readOnlyRole" : "notebook.readOnlyRole")}</Text>
          </View>
        )}
        {notice && (
          <Pressable onPress={() => setNotice(undefined)} style={[styles.pill, { backgroundColor: syncStatus.failed.background[scheme] }]}>
            <Text style={[styles.pillText, { color: syncStatus.failed.label[scheme] }]}>{notice}</Text>
          </Pressable>
        )}
      </View>
      {!board && (
        <View style={[styles.sheets, { backgroundColor: colors.background[scheme] }]}>
          <SheetButton
            scheme={scheme}
            label="‹"
            accessibilityLabel={t("notebook.moveUp")}
            disabled={index === 0}
            onPress={() => setSheetId(scopes[index - 1]?.id)}
          />
          <Text style={[styles.sheetText, { color: colors.labelSecondary[scheme] }]}>{t("notebook.sheetOf", { index: index + 1, total: scopes.length })}</Text>
          <SheetButton
            scheme={scheme}
            label="›"
            accessibilityLabel={t("notebook.moveDown")}
            disabled={index >= scopes.length - 1}
            onPress={() => setSheetId(scopes[index + 1]?.id)}
          />
          {snapshot.editable && (
            <SheetButton
              scheme={scheme}
              label="+"
              accessibilityLabel={t("notebook.addSheet")}
              onPress={() =>
                engine.addSheet().then(
                  (id) => {
                    setSheetId(id);
                    syncNow();
                  },
                  (error: unknown) => setNotice(message(error)),
                )
              }
            />
          )}
        </View>
      )}
    </View>
  );
}

/** One sheet or the board: its own native view and feed, mounted again for another sheet. */
function SurfaceCanvas({
  engine,
  scope,
  board,
  dark,
  focused,
  palette,
  label,
  onJournalled,
  onError,
}: {
  engine: SurfaceInkSync;
  scope: SurfaceScope;
  board: boolean;
  dark: boolean;
  focused: boolean;
  palette: string;
  label: string;
  onJournalled: () => void;
  onError: (message: string) => void;
}) {
  const scopeId = scope.id;
  const source = useCallback(() => strokeItems(engine.getSnapshot().items, scopeId), [engine, scopeId]);
  const journal = useCallback((commit: InkCommit) => engine.commit(scopeId, commit.edits), [engine, scopeId]);
  const feed = useInkFeed({ source, subscribe: engine.subscribe, journal, onJournalled, onError });
  const sheet = board ? undefined : JSON.stringify({ ...(scope.paper ?? { kind: "blank" }), height: scope.height ?? 1414.2 });
  return (
    <SurfaceInkView
      style={styles.fill}
      board={board}
      tool={unusedTool}
      palette={palette}
      dark={dark}
      focused={focused}
      channel={feed.channel}
      update={feed.updates}
      {...(sheet ? { sheet } : {})}
      onGestureCommit={feed.onCommit}
      onError={onError}
      accessibilityLabel={label}
    />
  );
}

function SheetButton({
  scheme,
  label,
  accessibilityLabel,
  disabled,
  onPress,
}: {
  scheme: Scheme;
  label: string;
  accessibilityLabel: string;
  disabled?: boolean;
  onPress: () => void;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      accessibilityState={{ disabled }}
      disabled={disabled}
      onPress={onPress}
      style={[styles.sheetButton, { backgroundColor: colors.fillSecondary[scheme], opacity: disabled ? 0.4 : 1 }]}
    >
      <Text style={[styles.sheetButtonText, { color: colors.tint[scheme] }]}>{label}</Text>
    </Pressable>
  );
}

export function FileInkPage(props: PageProps) {
  const { identity, pageId, scheme } = props;
  const engine = useResolved(() => fileInkSync(identity, pageId), [identity, pageId]);
  if (engine.error) return <Centered scheme={scheme}>{engine.error}</Centered>;
  if (!engine.value) return <Centered scheme={scheme} />;
  return <FileBody key={pageId} engine={engine.value} {...props} />;
}

function FileBody({ engine, pageId, scheme, t, focused = true }: PageProps & { engine: FileInkSync }) {
  const snapshot = useSyncExternalStore(engine.subscribe, engine.getSnapshot);
  const sync = useCallback(() => engine.sync(), [engine]);
  const [state, syncNow] = useSyncLoop(sync);
  const queue = useDownloadQueue();
  const readiness = usePageReadiness(pageId);
  const [path, setPath] = useState<string | null>();
  const [notice, setNotice] = useState<string>();
  const fileId = snapshot.file?.id;

  useEffect(() => {
    void queue?.recordOpen(pageId).catch(() => undefined);
  }, [queue, pageId]);
  useEffect(() => {
    if (!queue || !fileId) return;
    let active = true;
    queue.readAsset(pageId, fileId).then(
      (found) => active && setPath(found),
      () => active && setPath(null),
    );
    return () => {
      active = false;
    };
  }, [queue, pageId, fileId, readiness]);

  if (!path) {
    const waiting = path === undefined || (readiness.status !== "ready" && readiness.status !== "stale" && !state.offline);
    return <Centered scheme={scheme}>{waiting ? undefined : t("mobileSidebar.notDownloadedMessage")}</Centered>;
  }
  return (
    <View style={styles.page}>
      <FileCanvas
        engine={engine}
        path={path}
        dark={scheme === "dark"}
        focused={focused}
        palette={paletteConfig("file", t, true)}
        onJournalled={syncNow}
        onError={setNotice}
      />
      <View style={styles.overlay} pointerEvents="box-none">
        <Unsaved scheme={scheme} t={t} failed={snapshot.failed} error={state.error} />
        {notice && (
          <Pressable onPress={() => setNotice(undefined)} style={[styles.pill, { backgroundColor: syncStatus.failed.background[scheme] }]}>
            <Text style={[styles.pillText, { color: syncStatus.failed.label[scheme] }]}>{notice}</Text>
          </Pressable>
        )}
      </View>
    </View>
  );
}

/** The PDF view and its feed, mounted together. */
function FileCanvas({
  engine,
  path,
  dark,
  focused,
  palette,
  onJournalled,
  onError,
}: {
  engine: FileInkSync;
  path: string;
  dark: boolean;
  focused: boolean;
  palette: string;
  onJournalled: () => void;
  onError: (message: string) => void;
}) {
  const source = useCallback(() => engine.getSnapshot().items, [engine]);
  const journal = useCallback((commit: InkCommit) => engine.commit(commit.edits), [engine]);
  const feed = useInkFeed({ source, subscribe: engine.subscribe, journal, onJournalled, onError });
  return (
    <PDFInkView
      style={styles.fill}
      localFile={"file://" + encodeURI(path)}
      page={0}
      tool={unusedTool}
      palette={palette}
      dark={dark}
      focused={focused}
      channel={feed.channel}
      update={feed.updates}
      onGestureCommit={feed.onCommit}
      onError={onError}
    />
  );
}

const styles = StyleSheet.create({
  page: { flex: 1, minHeight: 320 },
  fill: { flex: 1 },
  center: { flex: 1, minHeight: 240, alignItems: "center", justifyContent: "center", padding: 24 },
  message: { fontSize: 15, textAlign: "center" },
  overlay: { position: "absolute", top: 12, left: 12, right: 12, alignItems: "center", gap: 6 },
  pill: { paddingHorizontal: 12, paddingVertical: 6, borderRadius: 999 },
  notice: { alignSelf: "flex-end", paddingHorizontal: 10, paddingVertical: 4, borderRadius: 999 },
  noticeText: { fontSize: 12 },
  pillText: { fontSize: 13, fontWeight: "600" },
  sheets: { flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 10, paddingVertical: 8 },
  sheetText: { fontSize: 13, fontVariant: ["tabular-nums"], minWidth: 96, textAlign: "center" },
  sheetButton: { minWidth: 44, minHeight: 44, borderRadius: 22, alignItems: "center", justifyContent: "center" },
  sheetButtonText: { fontSize: 20, fontWeight: "600" },
});
