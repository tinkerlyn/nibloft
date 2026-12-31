import { memo, useLayoutEffect, useRef, useState, type ComponentRef, type ReactNode } from "react";
import { Animated, Pressable, ScrollView, StyleSheet, Text, useWindowDimensions, View, type GestureResponderEvent } from "react-native";
import { NativeMenuButton } from "../../../modules/popover";
import { NativeShellSymbol } from "../../../modules/shell";
import { useAccountPresentation } from "../../account/preferences/AccountProvider";
import { colors, hitTarget, layout, radius, space, typeScale } from "../../design/tokens";
import { conditionOf, PROPERTY_SHOW, type Place, type PresentationDocument, type PropertyShow } from "../../reuse/presentation";
import { edgeScroll } from "../board/layout";
import { useDrag } from "../drag/useDrag";
import {
  columnTitle,
  conditionText,
  editorLines,
  placeKey,
  sameSpot,
  sectionDetails,
  sectionTitle,
  spotAt,
  tabTitle,
  type Extent,
  type Line,
  type Moved,
  type Names,
  type Spot,
} from "./editor";

export type ListActions = {
  open(entry: Moved): void;
  /** Asks where to move it, for whoever can't drag. */
  choose(entry: Moved): void;
  step(entry: Moved, by: -1 | 1): void;
  drop(entry: Moved, spot: Spot): void;
  show(propertyId: string, show: PropertyShow): void;
};
type RowActions = Omit<ListActions, "drop"> & {
  lift(entry: Moved, name: string, event: GestureResponderEvent): void;
  release(): void;
  place(key: string, extent: Extent): void;
};
type Mark = "before" | "after" | "into";
type Lifted = Moved & { name: string };

/** Where the line stands that says where something lands. */
function markOf(lines: readonly Line[], spot: Spot): { key: string; mark: Mark } {
  const { before } = spot;
  if (spot.kind === "tab") return before === null ? { key: "addTab", mark: "before" } : { key: "tab:" + before, mark: "before" };
  if (spot.kind === "section") return before === null ? { key: "add:" + placeKey(spot.place), mark: "before" } : { key: "section:" + before, mark: "before" };
  if (spot.section === null) return { key: "more", mark: "into" };
  if (before !== null) return { key: "property:" + before, mark: "before" };
  const last = lines.findLast((line) => (line.kind === "property" || line.kind === "empty") && line.section?.id === spot.section)!;
  return { key: last.key, mark: last.kind === "empty" ? "into" : "after" };
}

/**
 * The tabs of the page with their two columns, the sections in them and their properties from top to bottom, with "More" as the
 * last. Everything is one list, so that a property can be dragged out of one section into another, and a section onto another
 * tab; the list scrolls while something is held near its end.
 */
