import { Copy, MessageSquarePlus, Quote, Strikethrough, Underline } from "lucide-react";
import { t, type AnnotationColor, type ReaderSettings } from "@nibloft/shared";
import { ColorDots } from "../components/AnnotationColors";

const btn =
  "rounded p-1.5 text-neutral-700 outline-none hover:bg-neutral-100 focus-visible:ring-2 focus-visible:ring-neutral-400/60 dark:text-neutral-300 dark:hover:bg-neutral-800";

/**
 * Over selected text, like the editor's own bubble menu: the palette (one click highlights), underline, strike,
 * comment, copy, quote to a page. People who may only read get copy and quote.
 */
export function SelectionToolbar({
  settings,
  canAnnotate,
  onHighlight,
  onMark,
  onComment,
  onCopy,
  onQuote,
}: {
  settings: ReaderSettings;
  canAnnotate: boolean;
  onHighlight: (c: AnnotationColor) => void;
  onMark: (kind: "underline" | "strike") => void;
  onComment: () => void;
  onCopy: () => void;
  onQuote: () => void;
}) {
  return (
    // Clicks here keep the selection.
    <div className="flex items-center gap-0.5 p-1" onPointerDown={(e) => e.preventDefault()} onMouseDown={(e) => e.preventDefault()} data-selection-toolbar>
      {canAnnotate && (
        <>
          <ColorDots onPick={onHighlight} settings={settings} size={14} value={null} />
          <span className="mx-0.5 h-5 w-px bg-neutral-200 dark:bg-neutral-700" />
          <button type="button" className={btn} onClick={() => onMark("underline")} title={t("reader.underline")} aria-label={t("reader.underline")}>
            <Underline size={15} />
          </button>
          <button type="button" className={btn} onClick={() => onMark("strike")} title={t("reader.strike")} aria-label={t("reader.strike")}>
            <Strikethrough size={15} />
          </button>
          <button type="button" className={btn} onClick={onComment} title={t("comments.comment")} aria-label={t("comments.comment")} data-reader-comment>
            <MessageSquarePlus size={15} />
          </button>
          <span className="mx-0.5 h-5 w-px bg-neutral-200 dark:bg-neutral-700" />
        </>
      )}
      <button type="button" className={btn} onClick={onCopy} title={t("common.copy")} aria-label={t("common.copy")}>
        <Copy size={15} />
      </button>
      <button type="button" className={`${btn} flex items-center gap-1 px-2 text-sm`} onClick={onQuote} title={t("reader.quoteHint")} data-reader-quote>
        <Quote size={14} /> {t("reader.quote")}
      </button>
    </div>
  );
}
