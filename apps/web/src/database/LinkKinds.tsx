import { useState } from "react";
import { Link } from "react-router-dom";
import { CopyCheck, GitFork, Link2, Waypoints } from "lucide-react";
import { MAX_LINKED_ROWS, roleProperty, t, type DatabaseData, type DatabaseProperty } from "@nibloft/shared";
import { canAdoptLink, columnsOfKind, LINK_KINDS, type LinkConflicts, type LinkKind } from "@nibloft/shared/link-kinds";
import { LINK_ROLES, type LinkRole } from "@nibloft/shared/property-meanings";
import { ApiError } from "../lib/api";
import { pageTitle } from "../lib/tree";
import { toastError } from "../components/Toasts";
import type { useDatabaseActions } from "./hooks";

type Actions = ReturnType<typeof useDatabaseActions>;

const ICONS = { subItems: GitFork, dependencies: Link2, duplicates: CopyCheck, related: Waypoints };
/** The names of the columns the server makes. */
const HOLDS = {
  parent: "subItems.parentColumn",
  children: "subItems.childrenColumn",
  blockedBy: "dependencies.blockedByColumn",
  blocks: "dependencies.blocksColumn",
  duplicates: "duplicates.duplicatesColumn",
  duplicatedBy: "duplicates.duplicatedByColumn",
  related: "related.column",
} as const satisfies Record<LinkRole, string>;

/** Kinds of links between the rows, switched on or off for the whole database. A column that is there can become one. */
export function LinkKinds({ data, actions }: { data: DatabaseData; actions: Actions }) {
  const [adopting, setAdopting] = useState<LinkKind | null>(null);
  const fitting = data.properties.filter((p) => canAdoptLink(data.id, data.properties, p));
  const blocks = roleProperty(data.properties, "blocks");
  const toggle = (kind: LinkKind, columns: DatabaseProperty[]) => {
    if (columns.length) {
      const count = data.rows.filter((row) => columns.some(({ id }) => (row.values[id] as string[] | null)?.length)).length;
      const names = columns.map(({ name }) => `“${name}”`).join(", ");
      if (!confirm(t("linkKinds.confirmOff", { kind: t(`${kind}.title`), names, count }))) return;
    }
    setAdopting(null);
    actions.setStructure.mutate({ [kind]: !columns.length });
  };
  return (
    <div className="mb-1 border-b border-neutral-200 pb-1 dark:border-neutral-800">
      <div className="px-2 py-1 text-xs text-neutral-500">{t("subItems.section")}</div>
      {(Object.keys(LINK_KINDS) as LinkKind[]).map((kind) => {
        const columns = columnsOfKind(data.properties, kind);
        const Icon = ICONS[kind];
        return (
          <div key={kind} data-link-kind={kind}>
            <label className="flex cursor-pointer items-start gap-2 rounded px-2 py-1.5 hover:bg-neutral-100 dark:hover:bg-neutral-800">
              <span className="mt-0.5 text-neutral-500">
                <Icon size={14} />
              </span>
              <span className="min-w-0 flex-1">
                <span className="block">{t(`${kind}.title`)}</span>
                <span className="block text-xs text-neutral-500">{t(`${kind}.help`)}</span>
              </span>
              <input
                type="checkbox"
                role="switch"
                checked={columns.length > 0}
                disabled={actions.setStructure.isPending}
                onChange={() => toggle(kind, columns)}
                className="mt-1 h-3.5 w-3.5 accent-blue-600"
              />
            </label>
            {kind === "dependencies" && blocks && (
              <label className="flex cursor-pointer items-start gap-2 rounded py-1 pl-8 pr-2 text-xs text-neutral-600 hover:bg-neutral-100 dark:text-neutral-300 dark:hover:bg-neutral-800">
                <input
                  type="checkbox"
                  checked={!!blocks.config.shiftDependents}
                  onChange={(e) => actions.updateProperty.mutate({ propId: blocks.id, config: { ...blocks.config, shiftDependents: e.target.checked } })}
                  className="mt-0.5 h-3.5 w-3.5 accent-blue-600"
                  data-shift-dependents
                />
                <span>{t("dependencies.shift")}</span>
              </label>
            )}
            {!columns.length && fitting.length > 0 && (
              <button
                type="button"
                aria-expanded={adopting === kind}
                onClick={() => setAdopting(adopting === kind ? null : kind)}
                className="ml-7 rounded px-1 py-1 text-xs text-neutral-500 underline hover:bg-neutral-100 dark:hover:bg-neutral-800"
              >
                {t("linkKinds.adopt")}
              </button>
            )}
            {!columns.length && adopting === kind && <AdoptColumn kind={kind} fitting={fitting} data={data} actions={actions} onDone={() => setAdopting(null)} />}
          </div>
        );
      })}
    </div>
  );
}

