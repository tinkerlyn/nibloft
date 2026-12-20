import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { AccessibilityInfo, StyleSheet, View, type NativeSyntheticEvent } from "react-native";
import type { PopoverConfiguration, PopoverEvent, PopoverListItem } from "../../../modules/popover";
import { PageAction } from "../../design/PageAction";
import { colors, type Scheme } from "../../design/tokens";
import type { MessageKey } from "../../reuse/i18n";
import type { Translate } from "../../sidebar/model";
import { claimInkCommit } from "../channel";
import { SurfaceUnavailable, type SurfaceInkSync } from "../sync/surface";
import { newUuid } from "../sync/uuid";
import { MarkPopoverAnchor } from "../views";
import { textHistoryFor } from "./history";
import {
  DEFAULT_OBJECT_STYLES,
  FILL_COLORS,
  NOTE_SHADOW,
  noteFill,
  objectKind,
  SHAPE_COLORS,
  SHAPE_WIDTHS,
  STICKY_COLORS,
  STICKY_SIZES,
  stickySize,
  type ObjectKind,
  type ShapeKind,
  type ShapeStyle,
  type StickyStyle,
} from "./kinds";
import {
  DEFAULT_TEXT_STYLE,
  nativeTexts,
  refusedTextMutations,
  resolveTextColor,
  TEXT_COLORS,
  TEXT_SIZES,
  TextRefused,
  textMutations,
  textSignature,
  type TextGesture,
  type TextIntent,
} from "./text";

/**
 * Text mode of a Whiteboard: the native object layer (InkTextLayer.swift) places, selects, moves, resizes and edits
 * texts, sticky notes and shapes with a finger while the Pencil keeps drawing; this hook journals each gesture through
 * the page's ink engine (text.ts `textMutations`), answers the native view (`textReply`), keeps the undo history, and
 * offers the browser's tools (text, note, rectangle, ellipse, line, arrow), its style choices for each kind,
 * arrangement, Duplicate and Delete for the selected item. A Notebook sheet only shows the items it has.
 */

type Frame = { x: number; y: number; width: number; height: number };
/** `fits`: for a note, the height it needs at each text size Style offers, keyed by the size. */
export type TextSelectionEvent = NativeSyntheticEvent<{ id?: string; rect?: Frame; fits?: Record<string, number> }>;
export type TextEditEvent = NativeSyntheticEvent<{ json: string }>;

/** The tools of Text mode: what a finger on an empty spot makes. */
export type ObjectTool = "text" | "sticky" | ShapeKind;
export const OBJECT_TOOLS: readonly { tool: ObjectTool; symbol: string; label: MessageKey }[] = [
  { tool: "text", symbol: "textformat", label: "whiteboard.text" },
  { tool: "sticky", symbol: "note.text", label: "whiteboard.sticky" },
  { tool: "rect", symbol: "rectangle", label: "whiteboard.rect" },
  { tool: "ellipse", symbol: "circle", label: "whiteboard.ellipse" },
  { tool: "line", symbol: "line.diagonal", label: "whiteboard.line" },
  { tool: "arrow", symbol: "arrow.up.right", label: "whiteboard.arrow" },
];
/** The tool as the native layer takes it (`textTool`). */
const nativeTool = (tool: ObjectTool) => (tool === "text" || tool === "sticky" ? tool : `shape:${tool}`);

type Styles = { text: { size: number; color: string }; sticky: StickyStyle; shape: Omit<ShapeStyle, "kind"> };
/** The style of each new kind and the tool in hand, remembered while the app runs, as the browser remembers its tools'. */
let lastStyles: Styles = {
  text: { ...DEFAULT_TEXT_STYLE },
  sticky: { ...DEFAULT_OBJECT_STYLES.sticky },
  shape: { color: DEFAULT_OBJECT_STYLES.shape.color, width: DEFAULT_OBJECT_STYLES.shape.width, fill: DEFAULT_OBJECT_STYLES.shape.fill },
};
let lastTool: ObjectTool = "text";

