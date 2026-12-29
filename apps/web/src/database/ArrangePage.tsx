import { useEffect, useId, useLayoutEffect, useRef, useState, type DragEvent, type KeyboardEvent, type ReactNode } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowDown, ArrowUp, GripVertical, Plus, SlidersHorizontal } from "lucide-react";
import { intlLocale, t, type DatabaseData, type DatabaseProperty } from "@nibloft/shared";
import {
  addSection,
  arrangedSections,
  controllingColumns,
  controlsSomething,
  deleteSection,
  foldSection,
  limitProperty,
  limitSection,
  moveProperty,
  moveSection,
  renameSection,
  showProperty,
  startDocument,
  stepProperty,
  stepSection,
  unplaced,
  withoutColumns,
  type Step,
} from "@nibloft/shared/arrange-page";
import { isLinkColumn } from "@nibloft/shared/link-kinds";
import { conditionsOf } from "@nibloft/shared/narrow-database";
import type { PropertiesSection } from "@nibloft/shared/page-arrangement";
import {
  PRESENTATION_MAX_BYTES,
  PRESENTATION_MAX_SECTIONS,
  PROPERTY_SHOW,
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
import { useUserDirectory } from "../lib/queries";
import { pageTitle } from "../lib/tree";
import { rowName } from "./Filters";
import { dbKey, useDatabase } from "./hooks";
import { PropertyIcon } from "./icons";
import { OptionChip } from "./OptionPicker";
import { keepPresentation, presentationKey, wholePresentation } from "./presentation";
import { sectionName } from "./PropertySections";
import { ReadState } from "./ReadState";
import { RowsPicker } from "./RowFilter";

const MAX_VALUES = 500;
const box = "rounded border border-neutral-200 bg-transparent px-2 py-1.5 outline-none focus:border-neutral-400 dark:border-neutral-700 dark:bg-neutral-900";
const iconButton =
  "flex shrink-0 items-center justify-center rounded p-1.5 text-neutral-500 hover:bg-neutral-100 disabled:opacity-30 aria-expanded:bg-neutral-100 dark:hover:bg-neutral-800 dark:aria-expanded:bg-neutral-800";
const note = "text-xs text-neutral-500";

/**
 * "Customise page": the order, sections and conditions on the pages of all rows of a database, for people who may change its
 * structure. Everything stays here until it is saved, as one document. Its steps are `arrange-page` in packages/shared.
 */
export default function ArrangePage({ databaseId, onClose }: { databaseId: string; onClose: () => void }) {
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

/** The columns the editor arranges. Those of links stand in the section "Links", which has its place under them all. */
const arranged = ({ properties }: DatabaseData) => properties.filter((property) => !isLinkColumn(property));
const without = (document: PresentationDocument | null, data: DatabaseData) => {
  const links = new Set(data.properties.filter(isLinkColumn).map(({ id }) => id));
  return document ? withoutColumns(document, (id) => links.has(id)) : startDocument(arranged(data), randomId);
};

type Dragged = { kind: "property" | "section"; id: string };
/** Where it would land: beside a property or section, or at the end of a section ("" is "More"). */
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

  const moveTo = (next: PresentationDocument, moved: Dragged, focused?: string) => {
    if (next === draft) return;
    focus.current = focused ?? null;
    setDraft(next);
    if (moved.kind === "property") {
      const list = placed(next).find(({ ids }) => ids.includes(moved.id))!;
      const position = list.ids.indexOf(moved.id) + 1;
      setSaid(t("arrange.moved", { name: properties.get(moved.id)!.name, section: list.name, position, count: list.ids.length }));
    } else {
      const all = arrangedSections(next);
      const at = all.findIndex(({ id }) => id === moved.id);
      setSaid(t("arrange.moved", { name: sectionName(all[at]!), section: t("arrange.section"), position: at + 1, count: all.length }));
    }
  };
  const step = (moved: Dragged, by: Step, focused: string) =>
    moveTo(moved.kind === "section" ? stepSection(draft, moved.id, by) : stepProperty(draft, arranged(data), moved.id, by), moved, focused);

  const drop = () => {
    if (!dragged || !target) return;
    if (dragged.kind === "section") {
      const ids = sections.map(({ id }) => id);
      const before = target.after ? (ids[ids.indexOf(target.id) + 1] ?? null) : target.id;
      moveTo(moveSection(draft, dragged.id, before), dragged);
    } else if (target.end) {
      moveTo(moveProperty(draft, dragged.id, target.id || null), dragged);
    } else {
      const at = lists.findIndex(({ ids }) => ids.includes(target.id));
      const ids = lists[at]!.ids;
      const before = target.after ? (ids[ids.indexOf(target.id) + 1] ?? null) : target.id;
      moveTo(moveProperty(draft, dragged.id, sections[at]?.id ?? null, before), dragged);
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
  const mark = (id: string) =>
    target && dragged && !target.end && target.id === id && dragged.id !== id
      ? target.after
        ? "shadow-[0_2px_0_0_var(--color-blue-500)]"
        : "shadow-[0_-2px_0_0_var(--color-blue-500)]"
      : "";
  const grip = (moved: Dragged, name: string) => (
    <span
      role="button"
      tabIndex={0}
      draggable
      data-focus={`grip-${moved.id}`}
      aria-label={t("arrange.move", { name })}
      aria-describedby={help}
      title={t("arrange.moveHelp")}
      className="flex shrink-0 cursor-grab rounded p-1 text-neutral-400 outline-none hover:text-neutral-700 focus-visible:ring-2 focus-visible:ring-neutral-400/60 dark:hover:text-neutral-200"
      onKeyDown={(event: KeyboardEvent) => {
        if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
        event.preventDefault();
        step(moved, event.key === "ArrowUp" ? -1 : 1, `grip-${moved.id}`);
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
  const steps = (moved: Dragged) =>
    ([-1, 1] as const).map((by) => {
      const next = moved.kind === "section" ? stepSection(draft, moved.id, by) : stepProperty(draft, arranged(data), moved.id, by);
      const key = `${by < 0 ? "up" : "down"}-${moved.id}`;
      return (
        <Button
          key={key}
          type="button"
          variant="ghost"
          className="px-2! py-1!"
          data-focus={key}
          // Not disabled, which would lose the focus at the end of the way.
          aria-disabled={next === draft || undefined}
          onClick={() => step(moved, by, key)}
        >
          {by < 0 ? <ArrowUp size={14} aria-hidden /> : <ArrowDown size={14} aria-hidden />}
          {t(by < 0 ? "arrange.moveUp" : "arrange.moveDown")}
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
      <li key={id} data-property={id} className={`rounded py-0.5 ${mark(id)} ${dragged?.id === id ? "opacity-50" : ""}`} {...dropZone("property", id)}>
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
      {sections.map((section, index) => {
        const name = sectionName(section);
        const details = `details-${section.id}`;
        return (
          <section
            key={section.id}
            aria-label={name}
            data-section={section.id}
            className={`rounded-lg border border-neutral-200 p-2 dark:border-neutral-800 ${mark(section.id)} ${dragged?.id === section.id ? "opacity-50" : ""}`}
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
                  {steps({ kind: "section", id: section.id })}
                </div>
                {condition(section.when, (when) => setDraft(limitSection(draft, section.id, when)))}
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    type="button"
                    variant="danger"
                    className="px-2! py-1!"
                    onClick={() => {
                      focus.current = "add";
                      setDraft(deleteSection(draft, section.id));
                    }}
                  >
                    {t("arrange.deleteSection")}
                  </Button>
                  <span className={note}>{t("arrange.deleteSectionHelp", { more: t("arrange.more") })}</span>
                </div>
              </div>
            )}
            {body(lists[index]!.ids, section)}
          </section>
        );
      })}
      <div>
        <Button
          type="button"
          variant="ghost"
          data-focus="add"
          disabled={sections.length >= PRESENTATION_MAX_SECTIONS}
          onClick={() => {
            const next = addSection(draft, randomId);
            focus.current = `title-${arrangedSections(next).at(-1)!.id}`;
            setDraft(next);
          }}
        >
          <Plus size={15} aria-hidden /> {t("arrange.addSection")}
        </Button>
        {sections.length >= PRESENTATION_MAX_SECTIONS && <p className={note}>{t("arrange.tooManySections", { count: PRESENTATION_MAX_SECTIONS })}</p>}
      </div>
      <section aria-label={t("arrange.more")} data-section="more" className="rounded-lg border border-dashed border-neutral-300 p-2 dark:border-neutral-700">
        <h3 className="px-1 font-medium">{t("arrange.more")}</h3>
        <p className={`px-1 pb-1 ${note}`}>{t("arrange.moreHelp")}</p>
        {body(more, null)}
      </section>
      {linkNames.length > 0 && (
        <section aria-label={t("links.title")} className="rounded-lg border border-neutral-200 p-2 dark:border-neutral-800" data-links-place>
          <h3 className="px-1 font-medium">{t("links.title")}</h3>
          <p className={`px-1 ${note}`}>{t("links.arranged", { names: new Intl.ListFormat(intlLocale(), { type: "conjunction" }).format(linkNames) })}</p>
        </section>
      )}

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

function useValueName(data: DatabaseData) {
  const users = useUserDirectory();
  return (property: DatabaseProperty, value: string): string => {
    switch (property.type) {
      case "relation":
        return rowName(value, data);
      case "person":
        return users.data?.find(({ id }) => id === value)?.name ?? data.people[value] ?? t("cell.unknownUser");
      case "checkbox":
        return t(value === "true" ? "arrange.checked" : "arrange.unchecked");
      default:
        return property.config.options?.find(({ id }) => id === value)?.name ?? t("arrange.goneValue");
    }
  };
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
          <Values
            key={property.id}
            data={data}
            property={property}
            when={when}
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

function Values({
  data,
  property,
  when: { propertyId, isAnyOf },
  onChange,
}: {
  data: DatabaseData;
  property: DatabaseProperty;
  when: ShowWhen;
  onChange: (values: string[]) => void;
}) {
  const users = useUserDirectory(property.type === "person").data ?? [];
  const nameOf = useValueName(data);
  if (property.type === "relation")
    return (
      <RowsPicker
        data={data}
        prop={property}
        filter={{ propertyId, operator: "contains", rowIds: isAnyOf }}
        max={MAX_VALUES}
        // Put there by somebody who can read it: it isn't lost by somebody who can't.
        fixed={(id) => !data.related[id]}
        onChange={({ rowIds = [] }) => onChange(rowIds)}
      />
    );
  const toggle = (value: string) => onChange(isAnyOf.includes(value) ? isAnyOf.filter((entry) => entry !== value) : [...isAnyOf, value]);
  const options = property.config.options ?? [];
  const all: { value: string; label: ReactNode }[] =
    property.type === "checkbox"
      ? ["true", "false"].map((value) => ({ value, label: nameOf(property, value) }))
      : property.type === "person"
        ? users.map(({ id, name }) => ({ value: id, label: name }))
        : options.map((option) => ({ value: option.id, label: <OptionChip option={option} status={property.type === "status"} /> }));
  // Those of people who left and of options deleted since stay until they are taken off.
  const others = isAnyOf.filter((value) => !all.some((entry) => entry.value === value)).map((value) => ({ value, label: nameOf(property, value) }));
  return (
    <div className="flex max-h-48 flex-wrap gap-1 overflow-y-auto p-0.5">
      {[...all, ...others].map(({ value, label }) => (
        <label
          key={value}
          className={`flex max-w-full cursor-pointer items-center gap-1.5 rounded-md border px-2 py-1 ${isAnyOf.includes(value) ? "border-blue-500 bg-blue-50 dark:bg-blue-950/40" : "border-neutral-200 dark:border-neutral-700"}`}
        >
          <input
            type="checkbox"
            className="accent-blue-600"
            checked={isAnyOf.includes(value)}
            disabled={!isAnyOf.includes(value) && isAnyOf.length >= MAX_VALUES}
            onChange={() => toggle(value)}
          />
          <span className="min-w-0 truncate">{label}</span>
        </label>
      ))}
    </div>
  );
}
