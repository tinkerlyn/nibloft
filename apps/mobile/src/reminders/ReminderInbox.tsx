import { useEffect, useRef, useState } from "react";
import { usePageInsetStyle } from "../shell/GutterFrame";
import { useIsFocused } from "@react-navigation/native";
import { AccessibilityInfo, AppState, Pressable, SectionList, StyleSheet, Text, View, type StyleProp, type ViewStyle } from "react-native";
import { useAccountPresentation } from "../account/preferences/AccountProvider";
import { SettingsButton, SettingsText } from "../account/preferences/SettingsUI";
import { connection } from "../connection/runtime";
import { accountKey, type AccountIdentity } from "../connection/types";
import { reminderAccountAvailable } from "../notifications/reminder-source";
import { NativeShellSymbol } from "../../modules/shell";
import { EmptyState } from "../design/feedback";
import { colors, hitTarget, radius, space, typography } from "../design/tokens";
import { openAccountSync } from "../sync/native";
import { useScrollPosition } from "../tabs/useScrollPosition";
import { formatInboxInstant, inboxSections, reminderTimes, visitedUnread, type Inbox, type InboxFrame } from "./model";
import { queueInboxAction } from "./replica";

type OpenPage = (pageId: string) => void;
type InboxSection = { title: "comments.notifications" | "reminders.due" | "reminders.upcoming" };

function syncIfOnline(account: AccountIdentity, sync: () => Promise<unknown>) {
  if (connection.getSnapshot().accounts.some((entry) => accountKey(entry.identity) === accountKey(account) && entry.state === "online")) void sync();
}

type InboxProps = {
  account: AccountIdentity;
  open: OpenPage;
  contentStyle?: StyleProp<ViewStyle>;
  accessibilityLabel?: string;
  initialOffset?: number;
  saveOffset?(offset: number): void;
  /** The in-page title; off where a navigation bar already shows it. */
  heading?: boolean;
};

export function ReminderInbox(props: InboxProps) {
  const focused = useIsFocused();
  // Reset the read highlight, action status and unread timer for every visit.
  return focused ? <AccountReminderInbox key={accountKey(props.account)} {...props} /> : null;
}

