import { useEffect, useRef, useState } from "react";
import { t, type DatabaseData, type DatabaseSummary, type DatabaseViewInfo, type ViewType } from "@nibloft/shared";
import type { ViewSection } from "@nibloft/shared/arrange-page";
import { Button, ErrorText, Select } from "../components/ui";
import { api } from "../lib/api";
import { isLost } from "../lib/busy-read";
import { randomId } from "../lib/browser";
import { pageTitle } from "../lib/tree";
import { useDatabase } from "./hooks";
import { sectionAt } from "./sectionAt";
import { viewTypeLabel } from "./viewTypeLabel";

/** "Customise page", the sections that show a view of a database: choosing one, and what is said of it afterwards. */

const note = "text-xs text-neutral-500";
/** What a new view can start as. It can become any other on the page. */
const NEW_VIEWS = ["table", "board", "list"] as const satisfies readonly ViewType[];

/** The columns of a database in which its rows name rows of another one. */
const relationsTo = (data: DatabaseData | undefined, databaseId: string) =>
  data?.properties.filter(({ type, config }) => type === "relation" && config.databaseId === databaseId) ?? [];

/** Which rows of the view stand on a page: those that name it in a column, or all. */
function WithinSelect({
  data,
  hostId,
  value,
  onChange,
}: {
  data: DatabaseData;
  hostId: string;
  value: string | null;
  onChange: (propertyId: string | null) => void;
}) {
  const relations = relationsTo(data, hostId);
  const gone = value !== null && !relations.some(({ id }) => id === value);
  if (!relations.length && !gone) return <p className={note}>{t("arrange.viewNoRelation", { name: pageTitle(data.title) })}</p>;
  return (
    <label className="flex flex-wrap items-center gap-2">
      <span className={note}>{t("arrange.viewItems")}</span>
      <Select className="max-w-full min-w-0 py-1!" data-view-within value={value ?? ""} onChange={(event) => onChange(event.target.value || null)}>
        {relations.map(({ id, name }) => (
          <option key={id} value={id}>
            {t("arrange.viewWithin", { name })}
          </option>
        ))}
        {gone && <option value={value}>{t("arrange.goneColumn")}</option>}
        <option value="">{t("arrange.viewAll")}</option>
      </Select>
    </label>
  );
}

