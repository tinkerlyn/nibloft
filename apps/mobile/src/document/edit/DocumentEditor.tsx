import { useCallback, useContext, useEffect, useImperativeHandle, useMemo, useRef, useState, type ReactNode, type Ref } from "react";
import { AccessibilityInfo, Alert, Linking, Pressable, ScrollView, StyleSheet, Text, View, type StyleProp, type ViewStyle } from "react-native";
import Constants from "expo-constants";
import { copyShellText } from "../../../modules/shell";
import { documentInputModule } from "../../../modules/document-input";
import { useAccountPresentation } from "../../account/preferences/AccountProvider";
import { Sheet } from "../../design/Sheet";
import { colors, hitTarget, radius, space, typography } from "../../design/tokens";
import { useDownloadQueue, usePageReadiness } from "../../downloads/context";
import { usePluginCatalog } from "../../plugins/usePluginCatalog";
import type { MessageKey } from "../../reuse/i18n";
import { ShellContext } from "../../shell/context";
import { DocumentInput, type DocumentInputHandle } from "../input/DocumentInput";
import type { Delivery, InputEvent, Refusal, Refused, Snapshot } from "../input/protocol";
import { LivePeople, usePeers } from "../live/LivePeople";
import { PageStatus } from "../UnsentStatus";
import type { LivePane } from "../live/rooms";
import type { Place } from "../places";
import { DocumentBlock } from "../read/blocks";
import { useOpenLinked, type LinkedPages } from "../linkedPages";
import { linkTarget, type ReadBlock } from "../read/model";
import { ReaderContext, typeStyle, type Reader } from "../read/Prose";
import { usePageImages } from "../read/usePageImages";
import { ScrollerContext, useScroller } from "../../tabs/scroller";
import type { Block } from "./journal";
import type { DocumentEditing } from "./editing";
import { MentionList, useMentionList } from "./MentionList";
import type { MentionPages } from "./mentions";
import type { DocumentPane, SessionState } from "./session";

/** What the banner offers: Retry on the session, the sender's Retry, Discard of the unsent rows, Copy of their typing. */
export type BannerAction = "retry" | "resend" | "discard" | "copy";
export type Banner = { message: MessageKey; actions: readonly BannerAction[] };
/**
 * The page head's block, whether the page has a draft that has not retired (it keeps the drafts' Discard), and whether
 * its unsent edits wait because the page is too large to read whole.
 */
type HeadBlock = { blocked: Block | null; blockedCatalog: string | null; draft?: boolean; unsentTooLarge?: boolean };

const senderBlock = ["resend", "discard", "copy"] as const;

/**
 * The banner for a session state, with the actions that end it (the README, "Notes for the editor screen"). `head` is
 * the page head's block: it tells a sender's `too-large` from a body over 4 MiB, a second `404` (only Retry ends it)
 * from the first, and shows the clock wait, during which the page stays editable. `locked` is the catalog frame's lock
 * on a page the person may otherwise edit: a lock usually arrives with the catalog before any send meets the server's
 * `423`, and the session then reports `not-writable`.
 */
export function editorBanner(state: SessionState, head: HeadBlock | undefined, locked = false): Banner | undefined {
  const banner = stateBanner(state, head, locked);
  // A page created on this iPad whose draft has not retired is discarded through its draft, never from here.
  return banner && head?.draft ? { ...banner, actions: banner.actions.filter((action) => action !== "discard") } : banner;
}

