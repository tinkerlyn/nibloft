import { useEditorState, type Editor } from "@tiptap/react";
import { isInTable } from "@tiptap/pm/tables";
import {
  ArrowDownToLine,
  ArrowLeftToLine,
  ArrowRightToLine,
  ArrowUpToLine,
  PanelLeft,
  PanelLeftDashed,
  PanelTop,
  PanelTopDashed,
  TableCellsMerge,
  TableCellsSplit,
  Trash2,
} from "lucide-react";
import { t } from "@nibloft/shared";

const tools = [
  { command: "addRowBefore", label: "editor.insertRowAbove", Icon: ArrowUpToLine },
  { command: "addRowAfter", label: "editor.insertRowBelow", Icon: ArrowDownToLine },
  { command: "deleteRow", label: "editor.deleteRow", Icon: PanelTopDashed },
  { command: "addColumnBefore", label: "editor.insertColumnLeft", Icon: ArrowLeftToLine },
  { command: "addColumnAfter", label: "editor.insertColumnRight", Icon: ArrowRightToLine },
  { command: "deleteColumn", label: "editor.deleteColumn", Icon: PanelLeftDashed },
  { command: "mergeCells", label: "editor.mergeCells", Icon: TableCellsMerge },
  { command: "splitCell", label: "editor.splitCell", Icon: TableCellsSplit },
  { command: "toggleHeaderRow", label: "editor.headerRow", Icon: PanelTop },
  { command: "toggleHeaderColumn", label: "editor.headerColumn", Icon: PanelLeft },
  { command: "deleteTable", label: "editor.deleteTable", Icon: Trash2 },
] as const;

export function TableMenu({ editor }: { editor: Editor }) {
  const enabled = useEditorState({
    editor,
    selector: ({ editor: e }) => {
      if (!e.isEditable || !isInTable(e.state)) return null;
      const can = e.can();
      return tools.map(({ command }) => can[command]());
    },
  });
  if (!enabled) return null;

  const button = "flex h-7 w-7 items-center justify-center rounded enabled:hover:bg-neutral-100 enabled:dark:hover:bg-neutral-800 disabled:opacity-40";
  return (
    <div
      role="group"
      aria-label={t("editor.tableTools")}
      className="sticky top-0 z-10 mb-2 flex flex-wrap gap-0.5 rounded-lg border border-neutral-200 bg-white p-1 shadow-sm max-md:top-[52px] dark:border-neutral-700 dark:bg-neutral-900"
    >
      {tools.map(({ command, label, Icon }, i) => (
        <button
          key={command}
          type="button"
          className={command === "deleteTable" ? `${button} text-red-600 dark:text-red-400` : button}
          title={t(label)}
          aria-label={t(label)}
          disabled={!enabled[i]}
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => editor.chain().focus()[command]().run()}
        >
          <Icon size={16} aria-hidden="true" />
        </button>
      ))}
    </div>
  );
}
