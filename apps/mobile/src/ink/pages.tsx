import { useInkRecoveryAdmission } from "../teams/recovery/admission";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { PageAction } from "../design/PageAction";
import { usePageInset } from "../shell/GutterFrame";
import { ActivityIndicator, AppState, Pressable, StyleSheet, Text, View } from "react-native";
import { uuid } from "expo";
import { accountKey, type AccountIdentity } from "../connection/types";
import { colors, layout, syncStatus, type Scheme } from "../design/tokens";
import { ReaderActions, usePageReader } from "../downloads/ReaderActions";
import { pauses } from "../downloads/messages";
import type { InkReadGuard } from "../downloads/queue";
import { DownloadFenced } from "../downloads/store";
import type { MessageKey } from "../reuse/i18n";
import type { Translate } from "../sidebar/model";
import type { SurfaceScope } from "../reuse/surface";
import { claimInkCommit, useInkChannel, type RetainInkChannel } from "./channel";
import { InkUpdateQueue, NativeFeed } from "./feed";
import type { InkCommit, InkItem, InkUpdate } from "./store";
import type { FileInkSync } from "./sync/annotations";
import { fileInkSync, INK_POLL_MS, surfaceSync } from "./sync/runtime";
import { quietSyncError, strokeItems, type SurfaceInkSync } from "./sync/surface";
import { PDFInkView, SurfaceInkView, type StudyTool } from "./views";
import { NotebookSheets } from "./NotebookSheets";
import type { NativePDFReaderProps } from "../../modules/study-ink";
import { PdfFindBar } from "./navigation/PdfFindBar";
import { PdfOutlineSheet } from "./navigation/PdfOutlineSheet";
import { usePdfNavigation } from "./navigation/usePdfNavigation";
import { TextMarkPopover, useTextMarks } from "./marks/TextMarks";
import { TextToolbar, useTextTool } from "./objects/useTextTool";

/**
 * Notebook, Whiteboard and File pages on iPad: the native PencilKit views with Apple's tool picker, fed by the
 * offline-first ink engines of ./sync. A pane hydrates its cached state and refreshes while the server is reachable.
 */

type PageProps = { identity: AccountIdentity; pageId: string; scheme: Scheme; t: Translate; focused?: boolean };
type InkEngine = SurfaceInkSync | FileInkSync;

/** The canvas fills the pane, but its controls keep to the page's gutter like the rest of the page's chrome. */
function useOverlayInset() {
  const inset = usePageInset();
  return inset ? { left: inset, right: inset } : undefined;
}

/** The strings of the tool picker's accessory and of undo, from the shared catalogue. `settles`: updates acknowledge commits. */
function paletteConfig(kind: "notebook" | "whiteboard" | "file", t: Translate, editable: boolean) {
  const labels = { undo: t("ink.undo"), redo: t("ink.redo"), fingerDrawing: t("ink.fingerDrawing"), undoDropped: t("ink.undoDropped") };
  return JSON.stringify({ kind, labels, editable, settles: true });
}

const unusedTool: StudyTool = { mode: "pen", color: "default", annotationColor: "blue", width: 2 };
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

function useLocalEngine<T extends InkEngine>(open: (identity: AccountIdentity, pageId: string) => Promise<T>, { identity, pageId }: PageProps) {
  const [revision, retry] = useState(0);
  const key = JSON.stringify([accountKey(identity), pageId, revision]);
  const [state, setState] = useState<{ key: string; value?: T; error?: string }>();
  useEffect(() => {
    let active = true;
    let detach: (() => void) | undefined;
    open(identity, pageId)
      .then(async (engine) => {
        if (!active) return;
        const check = () => {
          if (active && engine.access.retired) retry((n) => n + 1);
        };
        detach = engine.subscribe(check);
        if (engine.access.retired) return check();
        await engine.load();
        if (!active || engine.access.retired) return;
        setState({ key, value: engine });
      })
      .catch((error: unknown) => active && setState({ key, error: message(error) }));
    return () => {
      active = false;
      detach?.();
    };
  }, [open, key]);
  // Never render the preceding engine with a new pane's props, even for one commit.
  return state?.key === key && !state.value?.access.retired ? state : { key };
}

const subscribeEmpty = () => () => {};

type PageReader = ReturnType<typeof usePageReader>;

