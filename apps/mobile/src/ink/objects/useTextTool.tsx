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
import { TextHistory } from "./history";
import {
  DEFAULT_TEXT_STYLE,
  isEditableText,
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
 * Text mode of a Notebook sheet or a Whiteboard: the native text layer (InkTextLayer.swift) places, selects, moves,
 * resizes and edits texts with a finger while the Pencil keeps drawing; this hook journals each gesture through the
 * page's ink engine (text.ts `textMutations`), answers the native view (`textReply`), keeps the undo history, and
 * offers the browser's style choices (size, colour), arrangement, Duplicate and Delete for the selected text.
 */

type Frame = { x: number; y: number; width: number; height: number };
export type TextSelectionEvent = NativeSyntheticEvent<{ id?: string; rect?: Frame }>;
export type TextEditEvent = NativeSyntheticEvent<{ json: string }>;

/** The style of a new text, remembered while the app runs, as the browser remembers its text tool's. */
let lastStyle: { size: number; color: string } = { ...DEFAULT_TEXT_STYLE };
const histories = new Map<string, TextHistory>();

const COLOR_NAMES: Record<string, MessageKey> = {
  default: "ink.colorBlack",
  blue: "ink.colorBlue",
  red: "ink.colorRed",
  green: "ink.colorGreen",
  "#7c3aedff": "ink.colorPurple",
  "#c2410cff": "ink.colorOrange",
};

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
  const [style, setStyleState] = useState(lastStyle);
  const [selection, setSelection] = useState<{ id: string; rect: Frame } | null>(null);
  const [popover, setPopover] = useState(false);
  const [reply, setReply] = useState<string>();
  const [bump, setBump] = useState(0);
  const key = `${engine.pageId}\n${scopeId}`;
  const history = useMemo(() => {
    let found = histories.get(key);
    if (!found) histories.set(key, (found = new TextHistory()));
    return found;
  }, [key]);
  const historyVersion = useSyncExternalStore(history.subscribe, () => `${history.canUndo}:${history.canRedo}`);
  const version = useRef(0);
  /** The last payload shown of each text, where a copy goes if the text is deleted while it is edited. */
  const seen = useRef(new Map<string, Record<string, unknown>>());
  for (const item of snapshot.items) if (item.scopeId === scopeId && isEditableText(item)) seen.current.set(item.id, item.payload);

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
      style: { size: style.size, color: style.color, display: resolveTextColor(style.color, dark) },
      labels: {
        text: t("whiteboard.text"),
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
  }, [signature, scopeId, dark, style, t, bump]);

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
        if (token) setReply(JSON.stringify({ token, ...(selected ? { id: selected, select: selected } : {}), ...(rev !== undefined ? { rev } : {}) }));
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
      const intent: TextIntent = rest.type === "text" ? { ...rest, base: seen.current.get(rest.id) } : (rest as TextIntent);
      if (intent.type === "create") lastStyle = { size: intent.payload.size, color: intent.payload.color };
      void run(intent, token);
    },
    [channel, run, engine],
  );

  const onTextEdit = useCallback((event: TextEditEvent) => fromNative(event.nativeEvent.json), [fromNative]);
  const fromChannel = useCallback((json: string) => fromNative(json, true), [fromNative]);
  const onTextSelection = useCallback((event: TextSelectionEvent) => {
    const { id, rect } = event.nativeEvent;
    setSelection(id && rect ? { id, rect } : null);
    if (!id) setPopover(false);
  }, []);
  useEffect(() => {
    if (!mode) {
      setSelection(null);
      setPopover(false);
    }
  }, [mode]);

  const selected = selection ? snapshot.items.find((item) => item.id === selection.id && item.scopeId === scopeId) : undefined;
  const selectedText = isEditableText(selected) ? selected : undefined;

  const setStyle = useCallback((next: { size: number; color: string }) => {
    lastStyle = next;
    setStyleState(next);
  }, []);

  const onPopoverEvent = useCallback(
    ({ nativeEvent }: { nativeEvent: PopoverEvent }) => {
      if (nativeEvent.type !== "select") return;
      const pick = nativeEvent.id;
      const target = selectedText;
      if (pick.startsWith("size:")) {
        const size = Number(pick.slice(5));
        setStyle({ ...lastStyle, size });
        if (target) void run({ type: "style", id: target.id, size });
      } else if (pick.startsWith("color:")) {
        const color = pick.slice(6);
        setStyle({ ...lastStyle, color });
        if (target) void run({ type: "style", id: target.id, color });
      } else if (target && (pick === "front" || pick === "back")) void run({ type: "order", id: target.id, where: pick });
      // As in the browser, the copy is selected: the reply under a fresh token tells the view to select it.
      else if (target && pick === "duplicate") void run({ type: "duplicate", id: target.id, newId: newUuid() }, newUuid());
      else if (target && pick === "delete") void run({ type: "delete", id: target.id });
      setPopover(false);
    },
    [selectedText, run, setStyle],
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
    viewProps: { texts, textMode: mode && editable, textsEditable: editable, textReply: reply, onTextEdit, onTextSelection },
    /** A text journalled through the channel (src/ink/channel.ts) while its view left the screen. */
    fromChannel,
    selection: selectedText && selection ? { id: selectedText.id, rect: selection.rect, size: selectedText.payload.size, color: selectedText.payload.color } : null,
    style,
    popover,
    setPopover,
    onPopoverEvent,
    canUndo: historyVersion.startsWith("true"),
    canRedo: historyVersion.endsWith("true"),
    undo,
    redo,
    remove: () => selectedText && void run({ type: "delete", id: selectedText.id }),
  };
}