export function ArrangeList({
  document,
  names,
  actions,
  onDragging,
  fixed,
  header,
  add,
  addTab,
  more,
  footer,
}: {
  document: PresentationDocument;
  names: Names;
  actions: ListActions;
  /** Something was lifted, or let go. */
  onDragging(dragging: boolean): void;
  /** Whether a section can't be moved or opened here. */
  fixed(sectionId: string): boolean;
  header: ReactNode;
  /** Under the sections of a column. */
  add(place: Place): ReactNode;
  /** Under the tabs, before "More". */
  addTab: ReactNode;
  /** What is said of "More". */
  more: string;
  footer: ReactNode;
}) {
  const { t, scheme } = useAccountPresentation();
  const lines = editorLines(document, names.properties);
  const extents = useRef(new Map<string, Extent>());
  const scroller = useRef<ComponentRef<typeof ScrollView>>(null);
  const size = useRef({ width: 0, height: 0, content: 0 });
  const offset = useRef(0);
  const { drag, over, lift, release, ghost, handlers } = useDrag<Lifted, Spot>({
    spotAt: (_x, y) => dragged.current && spotAt(lines, extents.current, dragged.current, y + offset.current),
    sameSpot,
    drop: ({ kind, id }, spot) => actions.drop({ kind, id }, spot),
    frame: (_x, y) => {
      const step = edgeScroll(y, size.current.height);
      const next = Math.max(0, Math.min(Math.max(0, size.current.content - size.current.height), offset.current + step));
      if (!step || next === offset.current) return false;
      offset.current = next;
      scroller.current?.scrollTo({ y: next, animated: false });
      return true;
    },
  });
  const dragged = useRef<Moved>(undefined);
  const dragging = !!drag;
  useLayoutEffect(() => {
    if (!dragging) return;
    onDragging(true);
    return () => onDragging(false);
  }, [dragging, onDragging]);
  // The lines get the same functions each time, so that only those that change are drawn again.
  const latest = useRef({ actions, lift, release });
  useLayoutEffect(() => {
    latest.current = { actions, lift, release };
  });
  const [rows] = useState<RowActions>(() => ({
    open: (entry) => latest.current.actions.open(entry),
    choose: (entry) => latest.current.actions.choose(entry),
    step: (entry, by) => latest.current.actions.step(entry, by),
    show: (id, show) => latest.current.actions.show(id, show),
    lift: (entry, name, event) => {
      dragged.current = entry;
      latest.current.lift({ ...entry, name }, event, size.current.width);
    },
    release: () => void latest.current.release(),
    place: (key, extent) => extents.current.set(key, extent),
  }));
  useLayoutEffect(() => {
    const keys = new Set(lines.map(({ key }) => key));
    for (const key of extents.current.keys()) if (!keys.has(key)) extents.current.delete(key);
  });
  const mark = drag && over ? markOf(lines, over) : undefined;
  const marked = (key: string) => (mark?.key === key ? mark.mark : undefined);
  const byId = new Map(names.properties.map((property) => [property.id, property]));

  return (
    <View
      {...handlers}
      style={own.fill}
      onLayout={(event) => {
        handlers.onLayout();
        const { width, height } = event.nativeEvent.layout;
        size.current = { ...size.current, width, height };
      }}
    >
      <ScrollView
        ref={scroller}
        style={own.fill}
        contentContainerStyle={own.content}
        scrollEnabled={!drag}
        scrollEventThrottle={16}
        onScroll={({ nativeEvent }) => {
          if (!drag) offset.current = nativeEvent.contentOffset.y;
        }}
        onContentSizeChange={(_width, height) => (size.current = { ...size.current, content: height })}
      >
        {header}
        {lines.map((line) => {
          if (line.kind === "tab")
            return (
              <Row
                key={line.key}
                line={line.key}
                kind="tab"
                id={line.id}
                name={tabTitle(document, line.id, t)}
                details=""
                mark={marked(line.key)}
                lifted={drag?.id === line.id}
                actions={rows}
              />
            );
          if (line.kind === "column")
            return (
              <Frame key={line.key} id={line.key} place={rows.place}>
                <Text accessibilityRole="header" style={[own.column, { color: colors.labelSecondary[scheme] }]}>
                  {columnTitle(line.place.column, t)}
                </Text>
              </Frame>
            );
          if (line.kind === "add" || line.kind === "addTab")
            return (
              <Frame key={line.key} id={line.key} place={rows.place} mark={marked(line.key)}>
                {line.kind === "add" ? add(line.place) : addTab}
              </Frame>
            );
          if (line.kind === "more")
            return (
              <Frame key={line.key} id={line.key} place={rows.place} mark={marked(line.key)}>
                <Text accessibilityRole="header" style={[own.title, own.moreTitle, { color: colors.labelPrimary[scheme] }]}>
                  {t("arrange.more")}
                </Text>
                <Text style={{ color: colors.labelSecondary[scheme] }}>{more}</Text>
              </Frame>
            );
          if (line.kind === "empty")
            return (
              <Frame key={line.key} id={line.key} place={rows.place} mark={marked(line.key)}>
                <Text style={[own.empty, { color: colors.labelSecondary[scheme] }]}>{t("arrange.empty")}</Text>
              </Frame>
            );
          if (line.kind === "section") {
            const { id } = line.section;
            return (
              <Row
                key={line.key}
                line={line.key}
                kind="section"
                id={id}
                name={sectionTitle(line.section, t, names.databases)}
                details={sectionDetails(line.section, names, t, fixed(id))}
                fixed={fixed(id)}
                mark={marked(line.key)}
                lifted={drag?.id === id}
                actions={rows}
              />
            );
          }
          const { id, section } = line;
          return (
            <Row
              key={line.key}
              line={line.key}
              kind="property"
              id={id}
              name={byId.get(id)!.name || t("common.untitled")}
              details={conditionText(conditionOf(document, id), names, t) ?? ""}
              show={section?.items.find(({ propertyId }) => propertyId === id)?.show}
              mark={marked(line.key)}
              lifted={drag?.id === id || (drag?.kind === "section" && drag.id === section?.id)}
              actions={rows}
            />
          );
        })}
        {footer}
      </ScrollView>
      {drag && (
        <Animated.View
          pointerEvents="none"
          style={[
            own.ghost,
            { borderColor: colors.separatorStrong[scheme], backgroundColor: colors.background[scheme], transform: ghost.getTranslateTransform() },
          ]}
        >
          <NativeShellSymbol name="line.3.horizontal" color={colors.labelSecondary[scheme]} style={own.symbol} />
          <Text numberOfLines={1} style={[own.ghostName, drag.kind !== "property" && own.title, { color: colors.labelPrimary[scheme] }]}>
            {drag.name}
          </Text>
        </Animated.View>
      )}
    </View>
  );
}