function useSyncLoop(engine: InkEngine, kind: "file" | "notebook" | "whiteboard", reader: PageReader) {
  const { pageId } = engine;
  const { queue } = reader;
  const supported = useSyncExternalStore(queue?.subscribe ?? subscribeEmpty, () => queue?.getSnapshot().supportedBodies.has(kind));
  const pinned = useSyncExternalStore(queue?.subscribe ?? subscribeEmpty, () => queue?.inkPolicy(pageId, kind) === "pinned");
  const [error, setError] = useState<string>();
  const [issue, setIssue] = useState<MessageKey>();
  const pane = useMemo<{ active: boolean; reading?: InkReadGuard; reads: Set<InkReadGuard> }>(
    () => ({ active: false, reads: new Set() }),
    [engine, queue, kind],
  );
  const [loading, setLoading] = useState<InkReadGuard>();
  const busy = useSyncExternalStore(queue?.subscribe ?? subscribeEmpty, () => loading?.isCurrent() ?? false);
  useLayoutEffect(() => {
    pane.active = true;
    return () => {
      pane.active = false;
      // An explicit Load can be waiting on this pane's earlier pin poll.
      for (const guard of pane.reads) guard.close();
      pane.reads.clear();
      pane.reading = undefined;
    };
  }, [pane]);

  // A detached view still owns its journal. Only pending work can start a send.
  const syncNow = useCallback(() => {
    if (AppState.currentState !== "active" || queue?.foregroundPause() === "offline" || !engine.getSnapshot().pending) return;
    void engine.sync().then(
      () => setError(undefined),
      (error: unknown) => setError(quietSyncError(error) ? undefined : message(error)),
    );
  }, [engine, queue]);

  const read = useCallback(
    async (explicit: boolean) => {
      if (!pane.active || engine.access.retired || AppState.currentState !== "active" || !queue) return;
      // A poll may have joined another pane's now-cancelled read. Let the
      // engine decide whether an explicit Load can still share that pass.
      if (pane.reading?.isCurrent()) return;
      const policy = queue.inkPolicy(pageId, kind);
      if (policy !== "pinned" && policy !== "manual") {
        if (explicit) setIssue(pauses[policy]);
        return;
      }
      if (explicit) setIssue(undefined);
      let guard: InkReadGuard | undefined;
      try {
        guard = queue.inkReadGuard(pageId, kind, !explicit && policy === "pinned", () => pane.active && AppState.currentState === "active");
        pane.reads.add(guard);
        pane.reading = guard;
        if (explicit) setLoading(guard);
        const start = await guard.beforeSend();
        await start(engine.refresh.bind(engine, guard));
      } catch (error) {
        if (pane.active && explicit && (!guard || (pane.reading === guard && guard.isCurrent()))) {
          const policy = queue.inkPolicy(pageId, kind);
          setIssue(
            policy !== "manual" && policy !== "pinned"
              ? pauses[policy]
              : error instanceof DownloadFenced
                ? "mobileDownloads.accountPaused"
                : "mobileDownloads.networkError",
          );
        }
      } finally {
        if (guard) {
          pane.reads.delete(guard);
          guard.close();
        }
        if (guard && pane.reading === guard) {
          pane.reading = undefined;
          if (pane.active && explicit) setLoading(undefined);
        }
      }
    },
    [engine, pane, queue, pageId, kind],
  );

  useEffect(() => {
    const run = () => {
      if (engine.getSnapshot().pending) syncNow();
      else if (!reader.pause && (pinned || !supported || reader.readiness.status === "ready" || reader.readiness.status === "stale")) void read(false);
    };
    run();
    const timer = setInterval(run, INK_POLL_MS);
    const subscription = AppState.addEventListener("change", (next) => next === "active" && run());
    return () => {
      clearInterval(timer);
      subscription.remove();
    };
  }, [engine, pinned, read, reader.pause, reader.readiness.status, supported, syncNow]);
  return { reader, syncNow, error, issue, busy, load: () => void read(true) };
}

function InkAction({ state, scheme, t, missing }: Pick<PageProps, "scheme" | "t"> & { state: ReturnType<typeof useSyncLoop>; missing?: boolean }) {
  const label = t("mobileTracker.refresh");
  return (
    <View style={[styles.action, { alignSelf: missing ? "center" : "flex-end", backgroundColor: colors.background[scheme] }]}>
      {missing ? <ReaderActions reader={state.reader} /> : (
        <PageAction scheme={scheme} symbol="arrow.clockwise" label={label}
          disabled={state.busy || !state.reader.queue || !!state.reader.pause} onPress={state.load} />
      )}
      {state.issue && <Text style={{ color: colors.labelSecondary[scheme] }}>{t(state.issue)}</Text>}
    </View>
  );
}

