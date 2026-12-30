import { Fragment, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { AccessibilityInfo, ActivityIndicator, Pressable, StyleSheet, Text, View, type ViewInstance } from "react-native";
import { NativeSegmented } from "../../../modules/popover";
import { NativeShellSymbol } from "../../../modules/shell";
import { useAccountPresentation } from "../../account/preferences/AccountProvider";
import { PageAction } from "../../design/PageAction";
import { colors, hitTarget, optionChip, radius, space, typography } from "../../design/tokens";
import {
  ACTIVITY_FILTERS,
  activityCellKey,
  activityLine,
  activityParts,
  activityValues,
  type ActivityCell,
  type ActivityEntry,
  type ActivityFilter,
  type ActivityLine,
  type ActivityValue,
} from "../../reuse/activity";
import { formatNumber, formatValue, type DatabaseProperty } from "../../reuse/database";
import { dateTimeFormat, intlLocale } from "../../reuse/i18n";
import { DiscoveryText } from "../../library/DiscoveryViews";
import type { DatabaseModel, DatabaseSelection } from "../model";
import { ActivityFeed, type ActivityState } from "../model/rowActivity";
import { SectionHeading } from "../PropertySections";
import { useSeen } from "./seen";

/** Shown under a text until somebody asks for more, as on the web (`ActivityList`). */
const NEWEST = 5;
/** Of a text in a cell. All of it is in the cell, or was. */
const LONGEST = 160;

const FILTERS = { all: "itemActivity.filterAll", changes: "itemActivity.filterChanges", comments: "itemActivity.filterComments" } as const;
const EMPTY = { all: "itemActivity.empty", changes: "itemActivity.emptyChanges", comments: "itemActivity.emptyComments" } as const;

type Props = {
  model: DatabaseModel;
  selection: DatabaseSelection;
  rowId: string;
  title: string;
  folded: boolean;
  onFold: () => void;
  /** On a tab of its own, or beside the text: it is what one came for there. With the text it starts with the newest few. */
  whole: boolean;
  /** The text above it isn't there yet. */
  waits: boolean;
  online: boolean;
  /** Opens an item that an entry names. The database it is in, where the column says so. */
  open: (rowId: string, propertyId: string | null) => void;
  openComment?: (threadId: string) => void;
};

/** Who changed what in an item, when and how: adapted from `Activity` and `ActivityList` in apps/web/src/components. */
export function ActivitySection({ title, folded, onFold, waits, ...list }: Props) {
  const { t } = useAccountPresentation();
  return (
    <View style={styles.section}>
      <SectionHeading title={title || t("itemActivity.title")} folded={folded} inspector={false} onPress={onFold} />
      {!folded && <WhenSeen key={list.rowId} waits={waits} {...list} />}
    </View>
  );
}

/** Nothing is asked for, nor read from this iPad, before the place of the section is in sight. */
function WhenSeen({ waits, ...props }: Omit<Props, "title" | "folded" | "onFold">) {
  const { place, seen, onLayout } = useSeen(waits);
  return (
    <View ref={place} onLayout={onLayout} style={styles.place}>
      {seen && <ActivityList {...props} />}
    </View>
  );
}

const nothing: ActivityState = { filter: "all", loading: true, older: false, failed: false };
const still = () => () => undefined;

function useActivity(model: DatabaseModel, selection: DatabaseSelection, rowId: string, online: boolean) {
  const [feed, setFeed] = useState<ActivityFeed>();
  useEffect(() => {
    const opened = new ActivityFeed(model.activity, selection, rowId);
    setFeed(opened);
    return () => opened.close();
  }, [model, selection, rowId]);
  useEffect(() => feed?.setOnline(online), [feed, online]);
  return { feed, state: useSyncExternalStore(feed?.subscribe ?? still, feed?.getSnapshot ?? (() => nothing)) };
}

function ActivityList({ model, selection, rowId, whole, online, open, openComment }: Omit<Props, "title" | "folded" | "onFold" | "waits">) {
  const { t, scheme, locale, dateOrder } = useAccountPresentation();
  const { feed, state } = useActivity(model, selection, rowId, online);
  const [more, setMore] = useState(false);
  const { list, filter, loading, older, failed, oldFrom } = state;
  const entries = list?.entries;
  const all = whole || more;
  const shown = all ? entries : entries?.slice(0, NEWEST);
  const folded = !all && !!entries && entries.length > NEWEST;

  // The button goes away or down: VoiceOver goes on from the first of the new entries.
  const goOn = useRef<string>(undefined);
  const places = useRef(new Map<string, ViewInstance>());
  const last = shown?.at(-1)?.id;
  useEffect(() => {
    const from = goOn.current;
    const at = from === undefined ? -1 : (shown?.findIndex(({ id }) => id === from) ?? -1);
    const next = at < 0 ? undefined : shown?.[at + 1];
    if (!next) return;
    goOn.current = undefined;
    const view = places.current.get(next.id);
    if (view) AccessibilityInfo.sendAccessibilityEvent(view, "focus");
  }, [last]);

  const asOf = useMemo(
    () =>
      oldFrom !== undefined &&
      dateTimeFormat({ day: "numeric", month: "long", hour: "2-digit", minute: "2-digit" }, intlLocale(locale, dateOrder)).format(oldFrom),
    [oldFrom, locale, dateOrder],
  );
  return (
    <View style={styles.list}>
      {all && <Filter value={filter} onChange={(next) => feed?.setFilter(next)} />}
      {asOf && (
        <Text accessibilityLiveRegion="polite" dynamicTypeRamp={typography.cardMeta.textStyle} style={[styles.meta, { color: colors.labelSecondary[scheme] }]}>
          {t("mobileActivity.asOf", { date: asOf })}
        </Text>
      )}
      {failed && (
        <View style={styles.failed}>
          <DiscoveryText>{t("mobileActivity.failed")}</DiscoveryText>
          <PageAction scheme={scheme} symbol="arrow.clockwise" label={t("common.tryAgain")} title={t("common.tryAgain")} onPress={() => feed?.retry()} />
        </View>
      )}
      {!entries && loading && online && (
        <View accessible accessibilityRole="progressbar" accessibilityLabel={t("common.loading")} style={styles.loading}>
          <ActivityIndicator color={colors.labelSecondary[scheme]} />
        </View>
      )}
      {!entries && !failed && !(loading && online) && <DiscoveryText>{t("mobileActivity.needsConnection")}</DiscoveryText>}
      {entries && !entries.length && !(loading && filter !== "all") && <DiscoveryText>{t(EMPTY[filter])}</DiscoveryText>}
      {shown?.map((entry) => (
        <Entry
          key={entry.id}
          entry={entry}
          open={open}
          openComment={openComment}
          place={(view) => {
            if (view) places.current.set(entry.id, view);
            return () => void places.current.delete(entry.id);
          }}
        />
      ))}
      {folded && (
        <PageAction
          scheme={scheme}
          label={t("itemActivity.showMore")}
          title={t("itemActivity.showMore")}
          onPress={() => {
            goOn.current = last;
            setMore(true);
          }}
        />
      )}
      {all && !!list?.next && online && (
        <PageAction
          scheme={scheme}
          label={t("itemActivity.showOlder")}
          title={t("itemActivity.showOlder")}
          disabled={older || loading}
          onPress={() => {
            goOn.current = last;
            feed?.showOlder();
          }}
        />
      )}
      {all && !!list?.next && !online && <DiscoveryText>{t("mobileActivity.olderNeedsConnection")}</DiscoveryText>}
      {all && list?.unrecorded && (
        <Text dynamicTypeRamp={typography.cardMeta.textStyle} style={[styles.meta, { color: colors.labelSecondary[scheme] }]}>
          {t("itemActivity.unrecorded")}
        </Text>
      )}
    </View>
  );
}

function Filter({ value, onChange }: { value: ActivityFilter; onChange: (filter: ActivityFilter) => void }) {
  const { t } = useAccountPresentation();
  const [width, setWidth] = useState(260);
  const items = JSON.stringify(ACTIVITY_FILTERS.map((id) => ({ id, title: t(FILTERS[id]) })));
  return (
    <NativeSegmented
      accessibilityLabel={t("itemActivity.filter")}
      items={items}
      selected={value}
      onSelect={({ nativeEvent }) => onChange(nativeEvent.id as ActivityFilter)}
      onContentWidth={({ nativeEvent }) => setWidth(nativeEvent.width)}
      style={{ height: hitTarget.min, width, maxWidth: "100%" }}
    />
  );
}

type EntryProps = Pick<Props, "open" | "openComment"> & { entry: ActivityEntry; place: (view: ViewInstance | null) => () => void };

function Entry({ entry, open, openComment, place }: EntryProps) {
  const { t, scheme, locale } = useAccountPresentation();
  const line = activityLine(entry);
  const quiet = { color: colors.labelSecondary[scheme] };
  const at = useMemo(() => said(entry.at, intlLocale(locale)), [entry.at, locale]);
  return (
    <View ref={place} style={styles.entry}>
      <Sign line={line} entry={entry} />
      <View style={styles.words}>
        <Text dynamicTypeRamp={typography.cardBody.textStyle} style={[styles.sentence, { color: colors.labelPrimary[scheme] }]}>
          <Sentence say={(slots) => t(line.key, { ...slots, count: line.count ?? 0 })} cell={line.cell} who={line.who} open={open} />
          <Text dynamicTypeRamp={typography.cardMeta.textStyle} style={[styles.ways, quiet]}>
            {/* Each dot goes along with what follows it when the line breaks. */}
            {line.ways.map(({ text, name = "" }) => ` ·\u00a0${t(text, { name })}`).join("")}
            {` ·\u00a0${at.replaceAll(" ", "\u00a0")}`}
          </Text>
        </Text>
        {line.cells.map((cell, index) => (
          <Text key={cell.propertyId ?? `gone ${index}`} dynamicTypeRamp={typography.cardBody.textStyle} style={[styles.sentence, quiet]}>
            <Sentence say={(slots) => t(activityCellKey(cell), slots)} cell={cell} who={null} open={open} />
          </Text>
        ))}
        {entry.type === "comment" && (
          <Pressable
            disabled={!openComment}
            accessibilityRole={openComment ? "button" : undefined}
            accessibilityLabel={entry.text}
            accessibilityHint={openComment && t("mobileActivity.showComment")}
            onPress={() => openComment?.(entry.threadId)}
            style={({ pressed }) => [
              styles.comment,
              { borderColor: colors.separatorStrong[scheme] },
              pressed && { backgroundColor: colors.fillPressed[scheme] },
            ]}
          >
            <Text numberOfLines={3} dynamicTypeRamp={typography.cardBody.textStyle} style={[styles.sentence, quiet]}>
              {entry.text}
            </Text>
          </Pressable>
        )}
      </View>
    </View>
  );
}

/** The initials of a person, as at a comment, or a sign of what did it. */
function Sign({ line: { who }, entry }: { line: ActivityLine; entry: ActivityEntry }) {
  const { scheme } = useAccountPresentation();
  const source = entry.type === "change" ? entry.source : null;
  const symbol =
    entry.type === "comment"
      ? "bubble.left"
      : source === "form"
        ? "square.and.pencil"
        : source === "automation" || source === "recurrence"
          ? "arrow.triangle.branch"
          : "gearshape";
  const person = who && "person" in who ? who.person.name : undefined;
  return (
    <View aria-hidden accessibilityElementsHidden style={[styles.sign, { backgroundColor: colors.fillSecondary[scheme] }]}>
      {person === undefined ? (
        <NativeShellSymbol name={symbol} color={colors.labelSecondary[scheme]} style={styles.symbol} />
      ) : (
        <Text allowFontScaling={false} style={[styles.initials, { color: colors.labelSecondary[scheme] }]}>
          {person
            .trim()
            .split(/\s+/)
            .slice(0, 2)
            .map((part) => Array.from(part)[0])
            .join("")
            .toUpperCase()}
        </Text>
      )}
    </View>
  );
}

type SentenceProps = { say: Parameters<typeof activityParts>[0]; cell?: ActivityCell; who: ActivityLine["who"]; open: Props["open"] };

/** Inside of a `Text`. */
function Sentence({ say, cell, who, open }: SentenceProps): ReactNode {
  const { t, scheme } = useAccountPresentation();
  const name = (text: string) => <Text style={[styles.name, { color: colors.labelPrimary[scheme] }]}>{text}</Text>;
  return activityParts(say).map((part, at) => {
    if (typeof part === "string") return <Fragment key={at}>{part}</Fragment>;
    if (part.slot === "who") return <Fragment key={at}>{who && name("person" in who ? who.person.name : t(who.text, { name: who.name ?? "" }))}</Fragment>;
    if (!cell) return null;
    if (part.slot === "column") return <Fragment key={at}>{name(cell.name || t("common.untitled"))}</Fragment>;
    const { values, more } = activityValues(cell, part.slot);
    const all: ReactNode[] = values.map((value, index) => <Value key={index} value={value} cell={cell} name={name} open={open} />);
    if (more) all.push(<Fragment key="more">{t("itemActivity.more", { count: more })}</Fragment>);
    return <Fragment key={at}>{all.flatMap((one, index) => (index ? [", ", one] : [one]))}</Fragment>;
  });
}

function Value({ value, cell, name, open }: { value: ActivityValue; cell: ActivityCell; name: (text: string) => ReactNode; open: Props["open"] }) {
  const { t, scheme, locale, dateOrder } = useAccountPresentation();
  const gone = (text: string) => <Text style={[styles.gone, { color: colors.labelSecondary[scheme] }]}>{text}</Text>;
  switch (value.type) {
    case "option": {
      const chip = optionChip[value.option.color];
      return <Text style={{ color: chip.label[scheme], backgroundColor: chip.fill[scheme] }}>{`\u00a0${value.option.name}\u00a0`}</Text>;
    }
    case "row": {
      const { id } = value;
      if (id === null) return gone(t("itemActivity.deletedItem"));
      return (
        <Text accessibilityRole="link" onPress={() => open(id, cell.propertyId)} style={[styles.name, { color: colors.tint[scheme] }]}>
          {[value.key, value.title.trim() || t("common.untitled")].filter(Boolean).join(" ")}
        </Text>
      );
    }
    case "person":
      return value.name === null ? gone(t("itemActivity.deletedAccount")) : name(value.name);
    case "number":
      return name(formatNumber(value.number, { type: cell.type ?? "number", config: cell.format ?? {} } as DatabaseProperty, intlLocale(locale, null)));
    case "date":
      return name(formatValue({ type: "date", config: {} } as DatabaseProperty, value, {}, { dateLocale: intlLocale(locale, dateOrder) }));
    case "checkbox":
      return name(t(value.checked ? "itemActivity.checked" : "itemActivity.unchecked"));
    case "file":
      return name(value.name);
    case "text":
      return name(value.text.length > LONGEST ? `${value.text.slice(0, LONGEST)}…` : value.text);
  }
}

/** "10:42" today, else with the day. */
export function said(at: string, locale: string, now = new Date()) {
  const date = new Date(at);
  const day: Intl.DateTimeFormatOptions =
    date.toDateString() === now.toDateString()
      ? {}
      : { day: "numeric", month: "short", ...(date.getFullYear() === now.getFullYear() ? {} : { year: "numeric" }) };
  return dateTimeFormat({ ...day, hour: "2-digit", minute: "2-digit" }, locale).format(date);
}

const styles = StyleSheet.create({
  section: { gap: space[1] },
  place: { minHeight: 1 },
  list: { alignItems: "flex-start", gap: space[3] },
  loading: { minHeight: hitTarget.min, justifyContent: "center" },
  failed: { gap: space[1], alignItems: "flex-start" },
  meta: { fontSize: typography.cardMeta.size },
  entry: { flexDirection: "row", gap: space[2], alignSelf: "stretch" },
  words: { flex: 1, minWidth: 0, gap: space[1] },
  sentence: { fontSize: typography.cardBody.size, lineHeight: typography.cardBody.lineHeight + 2 },
  ways: { fontSize: typography.cardMeta.size },
  name: { fontWeight: "500" },
  gone: { fontStyle: "italic" },
  comment: { borderStartWidth: 2, paddingHorizontal: space[2], minHeight: hitTarget.min, justifyContent: "center", borderRadius: radius.chip },
  sign: { width: 24, height: 24, borderRadius: 12, alignItems: "center", justifyContent: "center" },
  symbol: { width: 14, height: 14 },
  initials: { fontSize: 11, fontWeight: "600" },
});