function Frame({ id, place, mark, children }: { id: string; place: RowActions["place"]; mark?: Mark; children: ReactNode }) {
  const { scheme } = useAccountPresentation();
  return (
    <View onLayout={({ nativeEvent }) => place(id, nativeEvent.layout)} style={[own.frame, mark === "into" && { backgroundColor: colors.dropInside[scheme] }]}>
      <DropLine mark={mark} />
      {children}
    </View>
  );
}

function DropLine({ mark }: { mark?: Mark }) {
  const { scheme } = useAccountPresentation();
  if (mark !== "before" && mark !== "after") return null;
  return <View pointerEvents="none" style={[own.drop, mark === "before" ? own.dropBefore : own.dropAfter, { backgroundColor: colors.dropLine[scheme] }]} />;
}

type RowProps = {
  line: string;
  kind: Moved["kind"];
  id: string;
  name: string;
  /** Its condition, in words. */
  details: string;
  /** Of a property in a section. Under "More" there is nothing to choose. */
  show?: PropertyShow;
  /** It only says what stands there. */
  fixed?: boolean;
  mark?: Mark;
  lifted: boolean;
  actions: RowActions;
};

const Row = memo(function Row({ line, kind, id, name, details, show, fixed, mark, lifted, actions }: RowProps) {
  const { t, scheme } = useAccountPresentation();
  const { fontScale } = useWindowDimensions();
  const [focused, setFocused] = useState(false);
  const entry = { kind, id };
  const heading = kind !== "property";
  const moves = [
    { name: "up", label: t("arrange.moveUp"), run: () => actions.step(entry, -1) },
    { name: "down", label: t("arrange.moveDown"), run: () => actions.step(entry, 1) },
    ...(kind === "tab" ? [] : [{ name: "to", label: t("page.moveTo"), run: () => actions.choose(entry) }]),
  ];
  const spoken = [heading && t(kind === "tab" ? "arrange.tab" : "arrange.section"), name, details].filter(Boolean).join(", ");
  const texts = (
    <View pointerEvents="none" style={own.texts}>
      <Text style={[heading && own.title, kind === "tab" && own.tabName, { color: colors.labelPrimary[scheme] }]}>{name}</Text>
      {!!details && <Text style={[own.details, { color: colors.labelSecondary[scheme] }]}>{details}</Text>}
    </View>
  );
  const lift = (event: GestureResponderEvent) => actions.lift(entry, name, event);
  const stacked = fontScale >= typeScale.accessibility;
  return (
    <View
      onLayout={({ nativeEvent }) => actions.place(line, nativeEvent.layout)}
      style={[
        own.row,
        heading ? own.section : { borderColor: colors.separator[scheme], borderBottomWidth: StyleSheet.hairlineWidth },
        kind === "tab" && [own.tab, { borderColor: colors.separatorStrong[scheme] }],
        lifted && own.lifted,
      ]}
    >
      <DropLine mark={mark} />
      {fixed ? (
        <View accessible accessibilityLabel={spoken} testID={"fixed:" + id} style={own.fixed}>
          {texts}
        </View>
      ) : (
        <>
          {/* VoiceOver moves with the actions of the name beside it. */}
          <Pressable
            accessible={false}
            accessibilityElementsHidden
            testID={"handle:" + id}
            onPress={() => actions.choose(entry)}
            onLongPress={lift}
            delayLongPress={150}
            onPressOut={actions.release}
            style={own.handle}
          >
            {/* The touch is the whole handle's, so that what is held stays where the finger took it. */}
            <View pointerEvents="none">
              <NativeShellSymbol name="line.3.horizontal" color={colors.labelTertiary[scheme]} style={own.symbol} />
            </View>
          </Pressable>
          <View style={[own.main, stacked && own.stacked]}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={spoken}
              accessibilityHint={t("arrange.settings", { name })}
              accessibilityActions={moves.map(({ name, label }) => ({ name, label }))}
              onAccessibilityAction={({ nativeEvent }) => moves.find(({ name }) => name === nativeEvent.actionName)?.run()}
              focusable
              onFocus={() => setFocused(true)}
              onBlur={() => setFocused(false)}
              onPress={() => actions.open(entry)}
              onLongPress={lift}
              delayLongPress={350}
              onPressOut={actions.release}
              style={({ pressed }) => [
                own.name,
                { borderColor: focused ? colors.focusRing[scheme] : "transparent" },
                pressed && { backgroundColor: colors.fillPressed[scheme] },
              ]}
            >
              {texts}
              <NativeShellSymbol name="chevron.right" color={colors.labelTertiary[scheme]} style={own.chevron} />
            </Pressable>
            {show && (
              <NativeMenuButton
                label={t("arrange.showProperty", { name }) + ", " + t(`arrange.${show}`)}
                title={t(`arrange.${show}`)}
                symbol="chevron.down"
                color={colors.tint[scheme]}
                style={{ width: Math.round(128 * Math.min(fontScale, 2)), minHeight: hitTarget.min }}
                menu={JSON.stringify(
                  PROPERTY_SHOW.map((value) => ({ id: value, title: t(`arrange.${value}`), symbol: value === show ? "checkmark" : undefined })),
                )}
                onMenuAction={({ nativeEvent }) => {
                  const value = PROPERTY_SHOW.find((value) => value === nativeEvent.id);
                  if (value) actions.show(id, value);
                }}
              />
            )}
          </View>
        </>
      )}
    </View>
  );
});

