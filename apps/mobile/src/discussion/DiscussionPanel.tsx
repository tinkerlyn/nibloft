import { useEffect, useMemo, useRef, useState, type ComponentRef, type ReactNode } from "react";
import {
  AccessibilityInfo,
  Alert,
  Animated,
  FlatList,
  Keyboard,
  KeyboardAvoidingView,
  Pressable,
  Text,
  TextInput,
  View,
  useWindowDimensions,
} from "react-native";
import { NativeReplyKeys, NativeShellSymbol, copyShellText, shellTextScales } from "../../modules/shell";
import { useAccountPresentation } from "../account/preferences/AccountProvider";
import { useConnectionSnapshot } from "../connection";
import { accountKey, type AccountIdentity } from "../connection/types";
import { colors, hitTarget, motion, optionChip, radius, space, syncStatus, typography, type TypeToken } from "../design/tokens";
import { commentRefusal } from "../sidebar/notSent";
import type { SyncEngine } from "../sync/engine";
import { openAccountSync } from "../sync/native";
import type { DiscussionCache } from "../sync/personal/discussion";
import { commentParts, commentTime, projectDiscussion, queueDiscussion, type DiscussionThread, type HeldComment, type Reply } from "./model";

export type DiscussionPanelProps = { account: AccountIdentity; pageId: string };

type Drafts = Map<string, string>;
const savedDrafts = new WeakMap<SyncEngine, Map<string, Drafts>>();
const plannedRetries = new Set(["queue_remaining", "receipt_deferred", "snapshot_only"]);

export function DiscussionPanel(props: DiscussionPanelProps) {
  return <ConnectedDiscussion key={JSON.stringify([accountKey(props.account), props.pageId])} {...props} />;
}

function ConnectedDiscussion({ account, pageId }: DiscussionPanelProps) {
  const { t } = useAccountPresentation();
  const { accounts } = useConnectionSnapshot();
  const person = accounts.find(({ identity }) => accountKey(identity) === accountKey(account));
  const [engine, setEngine] = useState<SyncEngine>();
  const [cache, setCache] = useState<DiscussionCache>();
  const [network, setNetwork] = useState<"offline" | "failed" | "normal">("normal");
  const [loadError, setLoadError] = useState(false);
  const localDrafts = useRef<Drafts>(new Map());
  const identity = useRef(account);

  const refreshPage = async (opened: SyncEngine) => {
    try {
      await opened.refreshDiscussion(pageId);
      setLoadError(false);
    } catch {
      setLoadError(true);
    }
  };

  useEffect(() => {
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
            setLoadError(false);
          } else if (sync.phase === "retry") {
            setNetwork(["offline", "timeout"].includes(sync.reason) ? "offline" : plannedRetries.has(sync.reason) ? "normal" : "failed");
          }
        };
        const read = () => {
          const requested = ++version;
          void opened
            .readDiscussion(pageId)
            .then((result) => {
              if (current && requested === version) {
                setCache((previous) => (JSON.stringify(previous) === JSON.stringify(result) ? previous : result));
              }
            })
            .catch(() => {
              if (current && requested === version) setLoadError(true);
            });
        };
        unsubscribes = [opened.subscribeDiscussion(read), opened.subscribeStatus(status), ...(opened.personal ? [opened.personal.watchPage(pageId)] : [])];
        read();
        status();
        void opened.refreshDiscussion(pageId).catch(() => {
          if (current) setLoadError(true);
        });
      })
      .catch(() => {
        if (current) setLoadError(true);
      });
    return () => {
      current = false;
      for (const unsubscribe of unsubscribes) unsubscribe();
    };
  }, [pageId]);

  const offline = person?.state === "offline" || network === "offline";
  const unavailable = person?.state === "needs_sign_in" || person?.state === "signed_out" || !!person?.recoveryPending;
  let drafts = localDrafts.current;
  if (engine) {
    const byPage = savedDrafts.get(engine) ?? new Map<string, Drafts>();
    if (!savedDrafts.has(engine)) savedDrafts.set(engine, byPage);
    drafts = byPage.get(pageId) ?? new Map();
    if (!byPage.has(pageId)) byPage.set(pageId, drafts);
    if (unavailable) byPage.clear();
  }

  return (
    <DiscussionContent
      cache={unavailable ? undefined : cache}
      authorId={account.userId}
      authorName={person?.displayName}
      offline={offline}
      failed={!offline && (loadError || unavailable || network === "failed")}
      drafts={drafts}
      onRefresh={() => engine && void refreshPage(engine)}
      onReply={async (id, body) => {
        if (!engine) throw new Error();
        await queueDiscussion(engine, pageId, id, person?.displayName ?? t("mobileDiscussion.you"), { type: "comment.reply", body });
        if (!offline) void engine.sync();
      }}
      onResolve={async (id, resolved) => {
        if (!engine) throw new Error();
        await queueDiscussion(engine, pageId, id, person?.displayName ?? t("mobileDiscussion.you"), { type: "comment.resolve", resolved });
        if (!offline) void engine.sync();
      }}
      onRetry={async ({ id, reason }, expectedResolved) => {
        if (!engine) throw new Error();
        if (reason !== "clock_skew") await engine.resubmitNotSent(id, { overwrite: expectedResolved !== undefined, expectedResolved });
        await engine.sync();
      }}
      onDiscard={async (id) => {
        if (!(await engine?.discardNotSent(id))) throw new Error();
      }}
    />
  );
}