function AccountReminderInbox({ account, open, contentStyle: base, accessibilityLabel, initialOffset = 0, saveOffset, heading = true }: InboxProps) {
  const { t, scheme, locale, dateOrder } = useAccountPresentation();
  const inset = usePageInsetStyle();
  const contentStyle = [base, inset];
  const list = useRef<SectionList<InboxFrame, InboxSection>>(null);
  const position = useScrollPosition(initialOffset, (y) => list.current?.getScrollResponder()?.scrollTo({ y, animated: false }), saveOffset);
  const [visit, setVisit] = useState<{ snapshot: Inbox; highlighted: ReadonlySet<string> }>();
  const snapshot = visit?.snapshot;
  const [failed, setFailed] = useState(false);
  const [now, setNow] = useState(Date.now);
  const failureText = failed ? t(snapshot ? "mobileReminders.updateFailed" : "mobileReminders.unavailable") : undefined;
  useEffect(() => {
    if (failureText) AccessibilityInfo.announceForAccessibility(failureText);
  }, [failureText]);
  const active = useRef(false);
  const { issuer, instanceId, userId } = account;

  useEffect(() => {
    let live = true;
    active.current = true;
    let detach: (() => void) | undefined;
    let read = 0;
    const identity = { issuer, instanceId, userId };
    void openAccountSync(identity)
      .then((engine) => {
        if (!live) return;
        const refresh = () => {
          const version = ++read;
          void engine.readReminderInbox().then(
            (inbox) => {
              if (live && version === read && reminderAccountAvailable(identity)) {
                setVisit((previous) => ({ snapshot: inbox, highlighted: visitedUnread(inbox.activity, previous?.highlighted) }));
                setNow(Date.now());
              }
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
      if (state !== "active") return;
      setNow(Date.now());
    });
    return () => {
      live = false;
      active.current = false;
      detach?.();
      resume.remove();
    };
  }, [issuer, instanceId, userId]);

  function submit(item: InboxFrame) {
    const allowed = () => reminderAccountAvailable(account);
    if (!allowed()) return;
    setFailed(false);
    void openAccountSync(account)
      .then(async (engine) => {
        await queueInboxAction(engine, item, allowed, snapshot?.context);
        syncIfOnline(account, () => engine.sync());
      })
      .catch(() => {
        if (active.current && allowed()) setFailed(true);
      });
  }

  const sections = snapshot && inboxSections(snapshot, now);
  const next = sections?.upcoming[0]?.value.remindAt;
  useEffect(() => {
    if (!next) return;
    const timer = setTimeout(() => setNow(Date.now()), Math.max(0, Math.min(2_147_483_647, Date.parse(next) - now)));
    return () => clearTimeout(timer);
  }, [next, now]);

  // Match the browser's short inbox visit before recording comment activity as seen.
  useEffect(() => {
    if (!snapshot) return;
    const unread = snapshot.activity.filter(({ value, target }) => !value.read && target?.fields.read?.revision);
    if (!unread.length) return;
    const identity = { issuer, instanceId, userId };
    const allowed = () => active.current && reminderAccountAvailable(identity);
    const timer = setTimeout(() => {
      if (!allowed()) return;
      void openAccountSync(identity)
        .then(async (engine) => {
          await Promise.all(unread.map((item) => queueInboxAction(engine, item, allowed, snapshot.context)));
          if (allowed()) syncIfOnline(identity, () => engine.sync());
        })
        .catch(() => {
          if (allowed()) setFailed(true);
        });
    }, 1500);
    return () => clearTimeout(timer);
  }, [snapshot, issuer, instanceId, userId]);

  if (!sections)
    return (
      <View style={contentStyle}>
        <SettingsText kind="detail">{failureText ?? t("common.loading")}</SettingsText>
      </View>
    );

  const groups = [
    { title: "comments.notifications", items: sections.activity },
    { title: "reminders.due", items: sections.due },
    { title: "reminders.upcoming", items: sections.upcoming },
  ] as const;

  function openItem(item: InboxFrame) {
    if (!reminderAccountAvailable(account)) return;
    if (item.kind === "notification" && !item.value.read) submit(item);
    open(item.pageId);
  }

  return (
    <SectionList<InboxFrame, InboxSection>
      ref={list}
      style={styles.list}
      contentContainerStyle={contentStyle}
      accessibilityLabel={accessibilityLabel}
      scrollEventThrottle={64}
      {...position}
      sections={groups.filter(({ items }) => items.length).map(({ title, items }) => ({ title, data: items }))}
      keyExtractor={({ kind, id }) => kind + ":" + id}
      stickySectionHeadersEnabled={false}
      ListHeaderComponent={
        heading || failureText || snapshot?.limited ? (
          <View style={styles.messages}>
            {heading && <SettingsText kind="title">{t("reminders.title")}</SettingsText>}
            {failureText && <SettingsText kind="detail">{failureText}</SettingsText>}
            {snapshot?.limited && <SettingsText kind="detail">{t("mobileReminders.limited")}</SettingsText>}
          </View>
        ) : undefined
      }
      ListEmptyComponent={
        <EmptyState
          scheme={scheme}
          glyph={<NativeShellSymbol name="bell" color={colors.labelTertiary[scheme]} style={styles.emptyGlyph} />}
          title={t("mobileReminders.emptyTitle")}
          message={t("mobileReminders.emptyMessage")}
        />
      }
      renderSectionHeader={({ section }) => (
        <View style={styles.sectionHeader}>
          <Text
            accessibilityRole="header"
            dynamicTypeRamp={typography.sidebarSection.textStyle}
            style={[styles.sectionTitle, { color: colors.labelSecondary[scheme] }]}
          >
            {t(section.title)}
          </Text>
        </View>
      )}
      renderItem={({ item }) => {
        const { value } = item;
        const times = item.kind === "reminder" ? reminderTimes(item.value, locale, dateOrder) : undefined;
        const unread = item.kind === "notification" && !item.value.read;
        const highlighted = item.kind === "notification" && visit?.highlighted.has(item.id);
        const heading =
          item.kind === "reminder"
            ? times?.date
            : t(
                item.value.kind === "page_mention"
                  ? "mentions.mentionedYou"
                  : item.value.kind === "mention"
                    ? "comments.mentionedYou"
                    : "comments.repliedToYou",
                { name: item.value.actorName },
              );
        const excerpt = item.kind === "reminder" ? item.value.text : item.value.excerpt;
        const time = item.kind === "reminder" ? t("reminders.at", { when: times!.due }) : formatInboxInstant(item.value.createdAt, locale, dateOrder);
        return (
          <View style={[styles.row, { borderTopColor: colors.separator[scheme] }]}>
            <Pressable
              accessibilityRole="link"
              accessibilityLabel={[unread ? t("mobileReminders.unread") : undefined, heading, excerpt, value.pageTitle || t("common.untitled"), time]
                .filter(Boolean)
                .join(". ")}
              onPress={() => openItem(item)}
              style={({ pressed }) => [
                styles.link,
                { backgroundColor: (pressed ? colors.fillPressed : highlighted ? colors.fillSelected : colors.background)[scheme] },
              ]}
            >
              <Text
                dynamicTypeRamp={typography.sidebarRow.textStyle}
                style={{ color: colors.labelPrimary[scheme], fontSize: typography.sidebarRow.size, fontWeight: "600" }}
              >
                {heading}
              </Text>
              {!!excerpt && <SettingsText>{excerpt}</SettingsText>}
              <SettingsText kind="detail">
                {value.pageIcon ? value.pageIcon + " " : ""}
                {value.pageTitle || t("common.untitled")}
              </SettingsText>
              <SettingsText kind="detail">{time}</SettingsText>
              {unread && <SettingsText kind="detail">{t("mobileReminders.unread")}</SettingsText>}
            </Pressable>
            {item.kind === "reminder" && item.target?.fields.dismissed?.revision && (
              <SettingsButton label={t("reminders.done")} accessibilityLabel={`${t("reminders.done")}. ${excerpt || heading}`} onPress={() => submit(item)} />
            )}
          </View>
        );
      }}
    />
  );
}

const styles = StyleSheet.create({
  list: { flex: 1 },
  messages: { gap: space[2] },
  sectionHeader: { paddingTop: space[5], paddingBottom: space[1.5] },
  sectionTitle: {
    fontSize: typography.sidebarSection.size,
    lineHeight: typography.sidebarSection.lineHeight,
    fontWeight: typography.sidebarSection.weight,
    textTransform: "uppercase",
    letterSpacing: 0.4,
  },
  emptyGlyph: { width: 44, height: 44 },
  row: { borderTopWidth: StyleSheet.hairlineWidth, paddingTop: space[2], alignItems: "flex-start", gap: space[2] },
  link: { width: "100%", minHeight: hitTarget.min, padding: space[2], gap: space[1], borderRadius: radius.control },
});
