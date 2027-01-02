import { useContext, useImperativeHandle, useState, type ComponentProps, type ReactNode, type Ref } from "react";
import { useAccountPresentation } from "../../account/preferences/AccountProvider";
import { PluginCell } from "../../plugins/fallback/PluginCell";
import { RatingCell } from "../../plugins/rating/RatingCell";
import type { RatingCommit } from "../../plugins/rating/save";
import { propertyPlugin } from "../../plugins/registry";
import { usePluginCatalog } from "../../plugins/usePluginCatalog";
import type { CellValue, DatabaseProperty, LinkChange, MessageKey } from "../../reuse/database";
import { AdvancedCellEditor } from "./advanced/AdvancedCellEditor";
import { AdvancedCellContext } from "./advanced/context";
import { encodeAdvancedDraft, mergeFileDraft, parseAdvancedDraft, readDateDraft, readRelationDraft } from "./advanced/draft";
import { advancedCells, linkChange } from "./advanced/registry";
import { popoverCells } from "./popover/content";
import { PopoverCellEditor, type CreateOption } from "./popover/PopoverCellEditor";
import { Cell as CoreCell, CoreCellEditor } from "./core/Cell";
import type { CellDraftSlot } from "./core/drafts";
import { DraftCellChanged, DraftRefusal, useCellDraftEditor } from "./core/useCellDraftEditor";
import { editKind, editText, markLabel, parseCellText, type CellFormat } from "./core/value";
import { offersIn } from "../offers";
import { CellChanged, type RelatedRowDraft } from "../model";

type CellProps = ComponentProps<typeof CoreCell> & {
  rowId: string;
  writeReason?: MessageKey;
  commit?: RatingCommit;
};

export function Cell({ rowId, writeReason, commit, ...props }: CellProps) {
  if (props.prop.type !== "plugin") return <CoreCell {...props} />;
  return <PluginProperty {...props} rowId={rowId} writeReason={writeReason} commit={commit} />;
}

function PluginProperty({ rowId, writeReason, commit, ...props }: CellProps) {
  const { t } = useAccountPresentation();
  const plugins = usePluginCatalog();
  const plugin = propertyPlugin(props.prop, plugins);
  const row = props.rowTitle || t("common.untitled");
  if (plugin?.cell?.kind === "rating" && plugin.enabled === true && !props.mark) {
    return (
      <RatingCell
        key={rowId + ":" + props.prop.id}
        label={[props.prop.name, row].join(", ")}
        hint={t(writeReason ?? "mobilePlugins.propertyReadOnly")}
        value={props.value}
        selected={props.selected}
        onFocus={props.onFocus}
        commit={writeReason ? undefined : commit}
      />
    );
  }
  return (
    <PluginCell
      plugin={plugin?.name}
      property={props.prop.name}
      pageId={rowId}
      row={[row, props.mark && t(markLabel(props.mark))].filter(Boolean).join(", ")}
      value={props.value}
      selected={props.selected}
      onFocus={props.onFocus}
      onMenu={props.onMenu}
    />
  );
}

export type CellEditorHandle = { submit: () => Promise<boolean>; cancel: () => void };

type EditorProps = {
  prop: DatabaseProperty;
  value: CellValue;
  format: CellFormat;
  editorRef?: Ref<CellEditorHandle>;
  rowId?: string;
  tabKey?: (key: "tab" | "backtab") => void;
  rowTitle?: string;
  /** `live`: for a file cell, the value the cell must still hold when `value` is written (see `commitDatabaseCell`). */
  commit: (value: CellValue, relatedRows?: readonly RelatedRowDraft[], live?: CellValue, links?: LinkChange) => Promise<void>;
  cancel: () => void;
  returnKey: () => void;
  retainDraft?: () => () => void;
  draftSlot?: CellDraftSlot;
  /** Adds a select option and returns its id; absent where the schema can't change. */
  createOption?: CreateOption;
  /** The cells of the row and the columns, by which options are offered. */
  offers?: ComponentProps<typeof PopoverCellEditor>["offers"];
  /** The cell as displayed. A popover editor keeps it in place and anchors to it. */
  display?: ReactNode;
};

/**
 * Date, option, person and relation cells edit in an anchored native popover that writes every change.
 * Text cells edit inline, and files keep their sheet. A draft left by an earlier version of the sheet
 * editors reopens in that sheet, so it can still be saved or copied.
 */
