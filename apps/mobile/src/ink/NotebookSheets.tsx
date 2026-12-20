import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AccessibilityInfo, Alert, FlatList, Pressable, StyleSheet, Text, View, type AccessibilityActionEvent } from "react-native";
import type { NativeMenuItem } from "../../modules/popover";
import { PageAction, PageMenu } from "../design/PageAction";
import { Sheet } from "../design/Sheet";
import { colors, hitTarget, radius, space, typography, type Scheme } from "../design/tokens";
import type { SurfaceScope } from "../reuse/surface";
import type { Translate } from "../sidebar/model";
import { PAPER_KINDS, paperKind, type PaperKind } from "./sync/sheets";
import { SheetRefused, SurfaceUnavailable, type SurfaceInkSync, type SurfaceSnapshot } from "./sync/surface";

/**
 * A Notebook's sheets on iPad: going from sheet to sheet, the sheet overview, and the operations the browser offers in
 * a sheet's menu (apps/web/src/surface/notebook/SheetMenu.tsx): insert a sheet after, paper, move up or down, delete.
 * Every operation is journalled by the engine at once and works offline; a deleted sheet can be brought back with
 * Undo, as in the browser. Reordering also works with VoiceOver, through each row's actions.
 */

const PAPER_LABELS = { blank: "notebook.paperBlank", ruled: "notebook.paperRuled", grid: "notebook.paperGrid", dotted: "notebook.paperDotted" } as const;
const PAPER_SYMBOLS = { blank: "doc", ruled: "line.3.horizontal", grid: "squareshape.split.3x3", dotted: "circle.grid.3x3" } as const;

type Action = "insert" | "up" | "down" | "delete" | `paper:${PaperKind}`;

/** What a refused sheet operation tells the person. */
export function sheetError(error: unknown, t: Translate): string {
  if (error instanceof SheetRefused) {
    return t(
      error.reason === "last_sheet"
        ? "notebook.lastSheet"
        : error.reason === "full"
          ? "notebook.full"
          : error.reason === "not_loaded"
            ? "surfaceSync.notReady"
            : "mobileNotebook.sheetGone",
    );
  }
  if (error instanceof SurfaceUnavailable) {
    if (error.reason === "unsupported") return t("mobileNotebook.newerVersion");
    if (error.reason === "read_only") return t("notebook.readOnlyRole");
  }
  return error instanceof Error ? error.message : String(error);
}

/** The sheet menu, as in the browser: insert after, paper, move, delete. */
function sheetMenu(t: Translate, sheet: SurfaceScope, index: number, count: number): NativeMenuItem[] {
  const kind = paperKind(sheet.paper);
  return [
    { id: "insert", title: t("notebook.insertAfter"), symbol: "doc.badge.plus", group: "add" },
    ...PAPER_KINDS.map((k) => ({
      id: `paper:${k}`,
      title: t(PAPER_LABELS[k]),
      symbol: k === kind ? "checkmark" : PAPER_SYMBOLS[k],
      group: "paper",
    })),
    { id: "up", title: t("notebook.moveUp"), symbol: "arrow.up", disabled: index === 0, group: "move" },
    { id: "down", title: t("notebook.moveDown"), symbol: "arrow.down", disabled: index >= count - 1, group: "move" },
    {
      id: "delete",
      title: t("notebook.deleteSheet"),
      symbol: "trash",
      destructive: true,
      disabled: count <= 1,
      ...(count <= 1 ? { subtitle: t("notebook.lastSheet") } : {}),
      group: "delete",
    },
  ];
}

type Props = {
  engine: SurfaceInkSync;
  snapshot: SurfaceSnapshot;
  /** Live sheets in order. */
  sheets: readonly SurfaceScope[];
  index: number;
  editable: boolean;
  scheme: Scheme;
  t: Translate;
  onSelect(id: string): void;
  /** A sheet operation was journalled: send it when the server is reachable. */
  onChanged(): void;
  onError(message: string): void;
  /** The overview opened or closed: the canvas gives up the tool picker while it is open. */
  onOverview(open: boolean): void;
};

