import { useRef, useState, type HTMLAttributes, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Ban, Check, Plus, X } from "lucide-react";
import { atLeast, MAX_LINKED_ROWS, statusGroupOf, subItemProps, t, type PageLinkEntry, type WebLink } from "@nibloft/shared";
import {
  closingOptions,
  linkedRowOf,
  linkGroups,
  linkProgress,
  newLinkedValues,
  statusColumn,
  type LinkedRow,
  type LinkGroup,
} from "@nibloft/shared/link-kinds";
import { isClosedCategory } from "@nibloft/shared/property-meanings";
import { holdsOne, type LinkRole } from "@nibloft/shared/property-meanings";
import { LinkItem } from "../components/LateDialogs";
import { createRow } from "../lib/api";
import { isTypedBody, RowGlyph } from "../lib/icons";
import { pageTitle } from "../lib/tree";
import { keyedTitle } from "./blocked";
import { cellMutation, dbKey, nameChosen, rowKey, type RowData } from "./hooks";
import { OptionChip } from "./OptionPicker";
import { leaveLink } from "./leaveLink";
import { PageLinkGroup, pageLinkName } from "./PageLinkGroup";
import { pageLinkChanges, pageLinksQuery } from "./pageLinks";
import { projectOf } from "./rowRights";
import { WebLinkGroup, webLinkChanges, webLinkName } from "./WebLinks";

/** What the link dialog does once somebody has chosen. It stays open when the server refuses, which says why. */
export interface LinkActions {
  link: (role: LinkRole, row: LinkedRow, status: string | null) => Promise<unknown>;
  create: (role: LinkRole, title: string, status: string | null) => Promise<unknown>;
  /** Left out where there can be none. */
  addPage?: (targetId: string) => Promise<unknown>;
  addWeb?: (url: string) => Promise<unknown>;
  /** The same for the address of a pull request, where product management is on. */
  addPull?: (url: string) => Promise<unknown>;
}
/** A kind of link, a page, a web link, or one to a pull request. */
export type LinkChoice = LinkRole | "page" | "web" | "pull";

/** Whether somebody can add to the section: items take a right to edit those as well, pages and web links only this one. */
export const addsLinks = ({ links, role }: RowData) => !!links?.editable || atLeast(role, "editor");

/**
 * The section "Links" of an item: one group for each kind of link that has some, its pages, its web links, and "Link item".
 * Only in databases where a kind is switched on, and for items that have a page or a web link. It shows what the server sent
 * beside the row (`RowLinks`) and the pages linked to it (`page-links`), and says nothing of links to items or pages that this
 * person can't read. A row template can be linked with rows, but no new row with it: the server knows it as no row.
 */