function useDiscussionType(token: TypeToken) {
  const { fontScale } = useWindowDimensions();
  const scales: Partial<Record<string, number>> = useMemo(() => shellTextScales(), [fontScale]);
  const scale = Math.min(scales[token.textStyle] ?? fontScale, token.maxScale ?? Infinity);
  return { fontSize: token.size * scale, lineHeight: token.lineHeight * scale, fontWeight: token.weight };
}

function Action({
  label,
  onPress,
  disabled,
  selected,
  symbol,
}: {
  label: string;
  onPress: () => void;
  disabled?: boolean;
  selected?: boolean;
  symbol?: string;
}) {
  const { scheme } = useAccountPresentation();
  const style = useDiscussionType(typography.cardBody);
  const [hovered, setHovered] = useState(false);
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled, selected }}
      disabled={disabled}
      onPress={onPress}
      onHoverIn={() => setHovered(true)}
      onHoverOut={() => setHovered(false)}
      style={({ pressed }) => ({
        minHeight: hitTarget.min,
        minWidth: hitTarget.min,
        flexDirection: "row",
        alignItems: "center",
        justifyContent: "center",
        gap: space[1],
        paddingHorizontal: space[2],
        borderRadius: radius.control,
        backgroundColor: pressed ? colors.fillPressed[scheme] : hovered ? colors.fillHover[scheme] : selected ? colors.fillSelected[scheme] : undefined,
        opacity: disabled ? 0.5 : 1,
      })}
    >
      {symbol && <NativeShellSymbol name={symbol} color={colors.tint[scheme]} style={{ width: style.fontSize, height: style.fontSize }} />}
      <Text allowFontScaling={false} style={[style, { color: colors.tint[scheme], fontWeight: "600", flexShrink: 1 }]}>
        {label}
      </Text>
    </Pressable>
  );
}

function Caption({ children }: { children: ReactNode }) {
  const { scheme } = useAccountPresentation();
  const style = useDiscussionType(typography.cardMeta);
  return (
    <Text allowFontScaling={false} style={[style, { color: colors.labelSecondary[scheme] }]}>
      {children}
    </Text>
  );
}

function Banner({ message, kind = "failed", action }: { message: string; kind?: "offline" | "failed"; action?: ReactNode }) {
  const { scheme } = useAccountPresentation();
  useEffect(() => {
    AccessibilityInfo.announceForAccessibility(message);
  }, [message]);
  return (
    <View style={{ minHeight: hitTarget.min, padding: space[2], gap: space[1], backgroundColor: syncStatus[kind].background[scheme] }}>
      <Caption>{message}</Caption>
      {action}
    </View>
  );
}