function stateBanner(state: SessionState, head: HeadBlock | undefined, locked: boolean): Banner | undefined {
  // No other reason below says that these edits have not left this iPad. A sender's block does, and goes first.
  const unsent: Banner | undefined = head?.unsentTooLarge ? { message: "mobileDocumentEditor.tooLargeUnsent", actions: ["discard", "copy"] } : undefined;
  switch (state.status) {
    case "waiting":
      return unsent;
    case "unsupported":
      return { message: "mobileDocumentEditor.unsupported", actions: [] };
    case "ended":
      return { message: "mobileDocumentEditor.ended", actions: [] };
    case "reconciling":
      return unsent ?? { message: "mobileDocumentEditor.reconciling", actions: [] };
    case "open":
      break;
    default:
      return;
  }
  switch (state.readOnly) {
    case null:
      if (head?.blocked === "clock") return { message: "documentReader.draft.clock", actions: ["resend"] };
      // The page takes edits and shows the unsent ones, which the person can copy or undo there.
      return unsent && { ...unsent, actions: [] };
    case "restored":
      return { message: "mobileDocumentEditor.restored", actions: [] };
    case "failed":
      return { message: "mobileDocumentEditor.failed", actions: ["retry"] };
    case "rejected":
      return { message: "mobileDocumentEditor.rejected", actions: senderBlock };
    case "dependencies":
      return { message: "mobileDocumentEditor.dependencies", actions: senderBlock };
    case "too-large":
      return head?.blocked === "too-large"
        ? { message: "mobileDocumentEditor.tooLargeEdits", actions: senderBlock }
        : (unsent ?? { message: "mobileDocumentEditor.tooLargePage", actions: [] });
    case "gone":
      return head?.blocked === "gone" && head.blockedCatalog === null
        ? { message: "mobileDocumentEditor.goneAgain", actions: ["resend"] }
        : { message: "mobileDocumentEditor.gone", actions: [] };
    case "locked":
      // Only the server may know of the lock (a row that the catalog doesn't list), and nobody says when it goes.
      return { message: "mobileDocumentEditor.locked", actions: locked ? [] : ["resend"] };
    case "forbidden":
      return { message: "mobileDocumentEditor.forbidden", actions: [] };
    case "not-writable":
      return { message: locked ? "mobileDocumentEditor.locked" : "mobileDocumentEditor.notWritable", actions: [] };
    case "incomplete":
      return unsent ?? { message: "mobileDocumentEditor.incomplete", actions: [] };
  }
}

/** Discard's confirmation, which also names the rows giving back text the server lost when there are any. */
export function discardMessage(t: (key: MessageKey) => string, serverRows: boolean): string {
  const message = t("mobileDocumentEditor.confirmDiscard");
  return serverRows ? `${message} ${t("mobileDocumentEditor.confirmDiscardServer")}` : message;
}

/**
 * The message for an edit the model or the view refused; none for the refusals the view queues again by itself. `named`:
 * the refusal says which block is in the way.
 */
export function refusalMessage(reason: Refusal, named = false): MessageKey | undefined {
  switch (reason) {
    case "stale":
    case "conflict":
      return;
    case "protected":
      return named ? "mobileDocumentEditor.refused.protectedBlock" : "mobileDocumentEditor.refused.protected";
    case "closed":
      return named ? "mobileDocumentEditor.refused.closedToggle" : "mobileDocumentEditor.refused.closedToggleUnnamed";
    case "changed":
      return "mobileDocumentEditor.refused.rangeChanged";
    case "range-too-large":
      return "mobileDocumentEditor.refused.rangeTooLarge";
    case "too-large":
      return "mobileDocumentEditor.refused.tooLarge";
    case "read-only":
      return "mobileDocumentEditor.refused.readOnly";
    case "unsupported":
      return "mobileDocumentEditor.refused.unsupported";
    case "undo-unavailable":
      return "mobileDocumentEditor.refused.undo";
    default:
      return "mobileDocumentEditor.refused.other";
  }
}

/** What a refusal shows and announces. */
type Notice = { readonly key: MessageKey; readonly name?: string };
function noticeOf({ reason, name }: Refused): Notice | undefined {
  const key = refusalMessage(reason, !!name);
  return key && { key, name };
}

/** For a page that shows and hides its text, as one with tabs does. The editor stays mounted meanwhile. */
export type DocumentControl = {
  /** Ends typing and closes what the text has open, before it is hidden. Resolves with whether it was being typed in. */
  leave(): Promise<boolean>;
  /** Goes on typing where it was left. */
  comeBack(): void;
};

