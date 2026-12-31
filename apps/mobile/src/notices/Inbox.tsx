import { useIsFocused } from "@react-navigation/native";
import { useEffect, useMemo, useRef, useState } from "react";
import { AccessibilityInfo, AppState, Pressable, SectionList, StyleSheet, Text, View, type StyleProp, type ViewInstance, type ViewStyle } from "react-native";
import { SegmentedControl } from "../../modules/controls";
import { NativeShellSymbol } from "../../modules/shell";
import { useAccountPresentation } from "../account/preferences/AccountProvider";
import { SettingsText } from "../account/preferences/SettingsUI";
import { connection } from "../connection/runtime";
import { accountKey, type AccountIdentity } from "../connection/types";
import { EmptyState } from "../design/feedback";
import { PageAction, PageMenu } from "../design/PageAction";
import { colors, hitTarget, radius, space, typography } from "../design/tokens";
import { emojiIcon } from "../icons/display";
import { reminderAccountAvailable } from "../notifications/reminder-source";
import { formatInboxInstant, formatReminderDate } from "../reminders/model";
import { dismissReminder } from "../reminders/replica";
import { spokenKey } from "../reuse/database";
import { dateTimeFormat, intlLocale } from "../reuse/i18n";
import { laterChoices, NOTICE_LISTS, type NoticeList } from "../reuse/notices";
import { usePageInsetStyle } from "../shell/GutterFrame";
import { openAccountSync } from "../sync/native";
import type { SyncEngine } from "../sync/engine";
import { useScrollPosition } from "../tabs/useScrollPosition";
import { inboxBadge, inboxGroups, upcomingReminders, type Inbox as InboxState, type InboxGroup, type InboxItem, type NoticeTarget } from "./model";
import { NoticeLine } from "./NoticeLine";

/** So many pages or items at first, as on the web. */
const PAGE = 30;
/** Seen that long, a notice counts as read. */
export const seenAfter = 1500;
/** Below this width the buttons of a group are only their symbols. */
const roomy = 560;

type InboxProps = {
  account: AccountIdentity;
  open(target: NoticeTarget): void;
  contentStyle?: StyleProp<ViewStyle>;
  accessibilityLabel?: string;
  initialOffset?: number;
  saveOffset?(offset: number): void;
  /** The in-page title; off where a navigation bar already shows it. */
  heading?: boolean;
};
type Row = { kind: "group"; group: InboxGroup } | { kind: "more" } | { kind: "upcoming"; item: InboxItem };
type Section = { title?: "reminders.upcoming"; data: Row[] };

function syncIfOnline(account: AccountIdentity, engine: SyncEngine) {
  if (connection.getSnapshot().accounts.some((entry) => accountKey(entry.identity) === accountKey(account) && entry.state === "online")) void engine.sync();
}

/** Everything somebody was told, by the page or item it is about, and the reminders still to come. Adapted from apps/web/src/notices/InboxPage.tsx. */
export function Inbox(props: InboxProps) {
  const focused = useIsFocused();
  // Every visit begins with the open ones, and marks anew what is unread.
  return focused ? <AccountInbox key={accountKey(props.account)} {...props} /> : null;
}

