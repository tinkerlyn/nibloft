import { useEffect, useMemo, useRef, useState } from "react";
import { AccessibilityInfo, FlatList, Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import { NativeShellSymbol } from "../../../modules/shell";
import { linkEntries } from "../model/overlay";
import { useAccountPresentation } from "../../account/preferences/AccountProvider";
import { colors, hitTarget, optionChip, radius, space, typography } from "../../design/tokens";
import { KindRow, PageLinkForm, WebLinkForm, type LinkKindChoice } from "../../pageLinks/AddLinks";
import type { Links } from "../../pageLinks/host";
import { filterText, holdsOne, statusGroupOf, type FoundRow } from "../../reuse/database";
import { closingOptions, isClosedCategory, MAX_LINKED_ROWS, statusColumn, type LinkedRow, type LinkGroup, type LinkRole } from "../../reuse/links";
import { nativePageId } from "../../sync/native";
import { statusMark } from "../statusMark";
import { ChoiceField, Field, Note, styles, type OpenPicker } from "../view-config/controls";
import { relatedRowsOf, useRelatedRows } from "../view-config/relatedRows";
import { linkItem, linkNewItem, projectBeside, type LinkedItem } from "./actions";
import { PickingSheet } from "./PickingSheet";
import { consequence, itemName, linkSymbols, movesOthers, refusalText } from "./kinds";

type Props = {
  item: LinkedItem;
  /** The kind to begin with; null: it is asked for. */
  first: LinkRole | null;
  online: boolean;
  send: () => void;
  close: () => void;
  /** Where a page or a web link can be added to this item as well. */
  added?: Links;
};
/** Among the choices, beside the ids of the rows. */
const newItem = "new";

/**
 * "Link item": a kind, then an item found by its key or title, or a new one. Or a page, or the address of a web link. Works
 * without a connection too.
 */
export function LinkItemSheet({ item, first, online, send, close, added }: Props) {
  const { t } = useAccountPresentation();
  const [role, setRole] = useState(first);
  const [other, setOther] = useState<LinkKindChoice>();
  const group = item.groups.find((group) => group.role === role);
  const pageId = item.row.id;
  return (
    <PickingSheet
      heading={
        other ? t(other === "page" ? "links.pageAdd" : "links.webAdd") : group ? t("links.addKind", { kind: t(`links.${group.role}`) }) : t("links.add")
      }
      back={other ? () => setOther(undefined) : role && !first ? () => setRole(null) : undefined}
      close={close}
      dismiss="common.cancel"
    >
      {(open) =>
        other && added ? (
          other === "page" ? (
            <PageLinkForm pageId={pageId} links={added} close={close} />
          ) : (
            <WebLinkForm pageId={pageId} links={added} close={close} />
          )
        ) : group ? (
          <Target key={group.role} {...{ item, group, online, send, close, open }} />
        ) : (
          <Kinds groups={item.groups} choose={setRole} other={added && setOther} />
        )
      }
    </PickingSheet>
  );
}

function Kinds({ groups, choose, other }: { groups: readonly LinkGroup[]; choose: (role: LinkRole) => void; other?: (kind: LinkKindChoice) => void }) {
  const { t, scheme } = useAccountPresentation();
  return (
    <ScrollView contentContainerStyle={own.list}>
      {groups.map(({ role }) => (
        <Pressable
          key={role}
          accessibilityRole="button"
          accessibilityLabel={t(`links.${role}`)}
          onPress={() => choose(role)}
          style={({ pressed }) => [own.row, { borderColor: colors.separator[scheme] }, pressed && { backgroundColor: colors.fillPressed[scheme] }]}
        >
          <NativeShellSymbol name={linkSymbols[role]} color={colors.labelSecondary[scheme]} style={own.symbol} />
          <Text style={[own.name, { color: colors.labelPrimary[scheme] }]}>{t(`links.${role}`)}</Text>
          <NativeShellSymbol name="chevron.right" color={colors.labelTertiary[scheme]} style={own.chevron} />
        </Pressable>
      ))}
      {other && (
        <>
          <KindRow kind="page" choose={other} />
          <KindRow kind="web" choose={other} />
        </>
      )}
    </ScrollView>
  );
}

function Target({
  item,
  group,
  online,
  send,
  close,
  open,
}: Pick<Props, "item" | "online" | "send" | "close"> & { group: LinkGroup; open: OpenPicker }) {
  const { t, scheme } = useAccountPresentation();
  const { model, selection, properties, row: self } = item;
  const { role, column, rows: linked } = group;
  const [query, setQuery] = useState("");
  const [status, setStatus] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  /** Return was pressed before there was an answer for the text. */
  const [entered, setEntered] = useState(false);
  const source = useMemo(() => relatedRowsOf(model, selection, online), [model, online, selection]);
  // Linked already, or the item itself: neither is a choice.
  const without = useMemo(() => new Set([self.id, ...linkEntries(self.values[column.id])]), [column.id, self.id, self.values]);
  const found = useRelatedRows(source, column.id, selection.databaseId, query, without);
  const title = query.trim();
  const full = !holdsOne(column) && linked.length >= MAX_LINKED_ROWS;
  const rows = full ? [] : found.rows;
  const known = useLinkedRows(item, rows);
  const statuses = statusColumn(properties);
  const isClosed = isClosedCategory(statusGroupOf(statuses?.config.options?.find(({ id }) => id === self.values[statuses.id])));
  // Offered while the item isn't closed already.
  const closing = role === "duplicates" && !isClosed ? closingOptions(properties, self.values) : [];
  // A change made elsewhere can take the choice away while the sheet is open: what isn't seen any more isn't set.
  const alsoSet = closing.some(({ id }) => id === status) ? status : undefined;

  const hasKey = (row: { key?: string }) => !!row.key && filterText(row.key) === filterText(title);
  const keyed = rows.find(hasKey);
  const moves = movesOthers(group);
  // What Return takes. Never a row that would leave another item for this one: that takes a choice of its own. Nor is a key
  // made the title of a new item, also not that of an item linked already.
  const creates = !!projectBeside(item);
  let usual: string | undefined = full || !creates ? undefined : newItem;
  if (!title || linked.some(hasKey) || (moves && keyed)) usual = undefined;
  else if (!moves && rows.length) usual = (keyed ?? rows[0]!).id;

  // With a connection, the server has the last word on what a text means.
  const answered = found.sure || !!found.short;
  // Return leaves such an item where it is: without a word it would seem broken.
  const held = answered && moves && !!keyed;

  const run = async (name: { text: string; spoken: string }, act: () => Promise<unknown>) => {
    if (busy) return;
    setBusy(true);
    setError(undefined);
    try {
      await act();
    } catch (reason) {
      setBusy(false);
      return setError(refusalText(reason, t));
    }
    AccessibilityInfo.announceForAccessibility(t("links.linked", { name: name.spoken, kind: t(`links.${role}`) }));
    send();
    close();
  };
  const link = (row: FoundRow) =>
    run(itemName(row, t), async () => {
      // Found by the server, and newer than this copy: the copy has to have it before it can be linked here.
      if (!(await model.readLinkedRows(selection, [row.id])).has(row.id)) await model.refreshForViewing(selection);
      await linkItem(item, role, row.id, alsoSet);
    });
  const create = () => run(itemName({ title }, t), () => linkNewItem(item, role, nativePageId(), title, alsoSet));
  const take = (choice: string | undefined) => {
    const row = rows.find(({ id }) => id === choice);
    if (row) void link(row);
    else if (choice === newItem) void create();
    else if (held) AccessibilityInfo.announceForAccessibility(t("links.chooseFromList"));
  };
  const latest = useRef(take);
  useEffect(() => {
    latest.current = take;
  });
  useEffect(() => {
    if (!entered || !answered) return;
    setEntered(false);
    // One of several rows is only marked now: nobody has seen yet which one it is, so it takes another Return.
    if (moves || keyed || !rows.length) latest.current(usual);
  }, [answered, entered, keyed, moves, rows.length, usual]);
  const enter = () => {
    if (!title) return;
    if (answered) take(usual);
    else setEntered(true);
  };
  const also = consequence(group, t);

  return (
    <View style={styles.sheet}>
      <View style={own.search}>
        <Field
          label={t("links.search")}
          value={query}
          onChangeText={(text) => {
            setQuery(text);
            setEntered(false);
            setError(undefined);
          }}
          autoFocus
          autoCorrect={false}
          autoCapitalize="none"
          clearButtonMode="while-editing"
          returnKeyType="done"
          submitBehavior="submit"
          onSubmitEditing={enter}
          maxLength={500}
        />
        {closing.length > 0 && (
          <ChoiceField
            label={t("links.alsoSet")}
            value={alsoSet ?? ""}
            open={open}
            options={[{ id: "", label: t("links.keepStatus") }, ...closing.map(({ id, name }) => ({ id, label: name }))]}
            change={setStatus}
          />
        )}
        {also && <Note>{also}</Note>}
        {held && <Note>{t("links.chooseFromList")}</Note>}
        {full && <Note>{t("links.full", { max: MAX_LINKED_ROWS })}</Note>}
        {error && <Note alert>{error}</Note>}
      </View>
      <FlatList
        accessibilityLabel={t(`links.${role}`)}
        style={own.rows}
        automaticallyAdjustKeyboardInsets
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={own.list}
        data={rows}
        keyExtractor={({ id }) => id}
        extraData={[known, usual, busy]}
        renderItem={({ item: row }) => <Choosable row={known.get(row.id) ?? { ...row, done: null }} usual={usual === row.id} disabled={busy} press={() => void link(row)} />}
        ListFooterComponent={
          <View style={own.notes}>
            {found.loading ? (
              <Note>{t("common.loading")}</Note>
            ) : (
              <>
                {!rows.length && !found.short && !full && !!title && <Note>{t("cell.noRows")}</Note>}
                {found.more && <Note>{t("filter.moreRows")}</Note>}
                {found.short === "unavailable" && <Note>{t("cell.relatedUnavailable")}</Note>}
                {found.short === "offline" && <Note>{t(rows.length ? "mobileView.rowsOffline" : "mobileView.noRowsOffline")}</Note>}
              </>
            )}
          </View>
        }
      />
      {/* Under the rows that scroll, not after the last of them: always in sight. */}
      {!full && creates && (
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ disabled: busy }}
          disabled={busy}
          onPress={() => void create()}
          style={({ pressed }) => [
            own.row,
            own.create,
            { borderColor: colors.separator[scheme] },
            (pressed || usual === newItem) && { backgroundColor: colors.fillSelected[scheme] },
          ]}
        >
          <NativeShellSymbol name="plus" color={colors.tint[scheme]} style={own.symbol} />
          <Text numberOfLines={2} style={[own.name, { color: colors.tint[scheme] }]}>
            {title ? t("links.newNamed", { title }) : t("links.new")}
          </Text>
        </Pressable>
      )}
    </View>
  );
}

