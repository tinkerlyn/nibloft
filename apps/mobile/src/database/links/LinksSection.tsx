import { lazy, memo, startTransition, Suspense, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { AccessibilityInfo, Alert, Pressable, StyleSheet, Text, useWindowDimensions, View, type ViewInstance } from "react-native";
import { NativeShellSymbol } from "../../../modules/shell";
import { useAccountPresentation } from "../../account/preferences/AccountProvider";
import { InspectorHeader } from "../../design/InspectorSection";
import { colors, hitTarget, optionChip, radius, space, typeScale, typography, waitingNotice } from "../../design/tokens";
import { useLinks, type Links } from "../../pageLinks/host";
import { LinkGroups } from "../../pageLinks/LinkGroups";
import type { DatabaseRow } from "../../reuse/database";
import { linkProgress, type LinkedRow, type LinkGroup, type LinkRole } from "../../reuse/links";
import { GalleryIcon } from "../gallery/GalleryPreview";
import { statusMark } from "../statusMark";
import { unlinkItem, type LinkedItem } from "./actions";
import { groupName, itemName, refusalText } from "./kinds";

const LinkItemSheet = lazy(async () => ({ default: (await import("./LinkItemSheet")).LinkItemSheet }));
const AddLinkSheet = lazy(async () => ({ default: (await import("../../pageLinks/AddLinks")).AddLinkSheet }));

/** Drawn with the page. A longer list has the rest right after it, so that the page itself never waits for them. */
const drawnAtOnce = 40;

/** Room for a readable title between the key and the status: a side column (272 pt) and the inspector are too narrow for that. */
const ENTRY_LINE = 440;
/** Whether an entry has its title on lines of its own, under the key and the status. A width of 0 isn't known yet. */
export const stacksEntries = (width: number, fontScale: number) => fontScale >= typeScale.accessibility || (width > 0 && width < ENTRY_LINE * fontScale);

/** Named in the notice above the section, each on a line that can be tapped. All of them stand under "Blocked by". */
const waitingNamed = 5;

/**
 * The section "Links" of a page, as on the web (`RowLinks` and `PageSectionLinks` there): what an item waits for, then a
 * group for each kind of link between items that has some, the pages and the web links added to it, and the way to add
 * one. Kinds of links come from the copy on this iPad; pages and web links are read from the server and kept (pageLinks/).
 * All of it is changed in the account's queue.
 */
export function LinksSection({
  pageId,
  item,
  links,
  edits,
  adds,
  offerEmpty = false,
  editable,
  online,
  inspector,
  openRow,
  send,
  onBusy,
}: {
  pageId: string;
  /** Of an item in a database where a kind of link is switched on. */
  item?: LinkedItem;
  /** Its pages and web links (`useLinks`). Undefined: this server doesn't offer them. */
  links: Links | undefined;
  /** Whether this person may change the page's own pages and web links, and add to them. */
  edits: boolean;
  adds: boolean;
  /** Stands also with nothing in it, as the way to the first link. Else the page's menu is that way. */
  offerEmpty?: boolean;
  /** Whether items can be linked and unlinked here. */
  editable: boolean;
  online: boolean;
  /** Beside the page instead of on it: the headings are those of the inspector. */
  inspector: boolean;
  openRow?: (id: string) => void;
  send: () => void;
  /** Whether an item is being linked: the section has to stay where it is. */
  onBusy?: (busy: boolean) => void;
}) {
  const { t, scheme } = useAccountPresentation();
  /** "Link item", with the kind it begins with or, with null, the choice of one. */
  const [linking, setLinking] = useState<{ role: LinkRole | null }>();
  /** "Add link", where no item can be linked. */
  const [adding, setAdding] = useState(false);
  const busy = !!linking || adding;
  useEffect(() => {
    if (!busy) return;
    onBusy?.(true);
    return () => onBusy?.(false);
  }, [busy, onBusy]);
  const groups = item?.groups ?? [];
  const shown = groups.filter(({ rows }) => rows.length);
  const total = shown.reduce((count, { rows }) => count + rows.length, 0);
  // Known before it is first drawn: the entries would change their shape on screen else.
  const place = useRef<ViewInstance>(null);
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    place.current?.measureInWindow((_x, _y, width) => setWidth(width));
  }, []);
  const { fontScale } = useWindowDimensions();
  const stacked = stacksEntries(width, fontScale);
  const [limit, setLimit] = useState(drawnAtOnce);
  useEffect(() => {
    if (total > limit) startTransition(() => setLimit(Infinity));
  }, [limit, total]);
  // The same function as long as the section stands: a long list is not drawn again for each change of one entry.
  const latest = useRef({ item, send, openRow });
  useEffect(() => {
    latest.current = { item, send, openRow };
  });
  const openLatest = useCallback((id: string) => latest.current.openRow?.(id), []);
  const open = openRow && openLatest;
  const remove = useCallback(
    (role: LinkRole, target: LinkedRow) => {
      const { item, send } = latest.current;
      if (!item) return;
      void unlinkItem(item, role, target.id).then(
        () => {
          AccessibilityInfo.announceForAccessibility(t("links.removed", { name: itemName(target, t).spoken, kind: t(`links.${role}`) }));
          send();
        },
        (error: unknown) => Alert.alert(refusalText(error, t)),
      );
    },
    [t],
  );
  // Only where the page's lists can be shown: not past its offline limit, say.
  const addsOwn = adds && !!links?.shown;
  if (!shown.length && !hasAdded(links) && !editable && !(addsOwn && offerEmpty)) return null;
  const waiting = groups.find(({ role }) => role === "blockedBy")?.rows.filter(({ holdsUp }) => holdsUp) ?? [];
  let left = limit;
  return (
    <View ref={place} style={own.section} onLayout={({ nativeEvent }) => setWidth(nativeEvent.layout.width)}>
      {waiting.length > 0 && <Waiting rows={waiting} openRow={open} />}
      <View style={own.header}>
        {inspector ? (
          <InspectorHeader title={t("links.title")} symbol="link" />
        ) : (
          <Text accessibilityRole="header" dynamicTypeRamp={typography.inspectorSection.textStyle} style={[own.title, { color: colors.labelSecondary[scheme] }]}>
            {t("links.title")}
          </Text>
        )}
        {(editable || addsOwn) && (
          <TextButton
            label={t(editable ? "links.add" : "links.addLink")}
            symbol="plus"
            press={() => (editable ? setLinking({ role: null }) : setAdding(true))}
          />
        )}
      </View>
      {shown.map((group) => {
        const rows = group.rows.slice(0, Math.max(0, left));
        left -= rows.length;
        return (
          <View key={group.role} style={own.group}>
            <GroupHeading group={group} />
            {rows.map((row) => (
              <LinkedEntry
                key={row.id}
                row={row}
                role={group.role}
                stacked={stacked}
                open={open}
                remove={editable ? remove : undefined}
              />
            ))}
            {group.role === "children" && editable && <TextButton label={t("subItems.add")} symbol="plus" press={() => setLinking({ role: "children" })} />}
          </View>
        );
      })}
      {links && <LinkGroups pageId={pageId} links={links} edits={edits} />}
      {linking && item && (
        <Suspense fallback={null}>
          <LinkItemSheet
            item={item}
            first={linking.role}
            online={online}
            send={send}
            added={addsOwn ? links : undefined}
            close={() => setLinking(undefined)}
          />
        </Suspense>
      )}
      {adding && links && (
        <Suspense fallback={null}>
          <AddLinkSheet pageId={pageId} links={links} close={() => setAdding(false)} />
        </Suspense>
      )}
    </View>
  );
}

