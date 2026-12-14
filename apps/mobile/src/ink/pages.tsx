import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { ActivityIndicator, AppState, Pressable, StyleSheet, Text, View } from "react-native";
import { uuid } from "expo";
import type { AccountIdentity } from "../connection/types";
import { colors, syncStatus, type Scheme } from "../design/tokens";
import { useDownloadQueue, usePageReadiness } from "../downloads/context";
import type { Translate } from "../sidebar/model";
import { applyInkUpdate, type InkCommit, type InkItem, type InkTarget, type InkUpdate } from "./store";
import type { FileInkSync } from "./sync/annotations";
import { fileInkSync, INK_POLL_MS, isTransient, surfaceSync } from "./sync/runtime";
import { strokeItems, type SurfaceInkSync } from "./sync/surface";
import { PDFInkView, SurfaceInkView, type StudyTool } from "./views";

/**
 * Notebook, Whiteboard and File pages on iPad: the native PencilKit views with the floating palette, fed by the
 * offline-first ink engines of ./sync. A finished gesture is journalled on this iPad before anything is sent; the
 * page pulls every five seconds while it is open and in front (SURFACE_SYNC.md "Change notification").
 */

type PageProps = { identity: AccountIdentity; pageId: string; scheme: Scheme; t: Translate };
type SyncState = { offline: boolean; error?: string };

/** The palette's strings, from the shared catalogue (the web's toolbar wording). */
function paletteLabels(t: Translate) {
  return {
    tools: t("ink.tools"),
    pen: t("ink.pen"),
    highlighter: t("ink.highlighter"),
    eraser: t("ink.eraser"),
    eraserStroke: t("ink.eraserStroke"),
    eraserPrecise: t("ink.eraserPrecise"),
    undo: t("ink.undo"),
    redo: t("ink.redo"),
    thickness: t("ink.thickness"),
    width: t("ink.width", { n: "{n}" }),
    fingerDrawing: t("ink.fingerDrawing"),
    more: t("notebook.more"),
    colorBlack: t("ink.colorBlack"),
    colorBlue: t("ink.colorBlue"),
    colorRed: t("ink.colorRed"),
    colorGreen: t("ink.colorGreen"),
    colorPurple: t("ink.colorPurple"),
    colorOrange: t("ink.colorOrange"),
    colorYellow: t("ink.colorYellow"),
    colorPink: t("ink.colorPink"),
    undoDropped: t("ink.undoDropped"),
  };
}

const unusedTool: StudyTool = { mode: "pen", color: "default", annotationColor: "blue", width: 2 };