export function CellEditor(props: EditorProps) {
  const [recovering] = useState(() => {
    if (!popoverCells.has(props.prop.type)) return false;
    try {
      return !!props.draftSlot?.read();
    } catch {
      return true;
    }
  });
  if (popoverCells.has(props.prop.type) && !recovering) {
    const { prop, value, format, rowId, rowTitle, editorRef, commit, cancel, retainDraft, createOption, offers, display } = props;
    return (
      <PopoverCellEditor {...{ prop, value, format, rowId, rowTitle, editorRef, commit, cancel, retainDraft, createOption, offers }}>{display}</PopoverCellEditor>
    );
  }
  return <DraftCellEditor {...props} />;
}

/** The sheet editor: text-like cells, files, settings, and a recovered draft of a popover cell. */
export function DraftCellEditor({
  prop,
  value,
  format,
  editorRef,
  rowId,
  rowTitle,
  commit,
  cancel,
  returnKey,
  tabKey,
  retainDraft,
  draftSlot,
  offers,
}: EditorProps) {
  const { t, dateOrder } = useAccountPresentation();
  const kind = editKind(prop, value);
  const advanced = advancedCells.has(prop.type);
  const context = useContext(AdvancedCellContext);
  const label = t("mobileDatabase.editing", { property: prop.name });
  const spokenLabel = rowTitle ? label + ", " + rowTitle : label;
  const {
    input,
    change,
    error,
    recovered,
    submit,
    cancel: cancelEdit,
    dismissEdit,
    blur,
    showError,
    unparsed,
    copyDraft,
    followsCell,
  } = useCellDraftEditor({
    value,
    spokenLabel,
    draftSlot,
    retainDraft,
    close: cancel,
    keepOpenOnBlur: advanced,
    protectRecoveredInput: prop.type === "date" ? (input) => !readDateDraft(input, prop, dateOrder) : undefined,
    requiresExplicitSave: prop.type === "relation" ? (input) => !!readRelationDraft(input)?.relatedRows.length : undefined,
    // Files added on this iPad reach the cell while its editor is open, and the browser can add files too.
    merge: prop.type === "file" ? mergeFileDraft : undefined,
    readCurrent:
      prop.type === "file" && context?.model && rowId
        ? async () => (await context.model!.readLiveRow(context.selection, rowId)).row?.values[prop.id] ?? null
        : undefined,
    invalid: ["number", "currency", "percent"].includes(prop.type) ? "cell.invalidNumber" : "mobileDatabase.invalidValue",
    initialInput(initial) {
      if (advanced) return encodeAdvancedDraft(prop, initial);
      if (kind !== "options") return editText(prop, initial, format);
      if (typeof initial === "string") return [initial];
      return Array.isArray(initial) ? initial.filter((id): id is string => typeof id === "string") : [];
    },
    parse(input) {
      if (advanced) return parseAdvancedDraft(prop, input, dateOrder);
      if (!Array.isArray(input)) return parseCellText(prop, input, format.numberLocale, dateOrder);
      return prop.type === "multi_select" ? (input.length ? input : null) : (input[0] ?? null);
    },
    async commit(next, _replace, input, live) {
      const relatedRows = prop.type === "relation" ? (readRelationDraft(input)?.relatedRows ?? []) : [];
      if (prop.type === "relation") {
        const previous = (value as string[] | null) ?? [];
        const additions = ((next as string[] | null) ?? []).filter((id) => !previous.includes(id) && !relatedRows.some((row) => row.id === id));
        if (additions.length) {
          const choices = context && (await context.model?.readRelationChoices(context.selection, prop.id, { ids: additions }));
          if (choices?.rows.length !== additions.length) throw new DraftRefusal("cell.relatedUnavailable");
        }
      }
      const links = linkChange(prop, value, next);
      if (relatedRows.length || links) await commit(next, relatedRows, undefined, links);
      else if (live !== undefined) {
        try {
          await commit(next, undefined, live);
        } catch (error) {
          throw error instanceof CellChanged ? new DraftCellChanged() : error;
        }
      } else await commit(next);
    },
  });
  useImperativeHandle(editorRef, () => ({ submit, cancel: cancelEdit }));

  if (advanced) {
    return (
      <AdvancedCellEditor
        {...{
          prop,
          rowId,
          rowTitle,
          format,
          value,
          input,
          change,
          error,
          recovered,
          showError,
          cancelEdit,
          dismissEdit,
          blur,
          returnKey,
          tabKey,
          unparsed,
          copyDraft,
          followsCell,
        }}
        save={() => {
          void submit().then((saved) => {
            if (saved) cancel();
          });
        }}
      />
    );
  }

  return (
    <CoreCellEditor
      {...{ prop, kind, label, spokenLabel, returnKey, input, change, error, recovered, submit, blur, showError }}
      row={offers && offersIn(prop, offers.properties, offers.values, format)}
      close={cancel}
      cancel={cancelEdit}
    />
  );
}
