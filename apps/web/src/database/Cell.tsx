import { useCallback, useContext, useEffect, useLayoutEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, FileText, Paperclip, Upload, X } from "lucide-react";
import {
  buttonConfigSchema,
  emptyButtonConfig,
  COMPUTED_TYPES,
  type CellInput,
  type CellValue,
  type DatabaseProperty,
  type DatabaseRow,
  type SelectOption,
  type SentButton,
  type DateValue,
  type FileValue,
  type FormulaResult,
  type RelatedRow,
  type RollupValue,
} from "@nibloft/shared";
import { holdsOne } from "@nibloft/shared/property-meanings";
import { subscribeAuthorizationFence } from "../lib/offline-authorization";
import { parkPageEdit } from "../lib/offline";
import { OpenPageContext } from "../lib/open-resource";
import { mayUseDraft } from "../lib/draft-access";
import { blockContentAction, captureContentAccess, contentLinkEvents } from "../lib/content-access";
import { getSessionUser } from "../lib/session";
import { useUserDirectory } from "../lib/queries";
import { pickFiles } from "../editor/upload";
import { UploadRecoveryActions, useUploadRecovery, useUploadState } from "../editor/UploadRecovery";
import { fileCellSources, useAppPluginsVersion } from "../plugins/registry";
import { DatabasePluginWorkspace } from "../plugins/resourceScope";
import { formatCalc, formatDate, formatDateString, formatNumber, numberFormatOf, parseNumberInput } from "./format";
import { api } from "../lib/api";
import { pageTitle } from "../lib/tree";
import { OptionChip, OptionPicker } from "./OptionPicker";
import { notOffered, type ChangeOptions, type OfferedRow } from "./offers";
// Not loaded when it is first opened: without a connection it could not be, and the page around the cell would go with it.
import RelationPicker from "./RelationPicker";
import { Popover } from "./Popover";
import { ButtonAction } from "../buttons/ButtonAction";
import { pluginCell } from "../plugins/PluginCell";
import { linkHref, phoneHref, t } from "@nibloft/shared";
import { rowKeyText, type RowKeys } from "@nibloft/shared/row-keys";
import { RowGlyph } from "../lib/icons";
import { isPdfFile, readerPath } from "../lib/reader";
import { fileCellUploadTarget } from "./file-cell-upload";
import { CellLimitsContext } from "./rowRights";

export interface CellProps {
  prop: DatabaseProperty;
  value: CellValue;
  /** The row's key in this column (WEB-12), for an ID column. */
  shownKey?: string;
  rowId: string;
  /** The row's database, for button columns. */
  databaseId?: string;
  people: Record<string, string>;
  editable: boolean;
  onChange: (value: CellInput, pluginId?: string) => void;
  /** Absent: new options can't be added (a locked database). */
  onOptions?: ChangeOptions;
  /** Where some options are offered for some rows only (`offeredIn`): the database's columns, and the cells of the row. */
  properties?: DatabaseProperty[];
  rowValues?: DatabaseRow["values"];
  /** Opens the editor as this becomes true, for the title of a row just added. */
  startEditing?: boolean;
  /** "table": compact, one line. "panel": property list of an opened row. */
  variant?: "table" | "panel";
  /** Address of an attached file (differs on public pages). */
  fileUrl?: (id: string) => string;
  /** Titles of the rows that relation cells point to. */
  related?: Record<string, RelatedRow>;
  /** Property computed by a rollup column. */
  rollupTarget?: DatabaseProperty | null;
  /** Address of a related row's page (differs on public pages). */
  rowHref?: (id: string) => string;
}

// Inline text ignores overflow. Cap the link at the cell width but leave space after short links for editing.
const LINK_VALUE = "inline-block max-w-full truncate align-top";
const empty = () => <span className="text-neutral-300 dark:text-neutral-600">{t("cell.empty")}</span>;