export function RowLinks({
  databaseId,
  data,
  locked,
  template = false,
  pulls = false,
  watch,
}: {
  databaseId: string;
  data: RowData;
  locked: boolean;
  template?: boolean;
  /** Whether pull requests can be chosen from. */
  pulls?: boolean;
  /** Tells the page that something is being linked here (`useEditedProperty`). */
  watch?: HTMLAttributes<HTMLElement>;
}) {
  const qc = useQueryClient();
  const { mutateAsync: write } = useMutation(cellMutation(qc, databaseId));
  const [open, setOpen] = useState<{ role: LinkChoice | null; from: HTMLElement } | null>(null);
  const [said, setSaid] = useState("");
  const section = useRef<HTMLElement>(null);
  const linkButton = useRef<HTMLButtonElement>(null);
  const { row, properties, related, links = { rows: [], editable: false }, webLinks = [] } = data;
  const pages = useQuery(pageLinksQuery(row.id)).data?.links ?? [];
  if (!data.links && !webLinks.length && !pages.length) return null;

  // One added without a connection is known by its title alone until the server answers.
  const sent = new Set(links.rows.map(({ id }) => id));
  const named = Object.entries(related).flatMap(([id, { title, icon, pageType }]): LinkedRow[] =>
    sent.has(id) ? [] : [{ id, title, icon, pageType: pageType ?? "document", done: null }],
  );
  const groups = linkGroups(properties, row.values, [...links.rows, ...named]);
  const editable = links.editable && !locked;
  // Somebody who can add items in some projects only adds them to that of this one, if it is among them.
  const project = data.createIn && projectOf(data, row);
  const shown = groups.filter(({ rows }) => rows.length);
  // With a template they would go into no row made from it.
  const editsOwn = atLeast(data.role, "editor") && !locked;
  const addsOwn = editsOwn && !template;
  if (!shown.length && !webLinks.length && !pages.length && !editable && !addsOwn) return null;
  const offered = editable ? groups : [];
  const waiting = groups.find(({ role }) => role === "blockedBy")?.rows.filter(({ holdsUp }) => holdsUp) ?? [];
  const ids = (role: LinkRole) => {
    const { column } = groups.find((group) => group.role === role)!;
    return { column, linked: (row.values[column.id] as string[] | null | undefined) ?? [] };
  };

  // The link stands by then: a refusal is told, and must not have the dialog ask for the link again.
  const setStatus = async (status: string | null) => {
    const column = statusColumn(properties);
    if (status && column) await write({ rowId: row.id, propId: column.id, value: status }).catch(() => {});
  };
  const web = webLinkChanges(qc, row.id);
  const sayWeb = (key: "links.linked" | "links.removed", link: WebLink) => setSaid(t(key, { name: webLinkName(link), kind: t("links.web") }));
  const page = pageLinkChanges(qc, row.id);
  const sayPage = (key: "links.linked" | "links.removed", link: PageLinkEntry) => setSaid(t(key, { name: pageLinkName(link), kind: t("links.page") }));
  const actions: LinkActions = {
    ...(addsOwn && {
      addPage: async (targetId: string) => sayPage("links.linked", await page.add(targetId)),
      addWeb: async (url: string) => sayWeb("links.linked", await web.add(url)),
      ...(pulls && { addPull: async (url: string) => sayWeb("links.linked", await web.add(url)) }),
    }),
    link: async (role, target, status) => {
      const { column } = ids(role);
      nameChosen(qc, databaseId, row.id, databaseId, target);
      await write({ rowId: row.id, propId: column.id, value: holdsOne(column) ? [target.id] : { add: [target.id] } });
      setSaid(t("links.linked", { name: keyedTitle(target), kind: t(`links.${role}`) }));
      await setStatus(status);
    },
    create: async (role, title, status) => {
      const values = newLinkedValues(properties, row, role);
      if (!values) return;
      const { column, linked } = ids(role);
      if (project) values[data.accessPropertyId!] = [project];
      // After the last sub-item; elsewhere last, like a row added to the table.
      const after = role === "children" ? (groups.find((group) => group.role === role)!.rows.at(-1)?.id ?? row.id) : undefined;
      const made = await createRow(databaseId, { title, values, ...(after && { after }) });
      const item = linkedRowOf(properties, made.row);
      nameChosen(qc, databaseId, row.id, databaseId, item);
      // The server has written both sides: the link shows at once, and is read again with what else changed.
      qc.setQueryData<RowData>(
        rowKey(row.id),
        (d) => d && { ...d, row: { ...d.row, values: { ...d.row.values, [column.id]: holdsOne(column) ? [item.id] : [...linked, item.id] } } },
      );
      setSaid(t("links.linked", { name: keyedTitle(item), kind: t(`links.${role}`) }));
      await setStatus(status);
      void qc.invalidateQueries({ queryKey: dbKey(databaseId) });
      void qc.invalidateQueries({ queryKey: rowKey(row.id) });
    },
  };
  const leave = (link: string) => leaveLink(section.current, link, linkButton.current);
  const remove = (group: LinkGroup, target: LinkedRow) => {
    leave(`${group.role}-${target.id}`);
    setSaid(t("links.removed", { name: keyedTitle(target), kind: t(`links.${group.role}`) }));
    void write({ rowId: row.id, propId: group.column.id, value: { remove: [target.id] } }).catch(() => setSaid(""));
  };
  const removeWeb = (link: WebLink) => {
    leave(`web-${link.id}`);
    sayWeb("links.removed", link);
    void web.remove(link.id).catch(() => setSaid(""));
  };
  const removePage = (link: PageLinkEntry) => {
    leave(`page-${link.id}`);
    sayPage("links.removed", link);
    void page.remove(link.id).catch(() => setSaid(""));
  };
  const close = () => {
    open?.from.focus();
    setOpen(null);
  };
  const add = (role: LinkChoice | null) => (event: { currentTarget: HTMLElement }) => setOpen(open ? null : { role, from: event.currentTarget });

  return (
    <section ref={section} aria-label={t("links.title")} className="mt-3 text-sm" data-links {...watch}>
      {waiting.length > 0 && (
        <p className="mb-3 flex items-start gap-1.5 rounded bg-amber-50 px-2 py-1.5 text-amber-800 dark:bg-amber-950/40 dark:text-amber-200" data-waiting>
          <Ban size={14} className="mt-0.5 shrink-0" aria-hidden />
          <span className="min-w-0 wrap-anywhere">
            {t("dependencies.waiting", { count: waiting.length })}{" "}
            {waiting.map((blocker, i) => (
              <span key={blocker.id}>
                {i > 0 && ", "}
                <Link to={`/page/${blocker.id}`} className="underline">
                  {keyedTitle(blocker)}
                </Link>
              </span>
            ))}
          </span>
        </p>
      )}
      <div className="flex min-h-8 items-center justify-between gap-2">
        <h2 className="font-medium text-neutral-500">{t("links.title")}</h2>
        {(editable || addsOwn) && (
          <button
            ref={linkButton}
            type="button"
            aria-haspopup="dialog"
            aria-expanded={!!open}
            onClick={add(null)}
            data-print-hide
            className="flex items-center gap-1 rounded px-2 py-1 text-neutral-500 hover:bg-neutral-100 hover:text-neutral-800 aria-expanded:bg-neutral-100 dark:hover:bg-neutral-800 dark:hover:text-neutral-200 dark:aria-expanded:bg-neutral-800"
          >
            <Plus size={14} aria-hidden /> {t(offered.length ? "links.add" : "links.addLink")}
          </button>
        )}
      </div>
      <p className="sr-only" aria-live="polite">
        {said}
      </p>
      {shown.map((group) => (
        <Group key={group.role} group={group} onRemove={editable ? (target) => remove(group, target) : undefined}>
          {group.role === "children" && editable && subItemProps(properties) && (
            <button
              type="button"
              aria-haspopup="dialog"
              onClick={add("children")}
              data-print-hide
              className="mt-0.5 flex items-center gap-1.5 rounded px-1 py-1 text-neutral-500 hover:bg-neutral-100 hover:text-neutral-800 dark:hover:bg-neutral-800 dark:hover:text-neutral-200"
            >
              <Plus size={14} aria-hidden /> {t("subItems.add")}
            </button>
          )}
        </Group>
      ))}
      {pages.length > 0 && <PageLinkGroup links={pages} {...(editsOwn && { onRemove: removePage })} />}
      {webLinks.length > 0 && <WebLinkGroup links={webLinks} {...(editsOwn && { onRemove: removeWeb, onRename: web.rename })} />}
      {open && (
        <LinkItem
          databaseId={databaseId}
          rowId={row.id}
          groups={offered}
          first={open.role}
          anchor={open.from}
          // Offered while the item isn't closed already.
          closing={isClosedCategory(statusGroupOf(statusOf(data))) ? [] : closingOptions(properties, row.values)}
          limit={MAX_LINKED_ROWS}
          creates={!template && (!data.limits || !!project)}
          actions={actions}
          onClose={close}
        />
      )}
    </section>
  );
}