/** Whether pages or web links were added to the page. */
export const hasAdded = (links: Links | undefined) => !!links?.shown && links.shown.web.length + links.shown.links.length > 0;

/** The section of a page that isn't an item: its pages and web links. */
export function PageLinksSection({ pageId, edits, ...props }: { pageId: string; edits: boolean } & Pick<Parameters<typeof LinksSection>[0], "online" | "inspector" | "send">) {
  const links = useLinks(pageId);
  return <LinksSection pageId={pageId} links={links} edits={edits} adds={edits} editable={false} {...props} />;
}

/** What the item waits for, above everything else in the section. Each one named can be opened. */
function Waiting({ rows, openRow }: { rows: readonly LinkedRow[]; openRow?: (id: string) => void }) {
  const { t, scheme } = useAccountPresentation();
  const color = waitingNotice.label[scheme];
  return (
    <View style={[own.waiting, { backgroundColor: waitingNotice.background[scheme] }]}>
      <NativeShellSymbol name="nosign" color={color} style={own.symbol} />
      <View style={own.waitingRows}>
        <Text style={{ color }}>{t("dependencies.waiting", { count: rows.length })}</Text>
        {rows.slice(0, waitingNamed).map((row) => {
          const { text, spoken } = itemName(row, t);
          return (
            <Pressable
              key={row.id}
              accessibilityRole="link"
              accessibilityLabel={spoken}
              disabled={!openRow}
              onPress={() => openRow?.(row.id)}
              style={own.blocker}
            >
              <Text style={[own.link, { color }]}>{text}</Text>
            </Pressable>
          );
        })}
        {rows.length > waitingNamed && <Text style={{ color }}>{t("property.oneEntryMore", { count: rows.length - waitingNamed })}</Text>}
      </View>
    </View>
  );
}