/** A row's value where it is only shown: on a card, on a line of a list, on a public page. */
export function ReadOnlyCell({
  data,
  prop,
  row,
  ...rest
}: Pick<CellProps, "prop" | "fileUrl" | "rowHref"> & {
  /** The database the row is in, or as much of it as a public page has. */
  data: { id?: string; people: CellProps["people"]; related?: CellProps["related"]; rollupTargets: Record<string, DatabaseProperty | null> };
  row: { id: string; values: Record<string, CellValue>; keys?: RowKeys };
}) {
  return (
    <Cell
      {...rest}
      prop={prop}
      value={row.values[prop.id] ?? null}
      shownKey={row.keys?.[prop.id]}
      rowId={row.id}
      databaseId={data.id}
      people={data.people}
      related={data.related}
      rollupTarget={data.rollupTargets[prop.id]}
      editable={false}
      variant="panel"
      onChange={() => {}}
    />
  );
}

/** Displays a cell and edits it in place, with an editor suited to the column type. */
export function Cell(given: CellProps) {
  const fixed = useContext(CellLimitsContext)?.fixed?.includes(given.prop.id);
  const props = fixed ? { ...given, editable: false } : given;
  const { prop, value, editable } = props;
  const canEdit = editable && !COMPUTED_TYPES.includes(prop.type);
  const panel = props.variant === "panel";

  if (prop.type === "checkbox") {
    return (
      <div className={`flex h-full items-center ${panel ? "" : "px-2"}`}>
        <input
          type="checkbox"
          aria-label={prop.name}
          className="h-4 w-4 accent-blue-600"
          checked={value === true}
          disabled={!canEdit}
          onChange={(e) => props.onChange(e.target.checked)}
        />
      </div>
    );
  }

  if (prop.type === "button") {
    const config = buttonConfigSchema.safeParse(prop.config.button ?? {});
    return (
      <div className={`flex h-full items-center ${panel ? "py-1" : "px-2"}`} data-button-cell>
        <ButtonAction
          compact={!panel}
          label={prop.name}
          config={config.success ? config.data : emptyButtonConfig()}
          runs={(prop.config.button as SentButton | undefined)?.runs}
          source={props.databaseId && !props.fileUrl ? { kind: "column", databaseId: props.databaseId, propertyId: prop.id, rowId: props.rowId } : null}
        />
      </div>
    );
  }

  if (prop.type === "plugin") {
    return <PluginColumnCell props={props} canEdit={canEdit} />;
  }
  return <OrdinaryCell props={props} />;
}

function PluginColumnCell({ props, canEdit }: { props: CellProps; canEdit: boolean }) {
  const workspaceId = useContext(DatabasePluginWorkspace);
  useAppPluginsVersion();
  return (
    pluginCell(
      props.prop,
      { value: props.value, editable: canEdit, variant: props.variant ?? "table", onChange: props.onChange },
      workspaceId,
      props.databaseId,
      props.rowId,
    ) ?? <OrdinaryCell props={props} />
  );
}

function OrdinaryCell({ props }: { props: CellProps }) {
  const { prop, editable } = props;
  const panel = props.variant === "panel";
  const [editing, setEditing] = useState(false);
  const [started, setStarted] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const canEdit = editable && !COMPUTED_TYPES.includes(prop.type);
  if (started !== !!props.startEditing) {
    setStarted(!started);
    if (!started && canEdit) setEditing(true);
  }
  const fileAccess = prop.type === "file" && !props.fileUrl ? captureContentAccess(props.rowId) : undefined;
  const guardFile = fileAccess && ((event: React.SyntheticEvent) => blockContentAction(fileAccess, event));
  // A plugin column whose plugin is off is edited as a plain text.
  const inline = ["title", "text", "number", "currency", "percent", "url", "email", "phone", "plugin"].includes(prop.type);
  return (
    <div
      ref={ref}
      role="gridcell"
      tabIndex={canEdit ? 0 : -1}
      aria-label={prop.name}
      onCopyCapture={guardFile}
      onCutCapture={guardFile}
      onDragStartCapture={guardFile}
      onContextMenuCapture={guardFile}
      onClick={() => canEdit && (!fileAccess || fileAccess()) && setEditing(true)}
      onKeyDown={(e) => {
        if (canEdit && !editing && (!fileAccess || fileAccess()) && (e.key === "Enter" || e.key === "F2")) {
          e.preventDefault();
          setEditing(true);
        }
      }}
      className={`relative min-h-[34px] ${panel ? "rounded px-2 py-1.5 hover:bg-neutral-100 dark:hover:bg-neutral-800" : "h-full px-2 py-1.5"} ${canEdit ? "cursor-text" : ""} outline-none focus-visible:ring-2 focus-visible:ring-blue-400`}
    >
      {editing && inline ? <InlineEditor {...props} onDone={() => setEditing(false)} /> : <Display {...props} />}
      {editing && !inline && (prop.type !== "file" || canEdit) && (
        <Popover anchor={ref.current} onClose={() => setEditing(false)} width={prop.type === "date" ? 340 : prop.type === "file" ? 300 : 260}>
          <PopupEditor {...props} />
        </Popover>
      )}
    </div>
  );
}