const COLOR_NAMES: Record<string, MessageKey> = {
  default: "ink.colorBlack",
  blue: "ink.colorBlue",
  red: "ink.colorRed",
  green: "ink.colorGreen",
  "#7c3aedff": "ink.colorPurple",
  "#c2410cff": "ink.colorOrange",
  yellow: "ink.colorYellow",
  "#4ade8066": "ink.colorGreen",
  "#f472b666": "ink.colorPink",
  "#60a5fa66": "ink.colorBlue",
  "#c084fc66": "ink.colorPurple",
  "#fb923c66": "ink.colorOrange",
  "#a1a1aa4d": "whiteboard.colorGrey",
};

/** What people call an item of a kind (a shape by its own kind). */
export function kindName(kind: string | undefined, payload: Record<string, unknown> | undefined, t: Translate): string {
  if (kind === "sticky") return t("whiteboard.sticky");
  if (kind === "shape") {
    const shape = payload?.shape;
    return shape === "rect" || shape === "ellipse" || shape === "line" || shape === "arrow" ? t(`whiteboard.${shape}`) : t("whiteboard.shape");
  }
  return t("whiteboard.text");
}

const message = (error: unknown, t: Translate) => (error instanceof TextRefused ? t(error.key) : error instanceof Error ? error.message : String(error));