/** Which column, and which side of the links it holds. Rows whose links break a rule of the kind are named. */
function AdoptColumn({
  kind,
  fitting,
  data,
  actions,
  onDone,
}: {
  kind: LinkKind;
  fitting: DatabaseProperty[];
  data: DatabaseData;
  actions: Actions;
  onDone: () => void;
}) {
  const roles: readonly LinkRole[] = LINK_KINDS[kind];
  const [chosen, setChosen] = useState("");
  const [role, setRole] = useState<LinkRole>(roles[0]!);
  const [conflicts, setConflicts] = useState<LinkConflicts | null>(null);
  const column = fitting.find((p) => p.id === chosen) ?? fitting[0]!;
  const twin = data.properties.find((p) => p.id !== column.id && p.id === column.config.twinPropertyId);
  const left = kind === "related" ? twin : undefined;
  // The kind says how many entries a cell takes, so "One entry only" ends where it takes several.
  const freed = [{ p: column, role }, ...(twin && !left ? [{ p: twin, role: LINK_ROLES[role].twin }] : [])].filter(({ p, role }) => p.config.single && !LINK_ROLES[role].single);
  const field = "w-full rounded border border-neutral-200 bg-transparent px-2 py-1 outline-none focus:border-neutral-400 dark:border-neutral-700 dark:bg-neutral-900";
  const adopt = async () => {
    setConflicts(null);
    try {
      await actions.adoptLinks.mutateAsync({ propertyId: column.id, role });
      onDone();
    } catch (err) {
      if (err instanceof ApiError && err.code === "links_conflict" && err.data) setConflicts(err.data as LinkConflicts);
      else toastError(err);
    }
  };
  return (
    <div className="ml-8 mr-2 space-y-2 pb-2 text-xs">
      <label className="block">
        <span className="mb-0.5 block text-neutral-500">{t("linkKinds.adoptColumn")}</span>
        <select
          className={field}
          value={column.id}
          onChange={(e) => {
            setChosen(e.target.value);
            setConflicts(null);
          }}
        >
          {fitting.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
        </select>
      </label>
      {roles.length > 1 && (
        <label className="block">
          <span className="mb-0.5 block text-neutral-500">{t("linkKinds.adoptHolds")}</span>
          <select
            className={field}
            value={role}
            onChange={(e) => {
              setRole(e.target.value as LinkRole);
              setConflicts(null);
            }}
          >
            {roles.map((r) => (
              <option key={r} value={r}>
                {t(HOLDS[r])}
              </option>
            ))}
          </select>
        </label>
      )}
      <p className="text-neutral-500">{left ? t("linkKinds.adoptLeaves", { name: left.name }) : t("linkKinds.adoptHelp")}</p>
      {freed.map(({ p }) => (
        <p key={p.id} className="text-neutral-500">
          {t("linkKinds.adoptFrees", { name: p.name })}
        </p>
      ))}
      {conflicts && (
        <div role="alert" className="space-y-1 rounded border border-neutral-200 p-2 dark:border-neutral-700">
          <p>{t("error.linksConflict", { name: column.name })}</p>
          <p>{t("linkKinds.fix")}</p>
          <ul className="max-h-40 overflow-y-auto">
            {conflicts.rows.map((row) => (
              <li key={row.id + row.problem} className="py-0.5">
                {row.trashed ? (
                  pageTitle(row.title)
                ) : (
                  <Link to={`/page/${row.id}`} className="underline">
                    {pageTitle(row.title)}
                  </Link>
                )}
                <span className="text-neutral-500">
                  {(row.template || row.trashed) && ` (${[row.template && t("template.mark"), row.trashed && t("trash.title")].filter(Boolean).join(", ")})`}
                  {": "}
                  {t(`linkKinds.problem.${row.problem}`, { max: MAX_LINKED_ROWS })}
                </span>
              </li>
            ))}
          </ul>
          {conflicts.total > conflicts.rows.length && <p>{t("property.oneEntryMore", { count: conflicts.total - conflicts.rows.length })}</p>}
        </div>
      )}
      <button
        type="button"
        disabled={actions.adoptLinks.isPending}
        onClick={() => void adopt()}
        className="rounded bg-neutral-900 px-2 py-1 text-white hover:bg-neutral-700 dark:bg-white dark:text-neutral-900"
      >
        {t("linkKinds.adoptUse")}
      </button>
    </div>
  );
}