/** A percentage as a bar (0 to 100 %, beyond is shown full), with its value after it. */
function ProgressBar({ value, label }: { value: number; label: string }) {
  const width = Math.max(0, Math.min(100, value));
  return (
    <div className="flex items-center gap-2" role="meter" aria-valuemin={0} aria-valuemax={100} aria-valuenow={value} aria-label={label}>
      <div className="h-1.5 min-w-10 flex-1 overflow-hidden rounded-full bg-neutral-200 dark:bg-neutral-700">
        <div className={`h-full rounded-full ${width >= 100 ? "bg-green-500" : "bg-blue-500"}`} style={{ width: `${width}%` }} />
      </div>
      <span className="shrink-0 text-xs tabular-nums text-neutral-500">{label}</span>
    </div>
  );
}

function Display(props: CellProps) {
  const { prop, value, people, variant, fileUrl = (id) => `/api/attachments/${id}`, related = {}, rowHref = (id) => `/page/${id}` } = props;
  const wrap = variant === "panel" ? "flex flex-wrap gap-1" : "flex gap-1 overflow-hidden whitespace-nowrap";
  if (value === null || value === undefined || value === "" || (Array.isArray(value) && value.length === 0)) return variant === "panel" ? empty() : null;
  switch (prop.type) {
    case "title":
      return <span className="font-medium wrap-anywhere">{String(value)}</span>;
    case "checkbox":
      return <span>{value ? "☑" : "☐"}</span>;
    case "percent":
      if (prop.config.showAs === "bar") return <ProgressBar value={value as number} label={formatNumber(value as number, prop)} />;
      return <div className={`tabular-nums ${variant === "panel" ? "" : "text-right"}`}>{formatNumber(value as number, prop)}</div>;
    case "number":
    case "currency":
      return <div className={`tabular-nums ${variant === "panel" ? "" : "text-right"}`}>{formatNumber(value as number, prop)}</div>;
    case "unique_id":
      return <span className="tabular-nums text-neutral-500">{rowKeyText(prop.config, value, props.shownKey)}</span>;
    case "date":
      return <span>{formatDate(value as DateValue)}</span>;
    case "created_time":
    case "last_edited_time":
      return <span className="text-neutral-500">{formatDateString(value as string)}</span>;
    case "url":
    case "email":
    case "phone": {
      const text = String(value);
      const href = prop.type === "url" ? linkHref(text) : prop.type === "phone" ? phoneHref(text) : `mailto:${text}`;
      if (!href)
        return (
          <span title={text} className={LINK_VALUE}>
            {text}
          </span>
        );
      return (
        <a
          href={href}
          title={text}
          target={prop.type === "url" ? "_blank" : undefined}
          rel={prop.type === "url" ? "noopener noreferrer" : undefined}
          onClick={(e) => e.stopPropagation()}
          onKeyDown={(e) => {
            // Enter on the link activates it. Enter on the gridcell opens the editor.
            if (e.key === "Enter") e.stopPropagation();
          }}
          className={`${LINK_VALUE} text-blue-600 underline focus-visible:outline-2 focus-visible:outline-offset-2 dark:text-blue-400`}
        >
          {text}
        </a>
      );
    }
    case "select":
    case "status": {
      const o = prop.config.options?.find((x) => x.id === value);
      if (!o) return null;
      return props.rowValues ? (
        <div className={wrap}>
          <OptionChip option={o} status={prop.type === "status"} />
          <NotOffered {...props} options={[o]} />
        </div>
      ) : (
        <OptionChip option={o} status={prop.type === "status"} />
      );
    }
    case "multi_select":
      return (
        <div className={wrap}>
          {(value as string[]).map((id) => {
            const o = prop.config.options?.find((x) => x.id === id);
            return o ? <OptionChip key={id} option={o} /> : null;
          })}
          {props.rowValues && <NotOffered {...props} options={(value as string[]).map((id) => prop.config.options?.find((x) => x.id === id))} />}
        </div>
      );
    case "person":
    case "created_by":
    case "last_edited_by":
      return (
        <div className={wrap}>
          <PersonChips ids={value as string[]} people={people} />
        </div>
      );
    case "relation":
      return (
        <div className={wrap}>
          {(value as string[]).map((id) => (
            <Link
              key={id}
              to={rowHref(id)}
              onClick={(e) => e.stopPropagation()}
              className="flex max-w-full items-center gap-1 truncate rounded bg-neutral-100 px-1.5 py-0.5 text-xs underline-offset-2 hover:underline dark:bg-neutral-800"
            >
              <RowGlyph row={related[id]} fallback={<FileText size={11} className="shrink-0" />} />{" "}
              <span className="truncate">
                {related[id]?.keys && <span className="tabular-nums text-neutral-500">{Object.values(related[id].keys)[0]} </span>}
                {pageTitle(related[id]?.title ?? "")}
              </span>
            </Link>
          ))}
        </div>
      );
    case "formula": {
      const f = value as FormulaResult;
      switch (f.kind) {
        case "number":
          return <div className={`tabular-nums ${variant !== "panel" ? "text-right" : ""}`}>{formatNumber(f.value, numberFormatOf(prop))}</div>;
        case "boolean":
          return <span>{f.value ? "☑" : "☐"}</span>;
        case "date":
          return <span>{formatDateString(f.value)}</span>;
        case "list":
          return <span className="block truncate">{f.value.join(", ")}</span>;
        case "error":
          return (
            <span title={f.value} className="block truncate text-red-600 dark:text-red-400">
              ⚠ {f.value}
            </span>
          );
        default:
          return <span className={variant === "panel" ? "whitespace-pre-wrap" : "block truncate"}>{f.value}</span>;
      }
    }
    case "rollup": {
      const r = value as RollupValue;
      const target = props.rollupTarget;
      if (r.kind === "list") {
        if (!target) return null;
        return (
          <div className={wrap}>
            {r.values.map((v, i) => (
              <span key={i} className="max-w-full truncate">
                <Display {...props} prop={target} value={v} variant="panel" />
              </span>
            ))}
          </div>
        );
      }
      const numeric = r.kind === "number" || r.kind === "count" || r.kind === "percent" || r.kind === "days";
      return <div className={`tabular-nums ${numeric && variant !== "panel" ? "text-right" : ""}`}>{formatCalc(r, target)}</div>;
    }
    case "file":
      return (
        <div className={wrap}>
          {(value as FileValue[]).map((f) => (
            <FileLink
              key={f.id}
              file={f}
              rowId={props.rowId}
              href={props.fileUrl ? fileUrl(f.id) : undefined}
              onClick={(e) => e.stopPropagation()}
              className="flex items-center gap-1 truncate rounded bg-neutral-100 px-1.5 py-0.5 text-xs hover:underline dark:bg-neutral-800"
            >
              <Paperclip size={11} /> {f.name}
            </FileLink>
          ))}
        </div>
      );
    default:
      return (
        <span title={String(value)} className="block truncate">
          {String(value)}
        </span>
      );
  }
}

