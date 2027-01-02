import type { ReactNode } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { NativeShellSymbol } from "../../modules/shell";
import { useAccountPresentation } from "../account/preferences/AccountProvider";
import { colors, hitTarget, optionChip, space, typography } from "../design/tokens";
import { formatReminderDate, formatInboxInstant } from "../reminders/model";
import { formatDate } from "../reuse/database";
import { intlLocale } from "../reuse/i18n";
import { COMMENT_REACTIONS, moreOfMany, noticeSentence, noticeState, watchedNotice, type NoticeKind, type NoticeOption } from "../reuse/notices";
import type { InboxGroup } from "./model";

const SYMBOLS: Record<NoticeKind, string> = {
  assigned: "person.crop.circle.badge.checkmark",
  added: "bell",
  entered: "line.3.horizontal.decrease.circle",
  status: "circle.dotted.circle",
  due: "calendar",
  assignee: "person.2",
  comment: "bubble.left",
  reaction: "face.smiling",
  feature: "puzzlepiece.extension",
  reply: "bubble.left",
  mention: "at",
  page_mention: "at",
  reminder: "alarm",
};

/** One notice: what happened, what it changed, and when. Adapted from `NoticeLine` in apps/web/src/notices/InboxPage.tsx. */
export function NoticeLine({ item, fresh, now, open }: { item: InboxGroup["items"][number]; fresh: boolean; now: number; open(): void }) {
  const { t, scheme, locale, dateOrder } = useAccountPresentation();
  const { notice, at } = item;
  const { kind, views, status, due, assignees, comment, reactions, excerpt, automatic, laterUntil } = notice;
  const primary = { color: colors.labelPrimary[scheme] };
  const quiet = { color: colors.labelSecondary[scheme] };
  const none = t("notices.none");
  const date = (value: NonNullable<typeof due>["before"]) => (value ? formatDate(value, intlLocale(locale, dateOrder)) : none);
  const named = (option: NoticeOption | null) => (option ? (option.name ?? t("notices.unknown")) : none);
  const chip = (option: NoticeOption | null) => {
    if (!option) return none;
    const { fill, label } = optionChip[option.color];
    return <Text style={{ backgroundColor: fill[scheme], color: label[scheme] }}>{`\u00a0${named(option)}\u00a0`}</Text>;
  };
  const people = (key: "added" | "removed") => {
    const { names, others } = assignees![key];
    const all = [...names, ...(others ? [t("notices.others", { count: others })] : [])];
    return all.length ? [t(`notices.${key}`, { names: all.join(", ") })] : [];
  };
  const sentence = noticeSentence(notice, t, (day) => formatReminderDate(day, locale, dateOrder));
  const text = comment?.excerpt ?? excerpt;
  // Of several items only what all of them have now.
  const change = (before: string | undefined, after: string, shown: ReactNode = before === undefined ? after : `${before} → ${after}`) => ({
    spoken: before === undefined ? after : `${before}, ${after}`,
    shown,
  });
  const details: { spoken: string; shown: ReactNode }[] = [
    ...(views ? [t("notices.view", { count: views.length, names: views.map(({ name }) => name).join(", ") })] : []).map((said) => ({ spoken: said, shown: said })),
    ...(status
      ? [
          change(
            status.before === undefined ? undefined : named(status.before),
            named(status.after),
            <>
              {status.before !== undefined && <>{chip(status.before)} → </>}
              {chip(status.after)}
            </>,
          ),
        ]
      : []),
    ...(due ? [change(due.before === undefined ? undefined : date(due.before), date(due.after))] : []),
    // That one was added oneself is what the sentence says.
    ...(assignees ? [...(kind === "assigned" ? [] : people("added")), ...people("removed")] : []).map((said) => ({ spoken: said, shown: said })),
    ...(reactions?.signs.map(({ sign, names }) => ({
      spoken: t("comments.reactedWith", { reaction: t(`comments.reaction.${sign}`), names: names.join(", ") }),
      shown: `${COMMENT_REACTIONS[sign]} ${names.join(", ")}`,
    })) ?? []),
    ...moreOfMany(notice, notice.page.kind, t).map((said) => ({ spoken: said, shown: said })),
  ];
  const later = noticeState(kind, notice, now).list === "later";
  const about = [
    later ? t("notices.until", { when: formatInboxInstant(laterUntil!, locale, dateOrder) }) : formatInboxInstant(at, locale, dateOrder),
    automatic && t("notices.automatic"),
    watchedNotice(kind) && t("notices.youWatch"),
  ].filter(Boolean);
  return (
    <Pressable
      accessibilityRole="link"
      accessibilityLabel={[fresh && t("notices.unread"), sentence, ...details.map(({ spoken }) => spoken), text, ...about].filter(Boolean).join(". ")}
      onPress={open}
      style={({ pressed }) => [styles.line, { backgroundColor: (pressed ? colors.fillPressed : fresh ? colors.fillSelected : colors.background)[scheme] }]}
    >
      <NativeShellSymbol name={SYMBOLS[kind]} color={(fresh ? colors.tint : colors.labelSecondary)[scheme]} style={styles.symbol} />
      <View style={styles.words}>
        <Text dynamicTypeRamp={typography.cardBody.textStyle} style={[styles.sentence, primary, fresh && styles.fresh]}>
          {sentence}
        </Text>
        {details.map(({ shown }, index) => (
          <Text key={index} dynamicTypeRamp={typography.cardBody.textStyle} style={[styles.sentence, quiet]}>
            {shown}
          </Text>
        ))}
        {!!text && (
          <Text numberOfLines={3} dynamicTypeRamp={typography.cardBody.textStyle} style={[styles.sentence, quiet]}>
            {text}
          </Text>
        )}
        <Text dynamicTypeRamp={typography.cardMeta.textStyle} style={[styles.about, quiet]}>
          {[fresh && t("notices.unread"), ...about].filter(Boolean).join(" · ")}
        </Text>
      </View>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  line: { minHeight: hitTarget.min, flexDirection: "row", gap: space[3], paddingHorizontal: space[3], paddingVertical: space[2] },
  symbol: { width: 20, height: 20 },
  words: { flex: 1, minWidth: 0, gap: space[0.5] },
  sentence: { fontSize: typography.cardBody.size },
  fresh: { fontWeight: "600" },
  about: { fontSize: typography.cardMeta.size },
});