function GroupHeading({ group: { role, rows } }: { group: LinkGroup }) {
  const { t, scheme } = useAccountPresentation();
  const name = groupName(role, t);
  // How far the sub-items are, where something tells, and unless all of them are cancelled.
  const { done, total } = linkProgress(rows);
  const progress = role === "children" && done !== null && total > 0;
  const count = progress ? t("subItems.progress", { done, count: total }) : String(rows.length);
  return (
    <View accessible accessibilityRole="header" accessibilityLabel={`${name}, ${count}`} style={own.groupHeading}>
      <Text dynamicTypeRamp={typography.propertyName.textStyle} style={[own.groupName, { color: colors.labelSecondary[scheme] }]}>
        {name}
      </Text>
      {progress && (
        <View style={[own.bar, { backgroundColor: colors.fillSecondary[scheme] }]}>
          <View style={[own.bar, { width: `${(done / total) * 100}%`, backgroundColor: optionChip.green.label[scheme] }]} />
        </View>
      )}
      <Text dynamicTypeRamp={typography.propertyName.textStyle} style={[own.count, { color: colors.labelSecondary[scheme] }]}>
        {count}
      </Text>
    </View>
  );
}

const LinkedEntry = memo(
  function LinkedEntry({ row, role, stacked, open, remove }: { row: LinkedRow; role: LinkRole; stacked: boolean; open?: (id: string) => void; remove?: (role: LinkRole, row: LinkedRow) => void }) {
    const { t, scheme } = useAccountPresentation();
    const { spoken } = itemName(row, t);
    const kind = groupName(role, t);
    const chip = row.status && optionChip[row.status.color ?? "gray"];
    const state = row.done === null ? undefined : t(row.done ? "links.done" : row.cancelled ? "status.group.cancelled" : "links.notDone");
    const closed = row.done || !!row.cancelled;
    const icon = !!row.icon || row.pageType !== "document";
    const marks = (
      <>
        {row.done !== null && (
          <NativeShellSymbol
            name={row.done ? "checkmark.circle.fill" : row.cancelled ? "xmark.circle" : "circle"}
            color={row.done ? optionChip.green.label[scheme] : colors.labelTertiary[scheme]}
            style={own.symbol}
          />
        )}
        {icon && <GalleryIcon row={row as unknown as DatabaseRow} size={16} />}
        {!!row.key && <Text style={[own.key, { color: colors.labelSecondary[scheme] }]}>{row.key}</Text>}
      </>
    );
    const name = (
      <Text style={[!stacked && own.name, { color: closed ? colors.labelSecondary[scheme] : colors.labelPrimary[scheme] }, closed && own.done]}>
        {row.title.trim() || t("common.untitled")}
      </Text>
    );
    const status = chip && (
      <Text numberOfLines={1} style={[own.chip, stacked && own.wideChip, { color: chip.label[scheme], backgroundColor: chip.fill[scheme] }]}>
        {statusMark(row.status!) + row.status!.name}
      </Text>
    );
    return (
      <View style={own.entry}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={[kind, spoken, row.status?.name, state !== row.status?.name && state].filter(Boolean).join(", ")}
          accessibilityActions={[...(open ? [{ name: "open", label: t("common.open") }] : []), ...(remove ? [{ name: "remove", label: t("links.removeShort") }] : [])]}
          onAccessibilityAction={({ nativeEvent }) => (nativeEvent.actionName === "remove" ? remove?.(role, row) : open?.(row.id))}
          disabled={!open}
          onPress={() => open?.(row.id)}
          style={({ pressed }) => [own.target, stacked ? own.stacked : own.line, pressed && { backgroundColor: colors.fillPressed[scheme] }]}
        >
          {stacked ? (
            <>
              {(row.key || chip || icon || row.done !== null) && (
                <View style={own.marks}>
                  {marks}
                  {status}
                </View>
              )}
              {name}
            </>
          ) : (
            <>
              {marks}
              {name}
              {status}
            </>
          )}
        </Pressable>
        {remove && (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("links.remove", { name: spoken, kind })}
            onPress={() => remove(role, row)}
            style={({ pressed }) => [own.remove, pressed && { backgroundColor: colors.fillPressed[scheme] }]}
          >
            <NativeShellSymbol name="xmark" color={colors.labelTertiary[scheme]} style={own.cross} />
          </Pressable>
        )}
      </View>
    );
  },
  (a, b) => a.role === b.role && a.stacked === b.stacked && a.open === b.open && a.remove === b.remove && JSON.stringify(a.row) === JSON.stringify(b.row),
);