/**
 * A file of a file cell: a PDF opens in the reader (in the app), anything else in a new tab. `href` is the file's
 * address elsewhere (a public link), where it is always opened as it is.
 */
function FileLink({
  file,
  rowId,
  href,
  onClick,
  ...rest
}: { file: FileValue; rowId: string; href?: string } & Omit<React.AnchorHTMLAttributes<HTMLAnchorElement>, "href">) {
  const guards = href ? undefined : contentLinkEvents(captureContentAccess(rowId));
  const props = {
    ...rest,
    ...guards,
    onClick: (event: React.MouseEvent<HTMLAnchorElement>) => {
      guards?.onClick(event);
      if (!event.defaultPrevented) onClick?.(event);
    },
  };
  if (!href && isPdfFile(file)) return <Link to={readerPath(file.id)} {...props} />;
  return <a href={href ?? `/api/attachments/${file.id}`} target="_blank" rel="noopener" {...props} />;
}

function InlineEditor({ prop, value, rowId, databaseId, onChange, onDone }: CellProps & { onDone: () => void }) {
  const isNumber = prop.type === "number" || prop.type === "currency" || prop.type === "percent";
  const initial = value === null || value === undefined ? "" : isNumber ? String(value).replace(".", ",") : String(value);
  const [text, setText] = useState(initial);
  const [invalid, setInvalid] = useState(false);
  const draft = useRef<string | undefined>(undefined);
  const openPage = useContext(OpenPageContext);
  useEffect(() => {
    const owner = getSessionUser()?.id;
    if (!databaseId || !owner) return;
    return subscribeAuthorizationFence(
      () => {
        const current = draft.current;
        if (current === undefined || current === initial) return;
        const next = isNumber ? parseNumberInput(current) : prop.type === "title" ? current : current.trim() || null;
        if (typeof next === "number" && Number.isNaN(next)) return;
        draft.current = undefined;
        parkPageEdit(owner, `/databases/${databaseId}/rows/${rowId}`, { values: { [prop.id]: next } });
      },
      databaseId,
      rowId,
      openPage,
    );
  }, [databaseId, initial, isNumber, openPage, prop.id, prop.type, rowId]);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => input.current?.focus(), []);

  const commit = () => {
    if (text === initial || draft.current === undefined) return onDone();
    if (isNumber) {
      const n = parseNumberInput(text);
      if (Number.isNaN(n)) return setInvalid(true);
      draft.current = undefined;
      onChange(n);
    } else {
      draft.current = undefined;
      onChange(prop.type === "title" ? text : text.trim() || null);
    }
    onDone();
  };

  return (
    <input
      ref={input}
      type={prop.type === "email" ? "email" : prop.type === "phone" ? "tel" : "text"}
      inputMode={isNumber ? "decimal" : undefined}
      value={text}
      onChange={(e) => {
        draft.current = e.target.value;
        setText(e.target.value);
        setInvalid(false);
      }}
      onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === "Enter") {
          e.preventDefault();
          commit();
        }
        if (e.key === "Escape") {
          draft.current = undefined;
          onDone();
        }
        e.stopPropagation();
      }}
      title={invalid ? t("cell.invalidNumber") : undefined}
      className={`absolute inset-0 z-10 w-full bg-white px-2 outline-none ring-2 dark:bg-neutral-900 ${invalid ? "ring-red-500" : "ring-blue-400"} ${isNumber ? "text-right tabular-nums" : ""}`}
    />
  );
}