/** The popover's rows: the browser's four sizes and six colours, then the arrangement, Duplicate and Delete. */
export function textPopover(
  current: { size: number; color: string },
  selected: boolean,
  scheme: Scheme,
  t: Translate,
): PopoverConfiguration {
  const sizes: PopoverListItem[] = TEXT_SIZES.map((size) => ({ id: `size:${size}`, title: t("whiteboard.size", { n: size }), selected: current.size === size }));
  const swatches: PopoverListItem[] = TEXT_COLORS.map((color) => ({
    id: `color:${color}`,
    title: t(COLOR_NAMES[color] ?? "ink.colorCustom"),
    fill: resolveTextColor(color, false).slice(0, 7),
    label: "#ffffff",
    selected: current.color === color,
  }));
  const actions: PopoverListItem[] = selected
    ? [
        { id: "front", title: t("whiteboard.bringToFront"), symbol: "square.3.layers.3d.top.filled", selected: false },
        { id: "back", title: t("whiteboard.sendToBack"), symbol: "square.3.layers.3d.bottom.filled", selected: false },
        { id: "duplicate", title: t("whiteboard.duplicate"), symbol: "plus.square.on.square", selected: false },
        { id: "delete", title: t("whiteboard.delete"), symbol: "trash", selected: false },
      ]
    : [];
  return {
    scheme,
    title: t("whiteboard.text"),
    done: t("common.close"),
    kind: "list",
    list: {
      multiple: false,
      searchable: false,
      searchPrompt: "",
      filtersLocally: true,
      sections: [
        { title: t("whiteboard.textSize"), items: sizes },
        { title: t("ink.color"), items: swatches },
        ...(actions.length ? [{ title: t("whiteboard.arrange"), items: actions }] : []),
      ],
      ...(selected ? {} : { footer: t("ink.textStyleNext") }),
    },
  };
}

/** Text mode's controls over the canvas: undo, redo, the style popover and Delete for the selection. */
export function TextToolbar({ tool, scheme, t }: { tool: ReturnType<typeof useTextTool>; scheme: Scheme; t: Translate }) {
  const { selection } = tool;
  const configuration = useMemo(
    () => (tool.popover ? JSON.stringify(textPopover(selection ?? tool.style, !!selection, scheme, t)) : undefined),
    [tool.popover, selection, tool.style, scheme, t],
  );
  const anchor = selection?.rect;
  return (
    <>
      <View style={[styles.bar, { backgroundColor: colors.background[scheme] }]}>
        <PageAction scheme={scheme} symbol="arrow.uturn.backward" label={t("ink.textUndo")} disabled={!tool.canUndo} onPress={tool.undo} />
        <PageAction scheme={scheme} symbol="arrow.uturn.forward" label={t("ink.textRedo")} disabled={!tool.canRedo} onPress={tool.redo} />
        <PageAction scheme={scheme} symbol="textformat.size" label={t("whiteboard.style")} selected={tool.popover} onPress={() => tool.setPopover(!tool.popover)} />
        {selection && <PageAction scheme={scheme} symbol="trash" label={t("whiteboard.delete")} onPress={tool.remove} />}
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
  bar: { flexDirection: "row", borderRadius: 12, alignSelf: "flex-end" },
  anchor: { position: "absolute" },
  corner: { right: 24, top: 64, width: 1, height: 1 },
});
