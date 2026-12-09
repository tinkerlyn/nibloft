import { useLayoutEffect, useRef, useState, useSyncExternalStore, type CSSProperties } from "react";
import { t } from "@nibloft/shared";
import type { StickyPayload, TextPayload } from "../types";
import type { CameraStore } from "./camera";
import { rectBounds } from "./geometry";
import { cssColor, noteFill } from "./style";
import { canvasMeasure, cleanText, FONT_FAMILY, layoutText, LINE_HEIGHT, stickyFitHeight, stickyPadding, stickySize } from "./text";

/** A text box or note being written in: what it is, and what it was when the editing began. */
export interface Editing {
  kind: "text" | "sticky";
  /** Null: a new text box, made when the editing ends with some text. */
  id: string | null;
  /** The revision the editing started from (a change by someone else meanwhile is kept apart, not overwritten). */
  rev: number;
  payload: TextPayload | StickyPayload;
  initial: string;
}

/**
 * A real text field over the board while a text box or note is written in, so that input methods, selection, spell
 * checking and the clipboard work as everywhere. It follows the camera, and is set with the same font, size, line
 * height, insets and wrapping as the canvas draws the text with (text.ts); the item itself is hidden meanwhile.
 * Escape, ⌘/Ctrl+Enter and leaving the field end the editing and keep the text.
 */
export function TextEditor({
  editing,
  camera,
  dark,
  onDone,
}: {
  editing: Editing;
  camera: CameraStore;
  dark: boolean;
  onDone: (text: string, focusBoard: boolean) => void;
}) {
  const cam = useSyncExternalStore(camera.subscribe, camera.get);
  const [value, setValue] = useState(editing.initial);
  const ref = useRef<HTMLTextAreaElement>(null);
  const done = useRef(false);
  const composing = useRef(false);
  const pendingFinish = useRef(0);
  const finish = (focusBoard = false) => {
    if (done.current) return;
    done.current = true;
    onDone(cleanText(ref.current?.value ?? value), focusBoard);
  };

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.focus({ preventScroll: true });
    const end = el.value.length;
    el.setSelectionRange(end, end);
    return () => cancelAnimationFrame(pendingFinish.current);
  }, []);

  const { z } = cam;
  // Set at the item's own size and scaled as a whole, so the glyphs are those the canvas draws at every zoom.
  const ring = `0 0 0 ${2 / z}px rgba(59, 130, 246, 0.6)`;
  let style: CSSProperties;
  if (editing.kind === "sticky") {
    const p = editing.payload as StickyPayload;
    const size = stickySize(p);
    const [x0, y0, x1] = rectBounds(p.rect);
    const height = stickyFitHeight({ ...p, text: cleanText(value) }, canvasMeasure);
    style = {
      left: (x0 - cam.x) * z,
      top: (y0 - cam.y) * z,
      width: x1 - x0,
      height,
      padding: stickyPadding(size),
      fontSize: size,
      background: noteFill(p.color, dark),
      color: cssColor("default", dark),
      whiteSpace: "pre-wrap",
      overflowWrap: "anywhere",
      boxShadow: `${dark ? "0 3px 0 rgba(0,0,0,0.45)" : "0 3px 0 rgba(15,23,42,0.10)"}, ${ring}`,
    };
  } else {
    const p = editing.payload as TextPayload;
    const width = typeof p.width === "number" ? p.width : undefined;
    const layout = layoutText(cleanText(value), p.size, width, canvasMeasure);
    style = {
      left: (p.x - cam.x) * z,
      top: (p.y - cam.y) * z,
      // Without a width the box grows with its longest line (and a little room for the caret).
      width: width ?? layout.width + p.size * 0.6,
      height: Math.max(layout.height, p.size * LINE_HEIGHT),
      fontSize: p.size,
      color: cssColor(p.color, dark),
      textAlign: p.align ?? "left",
      whiteSpace: width === undefined ? "pre" : "pre-wrap",
      overflowWrap: width === undefined ? "normal" : "anywhere",
      background: "transparent",
      boxShadow: ring,
    };
  }

  return (
    <textarea
      ref={ref}
      value={value}
      aria-label={t(editing.kind === "sticky" ? "whiteboard.stickyText" : "whiteboard.editText")}
      spellCheck
      onChange={(e) => setValue(e.target.value)}
      onCompositionStart={() => (composing.current = true)}
      onCompositionEnd={() => (composing.current = false)}
      onBlur={() => {
        // A blur may finish the IME session before its final input event.
        if (composing.current) pendingFinish.current = requestAnimationFrame(() => finish());
        else finish();
      }}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229 || composing.current) return;
        if (e.key === "Escape" || (e.key === "Enter" && (e.metaKey || e.ctrlKey))) {
          e.preventDefault();
          finish(true);
        }
      }}
      className="absolute z-20 m-0 resize-none overflow-hidden border-0 outline-none print:hidden"
      style={{
        ...style,
        fontFamily: FONT_FAMILY,
        lineHeight: LINE_HEIGHT,
        tabSize: 4,
        boxSizing: "border-box",
        padding: style.padding ?? 0,
        caretColor: style.color,
        transform: `scale(${z})`,
        transformOrigin: "0 0",
      }}
      data-whiteboard-editor
    />
  );
}