const offeredRow = ({ properties, rowValues, related = {}, people }: CellProps): OfferedRow | undefined =>
  properties && rowValues && { properties, values: rowValues, related, people };

/** Beside a value on the row's page that isn't offered there any more, as after a move to another project. */
function NotOffered({ options, ...props }: CellProps & { options: (SelectOption | undefined)[] }) {
  const row = props.variant === "panel" ? offeredRow(props) : undefined;
  const mark = row && options.flatMap((option) => (option && notOffered(option, row)) ?? []);
  if (!mark?.length) return null;
  return (
    <span className="self-center text-xs text-neutral-500" data-not-offered>
      {[...new Set(mark)].join(", ")}
    </span>
  );
}

function PopupEditor(props: CellProps) {
  const { prop, value, onChange, onOptions } = props;
  if (prop.type === "select" || prop.type === "multi_select" || prop.type === "status") {
    const multi = prop.type === "multi_select";
    const selected = value === null || value === undefined ? [] : multi ? (value as string[]) : [value as string];
    return (
      <OptionPicker
        prop={prop}
        multi={multi}
        selected={selected}
        onChange={(ids) => onChange(multi ? (ids.length ? ids : null) : (ids[0] ?? null))}
        onOptions={onOptions}
        row={offeredRow(props)}
      />
    );
  }
  if (prop.type === "relation") return <RelationPicker {...props} />;
  if (prop.type === "person")
    return (
      <PersonPicker
        rowId={props.rowId}
        databaseId={props.databaseId}
        one={holdsOne(prop)}
        selected={(value as string[] | null) ?? []}
        onChange={(ids) => onChange(ids.length ? ids : null)}
      />
    );
  if (prop.type === "file") return <FileEditor {...props} />;
  if (prop.type === "date") return <DateEditor {...props} />;
  return null;
}