function useResolved<T>(load: () => Promise<T>, deps: readonly unknown[]): { value?: T; error?: string } {
  const [state, setState] = useState<{ value?: T; error?: string }>({});
  useEffect(() => {
    let active = true;
    setState({});
    load().then(
      (value) => active && setState({ value }),
      (error: unknown) => active && setState({ error: error instanceof Error ? error.message : String(error) }),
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
      (error: unknown) => setState(isTransient(error) ? { offline: true } : { offline: false, error: error instanceof Error ? error.message : String(error) }),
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

/**
 * What the native view shows. Remote changes go to it as a whole snapshot, but only when its list differs from the
 * one the view already holds after its own commits, so a stroke does not flash when the engine echoes it.
 */
function useNativeFeed(target: InkTarget, items: readonly InkItem[]) {
  const shown = useRef<readonly InkItem[]>([]);
  const [update, setUpdate] = useState<InkUpdate>();
  const signature = items.map(({ id }) => id).join(",");
  useEffect(() => {
    if (shown.current.map(({ id }) => id).join(",") === signature && update) return;
    shown.current = items;
    setUpdate({ id: uuid.v4(), clear: true, edits: [{ items }] });
  }, [signature]);
  const committed = useCallback(
    (commit: InkCommit) => {
      shown.current = applyInkUpdate(target, shown.current, commit);
    },
    [target],
  );
  const reset = useCallback(() => {
    shown.current = items;
    setUpdate({ id: uuid.v4(), clear: true, edits: [{ items }] });
  }, [items]);
  return { update, committed, reset };
}

function Status({ scheme, t, state, pending, failed }: { scheme: Scheme; t: Translate; state: SyncState; pending: number; failed: number }) {
  const kind = state.error || failed ? "failed" : state.offline ? "offline" : pending ? "syncing" : undefined;
  if (!kind) return null;
  const label = state.error ?? (failed ? t("notebook.conflict") : state.offline ? t("notebook.offline") : t("notebook.saving"));
  return (
    <View style={[styles.pill, { backgroundColor: syncStatus[kind].background[scheme] }]} accessibilityRole="text" accessibilityLiveRegion="polite">
      <Text style={[styles.pillText, { color: syncStatus[kind].label[scheme] }]}>{label}</Text>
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

function SurfaceBody({ engine, board, scheme, t }: PageProps & { engine: SurfaceInkSync; board: boolean }) {
  const snapshot = useSyncExternalStore(engine.subscribe, engine.getSnapshot);
  const sync = useCallback(() => engine.sync(), [engine]);
  const [state, syncNow] = useSyncLoop(sync);
  const [loaded, setLoaded] = useState(false);
  useEffect(() => {
    void engine.load().then(() => setLoaded(true));
  }, [engine]);
  const scopes = useMemo(() => snapshot.scopes.filter((scope) => scope.kind === (board ? "board" : "sheet")), [snapshot.scopes, board]);
  const [sheetId, setSheetId] = useState<string>();
  const index = Math.max(
    0,
    scopes.findIndex((scope) => scope.id === sheetId),
  );
  const scope = scopes[index];
  const items = useMemo(() => (scope ? strokeItems(snapshot.items, scope.id) : []), [snapshot.items, scope]);
  const feed = useNativeFeed("sheet", items);
  const [message, setMessage] = useState<string>();
  const dark = scheme === "dark";

  const onCommit = useCallback(
    (commit: InkCommit) => {
      if (!scope) return;
      feed.committed(commit);
      engine.commit(scope.id, commit.edits).then(syncNow, (error: unknown) => {
        setMessage(error instanceof Error ? error.message : String(error));
        feed.reset();
      });
    },
    [engine, scope, feed, syncNow],
  );

  if (!scope) {
    if (!loaded || (!snapshot.manifest && !state.offline && !state.error))
      return <Centered scheme={scheme}>{t(board ? "whiteboard.loading" : "notebook.loading")}</Centered>;
    return <Centered scheme={scheme}>{state.error ?? t(board ? "whiteboard.missing" : "notebook.offline")}</Centered>;
  }
  const kind = board ? "whiteboard" : "notebook";
  const palette = JSON.stringify({ kind, labels: paletteLabels(t), editable: snapshot.editable });
  const sheet = board ? undefined : JSON.stringify({ ...(scope.paper ?? { kind: "blank" }), height: scope.height ?? 1414.2 });
  return (
    <View style={[styles.page, { backgroundColor: board ? (dark ? "#18181b" : "#ffffff") : colors.fillSecondary[scheme] }]}>
      <SurfaceInkView
        key={board ? "board" : scope.id}
        style={styles.fill}
        board={board}
        tool={unusedTool}
        palette={palette}
        dark={dark}
        update={feed.update}
        {...(sheet ? { sheet } : {})}
        onGestureCommit={onCommit}
        onError={setMessage}
        accessibilityLabel={board ? t("whiteboard.label", { count: items.length }) : t("notebook.sheetOf", { index: index + 1, total: scopes.length })}
      />
      <View style={styles.overlay} pointerEvents="box-none">
        <Status scheme={scheme} t={t} state={state} pending={snapshot.pending} failed={snapshot.failed} />
        {!snapshot.editable && (
          <View style={[styles.pill, { backgroundColor: syncStatus.syncing.background[scheme] }]}>
            <Text style={[styles.pillText, { color: syncStatus.syncing.label[scheme] }]}>{t(board ? "whiteboard.readOnlyRole" : "notebook.readOnlyRole")}</Text>
          </View>
        )}
        {message && (
          <Pressable onPress={() => setMessage(undefined)} style={[styles.pill, { backgroundColor: syncStatus.failed.background[scheme] }]}>
            <Text style={[styles.pillText, { color: syncStatus.failed.label[scheme] }]}>{message}</Text>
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
                  (error: unknown) => setMessage(error instanceof Error ? error.message : String(error)),
                )
              }
            />
          )}
        </View>
      )}
    </View>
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

function FileBody({ engine, pageId, scheme, t }: PageProps & { engine: FileInkSync }) {
  const snapshot = useSyncExternalStore(engine.subscribe, engine.getSnapshot);
  const sync = useCallback(() => engine.sync(), [engine]);
  const [state, syncNow] = useSyncLoop(sync);
  const queue = useDownloadQueue();
  const readiness = usePageReadiness(pageId);
  const [path, setPath] = useState<string | null>();
  const [message, setMessage] = useState<string>();
  const feed = useNativeFeed("pdf", snapshot.items);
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

  const onCommit = useCallback(
    (commit: InkCommit) => {
      feed.committed(commit);
      engine.commit(commit.edits).then(syncNow, (error: unknown) => {
        setMessage(error instanceof Error ? error.message : String(error));
        feed.reset();
      });
    },
    [engine, feed, syncNow],
  );

  if (!path) {
    const waiting = path === undefined || (readiness.status !== "ready" && readiness.status !== "stale" && !state.offline);
    return <Centered scheme={scheme}>{waiting ? undefined : t("mobileSidebar.notDownloadedMessage")}</Centered>;
  }
  return (
    <View style={styles.page}>
      <PDFInkView
        style={styles.fill}
        localFile={"file://" + encodeURI(path)}
        page={0}
        tool={unusedTool}
        palette={JSON.stringify({ kind: "file", labels: paletteLabels(t), editable: true })}
        dark={scheme === "dark"}
        update={feed.update}
        onGestureCommit={onCommit}
        onError={setMessage}
      />
      <View style={styles.overlay} pointerEvents="box-none">
        <Status scheme={scheme} t={t} state={state} pending={snapshot.pending} failed={snapshot.failed} />
        {message && (
          <Pressable onPress={() => setMessage(undefined)} style={[styles.pill, { backgroundColor: syncStatus.failed.background[scheme] }]}>
            <Text style={[styles.pillText, { color: syncStatus.failed.label[scheme] }]}>{message}</Text>
          </Pressable>
        )}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  page: { flex: 1, minHeight: 320 },
  fill: { flex: 1 },
  center: { flex: 1, minHeight: 240, alignItems: "center", justifyContent: "center", padding: 24 },
  message: { fontSize: 15, textAlign: "center" },
  overlay: { position: "absolute", top: 12, left: 12, right: 12, alignItems: "center", gap: 6 },
  pill: { paddingHorizontal: 12, paddingVertical: 6, borderRadius: 999 },
  pillText: { fontSize: 13, fontWeight: "600" },
  sheets: { flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 10, paddingVertical: 8 },
  sheetText: { fontSize: 13, fontVariant: ["tabular-nums"], minWidth: 96, textAlign: "center" },
  sheetButton: { minWidth: 44, minHeight: 44, borderRadius: 22, alignItems: "center", justifyContent: "center" },
  sheetButtonText: { fontSize: 20, fontWeight: "600" },
});
