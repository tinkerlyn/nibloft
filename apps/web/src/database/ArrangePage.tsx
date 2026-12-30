import { useEffect, useId, useLayoutEffect, useRef, useState, type DragEvent, type KeyboardEvent } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowDown, ArrowUp, GripVertical, Plus, SlidersHorizontal, X } from "lucide-react";
import { intlLocale, t, type DatabaseData, type DatabaseProperty } from "@nibloft/shared";
import {
  addSection,
  arrangedHeader,
  arrangedSections,
  controllingColumns,
  controlsSomething,
  deleteSection,
  foldSection,
  limitProperty,
  limitSection,
  linksColumn,
  moveProperty,
  moveSection,
  PAGE_COLUMNS,
  pinnedColumns,
  pinProperty,
  placeLinks,
  renameSection,
  sectionsIn,
  setHeader,
  showProperty,
  startDocument,
  stepPinned,
  stepProperty,
  stepSectionInColumns,
  unpinProperty,
  unplaced,
  withoutColumns,
  type PageColumn,
  type Step,
} from "@nibloft/shared/arrange-page";
import { isLinkColumn } from "@nibloft/shared/link-kinds";
import { conditionsOf } from "@nibloft/shared/narrow-database";
import type { PropertiesSection } from "@nibloft/shared/page-arrangement";
import {
  layoutHeaderSchema,
  PRESENTATION_MAX_BYTES,
  PRESENTATION_MAX_PINNED,
  PRESENTATION_MAX_SECTIONS,
  PROPERTY_SHOW,
  type LayoutHeader,
  type PresentationDocument,
  type PresentationPreview,
  type PresentationState,
  type PropertyShow,
  type ShowWhen,
} from "@nibloft/shared/presentation";
import { canControl, conditionOf } from "@nibloft/shared/show-when";
import { Button, ErrorText, Modal, Select } from "../components/ui";
import { api, ApiError } from "../lib/api";
import { randomId } from "../lib/browser";
import { pageTitle } from "../lib/tree";
import { dbKey, useDatabase } from "./hooks";
import { PropertyIcon } from "./icons";
import { keepPresentation, presentationKey, wholePresentation } from "./presentation";
import { sectionName } from "./PropertySections";
import { ReadState } from "./ReadState";
import { useValueName, WhenValues } from "./WhenValues";

const box = "rounded border border-neutral-200 bg-transparent px-2 py-1.5 outline-none focus:border-neutral-400 dark:border-neutral-700 dark:bg-neutral-900";
const iconButton =
  "flex shrink-0 items-center justify-center rounded p-1.5 text-neutral-500 hover:bg-neutral-100 disabled:opacity-30 aria-expanded:bg-neutral-100 dark:hover:bg-neutral-800 dark:aria-expanded:bg-neutral-800";
const note = "text-xs text-neutral-500";

/**
 * "Customise page": the header, the two columns, and the order, sections and conditions on the pages of all rows of a database, for people who may change its
 * structure. Everything stays here until it is saved, as one document. Its steps are `arrange-page` in packages/shared.
 */
export function ArrangePage({ databaseId, onClose }: { databaseId: string; onClose: () => void }) {
  const database = useDatabase(databaseId);
  // Comes with the database, and again whenever somebody saves another one.
  const state = useQuery(wholePresentation(databaseId)).data;
  const [dirty, setDirty] = useState(false);
  const [done, setDone] = useState(false);
  const close = useRef<(() => void) | null>(null);
  useEffect(() => {
    if (done) close.current?.();
  }, [done]);
  return (
    // A click beside it or Escape doesn't throw work away: "Cancel" does.
    <Modal title={t("arrange.title")} onClose={onClose} wide trapFocus locked={dirty && !done} closeRef={close}>
      {database.data && state ? (
        <Editor data={database.data} state={state} onDirty={setDirty} onDone={() => setDone(true)} />
      ) : (
        <ReadState read={database} lost={<p className="text-sm text-neutral-500">{t("cell.relatedUnavailable")}</p>} />
      )}
    </Modal>
  );
}

/** The columns the editor arranges. Those of links stand in the section "Links", which has a place of its own. */
const arranged = ({ properties }: DatabaseData) => properties.filter((property) => !isLinkColumn(property));
const ICONS = layoutHeaderSchema.shape.icon.options;
const ICON_NAMES = { above: "arrange.iconAbove", beside: "arrange.iconBeside", none: "arrange.iconNone" } as const satisfies Record<
  LayoutHeader["icon"],
  string
