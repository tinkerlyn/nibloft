import { useEffect, useEffectEvent, useId, useRef, useState, type KeyboardEvent } from "react";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { Ban, ChevronLeft, Copy, CopyCheck, CornerDownRight, CornerLeftUp, FileText, GitPullRequest, Globe, OctagonPause, Plus, Waypoints } from "lucide-react";
import { filterText, t, type SelectOption } from "@nibloft/shared";
import type { LinkedRow, LinkGroup } from "@nibloft/shared/link-kinds";
import { holdsOne, LINK_ROLES } from "@nibloft/shared/property-meanings";
import { FeatureContent } from "../components/FeatureParts";
import { toastError } from "../components/Toasts";
import { Select } from "../components/ui";
import { useOnline } from "../lib/api";
import { RowGlyph } from "../lib/icons";
import { pullRequestForm } from "../lib/screens";
import { pageTitle } from "../lib/tree";
import { keyedTitle } from "./blocked";
import { OptionChip } from "./OptionPicker";
import { PageLinkForm } from "./PageLinkForms";
import { Popover } from "./Popover";
import type { LinkActions, LinkChoice } from "./RowLinks";
import { rowsToLink, useSettled } from "./rowSearch";
import { WebLinkForm } from "./WebLinkForms";

const ICONS = {
  blockedBy: Ban,
  blocks: OctagonPause,
  duplicates: Copy,
  duplicatedBy: CopyCheck,
  related: Waypoints,
  parent: CornerLeftUp,
  children: CornerDownRight,
  page: FileText,
  web: Globe,
  pull: GitPullRequest,
} satisfies Record<LinkChoice, unknown>;
const line = "flex w-full items-center gap-2 rounded px-2 py-1.5 text-left";
/** Among the choices, beside the ids of the rows. */
const NEW = "new";

interface Props {
  databaseId: string;
  rowId: string;
  /** One for each kind the database has. */
  groups: LinkGroup[];
  /** The kind to begin with; null: it is asked for. */
  first: LinkChoice | null;
  anchor: HTMLElement;
  /** What the item's own status can be set to when it is marked as a duplicate. */
  closing: SelectOption[];
  /** The most links of a kind that an item can have. */
  limit: number;
  /** Whether a new item can be made and linked at once. */
  creates: boolean;
  actions: LinkActions;
  onClose: () => void;
}

/** "Link item": a kind, then an item found by its key or title, or a new one. Or a page, or the address of a web link. */
export function LinkItem({ first, groups, ...rest }: Props) {
  const [role, setRole] = useState(first);
  const group = groups.find((one) => one.role === role);
  const choices: LinkChoice[] = [...groups.map((one) => one.role), ...others(rest.actions)];
  const onBack = first ? undefined : () => setRole(null);
  const title = groups.length ? t("links.add") : t("links.addLink");
  return (
    <Popover anchor={rest.anchor} onClose={rest.onClose} width={380} align={first ? "start" : "end"}>
      <div role="dialog" aria-label={role ? nameOf(role) : title} data-link-item>
        {group ? (
          <Target key={group.role} group={group} onBack={onBack} {...rest} />
        ) : role === "page" || role === "web" || role === "pull" ? (
          <Other kind={role} pageId={rest.rowId} actions={rest.actions} onBack={onBack} onClose={rest.onClose} />
        ) : (
          <Kinds label={title} choices={choices} onChoose={setRole} />
        )}
      </div>
    </Popover>
  );
}

/** "Add link" of a page that is no item: another page, or the address of a web link. */
export function AddLink({ pageId, anchor, actions, onClose }: { pageId: string; anchor: HTMLElement; actions: OtherActions; onClose: () => void }) {
  const [kind, setKind] = useState<Another | null>(null);
  return (
    <Popover anchor={anchor} onClose={onClose} width={380} align="end">
      <div role="dialog" aria-label={kind ? nameOf(kind) : t("links.addLink")} data-link-item>
        {kind ? (
          <Other kind={kind} pageId={pageId} actions={actions} onBack={() => setKind(null)} onClose={onClose} />
        ) : (
          <Kinds label={t("links.addLink")} choices={others(actions)} onChoose={(chosen) => setKind(chosen as Another)} />
        )}
      </div>
    </Popover>
  );
}

