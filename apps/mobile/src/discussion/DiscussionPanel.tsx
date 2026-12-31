import { Fragment, type ComponentProps, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  AccessibilityInfo,
  ActionSheetIOS,
  Alert,
  Animated,
  FlatList,
  Pressable,
  StyleSheet,
  Text,
  View,
  useWindowDimensions,
  type ViewInstance,
} from "react-native";
import { NativeDiscussionViewport, copyShellText } from "../../modules/shell";
import { useAccountPresentation } from "../account/preferences/AccountProvider";
import { useConnectionSnapshot } from "../connection";
import { accountKey, type AccountIdentity } from "../connection/types";
import { SeenContext } from "../database/page/seen";
import { InspectorHeader, InspectorMessage } from "../design/InspectorSection";
import { PageAction } from "../design/PageAction";
import { colors, hitTarget, motion, radius, space, syncStatus, typeScale, typography } from "../design/tokens";
import { commentCanRetry, commentLabel, commentRefusal, copiedComment, reactionText } from "../sidebar/notSent";
import { preparing, type SyncEngine } from "../sync/engine";
import { openAccountSync } from "../sync/native";
import type { DiscussionCache } from "../sync/personal/discussion";
import type { DiscussionAction } from "../sync/personal/journal";
import { isCommentWrite } from "../sync/personal/commands";
import {
  canChangeComment,
  shownParts,
  commentTime,
  knownReactions,
  projectDiscussion,
  queueDiscussion,
  type DiscussionThread,
  type HeldComment,
  type Reply,
} from "./model";
import type { MentionAccount } from "../document/edit/MentionList";
import type { MentionPages } from "../document/edit/mentions";
import { CatalogPagesContext, useLinkedPages, useOpenLinked } from "../document/linkedPages";
import { pageLinkLabel } from "../document/read/model";
import { ShellContext } from "../shell/context";
import { showPassage } from "../document/passages";
import { threadShown, useAskedThread, type AskedThread } from "./asked";
import { CommentFilesContext, useCommentFiles } from "./CommentFiles";
import { FilesUnder, FormattedComment, type CommentLinks } from "./FormattedComment";
import { AddReaction, Reactions, type GiveSign } from "./Reactions";
import { Caption, useDiscussionType } from "./text";
import type { CommentText } from "../reuse/comments";
import { useDiscussionRefresh } from "./useDiscussionRefresh";
import type { CommentDrafts, CommentFieldHandle } from "./writing";

export type DiscussionPanelProps = {
  account: AccountIdentity;
  pageId: string;
  /**
   * As a section of the page itself instead of beside it: it is as long as what it holds, the page scrolls, and what is written
   * stands at its thread. Without a heading, which the page has.
   */
  inline?: boolean;
  /** Whether something is being written, for a page that must keep the section where it is until that is done. */
  onWriting?: (writing: boolean) => void;
};

const savedDrafts = new WeakMap<SyncEngine, Map<string, CommentDrafts>>();

/** What writes comments, loaded once a discussion is open that this person may write in. */
type Writing = typeof import("./writing");
let loaded: Writing | undefined;
function useWriting(wanted: boolean) {
  const [writing, setWriting] = useState(loaded);
  useEffect(() => {
    if (!wanted || writing) return;
    let current = true;
    void import("./writing").then((module) => {
      loaded = module;
      if (current) setWriting(module);
    });
    return () => {
      current = false;
    };
  }, [wanted, writing]);
  return writing;
}
/** The web's most height of the field (`max-h-80`). */
const LONGEST_FIELD = 320;
const plannedRetries = new Set(["queue_remaining", "receipt_deferred", "snapshot_only", ...preparing]);

export function DiscussionPanel(props: DiscussionPanelProps) {
  return <ConnectedDiscussion key={JSON.stringify([accountKey(props.account), props.pageId])} {...props} />;
}