const own = StyleSheet.create({
  fill: { flex: 1, minHeight: 0 },
  content: { ...layout.page, padding: space[4], paddingBottom: space[8] },
  frame: { paddingVertical: space[2], borderRadius: radius.row },
  row: { flexDirection: "row", alignItems: "center", minHeight: hitTarget.min },
  section: { marginTop: space[3] },
  tab: { marginTop: space[6], borderTopWidth: StyleSheet.hairlineWidth },
  tabName: { fontSize: 20 },
  column: { fontSize: 13, paddingTop: space[2] },
  fixed: { flex: 1, minWidth: 0, minHeight: hitTarget.min, justifyContent: "center", paddingLeft: hitTarget.min },
  lifted: { opacity: 0.4 },
  handle: { width: hitTarget.min, minHeight: hitTarget.min, alignItems: "center", justifyContent: "center" },
  symbol: { width: 18, height: 18 },
  main: { flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center" },
  stacked: { flexDirection: "column", alignItems: "stretch" },
  name: {
    flex: 1,
    minWidth: 0,
    minHeight: hitTarget.min,
    flexDirection: "row",
    alignItems: "center",
    gap: space[2],
    paddingVertical: space[1.5],
    borderWidth: 2,
    borderRadius: radius.row,
  },
  texts: { flex: 1, minWidth: 0, gap: space[0.5] },
  title: { fontWeight: "600" },
  moreTitle: { marginTop: space[3] },
  details: { fontSize: 13 },
  empty: { paddingHorizontal: hitTarget.min, paddingVertical: space[2] },
  chevron: { width: 10, height: 16 },
  drop: { position: "absolute", left: 0, right: 0, height: 2, borderRadius: 1 },
  dropBefore: { top: -1 },
  dropAfter: { bottom: -1 },
  ghost: {
    position: "absolute",
    left: 0,
    top: 0,
    maxWidth: 320,
    flexDirection: "row",
    alignItems: "center",
    gap: space[2],
    minHeight: hitTarget.min,
    paddingHorizontal: space[3],
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: radius.row,
  },
  ghostName: { flexShrink: 1 },
});