export function useTextTool({
  engine,
  scopeId,
  dark,
  t,
  channel,
  mode,
  editable,
  onNotice,
  onJournalled,
  onRequestEdit,
}: {
  engine: SurfaceInkSync;
  scopeId: string;
  dark: boolean;
  t: Translate;
  /** The native view's channel: a text journalled as the view leaves the screen arrives once by either path. */
  channel: string;
  mode: boolean;
  editable: boolean;
  onNotice: (message: string) => void;
  onJournalled: () => void;
  /** VoiceOver asked to edit a text while Text mode is off: turn it on (the page owns the mode). */
  onRequestEdit?: () => void;
}) {
  const snapshot = useSyncExternalStore(engine.subscribe, engine.getSnapshot);
  const [objectStyles, setStylesState] = useState(lastStyles);
  const [tool, setToolState] = useState(lastTool);
  const [selection, setSelection] = useState<{ id: string; rect: Frame; fits?: Record<string, number> } | null>(null);
  const [popover, setPopover] = useState(false);
  const [reply, setReply] = useState<string>();
  const [bump, setBump] = useState(0);
  const history = useMemo(() => textHistoryFor(engine, scopeId), [engine, scopeId]);
  const historyVersion = useSyncExternalStore(history.subscribe, () => `${history.canUndo}:${history.canRedo}`);
  const version = useRef(0);
  /** The last payload shown of each text, where a copy goes if the text is deleted while it is edited. */
  const seen = useRef(new Map<string, Record<string, unknown>>());
  for (const item of snapshot.items) if (item.scopeId === scopeId && objectKind(item)) seen.current.set(item.id, item.payload);

  // Only a change of a text (or of whether it is still queued) is sent to the view: a stroke drawn or acknowledged
  // does not rebuild every text view.
  const queued = engine.queuedTargets();
  const signature = textSignature(snapshot.items, scopeId, queued);
  const current = useRef({ items: snapshot.items, queued });
  current.current = { items: snapshot.items, queued };

  const texts = useMemo(() => {
    version.current += 1;
    const items = nativeTexts(current.current.items, scopeId, dark, current.current.queued);
    return JSON.stringify({
      version: version.current,
      items,
      style: {
        size: objectStyles.text.size,
        color: objectStyles.text.color,
        display: resolveTextColor(objectStyles.text.color, dark),
        // What a note or a shape being placed looks like until the board shows it.
        sticky: { size: objectStyles.sticky.size, fill: noteFill(objectStyles.sticky.color, dark), color: resolveTextColor("default", dark) },
        shape: { color: resolveTextColor(objectStyles.shape.color, dark), width: objectStyles.shape.width, ...(objectStyles.shape.fill ? { fill: resolveTextColor(objectStyles.shape.fill, dark) } : {}) },
        noteShadow: dark ? NOTE_SHADOW.dark : NOTE_SHADOW.light,
      },
      labels: {
        text: t("whiteboard.text"),
        sticky: t("whiteboard.sticky"),
        stickyText: t("whiteboard.stickyText"),
        rect: t("whiteboard.rect"),
        ellipse: t("whiteboard.ellipse"),
        line: t("whiteboard.line"),
        arrow: t("whiteboard.arrow"),
        other: t("ink.objectUnknown"),
        editText: t("whiteboard.editText"),
        pending: t("ink.textPending"),
        tooLong: t("ink.textTooLong"),
        edit: t("ink.textEdit"),
        moveLeft: t("ink.textMoveLeft"),
        moveRight: t("ink.textMoveRight"),
        moveUp: t("ink.textMoveUp"),
        moveDown: t("ink.textMoveDown"),
        delete: t("whiteboard.delete"),
      },
    });
    // `bump` makes the view drop what it showed for a gesture that was not kept. `signature` stands for the items.
  }, [signature, scopeId, dark, objectStyles, t, bump]);

  const latest = useRef({ onNotice, onJournalled, onRequestEdit, t });
  latest.current = { onNotice, onJournalled, onRequestEdit, t };
  /** Refused typed text kept in Changes not sent until the view shows it in an editor again, by the commit's token. */
  const kept = useRef(new Map<string, number>());

  /** Keeps the text of a refused new or edited text where the person finds it (Changes not sent), never only a notice. */
  const keep = useCallback(
    async (intent: TextIntent, error: unknown, token?: string) => {
      const mutations = refusedTextMutations(intent, scopeId);
      if (!mutations) return;
      const reason = error instanceof TextRefused ? error.reason : error instanceof SurfaceUnavailable ? "scope_deleted" : "rejected";
      const sequence = await engine.keepRefused(mutations, reason).catch(() => undefined);
      if (sequence !== undefined && token) kept.current.set(token, sequence);
    },
    [engine, scopeId],
  );

  /** Journals one gesture; answers the native view when it came from there (`token`). */
  const run = useCallback(
    async (intent: TextIntent, token?: string): Promise<TextGesture | undefined> => {
      const { onNotice: notice, onJournalled: journalled, t: translate } = latest.current;
      try {
        const gesture = await engine.commitObjects(scopeId, (view) => textMutations(view, scopeId, intent));
        if (gesture.opId) {
          history.record(gesture);
          journalled();
        }
        if (gesture.notice) {
          notice(translate(gesture.notice));
          AccessibilityInfo.announceForAccessibility(translate(gesture.notice));
        }
        const selected = gesture.selected;
        const rev = selected ? engine.view().find((item) => item.id === selected)?.rev : undefined;
        if (token)
          setReply(JSON.stringify({ token, ...(selected ? { id: selected, select: selected } : {}), ...(rev !== undefined ? { rev } : {}), ...(gesture.edit && selected ? { edit: selected } : {}) }));
        if (!gesture.mutations.length) setBump((n) => n + 1);
        return gesture;
      } catch (error) {
        notice(message(error, translate));
        setBump((n) => n + 1);
        await keep(intent, error, token);
        // Nothing typed is lost: a refused new or edited text goes back into an editor.
        if (token && intent.type === "create") setReply(JSON.stringify({ token, restore: intent.payload }));
        else if (token && intent.type === "text") setReply(JSON.stringify({ token, restore: { id: intent.id, text: intent.text } }));
        return undefined;
      }
    },
    [engine, scopeId, history, keep],
  );

  /**
   * A text gesture from the native view, as its event or through the channel: each token is journalled once. Through
   * the channel the token was already claimed when it was delivered (src/ink/channel.ts `deliverDetached`): `claimed`
   * then skips the claim, which would otherwise find it taken and drop the text.
   */
  const fromNative = useCallback(
    (json: string, claimed = false) => {
      let parsed: TextIntent & { token?: string };
      try {
        parsed = JSON.parse(json) as TextIntent & { token?: string };
      } catch {
        return;
      }
      const { token, ...rest } = parsed;
      if (token && !claimed && !claimInkCommit(channel, token)) return;
      const signal = rest as { type: string; id?: string; of?: string };
      if (signal.type === "restored") {
        // The view shows the refused text in an editor again: it no longer needs keeping in Changes not sent.
        const sequence = signal.of ? kept.current.get(signal.of) : undefined;
        if (signal.of) kept.current.delete(signal.of);
        if (sequence !== undefined) void engine.dropRefused(sequence).catch(() => undefined);
        return;
      }
      if (signal.type === "requestEdit") {
        latest.current.onRequestEdit?.();
        if (token && signal.id) setReply(JSON.stringify({ token, edit: signal.id }));
        return;
      }
      let intent: TextIntent;
      if (rest.type === "text") intent = { ...rest, base: seen.current.get(rest.id) };
      else if (rest.type === "place") {
        // A note or a shape placed: the style is this iPad's remembered one for its tool (the view sends where).
        const placed = rest as unknown as { id: string; tool: string; start: [number, number]; end: [number, number]; moved: boolean };
        const shape = placed.tool.startsWith("shape:") ? (placed.tool.slice(6) as ShapeKind) : undefined;
        if (placed.tool !== "sticky" && !shape) return;
        const style = shape ? { kind: shape, ...lastStyles.shape } : lastStyles.sticky;
        intent = { type: "place", id: placed.id, kind: shape ? "shape" : "sticky", start: placed.start, end: placed.end, moved: placed.moved, style };
      } else intent = rest as TextIntent;
      if (intent.type === "create" && (intent.kind ?? "text") === "text") {
        const { size, color } = intent.payload;
        if (typeof size === "number" && typeof color === "string") lastStyles = { ...lastStyles, text: { size, color } };
      }
      void run(intent, token);
    },
    [channel, run, engine],
  );

  const onTextEdit = useCallback((event: TextEditEvent) => fromNative(event.nativeEvent.json), [fromNative]);
  const fromChannel = useCallback((json: string) => fromNative(json, true), [fromNative]);
  const onTextSelection = useCallback((event: TextSelectionEvent) => {
    const { id, rect, fits } = event.nativeEvent;
    setSelection(id && rect ? { id, rect, fits } : null);
    if (!id) setPopover(false);
  }, []);
  useEffect(() => {
    if (!mode) {
      setSelection(null);
      setPopover(false);
    }
  }, [mode]);

  const found = selection ? snapshot.items.find((item) => item.id === selection.id && item.scopeId === scopeId) : undefined;
  const selectedKind = objectKind(found);
  const selected = selectedKind ? found : undefined;

  const setTool = useCallback((next: ObjectTool) => {
    lastTool = next;
    setToolState(next);
  }, []);

  /** The kind the style popover is about: the selected item's, or the tool's when nothing is selected. */
  const styleKind: ObjectKind = selectedKind ?? (tool === "text" || tool === "sticky" ? tool : "shape");

  const onPopoverEvent = useCallback(
    ({ nativeEvent }: { nativeEvent: PopoverEvent }) => {
      if (nativeEvent.type !== "select") return;
      const pick = nativeEvent.id;
      const target = selected;
      const kind = styleKind;
      // A pick restyles the selection and becomes the style of the next new item of its kind, as in the browser.
      const remember = (change: Partial<Styles[keyof Styles]>) => {
        const key = kind as keyof Styles;
        lastStyles = { ...lastStyles, [key]: { ...lastStyles[key], ...change } };
        setStylesState(lastStyles);
      };
      if (pick.startsWith("size:")) {
        const size = Number(pick.slice(5));
        remember({ size });
        const grow = selection?.id === target?.id ? selection?.fits?.[String(size)] : undefined;
        if (target) void run({ type: "style", id: target.id, size, ...(grow !== undefined ? { grow } : {}) });
      } else if (pick.startsWith("color:")) {
        const color = pick.slice(6);
        remember({ color });
        if (target) void run({ type: "style", id: target.id, color });
      } else if (pick.startsWith("width:")) {
        const width = Number(pick.slice(6));
        remember({ width });
        if (target) void run({ type: "style", id: target.id, width });
      } else if (pick.startsWith("fill:")) {
        const fill = pick.slice(5) || null;
        remember({ fill });
        if (target) void run({ type: "style", id: target.id, fill });
      } else if (target && (pick === "front" || pick === "back")) void run({ type: "order", id: target.id, where: pick });
      // As in the browser, the copy is selected: the reply under a fresh token tells the view to select it.
      else if (target && pick === "duplicate") void run({ type: "duplicate", id: target.id, newId: newUuid() }, newUuid());
      else if (target && pick === "delete") void run({ type: "delete", id: target.id });
      setPopover(false);
    },
    [selected, selection, styleKind, run],
  );

  const undo = useCallback(() => {
    history.undo(engine, scopeId).then(
      (gesture) => gesture?.opId && latest.current.onJournalled(),
      (error: unknown) => latest.current.onNotice(message(error, latest.current.t)),
    );
  }, [history, engine, scopeId]);
  const redo = useCallback(() => {
    history.redo(engine, scopeId).then(
      (gesture) => gesture?.opId && latest.current.onJournalled(),
      (error: unknown) => latest.current.onNotice(message(error, latest.current.t)),
    );
  }, [history, engine, scopeId]);

  return {
    viewProps: { texts, textMode: mode && editable, textsEditable: editable, textTool: nativeTool(tool), textReply: reply, onTextEdit, onTextSelection },
    /** A gesture journalled through the channel (src/ink/channel.ts) while its view left the screen. */
    fromChannel,
    selection: selected && selection ? { id: selected.id, rect: selection.rect, kind: selectedKind!, payload: selected.payload } : null,
    styles: objectStyles,
    styleKind,
    tool,
    setTool,
    popover,
    setPopover,
    onPopoverEvent,
    canUndo: historyVersion.startsWith("true"),
    canRedo: historyVersion.endsWith("true"),
    undo,
    redo,
    remove: () => selected && void run({ type: "delete", id: selected.id }),
  };
}