const dayPart = (v: string) => v.slice(0, 10);
const timePart = (v: string) => (v.length > 10 ? v.slice(11, 16) : "");
const join = (day: string, time: string, withTime: boolean) => (withTime && time ? `${day}T${time}` : day);

/** Date picker with a start date, an optional end date and optional times. */
export function DateEditor({ prop, value, onChange, clearable = true }: Pick<CellProps, "prop" | "value" | "onChange"> & { clearable?: boolean }) {
  const current = value as DateValue | null;
  const [start, setStart] = useState(current?.start ? dayPart(current.start) : "");
  const [startTime, setStartTime] = useState(current?.start ? timePart(current.start) : "");
  const [hasEnd, setHasEnd] = useState(!!current?.end);
  const [end, setEnd] = useState(current?.end ? dayPart(current.end) : "");
  const [endTime, setEndTime] = useState(current?.end ? timePart(current.end) : "");
  const [withTime, setWithTime] = useState(!!prop.config.includeTime || timePart(current?.start ?? "") !== "" || timePart(current?.end ?? "") !== "");
  const first = useRef<HTMLInputElement>(null);
  useEffect(() => first.current?.focus(), []);

  const save = (next: { start: string; startTime: string; hasEnd: boolean; end: string; endTime: string; withTime: boolean }) => {
    if (!next.start) return onChange(null);
    const from = join(next.start, next.startTime, next.withTime);
    let to = next.hasEnd && next.end ? join(next.end, next.endTime, next.withTime) : null;
    // If the end is before the start, set it to the start.
    if (to && to < from) {
      to = from;
      setEnd(next.start);
      setEndTime(next.startTime);
    }
    onChange({ start: from, end: to });
  };
  const state = { start, startTime, hasEnd, end, endTime, withTime };
  const update = (patch: Partial<typeof state>) => save({ ...state, ...patch });

  const input =
    "min-w-0 rounded border border-neutral-300 bg-transparent px-2 py-1 text-sm outline-none focus:border-blue-500 dark:border-neutral-700 dark:[color-scheme:dark]";
  const row = (
    label: string,
    day: string,
    time: string,
    setDay: (v: string) => void,
    setTime: (v: string) => void,
    key: "start" | "end",
    ref?: React.Ref<HTMLInputElement>,
  ) => (
    <label className="flex items-center gap-2 text-xs text-neutral-500">
      <span className="w-12 shrink-0">{label}</span>
      <input
        ref={ref}
        type="date"
        aria-label={label}
        value={day}
        onChange={(e) => {
          setDay(e.target.value);
          update({ [key]: e.target.value });
        }}
        className={`${input} flex-1`}
      />
      {withTime && (
        <input
          type="time"
          aria-label={key === "start" ? t("cell.startTime") : t("cell.endTime")}
          value={time}
          onChange={(e) => {
            setTime(e.target.value);
            update({ [key === "start" ? "startTime" : "endTime"]: e.target.value });
          }}
          className={`${input} w-[6.5rem]`}
        />
      )}
    </label>
  );
  const toggle = (label: string, on: boolean, flip: () => void) => (
    <button
      type="button"
      role="switch"
      aria-checked={on}
      onClick={flip}
      className="flex w-full items-center justify-between rounded px-1 py-1 text-sm hover:bg-neutral-100 dark:hover:bg-neutral-800"
    >
      {label}
      <span className={`relative h-4 w-7 rounded-full transition-colors ${on ? "bg-[#2383e2]" : "bg-neutral-300 dark:bg-neutral-600"}`}>
        <span className={`absolute top-0.5 left-0.5 h-3 w-3 rounded-full bg-white shadow transition-transform ${on ? "translate-x-3" : ""}`} />
      </span>
    </button>
  );

  return (
    <div className="space-y-2 p-1" onKeyDown={(e) => e.key !== "Escape" && e.stopPropagation()}>
      {row(hasEnd ? t("cell.start") : t("cell.date"), start, startTime, setStart, setStartTime, "start", first)}
      {hasEnd && row(t("cell.end"), end, endTime, setEnd, setEndTime, "end")}
      <div className="border-t border-neutral-200 pt-1 dark:border-neutral-800">
        {toggle(t("cell.endDate"), hasEnd, () => {
          const next = !hasEnd;
          const nextEnd = next && !end ? start : end;
          setHasEnd(next);
          setEnd(nextEnd);
          update({ hasEnd: next, end: nextEnd });
        })}
        {toggle(t("cell.includeTime"), withTime, () => {
          setWithTime(!withTime);
          update({ withTime: !withTime });
        })}
        {clearable && (
          <button
            type="button"
            onClick={() => {
              setStart("");
              setStartTime("");
              setEnd("");
              setEndTime("");
              setHasEnd(false);
              onChange(null);
            }}
            className="w-full rounded px-1 py-1 text-left text-sm text-neutral-500 hover:bg-neutral-100 dark:hover:bg-neutral-800"
          >
            {t("cell.clearDate")}
          </button>
        )}
      </div>
    </div>
  );
}