function ConnectedDiscussion({ account, pageId, inline = false, onWriting }: DiscussionPanelProps) {
  const { t } = useAccountPresentation();
  const { accounts } = useConnectionSnapshot();
  const key = accountKey(account);
  const person = accounts.find(({ identity }) => accountKey(identity) === key);
  // HTTP 426 blocks transfers, but does not revoke this account's local access.
  const unavailable = !person || !!person.recoveryPending || !["online", "offline", "connecting", "upgrade_required"].includes(person.state);
  const [engine, setEngine] = useState<SyncEngine>();
  const [cache, setCache] = useState<DiscussionCache>();
  const [network, setNetwork] = useState<"offline" | "failed" | "normal">("normal");
  const [loadError, setLoadError] = useState(false);
  const identity = useRef(account);

  const asked = useAskedThread(pageId);
  const links = useCommentLinks(pageId);
  const [openAttempt, retryOpen] = useState(0);
  useLayoutEffect(() => {
    if (unavailable) {
      setEngine(undefined);
      setCache(undefined);
      return;
    }
    setLoadError(false);
    let current = true;
    let version = 0;
    let unsubscribes: (() => void)[] = [];
    void openAccountSync(identity.current)
      .then((opened) => {
        if (!current) return;
        setEngine(opened);
        const status = () => {
          const sync = opened.getSnapshot();
          if (sync.phase === "idle") {
            setNetwork("normal");
          } else if (sync.phase === "retry") {
            setNetwork(["offline", "timeout"].includes(sync.reason) ? "offline" : plannedRetries.has(sync.reason) ? "normal" : "failed");
          }
        };
        const read = () => {
          const requested = ++version;
          void opened
            .readDiscussion(pageId, true)
            .then((result) => {
              if (current && requested === version) {
                setLoadError(false);
                setCache((previous) => {
                  if (JSON.stringify(previous) === JSON.stringify(result)) return previous;
                  // A new local edit or receipt must not restart a pinned refresh.
                  if (previous && JSON.stringify(previous.access) === JSON.stringify(result.access)) return { ...result, access: previous.access };
                  return result;
                });
              }
            })
            .catch(() => {
              if (current && requested === version) {
                setCache(undefined);
                setLoadError(true);
              }
            });
        };
        unsubscribes = [opened.subscribeDiscussion(read, pageId), opened.subscribeStatus(status)];
        read();
        status();
      })
      .catch(() => {
        if (current) setLoadError(true);
      });
    return () => {
      current = false;
      for (const unsubscribe of unsubscribes) unsubscribe();
    };
  }, [pageId, unavailable, openAttempt]);

  const refresh = useDiscussionRefresh(engine, key, pageId, cache?.access, !unavailable && person?.state === "online" && network !== "offline");
  const offline = person?.state === "offline" || network === "offline" || refresh.offline;
  const localOnly = person?.state === "upgrade_required" ? "upgrade_required" : offline ? "offline" : undefined;
  const writing = useWriting(!!cache?.canComment);
  const mentions = useMemo(() => engine && writing?.mentionAccount(engine, identity.current), [engine, writing]);
  let drafts: CommentDrafts | undefined;
  if (engine) {
    const byPage = savedDrafts.get(engine) ?? new Map<string, CommentDrafts>();
    if (!savedDrafts.has(engine)) savedDrafts.set(engine, byPage);
    if (unavailable) byPage.clear();
    else if (writing && mentions) {
      drafts = byPage.get(pageId);
      if (!drafts) {
        drafts = new writing.CommentDrafts({
          issuer: account.issuer,
          pageId,
          formatting: engine.supportsCommentFormats,
          files: engine.supportsCommentFileWrites,
          pageOfKey: (key) => writing.pageOfKey(engine, identity.current, key),
          forget: (files) => void writing.forgetCommentFiles(identity.current, files).catch(() => undefined),
        });
        byPage.set(pageId, drafts);
      }
    }
  }

  const attach = !!cache?.canComment && engine?.supportsCommentFileWrites() === true;
  const shown = !!cache?.threads.some(({ comments }) => comments.some(({ files }) => files?.length)) && engine?.supportsCommentFiles() === true;
  const store = useCommentFiles(identity.current, (attach || shown) && !unavailable);
  const files = useMemo(() => ({ identity: identity.current, pageId, online: !localOnly, store }), [pageId, localOnly, store]);

  return (
    <CommentFilesContext.Provider value={files}>
      <DiscussionContent
        inline={inline}
        onWriting={onWriting}
        onPassage={(passage) => showPassage(pageId, { passage })}
        // The list on the page itself leaves it to the one beside the page, which is opened for it.
        asked={inline ? undefined : asked}
        onAsked={(thread) => threadShown(pageId, thread)}
        links={links}
        cache={unavailable ? undefined : cache}
        authorId={account.userId}
        authorName={person?.displayName}
        localOnly={localOnly}
        failed={!localOnly && (loadError || unavailable || refresh.failed || network === "failed")}
        loading={refresh.loading}
        drafts={drafts}
        Field={writing?.CommentField}
        mentions={mentions}
        pageId={pageId}
        onAttach={attach && !unavailable && writing ? (from, most) => writing.addCommentFiles(identity.current, pageId, from, most) : undefined}
        onRefresh={loadError && !unavailable ? () => retryOpen((attempt) => attempt + 1) : refresh.onRefresh}
        commentWrites={!unavailable && engine?.supportsCommentWrites() === true}
        reactions={!unavailable && engine?.supportsCommentReactions() === true}
        onWrite={async (id, action) => {
          if (!engine) throw new Error();
          const result = await queueDiscussion(engine, pageId, id, person?.displayName ?? t("mobileDiscussion.you"), action, account.userId);
          if (!localOnly) void engine.sync();
          return result;
        }}
        onRetry={async ({ id, reason }, expected) => {
          if (!engine) throw new Error();
          if (reason !== "clock_skew") await engine.resubmitNotSent(id, { overwrite: expected !== undefined, ...expected });
          await engine.sync();
        }}
        onDiscard={async (id) => {
          if (!(await engine?.discardNotSent(id))) throw new Error();
        }}
      />
    </CommentFilesContext.Provider>
  );
}

/** What the links of comments on this page show, and where they lead in this pane. */
function useCommentLinks(pageId: string): CommentLinks {
  const { title, item, find } = useLinkedPages(pageId, useContext(CatalogPagesContext));
  const shell = useContext(ShellContext);
  const openPage = useOpenLinked(find, shell?.open);
  const openItem = shell?.openItem;
  return useMemo(() => ({ title, item, openPage, openItem }), [title, item, openPage, openItem]);
}