/** The style an item has now, as the popover marks it; a kind's remembered style for the next new one. */
export type StyleState = { size?: number; color?: string; width?: number; fill?: string | null; shape?: string };

export function currentStyle(kind: ObjectKind, payload: Record<string, unknown> | undefined, styles: Styles, tool: ObjectTool): StyleState {
  if (!payload) return kind === "shape" ? { ...styles.shape, shape: tool } : styles[kind];
  if (kind === "text") return { size: payload.size as number, color: payload.color as string };
  if (kind === "sticky") return { size: stickySize(payload), color: payload.color as string };
  const stroke = (payload.stroke ?? {}) as { color?: string; width?: number };
  return { color: stroke.color, width: stroke.width, fill: (payload.fill as string | undefined) ?? null, shape: payload.shape as string };
}

const swatch = (color: string, selected: boolean, t: Translate, fill?: string): PopoverListItem => ({
  id: `color:${color}`,
  title: t(COLOR_NAMES[color] ?? "ink.colorCustom"),
  fill: (fill ?? resolveTextColor(color, false)).slice(0, 7),
  label: "#ffffff",
  selected,
});

/**
 * The popover's rows for a kind, as the browser's toolbar offers them (style.ts): a text's four sizes and six colours,
 * a note's four sizes and six colours, a shape's six colours, four thicknesses and (closed shapes) six fills; then the
 * arrangement, Duplicate and Delete for a selected item.
 */