/**
 * People of a person cell. A name missing from the database's answer (someone just picked, before the server has
 * answered) is taken from the user directory already loaded by the picker: nothing is fetched here, so public pages,
 * which can't read the directory, keep the generic label.
 */
function PersonChips({ ids, people }: { ids: string[]; people: Record<string, string> }) {
  const directory = useUserDirectory(false);
  const nameOf = (id: string) => people[id] ?? directory.data?.find((u) => u.id === id)?.name ?? t("cell.unknownUser");
  return (
    <>
      {ids.map((id) => (
        <span key={id} className="rounded-full bg-neutral-100 px-2 py-0.5 text-xs dark:bg-neutral-800">
          {nameOf(id)}
        </span>
      ))}
    </>
  );
}

function PersonPicker({
  databaseId,
  rowId,
  selected,
  one,
  onChange,
}: {
  databaseId?: string;
  rowId: string;
  selected: string[];
  one: boolean;
  onChange: (ids: string[]) => void;
}) {
  // Where only somebody who can read the row can be put in, the others aren't offered.
  const ofRow = !!useContext(CellLimitsContext)?.readers && !!databaseId;
  const everybody = useUserDirectory(!ofRow);
  const readers = useQuery({
    queryKey: ["row-people", rowId],
    queryFn: async () => (await api<{ people: { id: string; name: string }[] }>(`/databases/${databaseId}/rows/${rowId}/people`)).people,
    enabled: ofRow,
  });
  return <PeopleList people={ofRow ? readers.data : everybody.data} selected={selected} one={one} onChange={onChange} />;
}