function AccountInbox({ account, open, contentStyle: base, accessibilityLabel, initialOffset = 0, saveOffset, heading = true }: InboxProps) {
  const { t, scheme, locale, dateOrder } = useAccountPresentation();
  const inset = usePageInsetStyle();
  const contentStyle = [base, inset];
  const list = useRef<SectionList<Row, Section>>(null);
  const position = useScrollPosition(initialOffset, (y) => list.current?.getScrollResponder()?.scrollTo({ y, animated: false }), saveOffset);
  const [visit, setVisit] = useState<{ inbox: InboxState; fresh: ReadonlySet<string> }>();
  const [shown, setShown] = useState<NoticeList>("open");
  const [limit, setLimit] = useState(PAGE);
  const [failed, setFailed] = useState(false);
  const [now, setNow] = useState(Date.now);
  const [awake, setAwake] = useState(AppState.currentState !== "background");
  const [width, setWidth] = useState(0);
  const inbox = visit?.inbox;
  const failureText = failed ? t(inbox ? "mobileReminders.updateFailed" : "mobileReminders.unavailable") : undefined;
  useEffect(() => {
    if (failureText) AccessibilityInfo.announceForAccessibility(failureText);
  }, [failureText]);
  const { issuer, instanceId, userId } = account;
  const identity = useMemo(() => ({ issuer, instanceId, userId }), [issuer, instanceId, userId]);
  const active = useRef(false);

  useEffect(() => {
    let live = true;
    active.current = true;
    let detach: (() => void) | undefined;
    let read = 0;
    void openAccountSync(identity)
      .then((engine) => {
        if (!live) return;
        const refresh = () => {
          const version = ++read;
          void engine.readInbox().then(
            (next) => {
              if (!live || version !== read || !reminderAccountAvailable(identity)) return;
              const at = Date.now();
              const unread = inboxGroups(next, "open", at).flatMap(({ items }) => items.flatMap(({ id, unread }) => (unread ? [id] : [])));
              // What was unread when it was first shown stays marked for this visit.
              setVisit((previous) => ({ inbox: next, fresh: new Set([...(previous?.fresh ?? []), ...unread]) }));
              setNow(at);
            },
            () => {
              if (live && version === read) setFailed(true);
            },
          );
        };
        detach = engine.subscribeDiscussion(refresh);
        refresh();
      })
      .catch(() => {
        if (live) setFailed(true);
      });
    const resume = AppState.addEventListener("change", (state) => {
      setAwake(state === "active");
      if (state === "active") setNow(Date.now());
    });
    return () => {
      live = false;
      active.current = false;
      detach?.();
      resume.remove();
    };
  }, [identity]);

  function run(work: (engine: SyncEngine, allowed: () => boolean) => Promise<unknown>) {
    const allowed = () => reminderAccountAvailable(identity);
    if (!allowed()) return;
    setFailed(false);
    void openAccountSync(identity)
      .then(async (engine) => {
        await work(engine, allowed);
        syncIfOnline(identity, engine);
      })
      .catch(() => {
        if (active.current && allowed()) setFailed(true);
      });
  }

  // Something comes due, or back from "later".
  const next = inbox && inboxBadge(inbox, now).next;
  useEffect(() => {
    if (!next) return;
    const timer = setTimeout(() => setNow(Date.now()), Math.max(0, Math.min(2_147_483_647, next - now)));
    return () => clearTimeout(timer);
  }, [next, now]);

  const all = useMemo(() => (inbox ? inboxGroups(inbox, shown, now) : []), [inbox, shown, now]);
  const groups = all.slice(0, limit);
  const upcoming = useMemo(() => (inbox && shown === "open" ? upcomingReminders(inbox, now) : []), [inbox, shown, now]);
  // Reminders stay unread until they are done, and an older server has no command for the others.
  const readable = (from: InboxGroup[]) => (inbox?.complete ? from.flatMap(({ items }) => items.filter(({ notice }) => notice.kind !== "reminder")) : []);
  const seen = shown === "open" ? readable(groups).flatMap(({ id, unread, at }) => (unread ? [`${id} ${at}`] : [])).join(",") : "";
  // Once each time it comes: one that the server refused isn't sent again and again.
  const told = useRef(new Set<string>());
  useEffect(() => {
    if (!seen || !awake) return;
    const timer = setTimeout(() => {
      const untold = seen.split(",").filter((one) => !told.current.has(one));
      if (!active.current || !untold.length) return;
      untold.forEach((one) => told.current.add(one));
      run((engine) => engine.queueNotices({ type: "notices.read", payload: { ids: untold.map((one) => one.split(" ")[0]!) } }));
    }, seenAfter);
    return () => clearTimeout(timer);
  }, [seen, awake, identity]);

  // A group goes away with its button: VoiceOver goes on from the one that takes its place.
  const places = useRef(new Map<string, ViewInstance>());
  const goOn = useRef<{ from: string; to?: string }>(undefined);
  const order = groups.map(({ pageId }) => pageId).join(",");
  useEffect(() => {
    const move = goOn.current;
    if (!move || order.split(",").includes(move.from)) return;
    goOn.current = undefined;
    const view = move.to && places.current.get(move.to);
    if (view) AccessibilityInfo.sendAccessibilityEvent(view, "focus");
  }, [order]);

  function act({ pageId, items }: InboxGroup, action: "done" | { until: string | null }) {
    const at = groups.findIndex((group) => group.pageId === pageId);
    goOn.current = { from: pageId, to: (groups[at + 1] ?? groups[at - 1])?.pageId };
    const ids = items.map(({ id }) => id);
    run(async (engine, allowed) => {
      if (action !== "done") return engine.queueNotices({ type: "notices.later", payload: { ids, until: action.until } });
      if (inbox?.complete) return engine.queueNotices({ type: "notices.done", payload: { ids } });
      for (const item of items) await dismissReminder(engine, item, allowed, inbox?.context);
    });
  }

  if (!inbox)
    return (
      <View style={contentStyle}>
        <SettingsText kind="detail">{failureText ?? t("common.loading")}</SettingsText>
      </View>
    );

  const every = shown === "open" ? readable(all) : [];
  const unread = every.filter((item) => item.unread).map(({ id }) => id);
  const read = every.filter((item) => !item.unread).map(({ id }) => id);
  const wide = width >= roomy;
  const sections: Section[] = [
    ...(groups.length ? [{ data: [...groups.map((group): Row => ({ kind: "group", group })), ...(all.length > groups.length ? [{ kind: "more" } as const] : [])] }] : []),
    ...(upcoming.length ? [{ title: "reminders.upcoming" as const, data: upcoming.map((item): Row => ({ kind: "upcoming", item })) }] : []),
  ];
  const openItem = ({ pageId, notice }: InboxItem, threadId?: string) => {
    if (!reminderAccountAvailable(identity)) return;
    const { databaseId } = notice.page;
    open({ pageId, ...(databaseId && { databaseId }), ...(threadId && { threadId }) });
  };
  const button = (label: string, symbol: string, name: string, onPress: () => void) => (
    <PageAction scheme={scheme} label={`${label}: ${name}`} title={wide ? label : undefined} symbol={symbol} onPress={onPress} />
  );

  const group = (one: InboxGroup) => {
    const { page, pageId, items } = one;
    const title = page.title.trim() || t("common.untitled");
    const name = [page.key && spokenKey(page.key), title].filter(Boolean).join(" ");
    const choices = laterChoices(new Date(now));
    return (
      <View style={[styles.group, { borderColor: colors.separator[scheme] }]}>
        <View style={[styles.head, { backgroundColor: colors.sidebarBackground[scheme], borderBottomColor: colors.separator[scheme] }]}>
          <Pressable
            ref={(view) => {
              if (view) places.current.set(pageId, view);
              return () => void places.current.delete(pageId);
            }}
            accessibilityRole="link"
            accessibilityLabel={name}
            onPress={() => openItem(items[0]!)}
            style={({ pressed }) => [styles.name, pressed && { backgroundColor: colors.fillPressed[scheme] }]}
          >
            <Text accessibilityRole="header" numberOfLines={2} dynamicTypeRamp={typography.cardBody.textStyle} style={[styles.title, { color: colors.labelPrimary[scheme] }]}>
              {emojiIcon(page.icon) ? page.icon + "  " : ""}
              {!!page.key && <Text style={[styles.key, { color: colors.labelSecondary[scheme] }]}>{page.key + "  "}</Text>}
              {title}
            </Text>
          </Pressable>
          {shown === "open" && inbox.complete && (
            <PageMenu
              scheme={scheme}
              label={`${t("notices.remindLater")}: ${name}`}
              title={wide ? t("notices.remindLater") : undefined}
              symbol="clock"
              menu={JSON.stringify(
                choices.map(({ key, at }) => ({
                  id: key,
                  title: t(`notices.${key}`),
                  subtitle: dateTimeFormat({ weekday: "short", hour: "2-digit", minute: "2-digit" }, intlLocale(locale, dateOrder)).format(at),
                })),
              )}
              onPick={(id) => {
                // The list may have been open for a while.
                const choice = laterChoices().find(({ key }) => key === id) ?? choices.find(({ key }) => key === id);
                if (choice) act(one, { until: choice.at.toISOString() });
              }}
            />
          )}
          {shown === "later" && inbox.complete && button(t("notices.bringBack"), "arrow.uturn.backward", name, () => act(one, { until: null }))}
          {shown !== "done" && button(t("reminders.done"), "checkmark", name, () => act(one, "done"))}
        </View>
        {items.map((item, index) => (
          <View key={item.id} style={index > 0 && [styles.divided, { borderTopColor: colors.separator[scheme] }]}>
            <NoticeLine
              item={item}
              now={now}
              fresh={shown === "open" && (item.unread || visit.fresh.has(item.id))}
              open={() => openItem(item, item.notice.comment?.threadId)}
            />
          </View>
        ))}
      </View>
    );
  };

  const reminder = (item: InboxItem) => {
    const { date, excerpt, came, page } = item.notice;
    const day = formatReminderDate(date!, locale, dateOrder);
    const about = [page.title.trim() || t("common.untitled"), t("reminders.at", { when: formatInboxInstant(came, locale, dateOrder) })].join(" · ");
    return (
      <View style={[styles.upcoming, { borderTopColor: colors.separator[scheme] }]}>
        <Pressable
          accessibilityRole="link"
          accessibilityLabel={[day, excerpt, about].filter(Boolean).join(". ")}
          onPress={() => openItem(item)}
          style={({ pressed }) => [styles.reminder, pressed && { backgroundColor: colors.fillPressed[scheme] }]}
        >
          <SettingsText>{day}</SettingsText>
          {!!excerpt && <SettingsText kind="detail">{excerpt}</SettingsText>}
          <SettingsText kind="detail">{about}</SettingsText>
        </Pressable>
        {item.reminder?.target?.fields.dismissed?.revision &&
          button(t("reminders.done"), "checkmark", excerpt || day, () => run((engine, allowed) => dismissReminder(engine, item, allowed, inbox.context)))}
      </View>
    );
  };

  return (
    <SectionList<Row, Section>
      ref={list}
      style={styles.list}
      contentContainerStyle={contentStyle}
      accessibilityLabel={accessibilityLabel}
      scrollEventThrottle={64}
      {...position}
      onLayout={(event) => {
        position.onLayout(event);
        setWidth(event.nativeEvent.layout.width);
      }}
      sections={sections}
      keyExtractor={(row) => (row.kind === "group" ? "group:" + row.group.pageId : row.kind === "upcoming" ? "upcoming:" + row.item.id : "more")}
      stickySectionHeadersEnabled={false}
      ListHeaderComponent={
        <View style={styles.header}>
          {heading && <SettingsText kind="title">{t("reminders.title")}</SettingsText>}
          {failureText && <SettingsText kind="detail">{failureText}</SettingsText>}
          {!inbox.complete && <SettingsText kind="detail">{t("mobileReminders.olderServer")}</SettingsText>}
          {inbox.limited && <SettingsText kind="detail">{t("mobileReminders.limited")}</SettingsText>}
          {inbox.complete && (
            <View style={styles.lists}>
              <SegmentedControl
                label={t("reminders.title")}
                choices={NOTICE_LISTS.map((value) => ({ value, label: t(`notices.${value}`) }))}
                value={shown}
                onChange={(value) => {
                  setShown(value);
                  setLimit(PAGE);
                }}
              />
              {unread.length > 0 && (
                <PageAction
                  scheme={scheme}
                  label={t("notices.readAll")}
                  title={t("notices.readAll")}
                  onPress={() => run((engine) => engine.queueNotices({ type: "notices.read", payload: { ids: unread } }))}
                />
              )}
              {read.length > 0 && (
                <PageAction
                  scheme={scheme}
                  label={t("notices.doneRead")}
                  title={t("notices.doneRead")}
                  onPress={() => run((engine) => engine.queueNotices({ type: "notices.done", payload: { ids: read } }))}
                />
              )}
            </View>
          )}
          {!groups.length && upcoming.length > 0 && inbox.complete && <SettingsText kind="detail">{t("mobileReminders.emptyTitle")}</SettingsText>}
        </View>
      }
      ListEmptyComponent={
        <EmptyState
          scheme={scheme}
          glyph={<NativeShellSymbol name={shown === "later" ? "clock" : shown === "done" ? "checkmark" : "bell"} color={colors.labelTertiary[scheme]} style={styles.emptyGlyph} />}
          title={t(shown === "later" ? "notices.emptyLater" : shown === "done" ? "notices.emptyDone" : "mobileReminders.emptyTitle")}
          message={shown === "open" ? t("mobileReminders.emptyMessage") : undefined}
        />
      }
      renderSectionHeader={({ section }) =>
        section.title ? (
          <Text
            accessibilityRole="header"
            dynamicTypeRamp={typography.sidebarSection.textStyle}
            style={[styles.sectionTitle, { color: colors.labelSecondary[scheme] }]}
          >
            {t(section.title)}
          </Text>
        ) : null
      }
      renderItem={({ item: row }) =>
        row.kind === "group" ? (
          group(row.group)
        ) : row.kind === "upcoming" ? (
          reminder(row.item)
        ) : (
          <PageAction scheme={scheme} label={t("notices.more")} title={t("notices.more")} onPress={() => setLimit(limit + PAGE)} />
        )
      }
    />
  );
}