const statusOf = ({ properties, row }: RowData) => {
  const column = statusColumn(properties);
  return column?.config.options?.find(({ id }) => id === row.values[column.id]);
};

function Group({ group: { role, rows }, onRemove, children }: { group: LinkGroup; onRemove?: (row: LinkedRow) => void; children: ReactNode }) {
  const kind = role === "children" ? t("subItems.title") : t(`links.${role}`);
  // How far the sub-items are, where something tells, and unless all of them are cancelled.
  const { done, total } = linkProgress(rows);
  return (
    <section aria-label={kind} className="mt-1" data-link-group={role}>
      <h3 className="flex flex-wrap items-center gap-2 py-1 text-xs text-neutral-500">
        <span className="font-medium">{kind}</span>
        {role === "children" && done !== null && total > 0 ? (
          <>
            <span aria-hidden className="h-1.5 w-24 overflow-hidden rounded-full bg-neutral-200 dark:bg-neutral-700">
              <span className="block h-full rounded-full bg-green-500" style={{ width: `${(done / total) * 100}%` }} />
            </span>
            <span className="tabular-nums">{t("subItems.progress", { done, count: total })}</span>
          </>
        ) : (
          <span className="tabular-nums">{rows.length}</span>
        )}
      </h3>
      <ul>
        {rows.map((row) => (
          <li key={row.id} className="group flex items-center rounded hover:bg-neutral-100 dark:hover:bg-neutral-800" data-linked={row.id}>
            <Link to={`/page/${row.id}`} className="flex min-w-0 flex-1 items-center gap-2 px-1 py-1.5">
              {row.done !== null && (
                <span
                  role="img"
                  aria-label={t(row.done ? "links.done" : row.cancelled ? "status.group.cancelled" : "links.notDone")}
                  className={`flex h-4 w-4 shrink-0 items-center justify-center rounded-full border ${row.done ? "border-green-500 bg-green-500 text-white" : `border-neutral-300 dark:border-neutral-600 ${row.cancelled ? "text-neutral-500 dark:text-neutral-400" : ""}`}`}
                >
                  {row.done ? <Check size={11} aria-hidden /> : row.cancelled && <X size={11} aria-hidden />}
                </span>
              )}
              {(row.icon || isTypedBody(row.pageType)) && (
                <span className="shrink-0 [&_img]:h-4 [&_img]:w-4">
                  <RowGlyph row={row} />
                </span>
              )}
              {row.key && <span className="shrink-0 tabular-nums text-neutral-500">{row.key}</span>}
              <span className={`min-w-0 flex-1 truncate ${row.done || row.cancelled ? "text-neutral-400 line-through" : ""}`}>{pageTitle(row.title)}</span>
              {row.status && (
                <span className="flex max-w-[40%] shrink-0">
                  <OptionChip option={row.status} status />
                </span>
              )}
            </Link>
            {onRemove && (
              <button
                type="button"
                data-unlink={`${role}-${row.id}`}
                data-print-hide
                aria-label={t("links.remove", { name: keyedTitle(row), kind })}
                title={t("links.removeShort")}
                onClick={() => onRemove(row)}
                className="mx-1 shrink-0 rounded p-1 text-neutral-400 hover:bg-neutral-200 hover:text-neutral-800 dark:hover:bg-neutral-700 dark:hover:text-neutral-200"
              >
                <X size={14} aria-hidden />
              </button>
            )}
          </li>
        ))}
      </ul>
      {children}
    </section>
  );
}
