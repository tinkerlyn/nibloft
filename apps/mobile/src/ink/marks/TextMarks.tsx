import { useCallback, useMemo, useState } from "react";
import { AccessibilityInfo, StyleSheet, View } from "react-native";
import type { NativeSyntheticEvent } from "react-native";
import type { PopoverEvent } from "../../../modules/popover";
import type { Scheme } from "../../design/tokens";
import type { AnnotationColor } from "../../reuse/content";
import type { Translate } from "../../sidebar/model";
import type { FileInkSync, FileTextMark, TextKind } from "../sync/annotations";
import { newUuid } from "../sync/uuid";
import { MarkPopoverAnchor } from "../views";
import { anchorFromSelection, parseNativeSelection } from "./anchor";
import { markPopover, nativeMarks } from "./model";

/**
 * Highlights, underlines and strike-throughs on a File page's PDF: drawn by the native view (PDFReaderMarks.swift),
 * made from text selected in Select text mode, recoloured and deleted from the app's list popover, and journalled by
 * the File ink engine (../sync/annotations.ts `commitText`) like ink. Find's marks are the native view's own and are
 * never stored; nothing here touches them.
 */

type Frame = { x: number; y: number; width: number; height: number };
export type SelectionEvent = NativeSyntheticEvent<{ selection?: string; rect?: Frame; cleared?: boolean }>;
export type MarkTapEvent = NativeSyntheticEvent<{ id: string; rect: Frame }>;

type Open = { type: "selection"; json: string; rect: Frame } | { type: "mark"; id: string; rect: Frame };

/** Select text mode, the selection, and the popover over it or over a tapped mark. */
export function useTextMarks(engine: FileInkSync, marks: readonly FileTextMark[], t: Translate, onError: (message: string) => void) {
  const [selecting, setSelecting] = useState(false);
  const [open, setOpen] = useState<Open | null>(null);
  const [color, setColor] = useState<AnnotationColor>("yellow");
  // A new token clears the native selection, once.
  const [selectionReset, setSelectionReset] = useState(0);
  const native = useMemo(() => nativeMarks(marks, t), [marks, t]);

  const close = useCallback(() => {
    setOpen((current) => {
      if (current?.type === "selection") setSelectionReset((n) => n + 1);
      return null;
    });
  }, []);
  const toggle = useCallback(() => {
    setSelecting((on) => !on);
    setOpen(null);
    setSelectionReset((n) => n + 1);
  }, []);
  const onSelection = useCallback((event: SelectionEvent) => {
    const { selection, rect } = event.nativeEvent;
    setOpen(selection && rect ? { type: "selection", json: selection, rect } : null);
  }, []);
  const onMarkTap = useCallback((event: MarkTapEvent) => {
    const { id, rect } = event.nativeEvent;
    setOpen({ type: "mark", id, rect });
  }, []);

  const mark = open?.type === "mark" ? marks.find((m) => m.id === open.id) : undefined;
  const selection = useMemo(() => (open?.type === "selection" ? parseNativeSelection(open.json) : null), [open]);
  const anchor = useMemo(() => (selection ? anchorFromSelection(selection) : null), [selection]);

  const commit = useCallback(
    (edit: Parameters<FileInkSync["commitText"]>[0], done: string) => {
      engine.commitText(edit).then(
        () => AccessibilityInfo.announceForAccessibility(done),
        (error: unknown) => onError(error instanceof Error ? error.message : String(error)),
      );
    },
    [engine, onError],
  );

  const onPopoverEvent = useCallback(
    ({ nativeEvent }: { nativeEvent: PopoverEvent }) => {
      if (nativeEvent.type !== "select") return;
      const picked = nativeEvent.id.startsWith("color:") ? (nativeEvent.id.slice(6) as AnnotationColor) : null;
      if (mark) {
        if (picked) commit({ type: "recolor", id: mark.id, color: picked }, t("reader.markRecolored"));
        else if (nativeEvent.id === "delete") commit({ type: "delete", id: mark.id }, t("reader.markDeleted"));
      } else if (anchor) {
        const kind: TextKind | null = picked ? "highlight" : nativeEvent.id === "underline" ? "underline" : nativeEvent.id === "strike" ? "strike" : null;
        if (!kind) return;
        const used = picked ?? color;
        if (picked) setColor(picked);
        commit({ type: "create", id: newUuid(), kind, color: used, anchor }, t("reader.markMade"));
        setSelectionReset((n) => n + 1);
      }
      setOpen(null);
    },
    [mark, anchor, color, commit, t],
  );

  // A mark deleted meanwhile (here or in the browser), or a selection with no text left: nothing to show.
  const shown = open && (open.type === "mark" ? mark : anchor) ? open : null;
  const popover = shown ? { rect: shown.rect, quote: mark ? mark.anchor.text.quote : (anchor?.text.quote ?? ""), mark } : null;
  return {
    selecting,
    toggle,
    viewProps: { marks: native, selecting, selectionReset, onSelection, onMarkTap },
    popover,
    color,
    onPopoverEvent,
    close,
  };
}

/** The list popover, pointing at the selection or the mark. */
export function TextMarkPopover({
  state,
  scheme,
  t,
}: {
  state: Pick<ReturnType<typeof useTextMarks>, "popover" | "color" | "onPopoverEvent" | "close">;
  scheme: Scheme;
  t: Translate;
}) {
  const { popover, color, onPopoverEvent, close } = state;
  const configuration = useMemo(() => (popover ? JSON.stringify(markPopover(popover, color, scheme, t)) : undefined), [popover, color, scheme, t]);
  if (!popover) return null;
  const { x, y, width, height } = popover.rect;
  return (
    <View pointerEvents="none" style={[styles.anchor, { left: x, top: y, width: Math.max(width, 1), height: Math.max(height, 1) }]}>
      <MarkPopoverAnchor style={StyleSheet.absoluteFill} configuration={configuration} open onPopoverEvent={onPopoverEvent} onDismiss={close} />
    </View>
  );
}

const styles = StyleSheet.create({ anchor: { position: "absolute" } });