export function PeopleList({
  people,
  selected,
  one,
  onChange,
}: {
  people?: readonly { id: string; name: string }[];
  selected: string[];
  /** Picking someone replaces the person there. */ one: boolean;
  onChange: (ids: string[]) => void;
}) {
  return (
    <div className="max-h-64 overflow-y-auto">
      {people?.map((u) => (
        <button
          key={u.id}
          type="button"
          onClick={() => onChange(selected.includes(u.id) ? selected.filter((s) => s !== u.id) : one ? [u.id] : [...selected, u.id])}
          className="flex w-full items-center justify-between rounded px-2 py-1.5 hover:bg-neutral-100 dark:hover:bg-neutral-800"
        >
          <span className="truncate">{u.name}</span>
          {selected.includes(u.id) && <Check size={14} />}
        </button>
      ))}
    </div>
  );
}

const NO_FILES: FileValue[] = [];

function FileEditor({ value, rowId, databaseId, prop, editable, onChange }: CellProps) {
  const files = (value as FileValue[] | null) ?? NO_FILES;
  const qc = useQueryClient();
  useAppPluginsVersion();
  const workspaceId = useContext(DatabasePluginWorkspace);
  const mounted = useRef(false);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const uploadTarget = useCallback(
    () =>
      fileCellUploadTarget(
        databaseId,
        rowId,
        prop.id,
        () => mounted.current,
        () => {
          void qc.invalidateQueries({ queryKey: ["database", databaseId] });
          void qc.invalidateQueries({ queryKey: ["database-row", rowId] });
        },
      ),
    [databaseId, prop.id, qc, rowId],
  );
  const recovery = useUploadRecovery(rowId, editable && !!databaseId, prop.id, databaseId, uploadTarget);
  const { busy, count: refused, locked, checking } = useUploadState(recovery);
  const allowed = captureContentAccess(rowId);
  const blocked = !recovery || busy || !!refused || locked || checking;
  return (
    <div className="space-y-1">
      {files.map((f) => (
        <div key={f.id} className="flex items-center justify-between gap-2 rounded px-2 py-1 hover:bg-neutral-100 dark:hover:bg-neutral-800">
          <FileLink file={f} rowId={rowId} className="truncate hover:underline">
            {f.name}
          </FileLink>
          <button
            onClick={() => {
              if (allowed() && mayUseDraft(rowId, true, databaseId)) onChange(files.filter((x) => x.id !== f.id));
            }}
            disabled={busy}
            title={t("common.remove")}
            className="text-neutral-400 hover:text-red-600 disabled:opacity-50"
          >
            <X size={14} />
          </button>
        </div>
      ))}
      <button
        disabled={blocked}
        onClick={() => {
          if (!blocked && allowed()) void recovery?.start(() => pickFiles("*/*"), uploadTarget());
        }}
        className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-neutral-600 hover:bg-neutral-100 dark:text-neutral-300 dark:hover:bg-neutral-800"
      >
        <Upload size={14} /> {busy ? t("common.uploading") : t("cell.addFile")}
      </button>
      <UploadRecoveryActions recovery={recovery} />
      {fileCellSources(workspaceId, databaseId).map((source) => (
        <button
          key={source.id}
          disabled={blocked}
          onClick={() => {
            if (!databaseId || blocked || !allowed()) return;
            const target = uploadTarget();
            if (!target.valid()) return;
            void recovery.start(async (signal) => {
              if (!target.valid()) return [];
              const picked = await source.pick({ databaseId, rowId, propertyId: prop.id, multiple: true, signal });
              return !signal.aborted && target.valid() ? picked : [];
            }, target);
          }}
          className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-neutral-600 hover:bg-neutral-100 dark:text-neutral-300 dark:hover:bg-neutral-800"
        >
          <span className="w-3.5 text-center leading-none">{source.icon ?? "📁"}</span> {t("cell.addFileFrom", { source: source.label })}
        </button>
      ))}
    </div>
  );
}