function EmptyState({ message }: { message: string }) {
  const { scheme } = useAccountPresentation();
  const style = useDiscussionType(typography.stateMessage);
  return (
    <View style={{ alignItems: "center", paddingVertical: space[4] }}>
      <Text allowFontScaling={false} style={[style, { color: colors.labelSecondary[scheme], textAlign: "center", maxWidth: 420 }]}>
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

type Parts = ReturnType<typeof commentParts>;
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

const avatarColors = [optionChip.blue, optionChip.green, optionChip.orange, optionChip.purple, optionChip.pink, optionChip.brown];

function Comment({ comment, names, reply }: { comment: Reply; names: ReadonlyMap<string, string>; reply: boolean }) {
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
  const index = Array.from(comment.authorId).reduce((hash, char) => (Math.imul(hash, 31) + char.charCodeAt(0)) >>> 0, 0) % avatarColors.length;
  const avatar = avatarColors[index]!;
  const parts = commentParts(comment.body, names);
  const time = commentTime(comment.createdAt, locale);
  const queued = comment.pending && t("mobileDiscussion.queued");
  const edited = comment.editedAt && t("comments.edited");
  const label = [
    author,
    time.accessibility,
    edited,
    parts.map(({ text, mention }) => (mention && text === "@?" ? t("mobileDiscussion.someone") : text)).join(""),
    queued,
  ]
    .filter(Boolean)
    .join(", ");
  return (
    <View accessible accessibilityLabel={label} style={{ flexDirection: "row", gap: space[2], marginStart: reply ? (fontScale >= 1.5 ? space[2] : 34) : 0 }}>
      {fontScale < 1.5 && (
        <View style={{ width: 26, height: 26, borderRadius: 13, backgroundColor: avatar.fill[scheme], alignItems: "center", justifyContent: "center" }}>
          <Text allowFontScaling={false} style={{ color: avatar.label[scheme], fontSize: typography.cardMeta.size }}>
            {initials}
          </Text>
        </View>
      )}
      <View style={{ flex: 1, gap: space[1] }}>
        <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "baseline", columnGap: space[2] }}>
          <Caption>{author}</Caption>
          <Caption>
            {time.display}
            {edited ? " · " + edited : ""}
          </Caption>
        </View>
        <Body parts={parts} />
        {queued && <Caption>{queued}</Caption>}
      </View>
    </View>
  );
}

function Thread({
  thread,
  names,
  selected,
  canComment,
  onReply,
  onResolve,
}: {
  thread: DiscussionThread;
  names: ReadonlyMap<string, string>;
  selected: boolean;
  canComment: boolean;
  onReply: () => void;
  onResolve: () => void;
}) {
  const { scheme, t } = useAccountPresentation();
  const author = thread.comments[0]?.authorName || t("mobileDiscussion.someone");
  const resolved = !!thread.resolvedAt;
  return (
    <View
      style={{
        padding: space[3],
        gap: space[3],
        borderWidth: selected ? 2 : 1,
        borderRadius: radius.card,
        borderColor: selected ? colors.tint[scheme] : colors.separator[scheme],
        backgroundColor: colors.background[scheme],
        opacity: resolved ? 0.7 : 1,
      }}
    >
      {!thread.anchor && <Caption>{t("comments.onPage")}</Caption>}
      {!!thread.quote && (
        <View
          style={{
            borderStartWidth: 4,
            padding: space[2],
            borderColor: colors.commentHighlightLine[scheme],
            backgroundColor: colors.commentHighlightFill[scheme],
          }}
        >
          <Caption>{thread.quote}</Caption>
        </View>
      )}
      {thread.comments.map((comment, index) => (
        <Comment key={comment.id} comment={comment} names={names} reply={index > 0} />
      ))}
      {resolved && <Caption>{thread.resolvedByName ? t("comments.resolvedBy", { name: thread.resolvedByName }) : t("mobileDiscussion.resolved")}</Caption>}
      {thread.pendingResolution && <Caption>{t("mobileDiscussion.queued")}</Caption>}
      {canComment && !!thread.target && (
        <View style={{ flexDirection: "row", justifyContent: "space-between", flexWrap: "wrap" }}>
          <Action label={t("mobileDiscussion.replyTo", { name: author })} selected={selected} onPress={onReply} />
          <Action label={t(resolved ? "comments.reopen" : "comments.resolve")} symbol={resolved ? "arrow.uturn.backward" : "checkmark"} onPress={onResolve} />
        </View>
      )}
    </View>
  );
}

type ContentProps = {
  cache?: DiscussionCache;
  authorId: string;
  authorName?: string;
  offline: boolean;
  failed: boolean;
  drafts: Drafts;
  onRefresh: () => void;
  onReply: (id: string, body: string) => Promise<void>;
  onResolve: (id: string, resolved: boolean) => Promise<void>;
  onRetry: (held: HeldComment, expectedResolved?: boolean) => Promise<void>;
  onDiscard: (id: string) => Promise<void>;
};