export function AddView({
  host,
  databases,
  onAdd,
  onCancel,
}: {
  host: DatabaseData;
  databases: readonly DatabaseSummary[] | undefined;
  onAdd: (view: Pick<ViewSection, "id" | "databaseId" | "viewId" | "within">) => void;
  onCancel: () => void;
}) {
  const [databaseId, setDatabaseId] = useState("");
  const [choice, setChoice] = useState<string>(`new ${NEW_VIEWS[0]}`);
  /** Undefined: nothing chosen yet, so the first column there is. */
  const [chosen, setChosen] = useState<string | null>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const first = useRef<HTMLDivElement>(null);
  useEffect(() => first.current?.querySelector("select")?.focus(), []);
  const read = useDatabase(databaseId);
  const shown = databaseId && !isLost(read.error) ? read.data : undefined;
  const open = !!shown;
  // All of it in sight, also when the choices are added.
  useEffect(() => {
    first.current?.scrollIntoView?.({ block: "nearest" });
  }, [open]);
  const within = chosen === undefined ? (relationsTo(shown, host.id)[0]?.id ?? null) : chosen;
  // Those linked with this one first: their items are what a page is usually to show.
  const related = new Set(host.properties.map(({ config }) => config.databaseId));
  const sorted = [...(databases ?? [])].sort((a, b) => Number(related.has(b.id)) - Number(related.has(a.id)));

  const add = async () => {
    setBusy(true);
    setError(null);
    const id = randomId();
    const type = NEW_VIEWS.find((one) => choice === `new ${one}`);
    try {
      const viewId = type
        ? (
            await api<{ view: DatabaseViewInfo }>(`/databases/${databaseId}/views`, {
              method: "POST",
              body: { name: viewTypeLabel(type), type, owner: { pageId: host.id, blockId: id } },
            })
          ).view.id
        : choice;
      onAdd({ id, databaseId, viewId, ...(within && { within }) });
    } catch (failure) {
      setError(failure);
      setBusy(false);
    }
  };

  return (
    <div
      ref={first}
      role="group"
      aria-label={t("arrange.addView")}
      className="scroll-mb-32 space-y-2 rounded-lg border border-neutral-300 p-3 dark:border-neutral-700"
      data-add-view
    >
      <label className="flex flex-wrap items-center gap-2">
        <span className={note}>{t("arrange.viewDatabase")}</span>
        <Select
          className="max-w-full min-w-0 py-1!"
          value={databaseId}
          onChange={(event) => {
            setDatabaseId(event.target.value);
            setChoice(`new ${NEW_VIEWS[0]}`);
            setChosen(undefined);
          }}
        >
          <option value="" disabled>
            {t("arrange.chooseDatabase")}
          </option>
          {sorted.map(({ id, title }) => (
            <option key={id} value={id}>
              {pageTitle(title)}
            </option>
          ))}
        </Select>
      </label>
      {shown && (
        <>
          <label className="flex flex-wrap items-center gap-2">
            <span className={note}>{t("arrange.view")}</span>
            <Select className="max-w-full min-w-0 py-1!" data-view-choice value={choice} onChange={(event) => setChoice(event.target.value)}>
              {NEW_VIEWS.map((type) => (
                <option key={type} value={`new ${type}`}>
                  {t("arrange.newView", { type: viewTypeLabel(type) })}
                </option>
              ))}
              {shown.views.map(({ id, name }) => (
                <option key={id} value={id}>
                  {name}
                </option>
              ))}
            </Select>
          </label>
          <p className={note}>{t(choice.startsWith("new ") ? "arrange.ownViewHelp" : "arrange.sharedViewHelp")}</p>
          <WithinSelect data={shown} hostId={host.id} value={within} onChange={setChosen} />
        </>
      )}
      {databaseId && !shown && read.isPending && <p className={note}>{t("common.loading")}</p>}
      <ErrorText error={error ?? (databaseId && !shown ? read.error : null)} />
      <div className="flex flex-wrap justify-end gap-2">
        <Button type="button" variant="ghost" className="px-2! py-1!" onClick={onCancel}>
          {t("common.cancel")}
        </Button>
        <Button type="button" className="px-2! py-1!" disabled={!shown || busy} onClick={() => void add()}>
          {t("common.add")}
        </Button>
      </div>
    </div>
  );
}

/** What an added section shows. `stored`: as it is saved, and `rowId` a page it is on: only there is it known whether a view of its own still exists. */
export function ViewChoice({
  section,
  stored,
  rowId,
  hostId,
  onWithin,
}: {
  section: ViewSection;
  stored: ViewSection | undefined;
  rowId: string | undefined;
  hostId: string;
  onWithin: (propertyId: string | null) => void;
}) {
  const read = useDatabase(section.databaseId);
  const data = isLost(read.error) ? undefined : read.data;
  const shared = data?.views.find(({ id }) => id === section.viewId);
  const own = !!data && !shared && !!stored && !!rowId && stored.viewId === section.viewId;
  const there = useDatabase(own ? section.databaseId : "", own ? sectionAt(stored, rowId) : null);
  if (own && there.data && !there.data.views.length) return <p className={note}>{t("view.sectionGone")}</p>;
  return (
    <>
      <p className={note}>
        {data && t(shared ? "arrange.sharedViewOf" : "arrange.ownViewOf", { name: shared?.name ?? "", database: pageTitle(data.title) })}{" "}
        {t("arrange.viewAccess")}
      </p>
      {data && <WithinSelect data={data} hostId={hostId} value={section.within ?? null} onChange={onWithin} />}
    </>
  );
}