function Action({ label, onPress, disabled }: { label: string; onPress(): void; disabled?: boolean }) {
  const { scheme } = useAccountPresentation();
  return <PageAction scheme={scheme} label={label} title={label} disabled={disabled} onPress={onPress} />;
}

function Banner({ message, kind = "failed" }: { message: string; kind?: "offline" | "failed" }) {
  const { scheme } = useAccountPresentation();
  useEffect(() => {
    AccessibilityInfo.announceForAccessibility(message);
  }, [message]);
  return (
    <View style={[styles.banner, { backgroundColor: syncStatus[kind].background[scheme] }]}>
      <Text dynamicTypeRamp={typography.cardMeta.textStyle} style={{ color: syncStatus[kind].label[scheme], fontSize: typography.cardMeta.size }}>
        {message}
      </Text>
    </View>
  );
}

function Skeleton({ label }: { label: string }) {
  const { scheme } = useAccountPresentation();
  const [visible, setVisible] = useState(false);
  const opacity = useRef(new Animated.Value(1)).current;
  useEffect(() => {
    let active = true;
    const cycle = Animated.loop(
      Animated.sequence([
        Animated.timing(opacity, { toValue: 0.45, duration: motion.shimmer / 2, useNativeDriver: true, isInteraction: false }),
        Animated.timing(opacity, { toValue: 1, duration: motion.shimmer / 2, useNativeDriver: true, isInteraction: false }),
      ]),
    );
    const timer = setTimeout(() => {
      setVisible(true);
      void AccessibilityInfo.isReduceMotionEnabled().then((reduced) => {
        if (active && !reduced) cycle.start();
      });
    }, motion.skeletonDelay);
    return () => {
      active = false;
      clearTimeout(timer);
      cycle.stop();
    };
  }, [opacity]);
  return (
    visible && (
      <Animated.View accessible accessibilityLabel={label} style={{ gap: space[2], padding: space[3], opacity }}>
        {(["46%", "92%", "70%"] as const).map((width) => (
          <View key={width} style={{ width, height: typography.cardBody.lineHeight, borderRadius: radius.control, backgroundColor: colors.skeleton[scheme] }} />
        ))}
      </Animated.View>
    )
  );
}

type Parts = ReturnType<typeof shownParts>;
type Names = ReadonlyMap<string, string>;
type LinkLabel = (pageId: string) => string;
function Body({ parts }: { parts: Parts }) {
  const { scheme } = useAccountPresentation();
  const style = useDiscussionType(typography.cardBody);
  return (
    <Text allowFontScaling={false} style={[style, { color: colors.labelPrimary[scheme] }]}>
      {parts.map(({ text, mention }, index) =>
        mention ? (
          <Text key={index} style={{ color: colors.tint[scheme], fontWeight: "600" }}>
            {text}
          </Text>
        ) : (
          text
        ),
      )}
    </Text>
  );
}

type CommentProps = { comment: Reply; names: Names; links: CommentLinks; linkLabel: LinkLabel; reply: boolean; me: string; onReact?: GiveSign; onOptions?: () => void };
function Comment({ comment, names, links, linkLabel, reply, me, onReact, onOptions }: CommentProps) {
  const { scheme, locale, t } = useAccountPresentation();
  const { fontScale } = useWindowDimensions();
  const author = comment.authorName || t("mobileDiscussion.someone");
  const initials = author
    .trim()
    .split(/\s+/)
    .slice(0, 2)
    .map((part) => Array.from(part)[0])
    .join("")
    .toUpperCase();
  const { body, format, files = [] } = comment;
  const formatted = format === "markdown";
  const [signs, showSigns] = useState(false);
  const parts = useMemo(() => shownParts({ body, format }, names, linkLabel), [body, format, names, linkLabel]);
  const time = commentTime(comment.createdAt, locale);
  const queued = comment.pending && t("mobileDiscussion.queued");
  const edited = comment.editedAt && t("comments.edited");
  const spokenBody = parts.map(({ text, mention }) => (mention && text === "@?" ? t("mobileDiscussion.someone") : text)).join("");
  // What has links and pictures in it is read piece by piece, so that each of them can be reached.
  const label = [author, time.accessibility, edited, !formatted && spokenBody, queued].filter(Boolean).join(", ");
  const optionsLabel = t("mobileDiscussion.commentOptions", {
    comment: [author, time.accessibility, Array.from(spokenBody).slice(0, 80).join("")].join(", "),
  });
  const avatar = fontScale < typeScale.accessibility;
  const reactions = { comment, me, onReact, open: signs, onOpen: showSigns };
  const given = knownReactions(comment).length > 0;
  // Without reactions there is nothing to press for.
  const Row = onReact || given ? Pressable : View;
  const heading = (
    <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "baseline", columnGap: space[2] }}>
      <Caption strong>{author}</Caption>
      <Caption>
        {time.display}
        {edited ? " · " + edited : ""}
      </Caption>
    </View>
  );
  return (
    <View style={{ flexDirection: "row", gap: space[1], marginStart: reply ? (avatar ? 36 : space[2]) : 0 }}>
      <View style={{ flex: 1, gap: space[1] }}>
        <Row
          accessible={!formatted}
          accessibilityLabel={formatted ? undefined : label}
          {...((onReact || given) && { onLongPress: () => showSigns(true) })}
          style={{ flexDirection: "row", gap: space[2] }}
        >
          {avatar && (
            <View accessible={false} style={[styles.avatar, { backgroundColor: colors.fillSecondary[scheme] }]}>
              <Text allowFontScaling={false} style={{ color: colors.labelSecondary[scheme], fontSize: typography.cardMeta.size, fontWeight: "600" }}>
                {initials}
              </Text>
            </View>
          )}
          <View style={{ flex: 1, gap: space[1] }}>
            {formatted ? (
              <>
                <View accessible accessibilityLabel={label}>
                  {heading}
                </View>
                <FormattedComment body={body} files={files} names={names} links={links} />
              </>
            ) : (
              <>
                {heading}
                <Body parts={parts} />
              </>
            )}
            {queued && <Caption>{queued}</Caption>}
          </View>
        </Row>
        {(files.length > 0 || given) && (
          <View style={{ gap: space[1], marginStart: avatar ? 28 + space[2] : 0 }}>
            <FilesUnder body={body} format={format ?? "plain"} files={files} />
            <Reactions {...reactions} />
          </View>
        )}
      </View>
      {(onOptions || (onReact && !given)) && (
        <View>
          {onReact && !given && <AddReaction {...reactions} />}
          {onOptions && <PageAction scheme={scheme} label={optionsLabel} symbol="ellipsis" onPress={onOptions} />}
        </View>
      )}
    </View>
  );
}