>;
const COLUMN_NAMES = { main: "arrange.mainColumn", side: "arrange.sideColumn" } as const satisfies Record<PageColumn, string>;
const without = (document: PresentationDocument | null, data: DatabaseData) => {
  const links = new Set(data.properties.filter(isLinkColumn).map(({ id }) => id));
  return document ? withoutColumns(document, (id) => links.has(id)) : startDocument(arranged(data), randomId);
};

/** "pinned": a property where it stands under the title. */
type Dragged = { kind: "property" | "section" | "pinned"; id: string };
/** Where it would land: beside one of its kind, or at the end of a section ("" is "More") or of a page column. */
type Target = { id: string; after: boolean; end?: boolean };

function Editor({ data, state, onDirty, onDone }: { data: DatabaseData; state: PresentationState; onDirty: (dirty: boolean) => void; onDone: () => void }) {
  const qc = useQueryClient();
  // The version this was made from, and what it said then.
  const [base, setBase] = useState(state);
  const [first, setFirst] = useState(() => without(state.document, data));
  const [draft, setDraft] = useState(first);
  const [open, setOpen] = useState<string | null>(null);
  const [resetting, setResetting] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [said, setSaid] = useState("");
  const [dragged, setDragged] = useState<Dragged | null>(null);
  const [target, setTarget] = useState<Target | null>(null);
  // Rows chosen here, by their titles: the database names them only once this is saved.
  const [chosen, setChosen] = useState<DatabaseData["related"]>({});
  const root = useRef<HTMLDivElement>(null);
  const focus = useRef<string | null>(null);
  const help = useId();

  const dirty = JSON.stringify(draft) !== JSON.stringify(first);
  const changed = !busy && (state.version ?? 0) > (base.version ?? 0);
  const take = (next: PresentationState) => {
    const document = without(next.document, data);
    setBase(next);
    setFirst(document);
    setDraft(document);
    setOpen(null);
    setResetting(false);
  };
  // Saved by somebody else before anything was changed here: this is simply the newer one.
  if (changed && !dirty) take(state);
  useEffect(() => onDirty(dirty || busy), [dirty, busy, onDirty]);

  // What is moved keeps the focus, though it is drawn anew in another section.
  useLayoutEffect(() => {
    if (!focus.current) return;
    root.current?.querySelector<HTMLElement>(`[data-focus="${focus.current}"]`)?.focus();
    focus.current = null;
  }, [draft]);

  const known = { ...data, related: { ...chosen, ...data.related } };
  const sections = arrangedSections(draft);
  const properties = new Map(data.properties.map((property) => [property.id, property]));
  const placed = (document: PresentationDocument) => [
    ...arrangedSections(document).map((section) => ({
      name: sectionName(section),
      ids: section.items.flatMap(({ propertyId }) => (properties.has(propertyId) ? [propertyId] : [])),
    })),
    { name: t("arrange.more"), ids: unplaced(document, arranged(data)).map(({ id }) => id) },
  ];
  const lists = placed(draft);
  const more = lists.at(-1)!.ids;
  const linkNames = data.properties.filter(isLinkColumn).map(({ name }) => name);
  const header = arrangedHeader(draft);
  const pinned = pinnedColumns(draft, arranged(data));
  const linksIn = linksColumn(draft);
  const columnOf = (document: PresentationDocument, id: string): PageColumn =>
    sectionsIn(document, "side").some((section) => section.id === id) ? "side" : "main";
  const pin = (id: string, before: string | null) => pinProperty(draft, arranged(data), id, before, { max: PRESENTATION_MAX_PINNED, newId: randomId });

  const moveTo = (next: PresentationDocument, moved: Dragged, focused?: string) => {
    if (next === draft) return;
    focus.current = focused ?? null;
    setDraft(next);
    if (moved.kind === "property") {
      const list = placed(next).find(({ ids }) => ids.includes(moved.id))!;
      const position = list.ids.indexOf(moved.id) + 1;
      setSaid(t("arrange.moved", { name: properties.get(moved.id)!.name, section: list.name, position, count: list.ids.length }));
    } else if (moved.kind === "section") {
      const column = columnOf(next, moved.id);
      const all = sectionsIn(next, column);
      const at = all.findIndex(({ id }) => id === moved.id);
      setSaid(t("arrange.moved", { name: sectionName(all[at]!), section: t(COLUMN_NAMES[column]), position: at + 1, count: all.length }));
    } else {
      const all = pinnedColumns(next, arranged(data));
      const position = all.indexOf(moved.id) + 1;
      setSaid(t("arrange.moved", { name: properties.get(moved.id)!.name, section: t("arrange.pinned"), position, count: all.length }));
    }
  };
  const stepped = ({ kind, id }: Dragged, by: Step) =>
    kind === "section"
      ? stepSectionInColumns(draft, id, by)
      : kind === "property"
        ? stepProperty(draft, arranged(data), id, by)
        : stepPinned(draft, arranged(data), id, by);

  const drop = () => {
    if (!dragged || !target) return;
    const beside = (ids: readonly string[]) => (target.after ? (ids[ids.indexOf(target.id) + 1] ?? null) : target.id);
    if (dragged.kind === "pinned") moveTo(pin(dragged.id, beside(pinned)), dragged);
    else if (dragged.kind === "section") {
      if (target.end) return moveTo(moveSection(draft, dragged.id, null, target.id as PageColumn), dragged);
      const column = columnOf(draft, target.id);
      moveTo(moveSection(draft, dragged.id, beside(sectionsIn(draft, column).map(({ id }) => id)), column), dragged);
    } else if (target.end) {
      moveTo(moveProperty(draft, dragged.id, target.id || null), dragged);
    } else {
      const at = lists.findIndex(({ ids }) => ids.includes(target.id));
      moveTo(moveProperty(draft, dragged.id, sections[at]?.id ?? null, beside(lists[at]!.ids)), dragged);
    }
  };
  /** A place where what is dragged can be let go. */
  const dropZone = (kind: Dragged["kind"], id: string, end = false) => ({
    onDragOver: (event: DragEvent<HTMLElement>) => {
      if (dragged?.kind !== kind) return;
      event.preventDefault();
      event.stopPropagation();
      const { top, height } = event.currentTarget.getBoundingClientRect();
      const after = !end && event.clientY > top + height / 2;
      if (target?.id !== id || target.after !== after || !!target.end !== end) setTarget({ id, after, end });
    },
    onDrop: (event: DragEvent<HTMLElement>) => {
      if (dragged?.kind !== kind) return;
      event.preventDefault();
      event.stopPropagation();
      drop();
      setDragged(null);
      setTarget(null);
    },
  });
  const mark = (kind: Dragged["kind"], id: string) =>
    target && dragged?.kind === kind && !target.end && target.id === id && dragged.id !== id
      ? target.after
        ? "shadow-[0_2px_0_0_var(--color-blue-500)]"
        : "shadow-[0_-2px_0_0_var(--color-blue-500)]"
      : "";
  /** Names a thing that can be moved, for the focus: a property stands under the title and in its section. */
  const keyOf = ({ kind, id }: Dragged) => (kind === "pinned" ? `pinned-${id}` : id);
  const grip = (moved: Dragged, name: string) => (
    <span
      role="button"
      tabIndex={0}
      draggable
      data-focus={`grip-${keyOf(moved)}`}
      aria-label={t("arrange.move", { name })}
      aria-describedby={help}
      title={t("arrange.moveHelp")}
      className="flex shrink-0 cursor-grab rounded p-1 text-neutral-400 outline-none hover:text-neutral-700 focus-visible:ring-2 focus-visible:ring-neutral-400/60 dark:hover:text-neutral-200"
      onKeyDown={(event: KeyboardEvent) => {
        if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
        event.preventDefault();
        moveTo(stepped(moved, event.key === "ArrowUp" ? -1 : 1), moved, `grip-${keyOf(moved)}`);
      }}
      onDragStart={(event) => {
        event.dataTransfer.effectAllowed = "move";
        event.dataTransfer.setData("text/plain", name);
        setDragged(moved);
      }}
      onDragEnd={() => {
        setDragged(null);
        setTarget(null);
      }}
    >
      <GripVertical size={14} aria-hidden />
    </span>
  );
  /** `short`: on the line of what is moved, without words. */
  const steps = (moved: Dragged, short = false) =>
    ([-1, 1] as const).map((by) => {
      const next = stepped(moved, by);
      const key = `${by < 0 ? "up" : "down"}-${keyOf(moved)}`;
      const label = t(by < 0 ? "arrange.moveUp" : "arrange.moveDown");
      return (
        <Button
          key={key}
          type="button"
          variant="ghost"
          className={short ? "p-1.5! aria-disabled:opacity-30" : "px-2! py-1!"}
          data-focus={key}
          aria-label={short ? `${label}: ${properties.get(moved.id)?.name}` : undefined}
          title={short ? label : undefined}
          // Not disabled, which would lose the focus at the end of the way.
          aria-disabled={next === draft || undefined}
          onClick={() => moveTo(next, moved, key)}
        >
          {by < 0 ? <ArrowUp size={14} aria-hidden /> : <ArrowDown size={14} aria-hidden />}
          {!short && label}
        </Button>
      );
    });

  const condition = (when: ShowWhen | undefined, onChange: (when: ShowWhen | null) => void, forProperty?: string) => (
    <Condition
      data={known}
      columns={controllingColumns(draft, data.properties, forProperty)}
      when={when}
      onChange={onChange}
      onRows={(ids) => {
        const related = qc.getQueryData<DatabaseData>(dbKey(data.id))?.related ?? {};
        setChosen((now) => ({ ...now, ...Object.fromEntries(ids.flatMap((id) => (related[id] ? [[id, related[id]]] : []))) }));
      }}
    />
  );

  const line = (id: string, section: PropertiesSection | null) => {
    const property = properties.get(id)!;
    const when = conditionOf(draft, id);
    const show = section?.items.find((item) => item.propertyId === id)?.show;
    const details = `details-${id}`;
    const controls = controlsSomething(draft, id);
    return (
      <li
        key={id}
        data-property={id}
        className={`rounded py-0.5 ${mark("property", id)} ${dragged?.kind === "property" && dragged.id === id ? "opacity-50" : ""}`}
        {...dropZone("property", id)}
      >
        <div className="flex items-center gap-1">
          {grip({ kind: "property", id }, property.name)}
          <button
            type="button"
            aria-expanded={open === id}
            aria-controls={details}
            className="flex min-w-0 flex-1 items-center gap-1.5 rounded px-1 py-1.5 text-left hover:bg-neutral-100 dark:hover:bg-neutral-800"
            onClick={() => setOpen(open === id ? null : id)}
          >
            <span className="flex shrink-0 text-neutral-500">
              <PropertyIcon type={property.type} size={14} />
            </span>
            <span className="min-w-0 flex-1">
              <span className="block truncate">{property.name}</span>
              {when && <WhenText data={known} when={when} />}
            </span>
            <SlidersHorizontal size={13} aria-hidden className="shrink-0 text-neutral-400" />
          </button>
          {section && (
            <Select
              className="w-32 shrink-0 py-1! max-sm:w-28"
              aria-label={t("arrange.showProperty", { name: property.name })}
              value={show}
              onChange={(event) => setDraft(showProperty(draft, id, event.target.value as PropertyShow))}
            >
              {PROPERTY_SHOW.map((value) => (
                <option key={value} value={value}>
                  {t(`arrange.${value}`)}
                </option>
              ))}
            </Select>
          )}
        </div>
        {open === id && (
          <div id={details} className="mb-2 ml-6 space-y-3 border-l border-neutral-200 py-1 pl-3 dark:border-neutral-700">
            <div className="flex flex-wrap items-center gap-2">
              <label className="flex min-w-0 items-center gap-2">
                <span className={note}>{t("arrange.section")}</span>
                <Select
                  className="min-w-0"
                  value={section?.id ?? ""}
                  data-focus={`section-${id}`}
                  onChange={(event) => moveTo(moveProperty(draft, id, event.target.value || null), { kind: "property", id }, `section-${id}`)}
                >
                  {sections.map((entry) => (
                    <option key={entry.id} value={entry.id}>
                      {sectionName(entry)}
                    </option>
                  ))}
                  <option value="">{t("arrange.more")}</option>
                </Select>
              </label>
              {steps({ kind: "property", id })}
            </div>
            {controls ? (
              <p className={note}>{t("arrange.controls", { name: property.name })}</p>
            ) : (
              <>
                {condition(when, (next) => setDraft(limitProperty(draft, id, next)), id)}
                {when && <p className={note}>{t("arrange.tablesHelp")}</p>}
              </>
            )}
          </div>
        )}
      </li>
    );
  };

  /** The lines of a section, and where one can be dropped at its end. */
  const body = (ids: string[], section: PropertiesSection | null) => {
    const end = target?.end && target.id === (section?.id ?? "") && dragged?.kind === "property";
    return (
      <ul className={`min-h-8 rounded ${end ? "bg-blue-50 dark:bg-blue-950/40" : ""}`} {...dropZone("property", section?.id ?? "", true)}>
        {ids.map((id) => line(id, section))}
        {!ids.length && <li className={`px-1 py-2 ${note}`}>{t("arrange.empty")}</li>}
      </ul>
    );
  };

  const headerCard = () => (
    <section aria-label={t("arrange.header")} className="space-y-3 rounded-lg border border-neutral-200 p-3 dark:border-neutral-800" data-arrange-header>
      <h3 className="font-medium">{t("arrange.header")}</h3>
      <div className="flex flex-wrap items-center gap-x-6 gap-y-2">
        <label className="flex items-center gap-2">
          <span className={note}>{t("arrange.icon")}</span>
          <Select
            className="py-1!"
            data-focus="icon"
            value={header.icon}
            onChange={(event) => setDraft(setHeader(draft, { icon: event.target.value as LayoutHeader["icon"] }, randomId))}
          >
            {ICONS.map((icon) => (
              <option key={icon} value={icon}>
                {t(ICON_NAMES[icon])}
              </option>
            ))}
          </Select>
        </label>
        <label className="flex items-center gap-2">
          <input
            type="checkbox"
            className="h-4 w-4 accent-blue-600"
            checked={header.cover}
            onChange={(event) => setDraft(setHeader(draft, { cover: event.target.checked }, randomId))}
          />
          {t("arrange.cover")}
        </label>
      </div>
      <div role="group" aria-label={t("arrange.pinned")}>
        <h4 className="font-medium">{t("arrange.pinned")}</h4>
        <p className={note}>{t("arrange.pinnedHelp", { count: PRESENTATION_MAX_PINNED })}</p>
        <ul className="mt-1">
          {pinned.map((id) => {
            const { name, type } = properties.get(id)!;
            const moved: Dragged = { kind: "pinned", id };
            return (
              <li
                key={id}
                data-pinned={id}
                className={`flex items-center gap-1 rounded py-0.5 ${mark("pinned", id)} ${dragged?.kind === "pinned" && dragged.id === id ? "opacity-50" : ""}`}
                {...dropZone("pinned", id)}
              >
                {grip(moved, name)}
                <span className="flex shrink-0 text-neutral-500">
                  <PropertyIcon type={type} size={14} />
                </span>
                <span className="min-w-0 flex-1 truncate">{name}</span>
                {steps(moved, true)}
                <button
                  type="button"
                  aria-label={t("arrange.unpin", { name })}
                  title={t("arrange.unpin", { name })}
                  className={iconButton}
                  onClick={() => {
                    focus.current = "pin";
                    setDraft(unpinProperty(draft, arranged(data), id));
                  }}
                >
                  <X size={14} aria-hidden />
                </button>
              </li>
            );
          })}
        </ul>
        <Select
          className="mt-1 max-w-full py-1!"
          aria-label={t("arrange.pin")}
          data-focus="pin"
          value=""
          disabled={pinned.length >= PRESENTATION_MAX_PINNED}
          onChange={(event) => moveTo(pin(event.target.value, null), { kind: "pinned", id: event.target.value }, "pin")}
        >
          <option value="">{t("arrange.pin")}</option>
          {arranged(data).flatMap(({ id, name, type }) =>
            type === "title" || pinned.includes(id)
              ? []
              : [
                  <option key={id} value={id}>
                    {name}
                  </option>,
                ],
          )}
        </Select>
      </div>
    </section>
  );

  const columnChoice = (column: PageColumn, key: string, onChange: (column: PageColumn) => void) => (
    <label className="flex items-center gap-2">
      <span className={note}>{t("arrange.column")}</span>
      <Select className="py-1!" data-focus={key} value={column} onChange={(event) => onChange(event.target.value as PageColumn)}>
        {PAGE_COLUMNS.map((name) => (
          <option key={name} value={name}>
            {t(COLUMN_NAMES[name])}
          </option>
        ))}
      </Select>
    </label>
  );

  const sectionCard = (section: PropertiesSection, column: PageColumn) => {
    const name = sectionName(section);
    const details = `details-${section.id}`;
    return (
      <section
        key={section.id}
        aria-label={name}
        data-section={section.id}
        className={`rounded-lg border border-neutral-200 p-2 dark:border-neutral-800 ${mark("section", section.id)} ${dragged?.id === section.id ? "opacity-50" : ""}`}
        {...dropZone("section", section.id)}
      >
        <div className="flex items-center gap-1">
          {grip({ kind: "section", id: section.id }, name)}
          <input
            value={section.title}
            maxLength={100}
            data-focus={`title-${section.id}`}
            placeholder={name}
            aria-label={t("arrange.sectionName")}
            className={`${box} min-w-0 flex-1 border-transparent! font-medium hover:border-neutral-200! focus:border-neutral-400! dark:hover:border-neutral-700!`}
            onChange={(event) => setDraft(renameSection(draft, section.id, event.target.value))}
          />
          <button
            type="button"
            aria-label={t("arrange.settings", { name })}
            title={t("arrange.settings", { name })}
            aria-expanded={open === section.id}
            aria-controls={details}
            className={iconButton}
            onClick={() => setOpen(open === section.id ? null : section.id)}
          >
            <SlidersHorizontal size={15} aria-hidden />
          </button>
        </div>
        {section.when && (
          <div className="pl-8">
            <WhenText data={known} when={section.when} />
          </div>
        )}
        {open === section.id && (
          <div id={details} className="mb-2 ml-6 space-y-3 border-l border-neutral-200 py-1 pl-3 dark:border-neutral-700">
            <div className="flex flex-wrap items-center gap-2">
              <label className="flex items-center gap-2">
                <input
                  type="checkbox"
                  className="h-4 w-4 accent-blue-600"
                  checked={section.folded}
                  onChange={(event) => setDraft(foldSection(draft, section.id, event.target.checked))}
                />
                {t("arrange.startsFolded")}
              </label>
              {columnChoice(column, `column-${section.id}`, (to) =>
                moveTo(moveSection(draft, section.id, null, to), { kind: "section", id: section.id }, `column-${section.id}`),
              )}
              {steps({ kind: "section", id: section.id })}
            </div>
            {condition(section.when, (when) => setDraft(limitSection(draft, section.id, when)))}
            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                variant="danger"
                className="px-2! py-1!"
                onClick={() => {
                  focus.current = `add-${column}`;
                  setDraft(deleteSection(draft, section.id));
                }}
              >
                {t("arrange.deleteSection")}
              </Button>
              <span className={note}>{t("arrange.deleteSectionHelp", { more: t("arrange.more") })}</span>
            </div>
          </div>
        )}
        {body(lists[sections.indexOf(section)]!.ids, section)}
      </section>
    );
  };

  /** One column of the page: its sections, and the links where they stand in it. */
  const columnCard = (column: PageColumn) => {
    const end = target?.end && target.id === column && dragged?.kind === "section";
    return (
      <section
        key={column}
        aria-label={t(COLUMN_NAMES[column])}
        data-column={column}
        className={`space-y-3 rounded-lg ${end ? "bg-blue-50 dark:bg-blue-950/40" : ""}`}
        {...dropZone("section", column, true)}
      >
        <div>
          <h3 className="font-medium">{t(COLUMN_NAMES[column])}</h3>
          {column === "side" && <p className={note}>{t("arrange.sideHelp")}</p>}
        </div>
        {sectionsIn(draft, column).map((section) => sectionCard(section, column))}
        {linkNames.length > 0 && linksIn === column && (
          <section aria-label={t("links.title")} className="rounded-lg border border-neutral-200 p-2 dark:border-neutral-800" data-links-place>
            <div className="flex flex-wrap items-center justify-between gap-2 px-1">
              <h4 className="font-medium">{t("links.title")}</h4>
              {columnChoice(column, "column-links", (to) => {
                focus.current = "column-links";
                setDraft(placeLinks(draft, to, randomId));
              })}
            </div>
            <p className={`px-1 ${note}`}>{t("links.arranged", { names: new Intl.ListFormat(intlLocale(), { type: "conjunction" }).format(linkNames) })}</p>
          </section>
        )}
        <Button
          type="button"
          variant="ghost"
          data-focus={`add-${column}`}
          disabled={sections.length >= PRESENTATION_MAX_SECTIONS}
          onClick={() => {
            const next = addSection(draft, randomId, "", column);
            focus.current = `title-${sectionsIn(next, column).at(-1)!.id}`;
            setDraft(next);
          }}
        >
          <Plus size={15} aria-hidden /> {t("arrange.addSection")}
        </Button>
        {sections.length >= PRESENTATION_MAX_SECTIONS && <p className={note}>{t("arrange.tooManySections", { count: PRESENTATION_MAX_SECTIONS })}</p>}
        {column === "side" && (sectionsIn(draft, "side").length > 0 || linksIn === "side" || pinned.length > 0) && (
          <p className={note}>{t("arrange.typedHelp")}</p>
        )}
      </section>
    );
  };

  const unfinished = conditionsOf(draft).some(({ isAnyOf }) => !isAnyOf.length);
  const tooLarge = dirty && new TextEncoder().encode(JSON.stringify(draft)).length > PRESENTATION_MAX_BYTES;
  const count = data.rows.length;

  const save = async (document: PresentationDocument | null) => {
    setBusy(true);
    setError(null);
    try {
      const saved = await api<PresentationState>(`/databases/${data.id}/presentation`, { method: "PUT", body: { baseVersion: base.version, document } });
      keepPresentation(qc, data.id, saved);
      // Its views have other columns now.
      void qc.invalidateQueries({ queryKey: dbKey(data.id) });
      onDone();
    } catch (failure) {
      // Somebody was faster: theirs is read, and the choice stands above.
      if (failure instanceof ApiError && failure.code === "presentation_changed") {
        await qc.refetchQueries({ queryKey: presentationKey(data.id), exact: true });
        setResetting(false);
      } else setError(failure);
      setBusy(false);
    }
  };

  return (
    <div ref={root} className="space-y-4 text-sm" data-arrange-page>
      <div className={`space-y-1 ${note}`}>
        <p>{t("arrange.intro", { name: pageTitle(data.title) })}</p>
        <p>{t("arrange.notSecret")}</p>
      </div>
      <span id={help} hidden>
        {t("arrange.moveHelp")}
      </span>
      <p className="sr-only" aria-live="polite">
        {said}
      </p>
      {headerCard()}
      {PAGE_COLUMNS.map(columnCard)}
      <section aria-label={t("arrange.more")} data-section="more" className="rounded-lg border border-dashed border-neutral-300 p-2 dark:border-neutral-700">
        <h3 className="px-1 font-medium">{t("arrange.more")}</h3>
        <p className={`px-1 pb-1 ${note}`}>
          {t("arrange.moreHelp")}
          {sectionsIn(draft, "side").length > 0 && ` ${t("arrange.moreInSide", { more: t("arrange.more") })}`}
        </p>
        {body(more, null)}
      </section>

      {/* In sight while the list is long. */}
      <div className="sticky -bottom-4 -mx-5 -mb-5 space-y-2 rounded-b-xl border-t border-neutral-200 bg-white px-5 py-3 dark:border-neutral-800 dark:bg-neutral-900">
        {changed && dirty && (
          <div role="alert" className="space-y-1 rounded bg-amber-50 p-2 text-amber-900 dark:bg-amber-950 dark:text-amber-200" data-arrange-changed>
            <p>{t("arrange.changed")}</p>
            <div className="flex flex-wrap gap-2">
              <Button type="button" variant="ghost" className="px-2! py-1!" onClick={() => take(state)}>
                {t("arrange.loadNewer")}
              </Button>
              <Button type="button" variant="ghost" className="px-2! py-1!" onClick={() => setBase(state)}>
                {t("arrange.keepMine")}
              </Button>
            </div>
          </div>
        )}
        {unfinished && <p role="status">{t("arrange.chooseValue")}</p>}
        {tooLarge && <p role="alert">{t("arrange.tooLarge")}</p>}
        {!resetting && <ViewEffects data={known} first={first} draft={draft} />}
        <ErrorText error={error} />
        {resetting ? (
          <div className="space-y-2">
            <p>{t("arrange.standardHelp")}</p>
            <div className="flex flex-wrap justify-end gap-2">
              <Button type="button" variant="ghost" onClick={() => setResetting(false)}>
                {t("common.cancel")}
              </Button>
              <Button type="button" variant="danger" autoFocus disabled={busy || (changed && dirty)} onClick={() => void save(null)}>
                {t("arrange.standard")}
              </Button>
            </div>
          </div>
        ) : (
          <div className="flex flex-wrap items-center justify-end gap-2">
            {base.document && (
              <Button type="button" variant="ghost" className="mr-auto" disabled={busy} onClick={() => setResetting(true)}>
                {t("arrange.standard")}
              </Button>
            )}
            <Button type="button" variant="ghost" disabled={busy} onClick={onDone}>
              {t("common.cancel")}
            </Button>
            <Button type="button" disabled={busy || !dirty || changed || unfinished || tooLarge} onClick={() => void save(draft)}>
              {t("arrange.apply", { count })}
            </Button>
          </div>
        )}
      </div>
    </div>
  );
}

