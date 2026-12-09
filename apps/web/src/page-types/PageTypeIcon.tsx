import { FileQuestionMark, FileText, FileType, NotebookPen, Presentation } from "lucide-react";
import { t } from "@nibloft/shared";

export function PageTypeIcon({ type, className }: { type: string | null | undefined; className?: string }) {
  const Icon =
    type == null || type === "document"
      ? FileText
      : type === "file"
        ? FileType
        : type === "notebook"
          ? NotebookPen
          : type === "whiteboard"
            ? Presentation
            : FileQuestionMark;
  return <Icon className={className} aria-hidden />;
}

export function pageTypeLabel(type: string | null | undefined) {
  switch (type ?? "document") {
    case "document":
      return t("pageType.document");
    case "file":
      return t("pageType.file");
    case "notebook":
      return t("pageType.notebook");
    case "whiteboard":
      return t("pageType.whiteboard");
    default:
      return t("pageType.unknown");
  }
}
