import type { PopoverConfiguration, PopoverListItem } from "../../../modules/popover";
import { annotationColor, type Scheme } from "../../design/tokens";
import { ANNOTATION_COLORS, type AnnotationColor } from "../../reuse/content";
import type { MessageKey } from "../../reuse/i18n";
import type { Translate } from "../../sidebar/model";
import type { FileTextMark, TextKind } from "../sync/annotations";
import { shortQuote } from "./failures";

/** What the File page shows of its text marks: VoiceOver labels, the native view's specs, the popover's rows. */

export const kindLabel = (kind: TextKind, t: Translate) => t(`reader.kind.${kind}` as MessageKey);
export const colorLabel = (color: AnnotationColor, t: Translate) => t(`reader.color.${color}` as MessageKey);

/** What VoiceOver reads for a mark: its kind, colour and quoted text, and whether it is still to be sent. */
export function markLabel(mark: Pick<FileTextMark, "kind" | "color" | "anchor" | "pending">, t: Translate) {
  const label = t("reader.markLabel", { kind: kindLabel(mark.kind, t), color: colorLabel(mark.color, t), quote: shortQuote(mark.anchor.text.quote) });
  return mark.pending ? `${label}, ${t("reader.markPending")}` : label;
}

/** The marks as the native view draws them (PDFReaderMarks.swift `PDFTextMarkSpec`). */
export function nativeMarks(marks: readonly FileTextMark[], t: Translate) {
  return JSON.stringify(
    marks.map((mark) => ({ id: mark.id, kind: mark.kind, color: annotationColor[mark.color], label: markLabel(mark, t), pages: mark.anchor.pages })),
  );
}

/** The popover's rows: the eight colours, then underline and strike for a selection, or delete for a mark. */
export function markPopover(open: { mark?: FileTextMark; quote: string }, color: AnnotationColor, scheme: Scheme, t: Translate): PopoverConfiguration {
  const { mark } = open;
  const colors: PopoverListItem[] = ANNOTATION_COLORS.map((id) => ({
    id: `color:${id}`,
    title: colorLabel(id, t),
    fill: annotationColor[id],
    label: "#171717",
    selected: mark?.color === id,
  }));
  const actions: PopoverListItem[] = mark
    ? [{ id: "delete", title: t("common.delete"), symbol: "trash", selected: false }]
    : [
        { id: "underline", title: t("reader.underline"), symbol: "underline", selected: false, hint: colorLabel(color, t) },
        { id: "strike", title: t("reader.strike"), symbol: "strikethrough", selected: false, hint: colorLabel(color, t) },
      ];
  const notes = [mark?.comment ? `${t("reader.comment")}: ${mark.comment}` : "", mark?.pending ? t("reader.markPending") : ""].filter(Boolean);
  return {
    scheme,
    title: mark ? kindLabel(mark.kind, t) : t("reader.kind.highlight"),
    done: t("common.close"),
    kind: "list",
    list: {
      multiple: false,
      searchable: false,
      searchPrompt: "",
      filtersLocally: true,
      sections: [
        { title: `“${shortQuote(open.quote)}”`, items: colors },
        { items: actions },
      ],
      ...(notes.length ? { footer: notes.join("\n") } : {}),
    },
  };
}
