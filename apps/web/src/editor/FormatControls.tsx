import { useEffect, useRef, useState, type ReactNode } from "react";
import { useEditorState, type Editor } from "@tiptap/react";
import { AlignCenter, AlignJustify, AlignLeft, AlignRight, Check, ChevronDown, Heading1, Heading2, Heading3, Text } from "lucide-react";
import { t } from "@nibloft/shared";
import { ALIGNMENTS, selectionAlignment, type Alignment } from "./textAlign";
import { TEXT_KINDS, selectionTextKind, setTextKind, type TextKind } from "./textKind";

/**
 * A menu of the selection toolbar, open or not. It closes on a click outside it, on Escape, and when the editor loses
 * the focus (the toolbar then hides).
 */
export function useToolbarPopup(editor: Editor) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent) => {
      if (!ref.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    const onBlur = () => setOpen(false);
    document.addEventListener("mousedown", close);
    document.addEventListener("keydown", onKey);
    editor.on("blur", onBlur);
    return () => {
      document.removeEventListener("mousedown", close);
      document.removeEventListener("keydown", onKey);
      editor.off("blur", onBlur);
    };
  }, [open, editor]);
  return { open, setOpen, ref };
}

const popupClass =
  "nt-pop absolute top-full left-0 z-50 mt-1.5 rounded-lg border border-neutral-200 bg-white shadow-lg dark:border-neutral-700 dark:bg-neutral-900";

const KINDS: Record<TextKind, { label: () => string; icon: ReactNode }> = {
  paragraph: { label: () => t("format.text"), icon: <Text size={15} /> },
  h1: { label: () => t("format.h1"), icon: <Heading1 size={15} /> },
  h2: { label: () => t("format.h2"), icon: <Heading2 size={15} /> },
  h3: { label: () => t("format.h3"), icon: <Heading3 size={15} /> },
};

/** The selection toolbar's menu that makes the selected lines plain text or a heading, naming what they are now. */
export function TextKindButton({ editor }: { editor: Editor }) {
  const { open, setOpen, ref } = useToolbarPopup(editor);
  const kind = useEditorState({ editor, selector: ({ editor: e }) => selectionTextKind(e.state) });
  if (kind === null) return null;
  return (
    <div ref={ref} className="relative">
      <button
        type="button"
        title={t("format.textKind")}
        aria-haspopup="menu"
        aria-expanded={open}
        data-testid="text-kind-button"
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => setOpen((o) => !o)}
        className={`flex items-center gap-1 rounded px-1.5 py-1 text-sm whitespace-nowrap ${open ? "bg-neutral-200 dark:bg-neutral-700" : "hover:bg-neutral-100 dark:hover:bg-neutral-800"}`}
      >
        {kind === "mixed" ? "—" : KINDS[kind].label()}
        <ChevronDown size={11} className="text-neutral-500" />
      </button>
      {open && (
        <div className={`${popupClass} w-max p-1`} role="menu" aria-label={t("format.textKind")}>
          {TEXT_KINDS.map((k) => (
            <button
              key={k}
              type="button"
              role="menuitemradio"
              aria-checked={kind === k}
              data-testid={`text-kind-${k}`}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => {
                setOpen(false);
                setTextKind(editor, k);
              }}
              className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-sm hover:bg-neutral-100 dark:hover:bg-neutral-800"
            >
              <span className="text-neutral-500">{KINDS[k].icon}</span>
              <span className="flex-1">{KINDS[k].label()}</span>
              <Check size={14} className={kind === k ? "text-blue-600" : "invisible"} />
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

const ALIGN: Record<Alignment, { label: () => string; icon: (size: number) => ReactNode }> = {
  left: { label: () => t("format.alignLeft"), icon: (s) => <AlignLeft size={s} /> },
  center: { label: () => t("format.alignCenter"), icon: (s) => <AlignCenter size={s} /> },
  right: { label: () => t("format.alignRight"), icon: (s) => <AlignRight size={s} /> },
  justify: { label: () => t("format.alignJustify"), icon: (s) => <AlignJustify size={s} /> },
};

/** The four alignments side by side, the selection's own marked. */
export function AlignPanel({ editor, size = 15, onPicked }: { editor: Editor; size?: number; onPicked?: () => void }) {
  const current = useEditorState({ editor, selector: ({ editor: e }) => selectionAlignment(e.state) });
  return (
    <div className="flex gap-0.5 p-1" role="menu" aria-label={t("format.align")}>
      {ALIGNMENTS.map((a) => (
        <button
          key={a}
          type="button"
          role="menuitemradio"
          aria-checked={current === a}
          aria-label={ALIGN[a].label()}
          title={ALIGN[a].label()}
          data-testid={`align-${a}`}
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => {
            editor.chain().focus().setTextAlign(a).run();
            onPicked?.();
          }}
          className={`flex items-center justify-center rounded ${size > 15 ? "h-10 w-10" : "p-1.5"} ${current === a ? "bg-neutral-200 dark:bg-neutral-700" : "hover:bg-neutral-100 dark:hover:bg-neutral-800"}`}
        >
          {ALIGN[a].icon(size)}
        </button>
      ))}
    </div>
  );
}

/** The icon of the selection's alignment (left when its lines differ). */
export function AlignIcon({ editor, size }: { editor: Editor; size: number }) {
  const current = useEditorState({ editor, selector: ({ editor: e }) => selectionAlignment(e.state) });
  return <>{ALIGN[current ?? "left"].icon(size)}</>;
}

/** The selection toolbar's button that opens the alignments, showing the selection's own. */
export function AlignButton({ editor }: { editor: Editor }) {
  const { open, setOpen, ref } = useToolbarPopup(editor);
  const state = useEditorState({
    editor,
    selector: ({ editor: e }) => ({ can: e.can().setTextAlign("left"), current: selectionAlignment(e.state) }),
  });
  if (!state.can) return null;
  const aligned = state.current !== null && state.current !== "left";
  return (
    <div ref={ref} className="relative">
      <button
        type="button"
        title={t("format.align")}
        aria-haspopup="menu"
        aria-expanded={open}
        data-testid="align-button"
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => setOpen((o) => !o)}
        className={`flex items-center gap-0.5 rounded p-1.5 ${open || aligned ? "bg-neutral-200 dark:bg-neutral-700" : "hover:bg-neutral-100 dark:hover:bg-neutral-800"}`}
      >
        <AlignIcon editor={editor} size={15} />
        <ChevronDown size={11} className="text-neutral-500" />
      </button>
      {open && (
        <div className={popupClass}>
          <AlignPanel editor={editor} onPicked={() => setOpen(false)} />
        </div>
      )}
    </div>
  );
}