/** The bar above a Notebook's sheet: previous, the sheet's place (opens the overview), next, the sheet menu and Add. */
export function NotebookSheets({ engine, snapshot, sheets, index, editable, scheme, t, onSelect, onChanged, onError, onOverview }: Props) {
  const [overview, setOverview] = useState(false);
  useEffect(() => onOverview(overview), [overview, onOverview]);
  const [undo, setUndo] = useState<{ sheetId: string; opId: string; index: number }>();
  const sheet = sheets[index];
  const strokes = useMemo(() => {
    const counts = new Map<string, number>();
    for (const item of snapshot.items) if (item.type === "stroke") counts.set(item.scopeId, (counts.get(item.scopeId) ?? 0) + 1);
    return counts;
  }, [snapshot.items]);

  const latest = useRef({ sheets, snapshot });
  latest.current = { sheets, snapshot };
  const run = useCallback(
    (id: string, action: Action) => {
      const { sheets, snapshot } = latest.current;
      const position = sheets.findIndex((entry) => entry.id === id);
      const target = sheets[position];
      if (!target) return onError(t("mobileNotebook.sheetGone"));
      setUndo(undefined);
      const fail = (error: unknown) => onError(sheetError(error, t));
      if (action === "insert") {
        void engine.addSheet(id).then((added) => {
          onSelect(added);
          onChanged();
        }, fail);
      } else if (action === "up" || action === "down") {
        void engine.moveSheet(id, position + (action === "up" ? -1 : 1)).then(() => {
          onChanged();
          AccessibilityInfo.announceForAccessibility(
            t("notebook.sheetOf", { index: position + (action === "up" ? 0 : 2), total: sheets.length }),
          );
        }, fail);
      } else if (action.startsWith("paper:")) {
        void engine.setPaper(id, action.slice(6) as PaperKind).then(onChanged, fail);
      } else if (action === "delete") {
        const remove = () =>
          engine.deleteSheet(id).then((opId) => {
            const next = sheets[position + 1] ?? sheets[position - 1];
            if (next) onSelect(next.id);
            setUndo({ sheetId: id, opId, index: position });
            AccessibilityInfo.announceForAccessibility(t("notebook.deleted", { index: position + 1 }));
            onChanged();
          }, fail);
        const unsent = snapshot.unsent[id] ?? 0;
        if (!unsent) return void remove();
        // The browser asks nothing and offers Undo. Changes not yet sent are said out loud: they are kept with the sheet.
        Alert.alert(t("mobileNotebook.deleteTitle", { index: position + 1 }), t("mobileNotebook.deleteUnsent", { count: unsent }), [
          { text: t("common.cancel"), style: "cancel" },
          { text: t("notebook.deleteSheet"), style: "destructive", onPress: () => void remove() },
        ]);
      }
    },
    [engine, onChanged, onError, onSelect, t],
  );

  const restore = () => {
    if (!undo) return;
    const { sheetId, opId } = undo;
    setUndo(undefined);
    void engine.undoDelete(sheetId, opId).then(
      () => {
        onSelect(sheetId);
        onChanged();
      },
      (error: unknown) => onError(sheetError(error, t)),
    );
  };

  const label = sheet ? t("notebook.sheetOf", { index: index + 1, total: sheets.length }) : "";
  return (
    <View style={[styles.bar, { backgroundColor: colors.background[scheme], borderBottomColor: colors.separator[scheme] }]}>
      {undo && (
        <View style={styles.undo} accessibilityLiveRegion="polite">
          <Text dynamicTypeRamp={typography.cardBody.textStyle} style={[styles.undoText, { color: colors.labelSecondary[scheme] }]}>
            {t("notebook.deleted", { index: undo.index + 1 })}
          </Text>
          <Pressable accessibilityRole="button" onPress={restore} style={styles.textButton}>
            <Text dynamicTypeRamp={typography.button.textStyle} style={{ color: colors.tint[scheme], fontSize: typography.button.size }}>
              {t("ink.undo")}
            </Text>
          </Pressable>
        </View>
      )}
      <View style={styles.row}>
        <PageAction scheme={scheme} symbol="chevron.backward" label={t("mobileNotebook.previousSheet")} disabled={index === 0} onPress={() => onSelect(sheets[index - 1]!.id)} />
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={label}
          accessibilityHint={t("notebook.showSheets")}
          onPress={() => setOverview(true)}
          style={({ pressed }) => [styles.place, pressed && { backgroundColor: colors.fillPressed[scheme] }]}
        >
          <Text dynamicTypeRamp={typography.toolbarSubtitle.textStyle} style={[styles.placeText, { color: colors.labelSecondary[scheme] }]}>
            {label}
          </Text>
        </Pressable>
        <PageAction
          scheme={scheme}
          symbol="chevron.forward"
          label={t("mobileNotebook.nextSheet")}
          disabled={index >= sheets.length - 1}
          onPress={() => onSelect(sheets[index + 1]!.id)}
        />
        <PageAction scheme={scheme} symbol="square.grid.2x2" label={t("notebook.showSheets")} onPress={() => setOverview(true)} />
        {editable && sheet && (
          <PageMenu
            scheme={scheme}
            label={t("notebook.sheetMenu", { index: index + 1 })}
            symbol="ellipsis.circle"
            menu={JSON.stringify(sheetMenu(t, sheet, index, sheets.length))}
            onPick={(id) => run(sheet.id, id as Action)}
          />
        )}
        {editable && (
          <PageAction
            scheme={scheme}
            symbol="plus"
            label={t("notebook.addSheet")}
            onPress={() => {
              setUndo(undefined);
              engine.addSheet().then(
                (id) => {
                  onSelect(id);
                  onChanged();
                },
                (error: unknown) => onError(sheetError(error, t)),
              );
            }}
          />
        )}
      </View>
      {overview && (
        <SheetOverview
          sheets={sheets}
          current={sheet?.id}
          strokes={strokes}
          unsent={snapshot.unsent}
          editable={editable}
          scheme={scheme}
          t={t}
          onRun={run}
          onSelect={(id) => {
            setOverview(false);
            onSelect(id);
          }}
          onClose={() => setOverview(false)}
        />
      )}
    </View>
  );
}