type FeedOptions = {
  retain?: RetainInkChannel;
  /** The engine's items for this view, read when it publishes and when a commit settles. */
  source: () => readonly InkItem[];
  subscribe: (listener: () => void) => () => void;
  /** Journals a commit's edits; resolves once they are durable on this iPad. Rejects with the message to show when the commit is not kept. */
  journal: (commit: InkCommit) => Promise<unknown>;
  onJournalled: () => void;
  /** A commit was not kept. Also called for a commit flushed after this view unmounted, while the page is open. */
  onError: (message: string) => void;
  /** Takes a commit that is not ink (a text journalled as the view left the screen, ./objects): true when it did. */
  other?: (commit: InkCommit) => boolean;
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
function useInkFeed({ source, subscribe, journal, onJournalled, onError, retain, other }: FeedOptions) {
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

  const latest = useRef({ journal, onJournalled, onError, other });
  latest.current = { journal, onJournalled, onError, other };
  const onCommit = useCallback(
    (commit: InkCommit) => {
      if (latest.current.other?.(commit)) return;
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
    if (latest.current.other?.(commit)) return;
    const { journal: write, onJournalled: sent, onError: refused } = latest.current;
    write(commit).then(sent, (error: unknown) => {
      console.warn("Ink flushed by a closed view was not kept", message(error));
      refused(message(error));
    });
  }, []);
  const channel = useInkChannel(keep, onCommit, retain);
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
  const { scheme, t } = props;
  // Retain a downloaded base before the asynchronous engine hydration.
  const reader = usePageReader(props.pageId);
  const engine = useLocalEngine(surfaceSync, props);
  if (engine.error) return <Centered scheme={scheme}>{engine.error}</Centered>;
  if (!engine.value) return <Centered scheme={scheme}>{t(board ? "whiteboard.loading" : "notebook.loading")}</Centered>;
  return <SurfaceBody key={engine.key} reader={reader} engine={engine.value} board={board} {...props} />;
}

function SurfaceBody({ engine, reader, board, scheme, t, identity, focused = true }: PageProps & { engine: SurfaceInkSync; reader: PageReader; board: boolean }) {
  const overlayInset = useOverlayInset();
  const snapshot = useSyncExternalStore(engine.subscribe, engine.getSnapshot);
  const state = useSyncLoop(engine, board ? "whiteboard" : "notebook", reader);
  const scopes = useMemo(() => snapshot.scopes.filter((scope) => scope.kind === (board ? "board" : "sheet")), [snapshot.scopes, board]);
  const [sheetId, setSheetId] = useState<string>();
  // A sheet deleted or moved away on another device leaves the person where they were, not on the first sheet.
  const place = useRef(0);
  const found = scopes.findIndex((scope) => scope.id === sheetId);
  const index = found >= 0 ? found : Math.max(0, Math.min(place.current, scopes.length - 1));
  place.current = index;
  const scope = scopes[index];
  const [notice, setNotice] = useState<string>();
  // Text mode stays on from sheet to sheet, and goes when the page can no longer be changed.
  const [textMode, setTextMode] = useState(false);
  const dark = scheme === "dark";
  const [overview, setOverview] = useState(false);

  if (!scope) {
    return (
      <View style={styles.center}>
        {state.error && <Text style={{ color: colors.labelSecondary[scheme] }}>{state.error}</Text>}
        <InkAction state={state} scheme={scheme} t={t} missing />
      </View>
    );
  }
  const count = strokeItems(snapshot.items, scope.id).length;
  const incomplete = snapshot.incompleteSheets.includes(scope.id);
  return (
    <View style={[styles.page, { backgroundColor: board ? (dark ? "#18181b" : "#ffffff") : colors.fillSecondary[scheme] }]}>
      {/* Above the sheet: the floating tool palette covers the bottom edge. */}
      {!board && (
        <NotebookSheets
          engine={engine}
          snapshot={snapshot}
          sheets={scopes}
          index={index}
          editable={snapshot.editable}
          scheme={scheme}
          t={t}
          onSelect={setSheetId}
          onChanged={state.syncNow}
          onError={setNotice}
          onOverview={setOverview}
        />
      )}
      <View style={styles.body}>
        <SurfaceCanvas
          key={scope.id}
          queue={reader.queue}
          engine={engine}
          identity={identity}
          scope={scope}
          recoveryEnabled={snapshot.editable && !incomplete}
          board={board}
          dark={dark}
          focused={focused && !overview}
          palette={paletteConfig(board ? "whiteboard" : "notebook", t, snapshot.editable && !incomplete)}
          label={board ? t("whiteboard.label", { count }) : t("notebook.sheetOf", { index: index + 1, total: scopes.length })}
          onJournalled={state.syncNow}
          onError={setNotice}
          textMode={board && textMode && snapshot.editable && !incomplete}
          textsEditable={board && snapshot.editable && !incomplete}
          onRequestTextMode={() => setTextMode(true)}
          scheme={scheme}
          t={t}
          inset={overlayInset}
        />
        <View style={[styles.overlay, overlayInset]} pointerEvents="box-none">
          <View style={styles.fileTools} pointerEvents="box-none">
            {/* Text mode on Whiteboards only: the browser's Notebook has no text tool and draws texts as dashed boxes,
                so a Notebook sheet shows the texts it has without offering to make or edit any. */}
            {board && snapshot.editable && !incomplete && (
              <View style={[styles.readerActions, { backgroundColor: colors.background[scheme] }]}>
                <PageAction
                  scheme={scheme}
                  symbol="square.on.circle"
                  label={t("whiteboard.toolbar")}
                  hint={t("ink.objectModeHint")}
                  selected={textMode}
                  onPress={() => setTextMode((on) => !on)}
                />
              </View>
            )}
            <InkAction state={state} scheme={scheme} t={t} missing={incomplete} />
          </View>
          <Unsaved scheme={scheme} t={t} failed={snapshot.failed} error={state.error} />
          {(incomplete || !snapshot.editable) && (
            <View style={[styles.pill, { backgroundColor: syncStatus.syncing.background[scheme] }]}>
              <Text style={[styles.pillText, { color: syncStatus.syncing.label[scheme] }]}>
                {t(incomplete ? "ink.incompleteSheet" : snapshot.unsupported ? "mobileNotebook.newerVersion" : board ? "whiteboard.readOnlyRole" : "notebook.readOnlyRole")}
              </Text>
            </View>
          )}
          {notice && (
            <Pressable onPress={() => setNotice(undefined)} style={[styles.pill, { backgroundColor: syncStatus.failed.background[scheme] }]}>
              <Text style={[styles.pillText, { color: syncStatus.failed.label[scheme] }]}>{notice}</Text>
            </Pressable>
          )}
        </View>
      </View>
    </View>
  );
}

/** One sheet or the board: its own native view and feed, mounted again for another sheet. */
function SurfaceCanvas({
  queue,
  engine,
  scope,
  recoveryEnabled,
  identity,
  board,
  dark,
  focused,
  palette,
  label,
  onJournalled,
  onError,
  textMode,
  textsEditable,
  onRequestTextMode,
  scheme,
  t,
  inset,
}: {
  queue: PageReader["queue"];
  engine: SurfaceInkSync;
  scope: SurfaceScope;
  recoveryEnabled: boolean;
  identity: AccountIdentity;
  board: boolean;
  dark: boolean;
  focused: boolean;
  palette: string;
  label: string;
  onJournalled: () => void;
  onError: (message: string) => void;
  textMode: boolean;
  textsEditable: boolean;
  onRequestTextMode: () => void;
  scheme: Scheme;
  t: Translate;
  inset?: { left: number; right: number };
}) {
  const scopeId = scope.id;
  const source = useCallback(() => strokeItems(engine.getSnapshot().items, scopeId), [engine, scopeId]);
  const epoch = engine.getSnapshot().manifest?.epoch;
  const admit = useInkRecoveryAdmission(identity, engine.pageId, epoch && { kind: "surface", ...epoch, scope: scopeId }, focused && recoveryEnabled);
  const journal = (commit: InkCommit) => engine.commit(scopeId, commit.edits, admit(commit));
  const retain = useCallback<RetainInkChannel>(() => {
    const lease = queue?.openReader(engine.pageId);
    return () => {
      if (lease) void engine.gesturesSettled().then(lease.close);
    };
  }, [queue, engine]);
  // A text journalled as the view left the screen comes through the channel (InkViews.swift `textIntent`).
  const texts = useRef<((json: string) => void) | undefined>(undefined);
  const other = useCallback((commit: InkCommit) => {
    const text = (commit as InkCommit & { text?: unknown }).text;
    if (typeof text !== "string") return false;
    texts.current?.(text);
    return true;
  }, []);
  const feed = useInkFeed({ source, subscribe: engine.subscribe, journal, onJournalled, onError, retain, other });
  const tool = useTextTool({ engine, scopeId, dark, t, channel: feed.channel, mode: textMode, editable: textsEditable, onNotice: onError, onJournalled, onRequestEdit: onRequestTextMode });
  texts.current = tool.fromChannel;
  const sheet = board ? undefined : JSON.stringify({ ...(scope.paper ?? { kind: "blank" }), height: scope.height ?? 1414.2 });
  return (
    <View style={styles.fill}>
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
        {...tool.viewProps}
        onGestureCommit={feed.onCommit}
        onError={onError}
        accessibilityLabel={label}
      />
      {textMode && (
        <View style={[styles.textTools, inset && { left: inset.left }]} pointerEvents="box-none">
          <TextToolbar tool={tool} scheme={scheme} t={t} />
        </View>
      )}
    </View>
  );
}

export function FileInkPage(props: PageProps) {
  const { scheme } = props;
  const engine = useLocalEngine(fileInkSync, props);
  if (engine.error) return <Centered scheme={scheme}>{engine.error}</Centered>;
  if (!engine.value) return <Centered scheme={scheme} />;
  return <FileBody key={engine.key} engine={engine.value} {...props} />;
}

function FileBody({ engine, pageId, scheme, t, identity, focused = true }: PageProps & { engine: FileInkSync }) {
  const overlayInset = useOverlayInset();
  const snapshot = useSyncExternalStore(engine.subscribe, engine.getSnapshot);
  const state = useSyncLoop(engine, "file", usePageReader(pageId));
  const { reader } = state;
  const { queue, readiness } = reader;
  const [local, setLocal] = useState<{ queue: typeof queue; file: typeof snapshot.file; path: string | null }>();
  const [notice, setNotice] = useState<string>();
  const file = snapshot.file;

  const path = local && local.queue === queue && local.file === file ? local.path : null;
  const localFile = path ? "file://" + encodeURI(path) : null;
  const navigation = usePdfNavigation(localFile);
  const textMarks = useSyncExternalStore(engine.subscribe, engine.getMarks);
  const marks = useTextMarks(engine, textMarks, t, setNotice);
  // The find bar's lower edge over the PDF view (both start at the page's top), for scrolling matches out from under it.
  const [overlayTop, setOverlayTop] = useState(0);
  const [findBottom, setFindBottom] = useState(0);
  const { setFindCovers } = navigation;
  useEffect(() => setFindCovers(navigation.find.open && findBottom > 0 ? overlayTop + findBottom : 0), [setFindCovers, navigation.find.open, overlayTop, findBottom]);
  useEffect(() => {
    if (!queue || !file) return;
    let active = true;
    engine.localPath(file, () => queue.readAsset(pageId, file.id, file.sha256)).then(
      (found) => active && setLocal({ queue, file, path: found }),
      () => active && setLocal({ queue, file, path: null }),
    );
    return () => {
      active = false;
    };
  }, [engine, queue, pageId, file, readiness]);

  if (!path) {
    if (!queue) return <Centered scheme={scheme}>{t("mobileDownloads.accountPaused")}</Centered>;
    return (
      <View style={styles.center}>
        <ReaderActions reader={reader} />
        {state.issue && <Text style={{ color: colors.labelSecondary[scheme] }}>{t(state.issue)}</Text>}
        {state.error && <Text style={{ color: colors.labelSecondary[scheme] }}>{state.error}</Text>}
      </View>
    );
  }
  return (
    <View style={styles.page}>
      <FileCanvas
        key={path}
        engine={engine}
        identity={identity}
        localFile={localFile!}
        dark={scheme === "dark"}
        // The outline sheet covers the page: the canvas lets go of the tool picker, which would sit over the sheet.
        // So does a page whose unsent ink is locked, which is read-only.
        focused={focused && !navigation.outlineOpen && !engine.access.locked}
        palette={paletteConfig("file", t, true)}
        reader={{ ...navigation.viewProps, ...marks.viewProps }}
        onJournalled={state.syncNow}
        onError={setNotice}
      />
      <TextMarkPopover state={marks} scheme={scheme} t={t} />
      <View style={[styles.overlay, overlayInset]} pointerEvents="box-none" onLayout={({ nativeEvent }) => setOverlayTop(nativeEvent.layout.y)}>
        <View style={styles.fileTools} pointerEvents="box-none">
          {/* Outline and Find read the local PDF only, so they work offline. */}
          <View style={[styles.readerActions, { backgroundColor: colors.background[scheme] }]}>
            {navigation.rows.length > 0 && (
              <PageAction scheme={scheme} symbol="list.bullet.indent" label={t("reader.outline")} onPress={() => navigation.setOutlineOpen(true)} />
            )}
            <PageAction
              scheme={scheme}
              symbol="magnifyingglass"
              label={t("reader.find")}
              selected={navigation.find.open}
              onPress={navigation.find.open ? navigation.closeFind : navigation.openFind}
            />
            <PageAction
              scheme={scheme}
              symbol="character.cursor.ibeam"
              label={t("reader.selectText")}
              hint={t("reader.selectTextHint")}
              selected={marks.selecting}
              onPress={marks.toggle}
            />
          </View>
          <InkAction state={state} scheme={scheme} t={t} />
        </View>
        {navigation.find.open && (
          <PdfFindBar
            state={navigation.find}
            dispatch={navigation.dispatch}
            focusKey={navigation.focusKey}
            scheme={scheme}
            t={t}
            onLayout={({ nativeEvent: { layout } }) => setFindBottom(layout.y + layout.height)}
          />
        )}
        <Unsaved scheme={scheme} t={t} failed={snapshot.failed} error={state.error} />
        {notice && (
          <Pressable onPress={() => setNotice(undefined)} style={[styles.pill, { backgroundColor: syncStatus.failed.background[scheme] }]}>
            <Text style={[styles.pillText, { color: syncStatus.failed.label[scheme] }]}>{notice}</Text>
          </Pressable>
        )}
      </View>
      {navigation.outlineOpen && (
        <PdfOutlineSheet
          rows={navigation.rows}
          current={navigation.current}
          scheme={scheme}
          t={t}
          onGo={navigation.go}
          onClose={() => navigation.setOutlineOpen(false)}
        />
      )}
    </View>
  );
}

/** The PDF view and its feed, mounted together. */
function FileCanvas({
  engine,
  identity,
  localFile,
  dark,
  focused,
  palette,
  reader,
  onJournalled,
  onError,
}: {
  engine: FileInkSync;
  identity: AccountIdentity;
  localFile: string;
  dark: boolean;
  focused: boolean;
  palette: string;
  /** The outline's jumps and Find's search and marks (./navigation). */
  reader: Omit<NativePDFReaderProps, "localFile" | "page">;
  onJournalled: () => void;
  onError: (message: string) => void;
}) {
  const source = useCallback(() => engine.getSnapshot().items, [engine]);
  const admit = useInkRecoveryAdmission(identity, engine.pageId, engine.recoveryTarget(), focused);
  const journal = (commit: InkCommit) => engine.commit(commit.edits, admit(commit));
  const feed = useInkFeed({ source, subscribe: engine.subscribe, journal, onJournalled, onError, retain: engine.retainCanvas });
  return (
    <PDFInkView
      style={styles.fill}
      {...reader}
      localFile={localFile}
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
  page: { ...layout.page, flex: 1, minHeight: 0 },
  body: { flex: 1, minHeight: 0 },
  fill: { flex: 1 },
  center: { flex: 1, minHeight: 240, alignItems: "center", justifyContent: "center", padding: 24 },
  message: { fontSize: 15, textAlign: "center" },
  overlay: { position: "absolute", top: 12, left: 12, right: 12, alignItems: "center", gap: 6 },
  action: { alignItems: "flex-end", borderRadius: 12 },
  fileTools: { alignSelf: "flex-end", flexDirection: "row", alignItems: "flex-start", gap: 6 },
  readerActions: { flexDirection: "row", borderRadius: 12 },
  textTools: { position: "absolute", top: 12, left: 12 },
  pill: { paddingHorizontal: 12, paddingVertical: 6, borderRadius: 999 },
  notice: { alignSelf: "flex-end", paddingHorizontal: 10, paddingVertical: 4, borderRadius: 999 },
  noticeText: { fontSize: 12 },
  pillText: { fontSize: 13, fontWeight: "600" },
});