/** The rows as links show them, with their status, as far as they are on this iPad. */
function useLinkedRows({ model, selection }: LinkedItem, rows: readonly FoundRow[]): ReadonlyMap<string, LinkedRow> {
  const [known, setKnown] = useState<ReadonlyMap<string, LinkedRow>>(() => new Map());
  // `rows` are others after each change of the copy, also of a status alone.
  useEffect(() => {
    let current = true;
    if (rows.length)
      void model.readLinkedRows(selection, rows.map(({ id }) => id)).then(
        (rows) => {
          if (current) setKnown(rows);
        },
        () => undefined,
      );
    return () => {
      current = false;
    };
  }, [model, rows, selection]);
  return known;
}

function Choosable({ row, usual, disabled, press }: { row: LinkedRow; usual: boolean; disabled: boolean; press: () => void }) {
  const { t, scheme } = useAccountPresentation();
  const chip = row.status && optionChip[row.status.color ?? "gray"];
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={[itemName(row, t).spoken, row.status?.name].filter(Boolean).join(", ")}
      accessibilityState={{ disabled }}
      disabled={disabled}
      onPress={press}
      style={({ pressed }) => [own.row, { borderColor: colors.separator[scheme] }, (pressed || usual) && { backgroundColor: colors.fillSelected[scheme] }]}
    >
      {!!row.key && <Text style={[own.key, { color: colors.labelSecondary[scheme] }]}>{row.key}</Text>}
      <Text style={[own.name, { color: colors.labelPrimary[scheme] }]}>{row.title.trim() || t("common.untitled")}</Text>
      {chip && <Text numberOfLines={1} style={[own.chip, { color: chip.label[scheme], backgroundColor: chip.fill[scheme] }]}>{statusMark(row.status!) + row.status!.name}</Text>}
    </Pressable>
  );
}

const own = StyleSheet.create({
  search: { paddingHorizontal: space[3], paddingBottom: space[2], gap: space[2] },
  rows: { flex: 1 },
  list: { paddingHorizontal: space[1], paddingBottom: space[3] },
  notes: { paddingVertical: space[2], gap: space[2] },
  row: { minHeight: hitTarget.min, flexDirection: "row", alignItems: "center", gap: space[2], paddingVertical: space[2], paddingHorizontal: space[2], borderBottomWidth: StyleSheet.hairlineWidth },
  create: { paddingHorizontal: space[3], borderBottomWidth: 0, borderTopWidth: StyleSheet.hairlineWidth },
  symbol: { width: 18, height: 18 },
  chevron: { width: 10, height: 16 },
  key: { fontVariant: ["tabular-nums"] },
  name: { flexShrink: 1, flexGrow: 1 },
  chip: { maxWidth: "40%", fontSize: typography.cardMeta.size, paddingHorizontal: space[1], borderRadius: radius.chip, overflow: "hidden" },
});