const styles = StyleSheet.create({
  list: { flex: 1 },
  header: { gap: space[2], paddingBottom: space[3] },
  lists: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", minHeight: hitTarget.min, columnGap: space[2], rowGap: space[1] },
  group: { borderWidth: StyleSheet.hairlineWidth, borderRadius: radius.card, overflow: "hidden", marginBottom: space[3] },
  head: { flexDirection: "row", alignItems: "center", paddingRight: space[1], borderBottomWidth: StyleSheet.hairlineWidth },
  name: { flex: 1, minWidth: 0, minHeight: hitTarget.min, justifyContent: "center", paddingHorizontal: space[3], paddingVertical: space[1] },
  title: { fontSize: typography.cardBody.size, fontWeight: "600" },
  key: { fontWeight: "400" },
  divided: { borderTopWidth: StyleSheet.hairlineWidth },
  sectionTitle: {
    paddingTop: space[5],
    paddingBottom: space[1.5],
    fontSize: typography.sidebarSection.size,
    lineHeight: typography.sidebarSection.lineHeight,
    fontWeight: typography.sidebarSection.weight,
    textTransform: "uppercase",
    letterSpacing: 0.4,
  },
  emptyGlyph: { width: 44, height: 44 },
  upcoming: { flexDirection: "row", alignItems: "center", gap: space[2], borderTopWidth: StyleSheet.hairlineWidth },
  reminder: { flex: 1, minWidth: 0, minHeight: hitTarget.min, gap: space[0.5], padding: space[2], borderRadius: radius.control },
});