/** How much of the window's bottom the Pencil palette covers, in points (about 120 tall, standing clear of the edge). */
export const PALETTE_BAND = 160;

export function textPopover(kind: ObjectKind, current: StyleState, selected: boolean, scheme: Scheme, t: Translate): PopoverConfiguration {
  const sections: { title: string; items: PopoverListItem[] }[] = [];
  if (kind === "text" || kind === "sticky") {
    const sizes = kind === "text" ? TEXT_SIZES : STICKY_SIZES;
    sections.push({ title: t("whiteboard.textSize"), items: sizes.map((size) => ({ id: `size:${size}`, title: t("whiteboard.size", { n: size }), selected: current.size === size })) });
    sections.push({
      title: t("ink.color"),
      items: kind === "text" ? TEXT_COLORS.map((color) => swatch(color, current.color === color, t)) : STICKY_COLORS.map((color) => swatch(color, current.color === color, t, noteFill(color, false))),
    });
  } else {
    sections.push({ title: t("ink.color"), items: SHAPE_COLORS.map((color) => swatch(color, current.color === color, t)) });
    sections.push({ title: t("ink.thickness"), items: SHAPE_WIDTHS.map((width) => ({ id: `width:${width}`, title: t("ink.width", { n: width }), selected: current.width === width })) });
    if (current.shape === "rect" || current.shape === "ellipse")
      sections.push({
        title: t("whiteboard.fill"),
        items: FILL_COLORS.map((fill) =>
          fill
            ? { ...swatch(fill, current.fill === fill, t, noteFill(fill, false)), id: `fill:${fill}` }
            : { id: "fill:", title: t("whiteboard.noFill"), symbol: "circle.slash", selected: (current.fill ?? null) === null },
        ),
      });
  }
  if (selected)
    sections.push({
      title: t("whiteboard.arrange"),
      items: [
        { id: "front", title: t("whiteboard.bringToFront"), symbol: "square.3.layers.3d.top.filled", selected: false },
        { id: "back", title: t("whiteboard.sendToBack"), symbol: "square.3.layers.3d.bottom.filled", selected: false },
        { id: "duplicate", title: t("whiteboard.duplicate"), symbol: "plus.square.on.square", selected: false },
        { id: "delete", title: t("whiteboard.delete"), symbol: "trash", selected: false },
      ],
    });
  const next: MessageKey = kind === "text" ? "ink.textStyleNext" : kind === "sticky" ? "ink.noteStyleNext" : "ink.shapeStyleNext";
  return {
    scheme,
    title: t(kind === "text" ? "whiteboard.text" : kind === "sticky" ? "whiteboard.sticky" : "whiteboard.shape"),
    done: t("common.close"),
    // The Pencil palette floats over the bottom of the board: a popover at a low selection opens above it.
    avoidBottom: PALETTE_BAND,
    kind: "list",
    list: { multiple: false, searchable: false, searchPrompt: "", filtersLocally: true, sections, ...(selected ? {} : { footer: t(next) }) },
  };
}