type Props = {
  pageId: string;
  editing: DocumentEditing;
  /** The read view, drawn while no document is open: loading, waiting for the body, or a state with no document. */
  readView: ReactNode;
  /** Sends the account's unsent rows now, after Retry. */
  flush: () => void;
  /** The catalog frame locks a page the person may otherwise edit. */
  locked?: boolean;
  /** The account's pages, which "@" offers. */
  pages?: MentionPages;
  /** What the links of the page show and where they lead. */
  links?: LinkedPages;
  /** Where in the page to open it: shown once the document is. A page that no longer holds it opens at its top. */
  place?: Place;
  control?: Ref<DocumentControl>;
  /** Whether the text is being typed in. */
  onTyping?: (typing: boolean) => void;
  style?: StyleProp<ViewStyle>;
};

/** How long after opening a place the page does not hold yet is looked for again as newer changes arrive. */
const PLACE_WAIT_MS = 10_000;

/**
 * The native editor for one page in one pane. It opens the page's session while it is mounted (only while the page is
 * on screen) and closes it when it unmounts. Hardware keyboard, IME, Scribble and VoiceOver belong to the native view.
 */
export function DocumentEditor({ pageId, editing, readView, flush, locked = false, pages, links, place, control, onTyping, style }: Props) {
  const { t, scheme } = useAccountPresentation();
  const shell = useContext(ShellContext);
  const input = useRef<DocumentInputHandle>(null);
  const pane = useRef<DocumentPane>(undefined);
  // The view's channel: deliveries wait for the view that shows the snapshot they follow.
  const channel = useRef({ key: 0, ready: -1, queue: [] as Delivery[] });
  const [state, setState] = useState<SessionState>({ status: "loading" });
  const [shown, setShown] = useState<{ key: number; snapshot: Snapshot }>();
  const [head, setHead] = useState<HeadBlock>();
  const [typed, setTyped] = useState<string>();
  const [notice, setNotice] = useState<Notice>();
  const [sheet, setSheet] = useState<{ block: ReadBlock; label: string }>();
  const [live, setLive] = useState<LivePane>();
  const peers = usePeers(live);
  const timing = useTimingRecorder();
  const scroller = useScroller();
  const mentions = useMentionList({ input, pageId, account: editing.mentions, pages });
  const [size, setSize] = useState({ width: 0, height: 0 });

  useImperativeHandle(
    control,
    () => ({
      async leave() {
        setSheet(undefined);
        return (await input.current?.leave().catch(() => false)) ?? false;
      },
      comeBack: () => void input.current?.comeBack().catch(() => undefined),
    }),
    [],
  );

  // The place to show, until it is shown, the person moves on or it is not found in time.
  const wanted = useRef<{ place: Place; until?: number }>(undefined);
  const showPlace = useCallback(
    (at: Place) => {
      const refs = channel.current.ready === channel.current.key ? editing.place(pageId, at) : undefined;
      // A place inside a closed toggle is no part of the view before the toggle opens.
      if (refs) pane.current?.reveal(refs);
      if (refs) void input.current?.show(refs).catch(() => undefined);
      return !!refs && !!input.current;
    },
    [editing, pageId],
  );
  const seek = useCallback(() => {
    const goal = wanted.current;
    if (!goal || channel.current.ready !== channel.current.key) return;
    goal.until ??= Date.now() + PLACE_WAIT_MS;
    // A toggle that opens for the place is a change to the view, which looks for the place again (`send`).
    wanted.current = undefined;
    if (Date.now() <= goal.until && !showPlace(goal.place)) wanted.current = goal;
  }, [showPlace]);
  const placeKey = place && JSON.stringify(place);
  useEffect(() => {
    wanted.current = placeKey ? { place: JSON.parse(placeKey) as Place } : undefined;
    seek();
  }, [placeKey, seek]);

  useEffect(() => {
    const current = channel.current;
    let noticeTimer: ReturnType<typeof setTimeout> | undefined;
    const notify = (message: Notice | undefined) => {
      if (!message) return;
      clearTimeout(noticeTimer);
      setNotice(message);
      noticeTimer = setTimeout(() => setNotice(undefined), 5_000);
    };
    const clear = () => {
      current.key++;
      current.queue = [];
      setShown(undefined);
      setSheet(undefined);
    };
    const send = (delivery: Delivery) => {
      if (delivery.type === "acks") {
        const refused = delivery.acks.find((ack) => ack.status === "refused" && refusalMessage(ack.reason));
        if (refused?.status === "refused") notify(noticeOf(refused));
      }
      // A snapshot for a view that is not showing yet mounts one with it; a showing view takes it as a delivery.
      if (delivery.type === "snapshot" && current.ready !== current.key) {
        current.key++;
        current.queue = [];
        setShown({ key: current.key, snapshot: delivery.snapshot });
        return;
      }
      if (current.ready === current.key && input.current) void input.current.deliver(delivery).catch(() => undefined);
      else current.queue.push(delivery);
      // A copy older than the search result or task that led here: the block can come with the page's next changes.
      if (delivery.type === "remote") seek();
    };
    let opened: DocumentPane;
    try {
      opened = editing.open(pageId, send);
    } catch {
      setState({ status: "ended" });
      return;
    }
    pane.current = opened;
    // Every change away from `open` clears the view; the session sends a snapshot when it opens again.
    const follow = (next: SessionState) => {
      setState(next);
      if (next.status !== "open") clear();
    };
    follow(opened.session.state);
    const stop = opened.session.subscribe(follow);
    const room = editing.joinEditor(pageId, opened);
    setLive(room);
    return () => {
      stop();
      room?.close();
      setLive(undefined);
      clearTimeout(noticeTimer);
      pane.current = undefined;
      current.key++;
      current.queue = [];
      opened.close();
    };
  }, [editing, pageId, seek]);

  // The view for a snapshot is mounted: what followed the snapshot goes to it, in order.
  useEffect(() => {
    const current = channel.current;
    if (!shown || shown.key !== current.key) return;
    current.ready = shown.key;
    const queued = current.queue.splice(0);
    for (const delivery of queued) void input.current?.deliver(delivery).catch(() => undefined);
    seek();
  }, [shown, seek]);

  // The head's block: a clock wait, a sender's too-large or a second 404. And edits that wait for a smaller page.
  useEffect(() => {
    let live = true;
    let again = false;
    let reading = false;
    const read = async () => {
      if (reading) {
        again = true;
        return;
      }
      reading = true;
      try {
        do {
          again = false;
          const value = await editing.drafts.editorBlock(pageId).catch(() => undefined);
          if (live) setHead(value);
        } while (again && live);
      } finally {
        reading = false;
      }
    };
    void read();
    const stop = editing.drafts.subscribeEditor(pageId, () => void read());
    return () => {
      live = false;
      stop();
    };
  }, [editing, pageId, state]);

  const banner = editorBanner(state, head, locked);
  const copyable = !!banner?.actions.includes("copy");
  // Copy is offered when the unsent rows hold typing; a block leaves them as they are until Retry or Discard.
  useEffect(() => {
    if (!copyable) return setTyped(undefined);
    let live = true;
    void editing.drafts.editorTyped(pageId).then(
      (value) => live && setTyped(value),
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, [editing, pageId, copyable, head]);

  const message = banner && t(banner.message);
  useEffect(() => {
    if (message) AccessibilityInfo.announceForAccessibility(message);
  }, [message]);
  const noticeText = notice && t(notice.key, notice.name ? { name: notice.name } : undefined);
  useEffect(() => {
    if (noticeText) AccessibilityInfo.announceForAccessibility(noticeText);
  }, [noticeText]);

  const failed = () => Alert.alert(t("mobileSidebar.editFailed"));
  const run: Record<BannerAction, () => void> = {
    retry: () => pane.current?.session.retry(),
    resend: () => void editing.drafts.sender.retry(pageId).then(flush).catch(failed),
    discard: () =>
      void editing.drafts
        .editorServerRows(pageId)
        .catch(() => false)
        .then((server) =>
          Alert.alert(t("mobileDocumentEditor.discard"), discardMessage(t, server), [
            { text: t("common.cancel"), style: "cancel" },
            {
              text: t("mobileDocumentEditor.discard"),
              style: "destructive",
              // The editing document still holds the discarded rows: the session builds it again from the replica.
              onPress: () =>
                void editing.drafts
                  .discardEdits(pageId)
                  .then(() => pane.current?.session.retry())
                  .catch(failed),
            },
          ]),
        ),
    // Read again as it is pressed: the rows can have been locked since the banner showed them.
    copy: () =>
      void editing.drafts
        .editorTyped(pageId)
        .then((value) => (value ? copyShellText(value) : undefined))
        .catch(failed),
  };
  const labels: Record<BannerAction, string> = {
    retry: t("mobileDiscussion.retry"),
    resend: t("mobileDiscussion.retry"),
    discard: t("mobileDocumentEditor.discard"),
    copy: t("mobileDocumentEditor.copyTyped"),
  };
  const actions = banner?.actions.filter((action) => action !== "copy" || !!typed) ?? [];

  // A link to a block of this page moves within it; any other opens its page, at the block it names.
  const openLinked = useOpenLinked(links?.find, shell?.open);
  const openPage = useMemo(
    () =>
      openLinked &&
      ((id: string, block?: string) => {
        if (!block || id !== pageId) openLinked(id, block);
        else showPlace({ block });
      }),
    [openLinked, pageId, showPlace],
  );

  const onEvent = (event: InputEvent) => {
    if (mentions.receive(event)) return;
    switch (event.type) {
      case "open": {
        const card = editing.card(pageId, event.block);
        if (card) setSheet(card);
        return;
      }
      case "openLink": {
        const target = linkTarget(event.href);
        if (target?.kind === "page") openPage?.(target.pageId, target.block);
        else if (target?.kind === "item" && (shell || target.href.startsWith("/"))) shell?.openItem?.(target.href);
        else if (target) void Linking.openURL(target.href).catch(() => Alert.alert(t("mobileSidebar.loadFailed")));
        return;
      }
      case "refused": {
        const refused: Notice | undefined =
          mentions.refused() && event.reason === "conflict" ? { key: "mobileDocumentEditor.refused.changed" } : noticeOf(event);
        if (refused) {
          setNotice(refused);
          setTimeout(() => setNotice((current) => (current === refused ? undefined : current)), 5_000);
        }
        return;
      }
      case "timing":
        timing?.(event.milliseconds);
        return;
      case "scroll":
        wanted.current = undefined;
        return;
      case "selection":
        live?.select(event.selectionIntent.selection, event.selectionIntent.focused === true);
        onTyping?.(event.selectionIntent.focused === true);
        pane.current?.receive(event);
        return;
      default:
        if (event.type === "edits") wanted.current = undefined;
        pane.current?.receive(event);
    }
  };

  const open = state.status === "open" && shown;
  const secondary = { color: colors.labelSecondary[scheme] };
  return (
    <View style={[styles.editor, style]}>
      <PageStatus pageId={pageId} store={editing.drafts} explained={!!banner}>
        <LivePeople peers={peers} />
      </PageStatus>
      {banner && (
        <View style={[styles.banner, { backgroundColor: colors.fillSecondary[scheme] }]}>
          {/* One element reads the message once; the actions follow it as buttons of their own. */}
          <Text
            dynamicTypeRamp="subheadline"
            style={[typeStyle(typography.stateMessage), { color: colors.labelPrimary[scheme] }]}
            accessible
            accessibilityRole="summary"
            accessibilityLabel={`${t("mobileDocumentEditor.banner")}: ${message}`}
          >
            {message}
          </Text>
          {!!actions.length && (
            <View style={styles.actions}>
              {actions.map((action) => (
                <Pressable key={action} accessibilityRole="button" accessibilityLabel={labels[action]} style={styles.action} onPress={run[action]}>
                  <Text style={{ color: colors.tint[scheme] }}>{labels[action]}</Text>
                </Pressable>
              ))}
            </View>
          )}
        </View>
      )}
      {noticeText && (
        <Text dynamicTypeRamp="footnote" style={[styles.notice, secondary]} accessibilityLiveRegion="polite">
          {noticeText}
        </Text>
      )}
      {open ? (
        <View style={styles.input} onLayout={({ nativeEvent }) => setSize(nativeEvent.layout)}>
          <DocumentInput key={shown.key} ref={input} initial={shown.snapshot} onEvent={onEvent} readOnly={state.readOnly !== null} style={styles.input} />
          {mentions.list && <MentionList {...mentions.list} view={size} pages={pages} />}
        </View>
      ) : (
        <ScrollerContext.Provider value={scroller}>
          <ScrollView
            ref={scroller.view}
            style={styles.input}
            contentContainerStyle={styles.read}
            onLayout={({ nativeEvent }) => {
              scroller.height = nativeEvent.layout.height;
            }}
            onScrollBeginDrag={scroller.dragged}
          >
            {readView}
          </ScrollView>
        </ScrollerContext.Provider>
      )}
      {sheet && <CardSheet pageId={pageId} card={sheet} links={links} openPage={openPage} openItem={shell?.openItem} showBlock={(key) => showPlace({ block: key })} onClose={() => setSheet(undefined)} />}
    </View>
  );
}

type CardSheetProps = {
  links?: LinkedPages;
  pageId: string;
  card: { block: ReadBlock; label: string };
  openPage: Reader["openPage"];
  openItem: Reader["openItem"];
  /** Shows a block of the page under the sheet, by the ref a contents entry has as its key (`readCard`). */
  showBlock: (key: string) => void;
  onClose: () => void;
};

/** A card's block, drawn by the read view in a sheet. What leads out of it, a link or a contents entry, closes it first. */
function CardSheet({ pageId, card, links, openPage, openItem, showBlock, onClose }: CardSheetProps) {
  const presentation = useAccountPresentation();
  const plugins = usePluginCatalog();
  const queue = useDownloadQueue();
  const readiness = usePageReadiness(pageId);
  const blocks = useMemo(() => [card.block], [card.block]);
  const images = usePageImages(queue, pageId, readiness, blocks);
  const leave = useCallback(
    (then: () => void) => {
      onClose();
      then();
    },
    [onClose],
  );
  const reader = useMemo<Reader>(
    () => ({
      scheme: presentation.scheme,
      t: presentation.t,
      locale: presentation.locale,
      dateOrder: presentation.dateOrder,
      pageId,
      pageTitle: links?.title,
      pageItem: links?.item,
      openPage: openPage && ((id, block) => leave(() => openPage(id, block))),
      openItem: openItem && ((href) => leave(() => openItem(href))),
      showBlock: (key) => leave(() => showBlock(key)),
      images,
      plugins,
    }),
    [presentation, pageId, links, openPage, openItem, leave, showBlock, images, plugins],
  );
  return (
    <Sheet
      scheme={presentation.scheme}
      title={card.label}
      cancelLabel={presentation.t("common.close")}
      leading="close"
      detents="mediumLarge"
      onCancel={onClose}
      contentStyle={styles.sheet}
    >
      <ReaderContext.Provider value={reader}>
        <DocumentBlock block={card.block} />
      </ReaderContext.Provider>
    </Sheet>
  );
}

/**
 * Editor check builds measure key to display: the native view's timing samples (compiled into Debug and measuring
 * builds only) are written for the simulator check a second after the last one.
 */
function useTimingRecorder() {
  const samples = useRef<number[]>([]);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const extra = Constants.expoConfig?.extra;
  if (!(__DEV__ || (extra?.documentEditorCheck === true && extra.documentInputPrototype === true))) return;
  return (milliseconds: number) => {
    samples.current.push(milliseconds);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      void documentInputModule.writeCheckResult(JSON.stringify({ editorTiming: samples.current })).catch(() => undefined);
    }, 1_000);
  };
}

const styles = StyleSheet.create({
  editor: { flex: 1, minHeight: 0, gap: space[2] },
  banner: { borderRadius: radius.card, padding: space[3], gap: space[2] },
  actions: { flexDirection: "row", flexWrap: "wrap", columnGap: space[4] },
  action: { minHeight: hitTarget.min, justifyContent: "center" },
  notice: { paddingHorizontal: space[1] },
  input: { flex: 1, minHeight: 0 },
  // Its first line stands where the text view's will: inside that view's inset, at the bottom of its line.
  read: { paddingTop: space[4], paddingHorizontal: space[0.5], paddingBottom: space[16] },
  sheet: { padding: space[4] },
});