function TextButton({ label, symbol, press }: { label: string; symbol: string; press: () => void }) {
  const { scheme } = useAccountPresentation();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      onPress={press}
      style={({ pressed }) => [own.button, pressed && { backgroundColor: colors.fillPressed[scheme] }]}
    >
      <NativeShellSymbol name={symbol} color={colors.tint[scheme]} style={own.cross} />
      <Text style={{ color: colors.tint[scheme] }}>{label}</Text>
    </Pressable>
  );
}

const own = StyleSheet.create({
  section: { paddingTop: space[3], gap: space[1] },
  header: { flexDirection: "row", alignItems: "center", flexWrap: "wrap", justifyContent: "space-between", minHeight: hitTarget.min, gap: space[2] },
  title: { flexGrow: 1, fontSize: typography.inspectorSection.size, fontWeight: typography.inspectorSection.weight },
  group: { paddingBottom: space[1] },
  groupHeading: { flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: space[2], paddingVertical: space[1] },
  groupName: { fontSize: typography.propertyName.size, fontWeight: "600" },
  count: { fontSize: typography.propertyName.size, fontVariant: ["tabular-nums"] },
  bar: { width: 96, height: 6, borderRadius: 3, overflow: "hidden" },
  entry: { flexDirection: "row", alignItems: "stretch", minHeight: hitTarget.min },
  target: { flex: 1, paddingHorizontal: space[1], paddingVertical: space[1], borderRadius: radius.row },
  line: { flexDirection: "row", alignItems: "center", gap: space[2] },
  stacked: { justifyContent: "center", gap: space[0.5] },
  marks: { flexDirection: "row", alignItems: "center", flexWrap: "wrap", columnGap: space[2], rowGap: space[0.5] },
  symbol: { width: 18, height: 18 },
  key: { fontVariant: ["tabular-nums"] },
  name: { flexShrink: 1, flexGrow: 1 },
  done: { textDecorationLine: "line-through" },
  chip: { maxWidth: "40%", fontSize: typography.cardMeta.size, paddingHorizontal: space[1], borderRadius: radius.chip, overflow: "hidden" },
  wideChip: { maxWidth: "100%" },
  remove: { width: hitTarget.min, alignItems: "center", justifyContent: "center", borderRadius: radius.row },
  cross: { width: 14, height: 14 },
  button: { minHeight: hitTarget.min, flexDirection: "row", alignItems: "center", gap: space[1], paddingHorizontal: space[1], borderRadius: radius.row, alignSelf: "flex-start" },
  waiting: { flexDirection: "row", gap: space[2], padding: space[2], borderRadius: radius.row },
  waitingRows: { flex: 1 },
  blocker: { minHeight: hitTarget.min, justifyContent: "center" },
  link: { textDecorationLine: "underline" },
});