/** "when Project is Web or Nibloft" */
function WhenText({ data, when }: { data: DatabaseData; when: ShowWhen }) {
  const nameOf = useValueName(data);
  const property = data.properties.find(({ id }) => id === when.propertyId);
  if (!when.isAnyOf.length) return null;
  const text =
    property && canControl(property.type)
      ? t("arrange.when", {
          name: property.name,
          values: new Intl.ListFormat(intlLocale(), { type: "disjunction" }).format(when.isAnyOf.map((value) => nameOf(property, value))),
        })
      : t("arrange.whenGone");
  return (
    <span className={`line-clamp-2 break-words ${note}`} title={text}>
      {text}
    </span>
  );
}

/** What saving does to the database's views, for each property whose condition is new or another one: before it is saved. */
function ViewEffects({ data, first, draft }: { data: DatabaseData; first: PresentationDocument; draft: PresentationDocument }) {
  const nameOf = useValueName(data);
  const changed = Object.entries(draft.properties).filter(([id, when]) => JSON.stringify(when) !== JSON.stringify(first.properties[id]));
  const preview = useQuery({
    queryKey: ["arrange-preview", data.id, changed],
    queryFn: () => api<PresentationPreview>(`/databases/${data.id}/presentation/preview`, { method: "POST", body: { document: { ...draft, layouts: [] } } }),
    enabled: changed.length > 0 && changed.every(([, when]) => when.isAnyOf.length > 0),
    // Views change too: asked again each time.
    gcTime: 0,
  }).data;
  const lines = (preview?.columns ?? []).flatMap(({ propertyId, hidden, kept }) => {
    const property = data.properties.find(({ id }) => id === propertyId);
    const when = draft.properties[propertyId];
    const controlling = data.properties.find(({ id }) => id === when?.propertyId);
    if (!property || !when || !controlling) return [];
    const values = new Intl.ListFormat(intlLocale(), { type: "disjunction" }).format(when.isAnyOf.map((value) => nameOf(controlling, value)));
    const effect = [hidden && t("arrange.hiddenInViews", { count: hidden }), kept && t("arrange.keptInViews", { count: kept, values })].filter(Boolean);
    return effect.length ? [{ id: propertyId, text: t("arrange.inViews", { name: property.name, effect: effect.join(" · ") }) }] : [];
  });
  return (
    <ul role="status" className={`max-h-24 overflow-y-auto ${note}`} hidden={!lines.length} data-view-effects>
      {lines.map(({ id, text }) => (
        <li key={id} className="break-words">
          {text}
        </li>
      ))}
    </ul>
  );
}

