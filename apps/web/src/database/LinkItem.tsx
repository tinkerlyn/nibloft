import { useEffect, useId, useRef, useState, type KeyboardEvent } from "react";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { Ban, ChevronLeft, Copy, CopyCheck, CornerDownRight, CornerLeftUp, FileText, OctagonPause, Plus, Waypoints } from "lucide-react";
import { t, type SelectOption } from "@nibloft/shared";
import type { LinkedRow, LinkGroup } from "@nibloft/shared/link-kinds";
import { holdsOne, LINK_ROLES, type LinkRole } from "@nibloft/shared/property-meanings";
import { toastError } from "../components/Toasts";
import { Select } from "../components/ui";
import { RowGlyph } from "../lib/icons";
import { pageTitle } from "../lib/tree";
import { keyedTitle } from "./blocked";
import { OptionChip } from "./OptionPicker";
import { Popover } from "./Popover";
import type { LinkActions } from "./RowLinks";
import { rowsToLink, useSettled } from "./rowSearch";

const ICONS = {
  blockedBy: Ban,
  blocks: OctagonPause,
  duplicates: Copy,
  duplicatedBy: CopyCheck,
  related: Waypoints,
  parent: CornerLeftUp,
  children: CornerDownRight,
} satisfies Record<LinkRole, unknown>;
const line = "flex w-full items-center gap-2 rounded px-2 py-1.5 text-left";

interface Props {
  databaseId: string;
  rowId: string;
  /** One for each kind the database has. */
  groups: LinkGroup[];
  /** The kind to begin with; null: it is asked for. */
  first: LinkRole | null;
  anchor: HTMLElement;
  /** What the item's own status can be set to when it is marked as a duplicate. */
  closing: SelectOption[];
  /** The most links of a kind that an item can have. */
  limit: number;
  actions: LinkActions;
  onClose: () => void;
}

/** "Link item": a kind, then an item found by its key or title, or a new one. */
export default function LinkItem({ first, groups, ...rest }: Props) {
  const [role, setRole] = useState(first);
  const group = groups.find((one) => one.role === role);
  return (
    <Popover anchor={rest.anchor} onClose={rest.onClose} width={380} align={first ? "start" : "end"}>
      <div role="dialog" aria-label={group ? t("links.addKind", { kind: t(`links.${group.role}`) }) : t("links.add")} data-link-item>
        {group ? (
          <Target key={group.role} group={group} onBack={first ? undefined : () => setRole(null)} {...rest} />
        ) : (
          <Kinds groups={groups} onChoose={setRole} />
        )}
      </div>
    </Popover>
  );
}

function Kinds({ groups, onChoose }: { groups: LinkGroup[]; onChoose: (role: LinkRole) => void }) {
  const list = useRef<HTMLDivElement>(null);
  const onKeyDown = (event: KeyboardEvent) => {
    const step = { ArrowDown: 1, ArrowUp: -1 }[event.key];
    if (!step) return;
    event.preventDefault();
    const items = [...list.current!.querySelectorAll<HTMLElement>("button")];
    const at = items.indexOf(document.activeElement as HTMLElement);
    items[(at + step + items.length) % items.length]?.focus();
  };
  return (
    <div ref={list} role="group" aria-label={t("links.add")} onKeyDown={onKeyDown}>
      {groups.map(({ role }, i) => {
        const Icon = ICONS[role];
        return (
          <button
            key={role}
            type="button"
            autoFocus={!i}
            data-kind={role}
            className={`${line} hover:bg-neutral-100 dark:hover:bg-neutral-800`}
            onClick={() => onChoose(role)}
          >
            <Icon size={14} aria-hidden className="shrink-0 text-neutral-500" />
            {t(`links.${role}`)}
          </button>
        );
      })}
    </div>
  );
}

/** What choosing another item does besides, where a kind takes one entry only. */
function consequence({ role, column, rows }: LinkGroup): string | null {
  if (holdsOne(column)) return rows[0] ? t("links.replaces", { name: keyedTitle(rows[0]) }) : null;
  if (!LINK_ROLES[LINK_ROLES[role].twin].single) return null;
  return t(role === "children" ? "links.movesSubItem" : "links.movesDuplicate");
}