function Thread({
  thread,
  names,
  links,
  linkLabel,
  selected,
  canComment,
  onReact,
  onReply,
  onResolve,
  authorId,
  onOptions,
  onPassage,
}: {
  thread: DiscussionThread;
  names: Names;
  links: CommentLinks;
  linkLabel: LinkLabel;
  selected: boolean;
  canComment: boolean;
  onReact?: (comment: Reply, ...given: Parameters<GiveSign>) => void;
  onReply: () => void;
  onResolve: () => void;
  authorId: string;
  onOptions?: (comment: Reply) => void;
  onPassage: (passage: string) => void;
}) {
  const { scheme, t } = useAccountPresentation();
  const passage = thread.anchor?.start;
  const author = thread.comments[0]?.authorName || t("mobileDiscussion.someone");
  const resolved = !!thread.resolvedAt;
  return (
    <View
      style={{
        padding: space[3],
        gap: space[2],
        borderWidth: StyleSheet.hairlineWidth,
        borderRadius: radius.row,
        borderColor: selected ? colors.separatorStrong[scheme] : colors.separator[scheme],
        backgroundColor: selected ? colors.fillSelected[scheme] : colors.background[scheme],
      }}
    >
      {!thread.anchor && <Caption>{t("comments.onPage")}</Caption>}
      {!!thread.quote && (
        <Pressable
          disabled={!passage}
          accessibilityRole={passage ? "button" : undefined}
          accessibilityLabel={passage ? [t("comments.showPassage"), thread.quote].join(", ") : undefined}
          onPress={passage ? () => onPassage(passage) : undefined}
          style={({ pressed }) => ({
            borderStartWidth: 4,
            padding: space[2],
            minHeight: passage ? hitTarget.min : undefined,
            justifyContent: "center",
            borderColor: colors.commentHighlightLine[scheme],
            backgroundColor: (pressed ? colors.commentHighlightLine : colors.commentHighlightFill)[scheme],
          })}
        >
          <Caption>{thread.quote}</Caption>
        </Pressable>
      )}
      {thread.comments.map((comment, index) => (
        <Comment
          key={comment.id}
          comment={comment}
          names={names}
          links={links}
          linkLabel={linkLabel}
          reply={index > 0}
          me={authorId}
          onReact={onReact && ((sign, given) => onReact(comment, sign, given))}
          onOptions={onOptions && canChangeComment(comment, authorId) ? () => onOptions(comment) : undefined}
        />
      ))}
      {resolved && <Caption>{thread.resolvedByName ? t("comments.resolvedBy", { name: thread.resolvedByName }) : t("mobileDiscussion.resolved")}</Caption>}
      {thread.pendingResolution && <Caption>{t("mobileDiscussion.queued")}</Caption>}
      {canComment && (thread.target || thread.localCreate) && (
        <View style={[styles.threadActions, { borderColor: colors.separatorStrong[scheme] }]}>
          <PageAction
            scheme={scheme}
            label={t("mobileDiscussion.replyTo", { name: author })}
            title={t("mobileDiscussion.reply")}
            symbol="arrowshape.turn.up.left"
            selected={selected}
            onPress={onReply}
          />
          <PageAction
            scheme={scheme}
            label={t(resolved ? "comments.reopen" : "comments.resolve")}
            title={t(resolved ? "comments.reopen" : "comments.resolve")}
            symbol={resolved ? "arrow.uturn.backward" : "checkmark.circle"}
            onPress={onResolve}
          />
        </View>
      )}
    </View>
  );
}