/** One condition: a column, and the values with which something is shown. */
function Condition({
  data,
  columns,
  when,
  onChange,
  onRows,
}: {
  data: DatabaseData;
  columns: DatabaseProperty[];
  when: ShowWhen | undefined;
  onChange: (when: ShowWhen | null) => void;
  onRows: (ids: string[]) => void;
}) {
  const property = data.properties.find(({ id }) => id === when?.propertyId);
  const usable = !!property && canControl(property.type);
  if (!columns.length && !when) return <p className={note}>{t("arrange.noColumn")}</p>;
  return (
    <div className="space-y-2" data-condition>
      <label className="flex flex-wrap items-center gap-2">
        <span className={note}>{t("arrange.condition")}</span>
        <Select
          className="min-w-0 max-w-full"
          value={when?.propertyId ?? ""}
          onChange={(event) => onChange(event.target.value ? { propertyId: event.target.value, isAnyOf: [] } : null)}
        >
          <option value="">{t("arrange.noCondition")}</option>
          {when && !columns.some(({ id }) => id === when.propertyId) && <option value={when.propertyId}>{property?.name ?? t("arrange.goneColumn")}</option>}
          {columns.map(({ id, name }) => (
            <option key={id} value={id}>
              {name}
            </option>
          ))}
        </Select>
      </label>
      {when && usable && (
        <div role="group" aria-label={`${property.name}: ${t("arrange.isAnyOf")}`}>
          <p className={`mb-1 ${note}`}>{t("arrange.isAnyOf")}</p>
          <WhenValues
            key={property.id}
            data={data}
            property={property}
            when={when}
            // Put there by somebody who can read it: it isn't lost by somebody who can't.
            fixed={(id) => !data.related[id]}
            onChange={(isAnyOf) => {
              if (property.type === "relation") onRows(isAnyOf);
              onChange({ ...when, isAnyOf });
            }}
          />
        </div>
      )}
      <p className={note}>{t("arrange.guidance")}</p>
    </div>
  );
}