function Target({
  databaseId,
  rowId,
  group,
  closing,
  limit,
  actions,
  onBack,
  onClose,
}: Omit<Props, "groups" | "first" | "anchor"> & { group: LinkGroup; onBack?: () => void }) {
  const { role, column, rows: linked } = group;
  const [query, setQuery] = useState("");
  const [at, setAt] = useState(0);
  const [status, setStatus] = useState("");
  const [busy, setBusy] = useState(false);
  const base = useId();
  const active = useRef<HTMLDivElement>(null);
  const title = query.trim();
  const text = useSettled(title);
  const found = useQuery({ ...rowsToLink(databaseId, text, { rowId, propertyId: column.id }), placeholderData: keepPreviousData });
  const full = !holdsOne(column) && linked.length >= limit;
  // Linked a moment ago, or found before that.
  const rows = full ? [] : (found.data?.rows ?? []).filter(({ id }) => id !== rowId && !linked.some((row) => row.id === id));
  // What is found belongs to the text once the search has caught up: Enter must not take what stood there before,
  // nor make an item out of a key that is still being looked up.
  const current = text === title && !found.isPlaceholderData && !found.isFetching;
  const count = rows.length + (full ? 0 : 1);
  const chosen = Math.min(at, count - 1);
  useEffect(() => {
    // In braces: newer browsers answer with a promise, which React would take for the clean-up.
    active.current?.scrollIntoView({ block: "nearest" });
  }, [chosen]);

  const run = async (act: () => Promise<unknown>) => {
    if (busy) return;
    setBusy(true);
    try {
      await act();
      onClose();
    } catch {
      setBusy(false);
    }
  };
  const link = (row: LinkedRow) => run(() => actions.link(role, row, status || null));
  const create = () =>
    run(() =>
      actions.create(role, title, status || null).catch((error: unknown) => {
        toastError(error);
        throw error;
      }),
    );
  const onKeyDown = (event: KeyboardEvent) => {
    const step = { ArrowDown: 1, ArrowUp: -1 }[event.key];
    if (step) {
      event.preventDefault();
      if (count) setAt((chosen + step + count) % count);
    } else if (event.key === "Enter" && !event.nativeEvent.isComposing) {
      event.preventDefault();
      if (!count || !current) return;
      const row = rows[chosen];
      void (row ? link(row) : create());
    }
  };
  const option = (index: number) => ({
    id: `${base}-${index}`,
    role: "option",
    "aria-selected": index === chosen,
    ref: index === chosen ? active : undefined,
    onMouseMove: () => setAt(index),
    className: `${line} cursor-pointer ${index === chosen ? "bg-neutral-100 dark:bg-neutral-800" : ""} ${busy ? "opacity-50" : ""}`,
  });
  const also = consequence(group);
  return (
    <div>
      <div className="flex items-center gap-1 px-1 pb-1">
        {onBack && (
          <button
            type="button"
            aria-label={t("common.back")}
            title={t("common.back")}
            onClick={onBack}
            className="rounded p-1 text-neutral-500 hover:bg-neutral-100 dark:hover:bg-neutral-800"
          >
            <ChevronLeft size={14} aria-hidden />
          </button>
        )}
        <span className="font-medium">{t(`links.${role}`)}</span>
      </div>
      <input
        autoFocus
        value={query}
        role="combobox"
        aria-expanded
        aria-autocomplete="list"
        aria-controls={`${base}-list`}
        aria-activedescendant={count ? `${base}-${chosen}` : undefined}
        aria-label={t("links.search")}
        placeholder={t("links.search")}
        maxLength={500}
        onChange={(event) => {
          setQuery(event.target.value);
          setAt(0);
        }}
        onKeyDown={onKeyDown}
        className="mb-1 w-full rounded border border-neutral-200 bg-transparent px-2 py-1.5 outline-none focus:border-neutral-400 dark:border-neutral-700"
      />
      {role === "duplicates" && closing.length > 0 && (
        <label className="mb-1 flex flex-wrap items-center gap-2 px-2 py-1 text-xs text-neutral-500" data-closing>
          {t("links.alsoSet")}
          <Select className="min-w-0 flex-1 py-1! text-xs!" value={status} onChange={(event) => setStatus(event.target.value)}>
            <option value="">{t("links.keepStatus")}</option>
            {closing.map(({ id, name }) => (
              <option key={id} value={id}>
                {name}
              </option>
            ))}
          </Select>
        </label>
      )}
      {also && <p className="px-2 pb-1 text-xs text-neutral-500">{also}</p>}
      {full && <p className="px-2 py-1 text-neutral-500">{t("links.full", { max: limit })}</p>}
      <div id={`${base}-list`} role="listbox" aria-label={t(`links.${role}`)} className="max-h-64 overflow-y-auto">
        {rows.map((row, index) => (
          <div key={row.id} {...option(index)} data-target={row.id} onClick={() => void link(row)}>
            <RowGlyph row={row} fallback={<FileText size={14} className="shrink-0 text-neutral-400" />} />
            {row.key && <span className="shrink-0 tabular-nums text-neutral-500">{row.key}</span>}
            <span className="min-w-0 flex-1 truncate">{pageTitle(row.title)}</span>
            {row.status && (
              <span className="flex max-w-[40%] shrink-0">
                <OptionChip option={row.status} status />
              </span>
            )}
          </div>
        ))}
        {!full && (
          <div {...option(rows.length)} data-new-item onClick={() => void create()}>
            <Plus size={14} aria-hidden className="shrink-0 text-neutral-500" />
            <span className="min-w-0 truncate">{title ? t("links.newNamed", { title }) : t("links.new")}</span>
          </div>
        )}
      </div>
      {found.isError && <p className="px-2 py-1 text-neutral-500">{t("cell.relatedUnavailable")}</p>}
      {current && !full && title && !rows.length && <p className="px-2 py-1 text-neutral-500">{t("cell.noRows")}</p>}
      {found.data?.more && <p className="px-2 py-1 text-xs text-neutral-500">{t("filter.moreRows")}</p>}
    </div>
  );
}