/**
 * Every sheet as a list row (a virtualized list: a notebook of several hundred sheets draws only the rows on screen,
 * and no row draws ink). A row opens its sheet; its menu and its VoiceOver actions move or delete it.
 */
function SheetOverview({
  sheets,
  current,
  strokes,
  unsent,
  editable,
  scheme,
  t,
  onRun,
  onSelect,
  onClose,
}: {
  sheets: readonly SurfaceScope[];
  current?: string;
  strokes: ReadonlyMap<string, number>;
  unsent: Readonly<Record<string, number>>;
  editable: boolean;
  scheme: Scheme;
  t: Translate;
  onRun(id: string, action: Action): void;
  onSelect(id: string): void;
  onClose(): void;
}) {
  const list = useRef<FlatList<SurfaceScope>>(null);
  const start = Math.max(0, sheets.findIndex((sheet) => sheet.id === current));
  return (
    <Sheet scheme={scheme} title={t("notebook.sheets")} cancelLabel={t("common.close")} leading="close" detents="large" scroll={false} onCancel={onClose}>
      <FlatList
        ref={list}
        data={sheets}
        keyExtractor={(sheet) => sheet.id}
        initialNumToRender={20}
        windowSize={7}
        onLayout={() => {
          if (start > 0) list.current?.scrollToIndex({ index: start, viewPosition: 0.5, animated: false });
        }}
        onScrollToIndexFailed={({ index, averageItemLength }) => list.current?.scrollToOffset({ offset: index * averageItemLength, animated: false })}
        ItemSeparatorComponent={() => <View style={[styles.separator, { backgroundColor: colors.separator[scheme] }]} />}
        renderItem={({ item, index }) => (
          <SheetRow
            sheet={item}
            index={index}
            count={sheets.length}
            selected={item.id === current}
            strokes={strokes.get(item.id) ?? 0}
            unsent={unsent[item.id] ?? 0}
            editable={editable}
            scheme={scheme}
            t={t}
            onRun={onRun}
            onSelect={onSelect}
          />
        )}
      />
    </Sheet>
  );
}