/** Text mode's controls over the canvas: the tools, undo, redo, the style popover and Delete for the selection. */
export function TextToolbar({ tool, scheme, t }: { tool: ReturnType<typeof useTextTool>; scheme: Scheme; t: Translate }) {
  const { selection } = tool;
  const configuration = useMemo(
    () =>
      tool.popover ? JSON.stringify(textPopover(tool.styleKind, currentStyle(tool.styleKind, selection?.payload, tool.styles, tool.tool), !!selection, scheme, t)) : undefined,
    [tool.popover, tool.styleKind, selection, tool.styles, tool.tool, scheme, t],
  );
  const anchor = selection?.rect;
  return (
    <>
      <View style={styles.bars} pointerEvents="box-none">
      <View style={[styles.bar, { backgroundColor: colors.background[scheme] }]} accessibilityRole="toolbar" accessibilityLabel={t("whiteboard.tools")}>
        {OBJECT_TOOLS.map(({ tool: each, symbol, label }) => (
          <PageAction key={each} scheme={scheme} symbol={symbol} label={t(label)} selected={tool.tool === each} onPress={() => tool.setTool(each)} />
        ))}
      </View>
      <View style={[styles.bar, { backgroundColor: colors.background[scheme] }]}>
        <PageAction scheme={scheme} symbol="arrow.uturn.backward" label={t("ink.objectUndo")} disabled={!tool.canUndo} onPress={tool.undo} />
        <PageAction scheme={scheme} symbol="arrow.uturn.forward" label={t("ink.objectRedo")} disabled={!tool.canRedo} onPress={tool.redo} />
        <PageAction scheme={scheme} symbol="textformat.size" label={t("whiteboard.style")} selected={tool.popover} onPress={() => tool.setPopover(!tool.popover)} />
        {selection && <PageAction scheme={scheme} symbol="trash" label={t("whiteboard.delete")} onPress={tool.remove} />}
      </View>
      </View>
      {configuration && (
        <View
          pointerEvents="none"
          style={[
            styles.anchor,
            anchor ? { left: anchor.x, top: anchor.y, width: Math.max(anchor.width, 1), height: Math.max(anchor.height, 1) } : styles.corner,
          ]}
        >
          <MarkPopoverAnchor
            style={StyleSheet.absoluteFill}
            configuration={configuration}
            open
            onPopoverEvent={tool.onPopoverEvent}
            onDismiss={() => tool.setPopover(false)}
          />
        </View>
      )}
    </>
  );
}

const styles = StyleSheet.create({
  bars: { flexDirection: "row", gap: 8, alignSelf: "flex-end" },
  bar: { flexDirection: "row", borderRadius: 12, alignSelf: "flex-end" },
  anchor: { position: "absolute" },
  corner: { right: 24, top: 64, width: 1, height: 1 },
});