type ContentProps = Pick<DiscussionPanelProps, "inline" | "onWriting"> & {
  onPassage: (passage: string) => void;
  /** A thread to go to once it is there. */
  asked?: AskedThread;
  onAsked: (thread: AskedThread) => void;
  links: CommentLinks;
  cache?: DiscussionCache;
  authorId: string;
  authorName?: string;
  localOnly?: "offline" | "upgrade_required";
  failed: boolean;
  /** Undefined until what writes comments is loaded. */
  drafts?: CommentDrafts;
  Field?: Writing["CommentField"];
  mentions?: MentionAccount;
  pageId: string;
  /** Keeps files for a comment, where the server takes them from here. */
  onAttach?: ComponentProps<Writing["CommentField"]>["onAttach"];
  loading: boolean;
  onRefresh?: () => void;
  commentWrites: boolean;
  /** Whether the server takes reactions from this iPad. */
  reactions: boolean;
  onWrite: (id: string, action: DiscussionAction) => Promise<string>;
  onRetry: (held: HeldComment, expected?: { expectedResolved?: boolean; expectedBody?: string }) => Promise<void>;
  onDiscard: (id: string) => Promise<void>;
};

function DiscussionContent({
  inline,
  onWriting,
  onPassage,
  asked,
  onAsked,
  links,
  cache,
  authorId,
  authorName,
  localOnly,
  failed,
  loading,
  drafts,
  Field,
  mentions,
  pageId,
  onAttach,
  commentWrites,
  reactions,
  onRefresh,
  onWrite,
  onRetry,
  onDiscard,
}: ContentProps) {
  const { scheme, t, locale, dateOrder } = useAccountPresentation();
  const pages = useContext(CatalogPagesContext) as MentionPages | undefined;
  const linkLabel = useMemo<LinkLabel>(() => (id) => pageLinkLabel({ pageId: id, title: "" }, links.title, t, links.item), [links, t]);
  const refreshTitle = t(
    loading ? "mobileDiscussion.loading" : failed ? "mobileDiscussion.retry" : "mobileTracker.refresh",
  );
  const [compose, setCompose] = useState<{ type: "comment.create" } | { type: "comment.edit"; threadId: string; commentId: string }>();
  const [selectedId, select] = useState<string | null>();
  const [resolved, showResolved] = useState(false);
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const input = useRef<CommentFieldHandle>(null);
  const focusReply = useRef(false);
  const [error, setError] = useState(false);
  const [panelHeight, setPanelHeight] = useState(0);
  const [keyboardInset, setKeyboardInset] = useState(0);
  const captionStyle = useDiscussionType(typography.cardMeta);
  const inputStyle = useDiscussionType(typography.cardBody);
  const { threads, held } = useMemo(() => (cache ? projectDiscussion(cache, authorId) : { threads: [], held: [] }), [cache, authorId]);
  const names = useMemo(() => {
    const known = new Map(Object.entries(cache?.names ?? {}));
    for (const { comments } of threads) {
      for (const { authorId, authorName } of comments) if (authorName) known.set(authorId, authorName);
    }
    if (authorName) known.set(authorId, authorName);
    return known;
  }, [cache?.names, threads, authorId, authorName]);
  const visible = threads.filter(({ resolvedAt }) => !resolvedAt || resolved);
  const selected =
    selectedId === undefined
      ? (visible.find(({ id, target, localCreate }) => (target || localCreate) && drafts?.has(id)) ??
        // On the page itself nothing is offered to be written before it is asked for.
        (inline ? undefined : visible.find(({ target, localCreate }) => target || localCreate)))
      : threads.find(({ id, target, localCreate }) => id === selectedId && (target || localCreate));
  const resolvedCount = threads.length - threads.filter(({ resolvedAt }) => !resolvedAt).length;
  const draftKey = compose && commentWrites ? (compose.type === "comment.create" ? "comment.create" : "comment.edit:" + compose.commentId) : selected?.id;
  const replyTo = t("mobileDiscussion.replyTo", { name: selected?.comments[0]?.authorName || t("mobileDiscussion.someone") });
  const composerLabel = compose?.type === "comment.create" ? t("comments.pagePlaceholder") : compose ? t("comments.edit") : replyTo;
  // Reserve two touch targets for the list even in a short AX window. Multiline drafts
  // scroll inside the native field. Its full label remains available to VoiceOver.
  const inputMin = Math.max(hitTarget.min * 2, inputStyle.lineHeight + space[4]);
  const showCaption = inline || panelHeight >= 2 * hitTarget.min + inputMin + captionStyle.lineHeight + space[4];
  // Then the bar, and what is left lets a longer comment show more of itself.
  const spare = panelHeight - (3 * hitTarget.min + captionStyle.lineHeight + space[4] + space[2]);
  const roomForBar = inline || spare >= inputMin;
  const inputMax = inline ? LONGEST_FIELD : Math.max(inputMin, Math.min(LONGEST_FIELD, spare * 0.6));
  const sendLabel = t(compose?.type === "comment.edit" ? "common.save" : "comments.send");
  const divider = { borderColor: colors.separator[scheme] };
  const rows = [...visible.map((thread) => ({ thread })), ...held.map((item) => ({ item }))];
  const list = useRef<FlatList<(typeof rows)[number]>>(null);

  const writing = !!draftKey && !!cache?.canComment && (!compose || commentWrites);
  drafts?.name({ t, locale, dateOrder, title: links.title, item: links.item });
  const record = writing && draftKey ? drafts?.open(draftKey) : undefined;
  const draft = record?.draft;
  // The title of an item that was just named, or another language.
  useEffect(() => draft?.relabel(), [draft, links, t]);
  useEffect(() => {
    if (!writing) return;
    onWriting?.(true);
    return () => onWriting?.(false);
  }, [writing, onWriting]);

  // Its answer can be written then, and what was being written stays with its own thread.
  const wanted = asked && threads.find(({ id }) => id === asked.threadId);
  const [goTo, setGoTo] = useState<string>();
  useEffect(() => {
    if (!asked || !wanted) return;
    onAsked(asked);
    setCompose(undefined);
    select(wanted.id);
    if (wanted.resolvedAt) showResolved(true);
    setGoTo(wanted.id);
  }, [asked, wanted]);
  const page = useContext(SeenContext);
  const goal = useRef<ViewInstance>(null);
  const place = goTo === undefined ? -1 : visible.findIndex(({ id }) => id === goTo);
  useEffect(() => {
    if (place < 0) return;
    setGoTo(undefined);
    if (inline) {
      if (goal.current) page?.show(goal.current);
    } else list.current?.scrollToIndex({ index: place, viewPosition: 0 });
  }, [place]);

  // A half-written new comment is there again with its tab or the inspector, as an answer is.
  useEffect(() => {
    if (drafts?.has("comment.create")) setCompose((current) => current ?? { type: "comment.create" });
  }, [drafts]);

  useEffect(() => {
    if (focusReply.current && draft && input.current) {
      focusReply.current = false;
      input.current.focus();
    }
  }, [draft, Field]);

  async function act(run: () => Promise<void>) {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setError(false);
    try {
      await run();
    } catch {
      if (inline) Alert.alert(t("mobileDiscussion.actionFailed"));
      else setError(true);
      list.current?.scrollToOffset({ offset: 0, animated: false });
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }

  function cancel() {
    input.current?.leave();
    if (compose) setCompose(undefined);
    else select(null);
  }

  function send(prepare: () => Promise<CommentText | undefined>) {
    if (!draftKey || !record) return;
    void act(async () => {
      const comment = await prepare();
      if (!comment) return;
      const { version } = record.draft;
      const placed = drafts?.filesOf(record, comment);
      // The format goes along where it says something: a plain comment is as it always was.
      const text = { body: comment.body, ...((comment.format === "markdown" || compose?.type === "comment.edit") && { format: comment.format }), ...(placed && (placed.length || compose?.type === "comment.edit") && { files: placed }) };
      const { expectedBody } = record;
      let action: DiscussionAction = { type: compose?.type === "comment.create" ? "comment.create" : "comment.reply", ...text };
      if (compose?.type === "comment.edit") {
        if (expectedBody === undefined) return;
        action = { ...compose, ...text, expectedBody };
      }
      // Saved as it was, it isn't "edited".
      const same = compose?.type === "comment.edit" && !record.draft.changed;
      const result = same ? "" : await onWrite(compose?.type === "comment.edit" ? compose.threadId : (selected?.id ?? ""), action);
      // Then the field stays open, with what was typed while the comment was being kept.
      if (drafts?.sent(draftKey, record, version, { body: comment.body, files: placed })) return;
      input.current?.leave();
      if (compose) setCompose(undefined);
      if (action.type === "comment.create") {
        select(result);
        // It stands behind the older ones.
        setGoTo(result);
      }
    });
  }

  function options(threadId: string, comment: Reply) {
    ActionSheetIOS.showActionSheetWithOptions(
      {
        title: t("comments.options"),
        options: [t("comments.edit"), t("comments.delete"), t("common.cancel")],
        destructiveButtonIndex: 1,
        cancelButtonIndex: 2,
        userInterfaceStyle: scheme,
      },
      (index) => {
        if (index === 0) {
          drafts?.edit("comment.edit:" + comment.id, { body: comment.body, format: comment.format ?? "plain" }, names, comment.files);
          focusReply.current = true;
          setCompose({ type: "comment.edit", threadId, commentId: comment.id });
        } else if (index === 1) {
          Alert.alert(t("comments.confirmDelete"), undefined, [
            { text: t("common.cancel"), style: "cancel" },
            {
              text: t("comments.delete"),
              style: "destructive",
              onPress: () =>
                void act(async () => {
                  await onWrite(threadId, { type: "comment.delete", commentId: comment.id });
                  drafts?.delete("comment.edit:" + comment.id);
                  setCompose((current) => (current?.type === "comment.edit" && current.commentId === comment.id ? undefined : current));
                }),
            },
          ]);
        }
      },
    );
  }

  const header = (
    <View style={styles.header}>
      {error && <Banner message={t("mobileDiscussion.actionFailed")} />}
      {!inline && <InspectorHeader title={t("comments.title")} symbol="bubble.left.and.bubble.right" />}
      {(onRefresh || (commentWrites && cache?.canComment) || !!resolvedCount) && (
        <View style={styles.actions}>
          {onRefresh && (
            <PageAction scheme={scheme} label={refreshTitle} title={refreshTitle} symbol="arrow.clockwise" disabled={loading} onPress={onRefresh} />
          )}
          {commentWrites && cache?.canComment && (
            <PageAction
              scheme={scheme}
              label={t("mobileDiscussion.startThread")}
              title={t("mobileDiscussion.startThread")}
              symbol="plus"
              onPress={() => {
                if (compose?.type === "comment.create") input.current?.focus();
                else focusReply.current = true;
                setCompose({ type: "comment.create" });
              }}
            />
          )}
          {!!resolvedCount && (
            <PageAction
              scheme={scheme}
              label={t("comments.showResolved", { count: resolvedCount })}
              title={t("comments.showResolved", { count: resolvedCount })}
              symbol={resolved ? "checkmark.circle.fill" : "checkmark.circle"}
              selected={resolved}
              onPress={() => showResolved(!resolved)}
            />
          )}
        </View>
      )}
      {localOnly === "upgrade_required" && <Banner kind="offline" message={t("mobileAuth.appUpdate")} />}
      {localOnly === "offline" && <Banner kind="offline" message={t(commentWrites ? "mobileDiscussion.offlineWrites" : "mobileDiscussion.offline")} />}
      {failed && !loading && <Banner message={t("mobileDiscussion.loadFailed")} />}
      {!localOnly && !failed && (!cache || (loading && cache.status === "loading")) && <Skeleton label={t("mobileDiscussion.loading")} />}
      {!loading && cache?.status === "loading" && <InspectorMessage message={t("mobileDiscussion.noCache")} />}
      {cache?.status === "unavailable" && <InspectorMessage message={t("mobileDiscussion.pageGone")} />}
      {cache?.status === "ready" && !cache.canComment && <Caption>{t("mobileDiscussion.viewer")}</Caption>}
      {cache?.status === "ready" && !visible.length && (
        <InspectorMessage message={t(resolvedCount ? "mobileDiscussion.noOpen" : "mobileDiscussion.empty")} />
      )}
      {selectedId && !selected && cache?.status === "ready" && <Caption>{t("mobileDiscussion.threadGone")}</Caption>}
    </View>
  );
  const renderRow = (row: (typeof rows)[number]) => {
    if ("thread" in row) {
      const { thread } = row;
      return (
        <Thread
          thread={thread}
          names={names}
          links={links}
          linkLabel={linkLabel}
          onReact={
            reactions && cache?.canComment && (thread.target || thread.localCreate)
              ? ({ id: commentId }, sign, given) => void act(async () => void (await onWrite(thread.id, { type: "comment.react", commentId, sign, given })))
              : undefined
          }
          selected={!!cache?.canComment && !compose && selected?.id === thread.id}
          canComment={!!cache?.canComment}
          authorId={authorId}
          onPassage={onPassage}
          onOptions={commentWrites && cache?.canComment && !busy ? (comment) => options(thread.id, comment) : undefined}
          onReply={() => {
            setCompose(undefined);
            if (!compose && selected?.id === thread.id) input.current?.focus();
            else focusReply.current = true;
            select(thread.id);
          }}
          onResolve={() =>
            void act(async () => {
              await onWrite(thread.id, { type: "comment.resolve", resolved: !thread.resolvedAt });
              if (!thread.resolvedAt) showResolved(true);
            })
          }
        />
      );
    }
    const { item } = row;
    const { command, reason } = item;
    const body = "body" in command.payload ? command.payload.body : undefined;
    const write = isCommentWrite(command);
    const reaction = command.type === "comment.react" ? command.payload : undefined;
    const current = cache?.threads.find(({ id }) => id === item.threadId);
    const own = current?.comments.find((comment) => comment.id === command.payload.id && canChangeComment(comment, authorId));
    const currentBody = item.currentBody ?? own?.body;
    const format = "format" in command.payload ? command.payload.format : undefined;
    const shown = (body: string, format = own?.format) => shownParts({ body, format }, names, linkLabel);
    const canRetry =
      cache?.canComment && commentCanRetry(reason, command.type) && (write ? commentWrites && (command.type === "comment.create" || !!own) : !!current);
    const unconfirmed = reason === "delivery_unconfirmed_after_reset" || reason === "delivery_unconfirmed_after_expiry";
    return (
      <View style={{ padding: space[3], gap: space[2], borderWidth: 1, borderRadius: radius.card, ...divider }}>
        <Caption>{t(command.type === "comment.reply" ? "mobileDiscussion.replyHeld" : "mobileDiscussion.held")}</Caption>
        {(write || reaction) && <Caption>{t(commentLabel(command))}</Caption>}
        {reaction && <Caption strong>{reactionText(reaction.sign, t)}</Caption>}
        {reason && <Caption>{t(commentRefusal(reason, command.type))}</Caption>}
        {body && <Body parts={shown(body, format)} />}
        {command.type === "comment.edit" && currentBody !== undefined && currentBody !== body && (
          <View style={{ gap: space[1] }}>
            <Caption>{t("mobileDiscussion.serverText")}</Caption>
            <Body parts={shown(currentBody)} />
          </View>
        )}
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space[1] }}>
          {canRetry && (
            <Action
              label={t(command.type === "comment.edit" && currentBody !== undefined ? "mobileDiscussion.sendMyEdit" : "mobileDiscussion.retry")}
              disabled={!!localOnly || busy}
              onPress={() => {
                if (write) {
                  if (command.type === "comment.edit" && currentBody !== undefined) {
                    Alert.alert(t("mobileDiscussion.sendMyEdit"), shown(currentBody).map(({ text }) => text).join(""), [
                      { text: t("common.cancel"), style: "cancel" },
                      { text: t("mobileDiscussion.sendMyEdit"), onPress: () => void act(() => onRetry(item, { expectedBody: currentBody })) },
                    ]);
                  } else {
                    void act(() => onRetry(item));
                  }
                  return;
                }
                if (reaction || (command.type === "comment.reply" && !unconfirmed)) {
                  void act(() => onRetry(item));
                  return;
                }
                const message =
                  command.type === "comment.reply"
                    ? "mobileDiscussion.unconfirmed"
                    : current?.resolvedAt
                      ? "mobileDiscussion.currentResolved"
                      : "mobileDiscussion.currentOpen";
                Alert.alert(t("mobileDiscussion.retry"), t(message), [
                  { text: t("common.cancel"), style: "cancel" },
                  {
                    text: t("mobileDiscussion.retry"),
                    onPress: () =>
                      void act(() => onRetry(item, command.type === "comment.resolve" ? { expectedResolved: !!current?.resolvedAt } : undefined)),
                  },
                ]);
              }}
            />
          )}
          {body && (
            <Action
              label={t(write ? "mobileDiscussion.copyCommentText" : "mobileDiscussion.copyText")}
              onPress={() => void act(() => copyShellText(copiedComment(body)))}
            />
          )}
          {reason !== "clock_skew" && (
            <Action
              label={t(command.type === "comment.edit" && currentBody !== undefined ? "mobileDiscussion.keepServer" : "mobileDiscussion.discard")}
              disabled={busy}
              onPress={() => {
                Alert.alert(t("mobileDiscussion.discardConfirm"), undefined, [
                  { text: t("common.cancel"), style: "cancel" },
                  { text: t("mobileDiscussion.discard"), style: "destructive", onPress: () => void act(() => onDiscard(item.id)) },
                ]);
              }}
            />
          )}
        </View>
      </View>
    );
  };
  const composer = draft && Field && mentions && (
    <View style={[styles.composer, divider]}>
      {showCaption && (
        <Text numberOfLines={1} allowFontScaling={false} style={[captionStyle, { color: colors.labelSecondary[scheme], paddingHorizontal: space[2] }]}>
          {composerLabel}
        </Text>
      )}
      <Field
        key={draftKey + ":" + drafts!.number(draft)}
        ref={input}
        draft={draft}
        label={composerLabel}
        placeholder={
          !showCaption && !compose
            ? replyTo
            : t(compose?.type === "comment.edit" ? "mobileDiscussion.editPlaceholder" : compose ? "comments.pagePlaceholder" : "comments.replyPlaceholder")
        }
        sendLabel={sendLabel}
        editing={compose?.type === "comment.edit"}
        busy={busy}
        maxHeight={inputMax}
        roomForBar={roomForBar}
        pageId={pageId}
        account={mentions}
        pages={pages}
        files={record?.files}
        onAttach={record?.files && onAttach}
        onAttached={(files) => record && drafts?.addFiles(record, files)}
        onSend={send}
        onCancel={cancel}
      />
    </View>
  );
  if (inline) {
    // What is written stands where it will be: under its thread, or above them all.
    const threadId = compose?.type === "comment.edit" ? compose.threadId : compose ? undefined : selected?.id;
    return (
      <View style={styles.list}>
        {header}
        {(threadId === undefined || !visible.some(({ id }) => id === threadId)) && composer}
        {rows.map((row) => (
          <Fragment key={"thread" in row ? "thread:" + row.thread.id : "held:" + row.item.id}>
            <View ref={"thread" in row && row.thread.id === goTo ? goal : undefined}>{renderRow(row)}</View>
            {"thread" in row && row.thread.id === threadId && composer}
          </Fragment>
        ))}
      </View>
    );
  }
  return (
    <NativeDiscussionViewport
      style={[styles.flex, { paddingBottom: keyboardInset }]}
      onKeyboardInset={({ nativeEvent }) => setKeyboardInset(nativeEvent.bottom)}
    >
      <View style={styles.flex} onLayout={({ nativeEvent }) => setPanelHeight(nativeEvent.layout.height)}>
        <FlatList
          ref={list}
          style={styles.flex}
          data={rows}
          keyboardShouldPersistTaps="handled"
          contentContainerStyle={styles.list}
          keyExtractor={(row) => ("thread" in row ? "thread:" + row.thread.id : "held:" + row.item.id)}
          ListHeaderComponent={header}
          renderItem={({ item }) => renderRow(item)}
          // Those above it aren't measured yet: near it first, then to it.
          onScrollToIndexFailed={({ index, averageItemLength }) => {
            list.current?.scrollToOffset({ offset: index * averageItemLength, animated: false });
            requestAnimationFrame(() => setTimeout(() => list.current?.scrollToIndex({ index, viewPosition: 0 }), 50));
          }}
        />
        {composer}
      </View>
    </NativeDiscussionViewport>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  list: { paddingBottom: space[2], gap: space[2] },
  header: { gap: space[1] },
  actions: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: space[1] },
  banner: { minHeight: hitTarget.min, padding: space[2], gap: space[1], borderRadius: radius.row },
  avatar: { width: 28, height: 28, borderRadius: 14, alignItems: "center", justifyContent: "center" },
  threadActions: { flexDirection: "row", flexWrap: "wrap", justifyContent: "space-between", borderTopWidth: StyleSheet.hairlineWidth, paddingTop: space[1] },
  // The "@" list of the field goes over what is around it.
  composer: { paddingVertical: space[1], gap: space[1], borderTopWidth: StyleSheet.hairlineWidth, zIndex: 1 },
});