function DiscussionContent({ cache, authorId, authorName, offline, failed, drafts, onRefresh, onReply, onResolve, onRetry, onDiscard }: ContentProps) {
  const { scheme, t } = useAccountPresentation();
  const [selectedId, select] = useState<string | null>();
  const [draftVersion, setDraftVersion] = useState(0);
  const [resolved, showResolved] = useState(false);
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const input = useRef<ComponentRef<typeof TextInput>>(null);
  const caret = useRef<{ start: number; end: number } | undefined>(undefined);
  const [nextCaret, setNextCaret] = useState<{ start: number; end: number }>();
  const focusReply = useRef(false);
  const [error, setError] = useState(false);
  const headerStyle = useDiscussionType(typography.inspectorSection);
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
      ? (visible.find(({ id, target }) => target && drafts.has(id)) ?? visible.find(({ target }) => !!target))
      : threads.find(({ id, target }) => id === selectedId && !!target);
  const resolvedCount = threads.length - threads.filter(({ resolvedAt }) => !resolvedAt).length;
  const draft = selected ? (drafts.get(selected.id) ?? "") : "";
  const divider = { borderColor: colors.separator[scheme] };
  const rows = [...visible.map((thread) => ({ thread })), ...held.map((item) => ({ item }))];

  useEffect(() => {
    caret.current = undefined;
    setNextCaret(undefined);
    if (focusReply.current && selected) {
      focusReply.current = false;
      input.current?.focus();
    }
  }, [selected?.id]);

  function updateDraft(id: string, text: string) {
    if (text) drafts.set(id, text);
    else drafts.delete(id);
    setDraftVersion((version) => version + 1);
  }

  async function act(run: () => Promise<void>) {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setError(false);
    try {
      await run();
    } catch {
      setError(true);
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }

  function cancel() {
    Keyboard.dismiss();
    select(null);
  }

  function send() {
    if (!selected || !draft.trim()) return;
    const id = selected.id;
    void act(async () => {
      await onReply(id, draft);
      if (drafts.get(id) === draft) {
        updateDraft(id, "");
        Keyboard.dismiss();
      }
    });
  }

  function newline() {
    if (!selected) return;
    const { start, end } = caret.current ?? { start: draft.length, end: draft.length };
    if (draft.length - (end - start) >= 10_000) return;
    setNextCaret({ start: start + 1, end: start + 1 });
    updateDraft(selected.id, draft.slice(0, start) + "\n" + draft.slice(end));
  }

  return (
    <KeyboardAvoidingView behavior="padding" style={{ flex: 1, backgroundColor: colors.inspectorBackground[scheme] }}>
      <View
        style={{
          flexDirection: "row",
          flexWrap: "wrap",
          alignItems: "center",
          justifyContent: "space-between",
          paddingHorizontal: space[3],
          paddingVertical: space[1],
          borderBottomWidth: 1,
          ...divider,
        }}
      >
        <Text accessibilityRole="header" allowFontScaling={false} style={[headerStyle, { color: colors.labelPrimary[scheme], paddingVertical: space[2] }]}>
          {t("comments.title")}
        </Text>
        {!!resolvedCount && <Action label={t("comments.showResolved", { count: resolvedCount })} selected={resolved} onPress={() => showResolved(!resolved)} />}
      </View>
      {offline && <Banner kind="offline" message={t("mobileDiscussion.offline")} />}
      {failed && <Banner message={t("mobileDiscussion.loadFailed")} action={<Action label={t("mobileDiscussion.retry")} onPress={onRefresh} />} />}
      {error && <Banner message={t("mobileDiscussion.actionFailed")} />}
      <FlatList
        data={rows}
        extraData={draftVersion}
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={{ padding: space[3], gap: space[3] }}
        keyExtractor={(row) => ("thread" in row ? "thread:" + row.thread.id : "held:" + row.item.id)}
        ListHeaderComponent={
          <>
            {!offline && !failed && (!cache || cache.status === "loading") && <Skeleton label={t("mobileDiscussion.loading")} />}
            {offline && (!cache || cache.status === "loading") && <EmptyState message={t("mobileDiscussion.noCache")} />}
            {cache?.status === "unavailable" && <EmptyState message={t("mobileDiscussion.pageGone")} />}
            {cache?.status === "ready" && !cache.canComment && <Caption>{t("mobileDiscussion.viewer")}</Caption>}
            {cache?.status === "ready" && !visible.length && <EmptyState message={t(resolvedCount ? "mobileDiscussion.noOpen" : "mobileDiscussion.empty")} />}
            {selectedId && !selected && cache?.status === "ready" && <Caption>{t("mobileDiscussion.threadGone")}</Caption>}
          </>
        }
        renderItem={({ item: row }) => {
          if ("thread" in row) {
            const { thread } = row;
            return (
              <Thread
                thread={thread}
                names={names}
                selected={selected?.id === thread.id}
                canComment={!!cache?.canComment}
                onReply={() => {
                  if (selected?.id === thread.id) input.current?.focus();
                  else focusReply.current = true;
                  select(thread.id);
                }}
                onResolve={() =>
                  void act(async () => {
                    await onResolve(thread.id, !thread.resolvedAt);
                    if (!thread.resolvedAt) showResolved(true);
                  })
                }
              />
            );
          }
          const { item } = row;
          const { command, reason } = item;
          const body = command.type === "comment.reply" ? command.payload.body : undefined;
          const current = cache?.threads.find(({ id }) => id === item.threadId);
          const unconfirmed = reason === "delivery_unconfirmed_after_reset" || reason === "delivery_unconfirmed_after_expiry";
          return (
            <View style={{ padding: space[3], gap: space[2], borderWidth: 1, borderRadius: radius.card, ...divider }}>
              <Caption>{t(body ? "mobileDiscussion.replyHeld" : "mobileDiscussion.held")}</Caption>
              {reason && <Caption>{t(commentRefusal(reason, !!body))}</Caption>}
              {body && <Body parts={commentParts(body, names)} />}
              <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space[1] }}>
                {current && cache?.canComment && reason !== "comment_delivery_unconfirmed" && (
                  <Action
                    label={t("mobileDiscussion.retry")}
                    disabled={offline || busy}
                    onPress={() => {
                      if (command.type === "comment.reply" && !unconfirmed) {
                        void act(() => onRetry(item));
                        return;
                      }
                      const message =
                        command.type === "comment.reply"
                          ? "mobileDiscussion.unconfirmed"
                          : current.resolvedAt
                            ? "mobileDiscussion.currentResolved"
                            : "mobileDiscussion.currentOpen";
                      Alert.alert(t("mobileDiscussion.retry"), t(message), [
                        { text: t("common.cancel"), style: "cancel" },
                        {
                          text: t("mobileDiscussion.retry"),
                          onPress: () => void act(() => onRetry(item, command.type === "comment.resolve" ? !!current.resolvedAt : undefined)),
                        },
                      ]);
                    }}
                  />
                )}
                {body && <Action label={t("mobileDiscussion.copyText")} onPress={() => void act(() => copyShellText(body))} />}
                {reason !== "clock_skew" && (
                  <Action
                    label={t("mobileDiscussion.discard")}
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
        }}
      />
      {selected && cache?.canComment && (
        <View style={{ padding: space[3], gap: space[1], borderTopWidth: 1, ...divider }}>
          <Caption>{t("mobileDiscussion.replyTo", { name: selected.comments[0]?.authorName || t("mobileDiscussion.someone") })}</Caption>
          <NativeReplyKeys
            onReplyKey={({ nativeEvent }) => {
              if (nativeEvent.key === "send") send();
              else if (nativeEvent.key === "newline") newline();
              else cancel();
            }}
          >
            <TextInput
              key={selected.id}
              ref={input}
              multiline
              returnKeyType="send"
              submitBehavior="submit"
              onSubmitEditing={send}
              maxLength={10_000}
              allowFontScaling={false}
              accessibilityLabel={t("mobileDiscussion.replyTo", { name: selected.comments[0]?.authorName || t("mobileDiscussion.someone") })}
              placeholder={t("comments.replyPlaceholder")}
              placeholderTextColor={colors.labelSecondary[scheme]}
              value={draft}
              selection={nextCaret}
              onSelectionChange={({ nativeEvent }) => {
                caret.current = nativeEvent.selection;
                if (nextCaret?.start === nativeEvent.selection.start && nextCaret.end === nativeEvent.selection.end) setNextCaret(undefined);
              }}
              onChangeText={(text) => {
                setNextCaret(undefined);
                updateDraft(selected.id, text);
              }}
              style={[
                inputStyle,
                {
                  minHeight: hitTarget.min,
                  maxHeight: Math.max(130, inputStyle.lineHeight * 3),
                  borderWidth: 1,
                  borderRadius: radius.capsule,
                  color: colors.labelPrimary[scheme],
                  ...divider,
                  paddingHorizontal: space[3],
                  paddingVertical: space[2],
                },
              ]}
            />
          </NativeReplyKeys>
          <View style={{ flexDirection: "row", justifyContent: "flex-end", flexWrap: "wrap" }}>
            <Action label={t("common.cancel")} onPress={cancel} />
            <Action label={t("comments.send")} disabled={busy || !draft.trim()} onPress={send} />
          </View>
        </View>
      )}
    </KeyboardAvoidingView>
  );
}