const SheetRow = memo(function SheetRow({
  sheet,
  index,
  count,
  selected,
  strokes,
  unsent,
  editable,
  scheme,
  t,
  onRun,
  onSelect,
}: {
  sheet: SurfaceScope;
  index: number;
  count: number;
  selected: boolean;
  strokes: number;
  unsent: number;
  editable: boolean;
  scheme: Scheme;
  t: Translate;
  onRun(id: string, action: Action): void;
  onSelect(id: string): void;
}) {
  const kind = paperKind(sheet.paper);
  const details = [
    t(PAPER_LABELS[kind]),
    strokes ? t("mobileNotebook.strokeCount", { count: strokes }) : t("mobileNotebook.empty"),
    ...(unsent ? [t("mobileNotebook.unsent", { count: unsent })] : []),
  ].join(", ");
  const actions = editable
    ? [
        ...(index > 0 ? [{ name: "up", label: t("notebook.moveUp") }] : []),
        ...(index < count - 1 ? [{ name: "down", label: t("notebook.moveDown") }] : []),
        { name: "insert", label: t("notebook.insertAfter") },
        ...(count > 1 ? [{ name: "delete", label: t("notebook.deleteSheet") }] : []),
      ]
    : [];
  const onAction = ({ nativeEvent }: AccessibilityActionEvent) => {
    if (nativeEvent.actionName === "activate") onSelect(sheet.id);
    else onRun(sheet.id, nativeEvent.actionName as Action);
  };
  return (
    <View style={[styles.sheetRow, selected && { backgroundColor: colors.fillSelected[scheme] }]}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={t("notebook.sheetOf", { index: index + 1, total: count })}
        accessibilityValue={{ text: details }}
        accessibilityState={{ selected }}
        accessibilityActions={[{ name: "activate" }, ...actions]}
        onAccessibilityAction={onAction}
        onPress={() => onSelect(sheet.id)}
        style={({ pressed }) => [styles.rowMain, pressed && { backgroundColor: colors.fillPressed[scheme] }]}
      >
        <PaperGlyph kind={kind} scheme={scheme} />
        <View style={styles.rowText}>
          <Text dynamicTypeRamp={typography.sidebarRow.textStyle} style={{ color: colors.labelPrimary[scheme], fontSize: typography.sidebarRow.size }}>
            {t("notebook.sheetOf", { index: index + 1, total: count })}
          </Text>
          <Text dynamicTypeRamp={typography.cardMeta.textStyle} style={{ color: colors.labelSecondary[scheme], fontSize: typography.cardMeta.size }}>
            {details}
          </Text>
        </View>
      </Pressable>
      {editable && (
        <PageMenu
          scheme={scheme}
          label={t("notebook.sheetMenu", { index: index + 1 })}
          symbol="ellipsis"
          menu={JSON.stringify(sheetMenu(t, sheet, index, count))}
          onPick={(id) => onRun(sheet.id, id as Action)}
        />
      )}
    </View>
  );
});

/** A small drawing of a paper kind, as the browser's menu shows it. Decorative: the row says the kind in words. */
function PaperGlyph({ kind, scheme }: { kind: PaperKind; scheme: Scheme }) {
  const line = colors.labelTertiary[scheme];
  return (
    <View accessible={false} importantForAccessibility="no-hide-descendants" style={[styles.glyph, { borderColor: line, backgroundColor: "#ffffff" }]}>
      {kind === "ruled" && [8, 14, 20].map((top) => <View key={top} style={[styles.hline, { top, backgroundColor: line }]} />)}
      {kind === "grid" && (
        <>
          {[7, 14, 21].map((top) => (
            <View key={`h${top}`} style={[styles.hline, styles.full, { top, backgroundColor: line }]} />
          ))}
          {[6, 12].map((left) => (
            <View key={`v${left}`} style={[styles.vline, { left, backgroundColor: line }]} />
          ))}
        </>
      )}
      {kind === "dotted" &&
        [7, 14, 21].flatMap((top) => [5, 11].map((left) => <View key={`${left}-${top}`} style={[styles.dot, { top, left, backgroundColor: line }]} />))}
    </View>
  );
}

const styles = StyleSheet.create({
  bar: { borderBottomWidth: StyleSheet.hairlineWidth, paddingVertical: space[1], paddingHorizontal: space[2] },
  row: { flexDirection: "row", alignItems: "center", justifyContent: "center", flexWrap: "wrap", gap: space[1] },
  undo: { flexDirection: "row", alignItems: "center", justifyContent: "center", flexWrap: "wrap", gap: space[2] },
  undoText: { fontSize: typography.cardBody.size, flexShrink: 1, textAlign: "center" },
  textButton: { minHeight: hitTarget.min, minWidth: hitTarget.min, justifyContent: "center", alignItems: "center", paddingHorizontal: space[2] },
  place: { minHeight: hitTarget.min, justifyContent: "center", paddingHorizontal: space[2], borderRadius: radius.row, flexShrink: 1 },
  placeText: { fontSize: typography.toolbarSubtitle.size, fontVariant: ["tabular-nums"], textAlign: "center" },
  separator: { height: StyleSheet.hairlineWidth, marginLeft: space[12] + space[4] },
  sheetRow: { flexDirection: "row", alignItems: "center", paddingRight: space[2] },
  rowMain: { flex: 1, minHeight: hitTarget.min + space[2], flexDirection: "row", alignItems: "center", gap: space[3], paddingVertical: space[2], paddingHorizontal: space[4] },
  rowText: { flex: 1, gap: space[0.5] },
  glyph: { width: 18, height: 26, borderWidth: 1, borderRadius: 2, overflow: "hidden" },
  hline: { position: "absolute", left: 3, right: 3, height: StyleSheet.hairlineWidth },
  full: { left: 0, right: 0 },
  vline: { position: "absolute", top: 0, bottom: 0, width: StyleSheet.hairlineWidth },
  dot: { position: "absolute", width: 2, height: 2, borderRadius: 1 },
});