type Another = "page" | "web" | "pull";
type OtherActions = Pick<LinkActions, "addPage" | "addWeb" | "addPull">;
const others = ({ addPage, addWeb, addPull }: OtherActions): Another[] => [
  ...(addPull ? (["pull"] as const) : []),
  ...(addPage ? (["page"] as const) : []),
  ...(addWeb ? (["web"] as const) : []),
];
const nameOf = (role: LinkChoice) =>
  role === "page" || role === "web" || role === "pull" ? t(`links.${role}Add`) : t("links.addKind", { kind: t(`links.${role}`) });

/** What isn't a link between items. */
function Other({ kind, pageId, actions, onBack, onClose }: { kind: Another; pageId: string; actions: OtherActions; onBack?: () => void; onClose: () => void }) {
  return (
    <>
      <Heading kind={kind} onBack={onBack} />
      {kind === "page" ? (
        <PageLinkForm pageId={pageId} onAdd={actions.addPage!} onClose={onClose} />
      ) : kind === "pull" ? (
        <FeatureContent of={pullRequestForm} props={{ pageId, onAdd: actions.addPull!, onClose }} />
      ) : (
        <WebLinkForm onAdd={actions.addWeb!} onClose={onClose} />
      )}
    </>
  );
}

function Kinds({ label, choices, onChoose }: { label: string; choices: LinkChoice[]; onChoose: (role: LinkChoice) => void }) {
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
    <div ref={list} role="group" aria-label={label} onKeyDown={onKeyDown}>
      {choices.map((role, i) => {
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

/** The kind that was chosen, with the way back to the others. */
function Heading({ kind, onBack }: { kind: LinkChoice; onBack?: () => void }) {
  return (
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
      <span className="font-medium">{t(`links.${kind}`)}</span>
    </div>
  );
}

/** Whether an item linked in this kind leaves the one it was linked with. */
const movesOthers = ({ role, column }: LinkGroup) => !holdsOne(column) && LINK_ROLES[LINK_ROLES[role].twin].single;

/** What choosing another item does besides, where a kind takes one entry only. */
function consequence(group: LinkGroup): string | null {
  const { role, column, rows } = group;
  if (holdsOne(column)) return rows[0] ? t("links.replaces", { name: keyedTitle(rows[0]) }) : null;
  if (!movesOthers(group)) return null;
  return t(role === "children" ? "links.movesSubItem" : "links.movesDuplicate");
}

function Target({
  databaseId,
  rowId,
  group,
  closing,
  limit,
  creates,
  actions,
  onBack,
  onClose,
}: Omit<Props, "groups" | "first" | "anchor"> & { group: LinkGroup; onBack?: () => void }) {
  const { role, column, rows: linked } = group;
  const [query, setQuery] = useState("");
  /** What the arrow keys went to: a row, or NEW. */
  const [picked, setPicked] = useState<string | null>(null);
  /** Enter was pressed before the search had answered. */
  const [entered, setEntered] = useState(false);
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
  // What is found belongs to the text once the search has caught up: Enter waits for it, so as not to take what stood
  // there before, nor to make an item out of a key that is still being looked up.
  const current = text === title && !found.isPlaceholderData && !found.isFetching;
  // A new item can't wait for the connection as a changed cell does: the queue has no new rows.
  const online = useOnline();
  const choices = [...rows.map(({ id }) => id), ...(creates && online && !full ? [NEW] : [])];
  const hasKey = (row: LinkedRow) => !!row.key && filterText(row.key) === filterText(title);
  const keyed = rows.find(hasKey);
  const moves = movesOthers(group);
  // What Enter takes without the arrow keys. Never a row that would leave another item for this one: that takes a choice
  // of its own. Nor is a key made the title of a new item, also not that of an item linked already.
  let usual: string | null = NEW;
  if (!title || linked.some(hasKey) || (moves && keyed)) usual = null;
  else if (!moves && rows.length) usual = (keyed ?? rows[0]!).id;
  const chosen = choices.indexOf(picked !== null && choices.includes(picked) ? picked : (usual ?? ""));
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
  const take = (choice: string | null | undefined) => {
    const row = rows.find(({ id }) => id === choice);
    if (row) void link(row);
    else if (choice === NEW && choices.includes(NEW)) void create();
  };
  const answered = useEffectEvent(() => {
    setEntered(false);
    // One of several rows is only marked now: nobody has seen yet which one it is, so it takes another Enter.
    if (!found.isError && (moves || keyed || !rows.length)) take(usual);
  });
  useEffect(() => {
    if (entered && current) answered();
  }, [entered, current]);
  const onKeyDown = (event: KeyboardEvent) => {
    const { length } = choices;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      setEntered(false);
      if (length) setPicked(choices[event.key === "ArrowDown" ? (chosen + 1) % length : (chosen > 0 ? chosen : length) - 1]!);
    } else if (event.key === "Enter" && !event.nativeEvent.isComposing) {
      event.preventDefault();
      // Held down, it would go on to what the first one has only marked.
      if (event.repeat) return;
      if (current || choices[chosen] === picked) take(choices[chosen]);
      else if (title) setEntered(true);
    }
  };
  const option = (index: number) => ({
    id: `${base}-${index}`,
    role: "option",
    "aria-selected": index === chosen,
    ref: index === chosen ? active : undefined,
    // The pointer marks nothing for Enter: a list that changes under it while somebody types would.
    className: `${line} cursor-pointer ${index === chosen ? "bg-neutral-100 dark:bg-neutral-800" : "hover:bg-neutral-50 dark:hover:bg-neutral-800/50"} ${busy ? "opacity-50" : ""}`,
  });
  const also = consequence(group);
  // Enter leaves such an item where it is (see `usual`): without a word it would seem broken.
  const held = current && moves && !!keyed && chosen < 0;
  return (
    <div>
      <Heading kind={role} onBack={onBack} />
      <input
        autoFocus
        value={query}
        role="combobox"
        aria-expanded
        aria-autocomplete="list"
        aria-controls={`${base}-list`}
        aria-activedescendant={chosen < 0 ? undefined : `${base}-${chosen}`}
        aria-label={t("links.search")}
        placeholder={t("links.search")}
        maxLength={500}
        onChange={(event) => {
          setQuery(event.target.value);
          setPicked(null);
          setEntered(false);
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
      <div id={`${base}-list`} role="listbox" aria-label={t(`links.${role}`)}>
        <div role="presentation" className="max-h-64 overflow-y-auto">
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
        </div>
        {/* Under the rows that scroll, not after the last of them: always in sight. */}
        {choices.includes(NEW) && (
          <div {...option(rows.length)} data-new-item onClick={() => void create()}>
            <Plus size={14} aria-hidden className="shrink-0 text-neutral-500" />
            <span className="min-w-0 truncate">{title ? t("links.newNamed", { title }) : t("links.new")}</span>
          </div>
        )}
      </div>
      {held && (
        <p role="status" className="px-2 py-1 text-neutral-500" data-held>
          {t("links.chooseFromList")}
        </p>
      )}
      {found.isError && <p className="px-2 py-1 text-neutral-500">{t("cell.relatedUnavailable")}</p>}
      {current && !found.isError && !full && title && !rows.length && <p className="px-2 py-1 text-neutral-500">{t("cell.noRows")}</p>}
      {found.data?.more && <p className="px-2 py-1 text-xs text-neutral-500">{t("filter.moreRows")}</p>}
    </div>
  );
}
