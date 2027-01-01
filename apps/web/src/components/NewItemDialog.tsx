import { useCallback, useEffect, useId, useRef, useState, type FormEvent, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from "react";
import { Link, useLocation } from "react-router-dom";
import { keepPreviousData, useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { Check, FileText, Paperclip, X } from "lucide-react";
import { offeredOptions, t, writtenCell, type CellInput, type CellValue, type DatabaseProperty, type DatabaseRow, type RelatedRow } from "@nibloft/shared";
import { listsFiles, newItemCells, templateFor, templatesFor, type NewItemDatabase, type NewItemSettings, type SimilarItem } from "@nibloft/shared/new-item";
import { holdsOne } from "@nibloft/shared/property-meanings";
import { PRODUCT_MANAGEMENT, type TrackerInfo } from "@nibloft/shared/trackers";
import { Cell } from "../database/Cell";
import { offeredIn } from "../database/offers";
import { HiddenProperties, PropertySections } from "../database/PropertySections";
import { Popover } from "../database/Popover";
import { PropertyLabel } from "../database/RowProperties";
import { useSettled } from "../database/rowSearch";
import { DatabasePluginWorkspace } from "../plugins/resourceScope";
import { api, ApiError } from "../lib/api";
import { randomId } from "../lib/browser";
import { featureOn } from "../lib/features";
import { RowGlyph } from "../lib/icons";
import { uploadImage } from "../lib/image-upload";
import type { NewItemRequest } from "../lib/newItem";
import { chosenFiles, emptyDraft, isEmptyDraft, keepFiles, openedDraft, readUse, rememberUse, saveDraft, type NewItemDraft } from "../lib/newItemDraft";
import { useRefreshPages, useWorkspaces } from "../lib/queries";
import { useSession } from "../lib/session";
import { pageTitle } from "../lib/tree";
import { path as trackerPath } from "../trackers/api";
import { toast } from "./Toasts";
import { Button, CancelButton, Modal, Select, useModalClose } from "./ui";

/**
 * "New item": one window for a row of any database. It starts from the database used last, asks for the project and the
 * type where the database has them, fills in the template that fits and shows the properties that the page of such an item
 * has. What is half written stays in this browser (lib/newItemDraft.ts). See docs/DATABASES.md, "New item from anywhere".
 */
export function NewItemDialog({ request, onClose }: { request: NewItemRequest; onClose: () => void }) {
  const userId = useSession().user?.id;
  if (!userId) return null;
  return (
    <Modal title={t("newItem.title")} onClose={onClose} wide>
      <NewItemForm userId={userId} request={request} onClose={onClose} />
    </Modal>
  );
}

/** The id the cells of the form stand for: no row has it. */
const NO_ROW = "new-item";

const field =
  "w-full rounded-md border border-neutral-300 bg-white px-3 py-2 text-sm outline-none focus:border-blue-500 focus:ring-2 focus:ring-blue-500/30 dark:border-neutral-700 dark:bg-neutral-900";

const settingsQuery = (databaseId: string) => ({
  queryKey: ["new-item", "settings", databaseId],
  queryFn: async () => (await api<{ settings: NewItemSettings }>(`/new-item/databases/${databaseId}`)).settings,
});

function NewItemForm({ userId, request, onClose }: { userId: string; request: NewItemRequest; onClose: () => void }) {
  const close = useModalClose(onClose);
  const qc = useQueryClient();
  const refresh = useRefreshPages();
  const ids = { database: useId(), template: useId(), type: useId(), project: useId() };

  const [draft, setDraft] = useState(() => openedDraft(userId, request));
  // Read by what runs later than the drawing that made it: a field commits as the form is sent.
  const latest = useRef(draft);
  const update = useCallback(
    (change: (now: NewItemDraft) => NewItemDraft) => {
      // Whatever is changed from here on is the person's own: no longer only what "Create another" took over.
      const { carried: _, ...now } = latest.current;
      latest.current = change(now);
      saveDraft(userId, latest.current);
      setDraft(latest.current);
    },
    [userId],
  );
  useEffect(() => saveDraft(userId, latest.current), [userId]);

  const databases = useQuery({
    queryKey: ["new-item", "databases"],
    queryFn: async () => (await api<{ databases: NewItemDatabase[] }>("/new-item/databases")).databases,
  });
  // The one used last is asked for at once, before the list is there.
  const [recent] = useState(() => readUse(userId).recent);
  const wanted = draft.databaseId ?? recent[0];
  const known = databases.data;
  const usable = (id: string | undefined) => !!id && !!known?.some((database) => database.id === id);
  // Where nothing was used before that can be: the work items of the space's tracker, if it has one such database. Asked once.
  const space = request.workspaceId;
  const tracked = useQuery({
    queryKey: ["new-item", "tracker", space],
    queryFn: async () => (await api<{ trackers: TrackerInfo[] }>(trackerPath(`/spaces/${space}/trackers`))).trackers,
    enabled: !!space && !!featureOn(PRODUCT_MANAGEMENT, space) && !!known && !usable(wanted) && !recent.some(usable),
    staleTime: Infinity,
    retry: false,
  });
  const items = (tracked.data ?? []).map(({ parts }) => parts.find(({ part }) => part === "items")?.database?.id).filter(usable);
  // Several trackers: none of them is "the" tracker, and the choice stays with the person.
  const offered = items.length === 1 ? items[0] : known?.[0]?.id;
  const databaseId = !known || usable(wanted) ? wanted : (recent.find(usable) ?? (tracked.isLoading ? undefined : offered));

  const read = useQuery({ ...settingsQuery(databaseId ?? ""), enabled: !!databaseId });
  const settings = read.data?.id === databaseId ? read.data : undefined;
  const leading = settings?.leading ?? {};
  const only = settings?.createIn?.length === 1 ? settings.createIn[0] : undefined;
  /** What the person chose; and the only project they may make items in. */
  const typedOf = (values: NewItemDraft["values"]) => (only && leading.project && !values[leading.project] ? { ...values, [leading.project]: [only] } : values);
  const resolved = (now: NewItemDraft) => {
    if (!settings) return null;
    const typed = typedOf(now.values);
    const templates = templatesFor(settings, typed);
    const own = now.templateId !== undefined && (now.templateId === null || templates.some(({ id }) => id === now.templateId));
    const templateId = own ? now.templateId! : templateFor(settings, typed);
    return { templates, templateId, template: templates.find(({ id }) => id === templateId), ...newItemCells(settings, templateId, typed) };
  };
  const form = resolved(draft);

  const byId = new Map(settings?.properties.map((property) => [property.id, property]));
  const textAllowed = (form?.template?.pageType ?? "document") === "document";
  // A page without a text takes files only where its layout lists them.
  const filesAllowed = !!settings && !!form && (textAllowed || listsFiles(settings.presentation, settings.properties, form.values));
  const projectValue = leading.project ? (form?.values[leading.project] as string[] | null | undefined) : undefined;
  const project = projectValue?.length === 1 ? projectValue[0] : undefined;

  const hasPeople = settings?.properties.some(({ type }) => type === "person");
  const people = useQuery({
    queryKey: ["new-item", "people", databaseId, project ?? ""],
    queryFn: async () =>
      (await api<{ people: { id: string; name: string }[] }>(`/new-item/databases/${databaseId}/people${project ? `?${new URLSearchParams({ project })}` : ""}`)).people,
    enabled: !!hasPeople,
    placeholderData: keepPreviousData,
  });
  const names = { ...settings?.people, ...Object.fromEntries((people.data ?? []).map(({ id, name }) => [id, name])) };

  const title = useSettled(draft.title.trim());
  const similar = useQuery({
    queryKey: ["new-item", "similar", databaseId, title],
    queryFn: async () => (await api<{ items: SimilarItem[] }>(`/new-item/databases/${databaseId}/similar?${new URLSearchParams({ title })}`)).items,
    enabled: !!settings && title.length >= 3,
    placeholderData: keepPreviousData,
  });
  const alike = title.length >= 3 && draft.title.trim().length >= 3 ? (similar.data ?? []) : [];

  const [files, setFiles] = useState(() => chosenFiles(userId));
  const setFile = (key: string, list: File[]) => {
    const next = { ...files, [key]: list };
    keepFiles(userId, next);
    setFiles(next);
    update((now) => ({ ...now, databaseId, files: { ...now.files, [key]: list.map(({ name }) => name) } }));
  };

  const [showHidden, setShowHidden] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const sent = useRef<{ body: string; key: string } | null>(null);
  // Where this was made from hears of the first item of it. A discarded draft is no longer from there.
  const from = useRef(request.onCreated);
  const titleInput = useRef<HTMLInputElement>(null);
  const root = useRef<HTMLFormElement>(null);

  // Gone to another page (a similar item, a linked one): the window closes, and keeps what it has.
  const location = useLocation();
  const opened = useRef(location.key);
  useEffect(() => {
    if (location.key !== opened.current) close();
  }, [location.key, close]);
  useFocusInside(root, titleInput);

  const chooseDatabase = (id: string) => {
    rememberUse(userId, { databaseId: id });
    setError(null);
    update((now) => ({ ...now, databaseId: id, templateId: undefined }));
  };

  const setValue = (property: DatabaseProperty, input: CellInput) => {
    setError(null);
    update((now) => {
      const current = resolved(now)?.values[property.id] ?? null;
      const value = writtenCell(current, input);
      const values = { ...now.values };
      // Emptied, with nothing of a template to take out: as if it had never been filled in.
      if (value === null && !settings?.templates.some(({ values: preset }) => preset[property.id] !== undefined)) delete values[property.id];
      else values[property.id] = value;
      return { ...now, databaseId, values, related: { ...now.related, ...namesOfRows(qc, property, value) } };
    });
  };

  const another = readUse(userId).another;
  const [again, setAgain] = useState(another);

  async function submit(event?: FormEvent) {
    event?.preventDefault();
    const now = latest.current;
    const next = resolved(now);
    if (!settings || !databaseId || !next || busy) return;
    if (settings.createIn && !(leading.project && (next.values[leading.project] as string[] | undefined)?.length)) return setError(t("newItem.chooseProject"));
    const named = now.title.trim();
    const attached = Object.entries(files).filter(([key, list]) => list.length && (key === "" ? filesAllowed : byId.has(key)));
    // An empty item made by a slip of the hand helps nobody.
    if (!named && !next.template?.title && !(textAllowed && now.text.trim()) && !Object.keys(next.send).length && !attached.length) {
      titleInput.current?.focus();
      return setError(t("newItem.nothing"));
    }
    const body = {
      ...(named && { title: named }),
      values: next.send,
      templateId: next.templateId,
      ...(textAllowed && now.text.trim() && { markdown: now.text, addText: true }),
    };
    const text = JSON.stringify([databaseId, body]);
    // Sent again as it was, after an answer that got lost: the same item, not a second one.
    if (sent.current?.body !== text) sent.current = { body: text, key: randomId() };
    setBusy(true);
    setError(null);
    let row: DatabaseRow;
    try {
      ({ row } = await api<{ row: DatabaseRow }>(`/databases/${databaseId}/rows`, { method: "POST", body, idempotencyKey: sent.current.key }));
    } catch (e) {
      setBusy(false);
      return setError(e instanceof ApiError || e instanceof Error ? e.message : String(e));
    }
    sent.current = null;
    const tell = from.current;
    from.current = undefined;
    void tell?.(row);
    const key = Object.values(row.keys ?? {})[0];
    const name = [key, pageTitle(row.title)].filter(Boolean).join(" ");
    const link = { label: t("capture.open"), to: `/page/${row.id}` };
    try {
      await sendFiles(databaseId, row.id, attached);
      toast({ text: t("newItem.created", { name }), link });
    } catch (e) {
      toast({ text: t("newItem.filesFailed", { name, error: e instanceof Error ? e.message : String(e) }), tone: "error", link, lasts: true });
    }
    rememberUse(userId, { databaseId, another: again });
    keepFiles(userId, {});
    setFiles({});
    const kept = [leading.project, leading.type].flatMap((id) => (id && next.values[id] !== undefined ? [[id, next.values[id]!] as const] : []));
    update((before) =>
      again
        ? { ...emptyDraft(databaseId), values: Object.fromEntries(kept), carried: true, related: before.related, templateId: before.templateId, kept: before.kept }
        : (before.kept ?? emptyDraft(databaseId)),
    );
    setBusy(false);
    void Promise.all([
      refresh(),
      qc.invalidateQueries({ queryKey: ["database", databaseId] }),
      qc.invalidateQueries({ queryKey: ["database-row"] }),
      qc.invalidateQueries({ queryKey: ["row-search"] }),
      qc.invalidateQueries({ queryKey: ["new-item"] }),
    ]);
    if (again) titleInput.current?.focus();
    else close();
  }

  // Ctrl+Enter (Cmd on a Mac) creates from anywhere in the window. The field that is being typed in commits first.
  const onKeyDown = (e: ReactKeyboardEvent) => {
    if (e.key !== "Enter" || !(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey || e.nativeEvent.isComposing) return;
    e.preventDefault();
    e.stopPropagation();
    (document.activeElement as HTMLElement | null)?.blur();
    setTimeout(() => void submit());
  };

  const editor = (property: DatabaseProperty): ReactNode => {
    const value = form!.values[property.id] ?? null;
    if (property.type === "person")
      return (
        <PersonField
          property={property}
          selected={(value as string[] | null) ?? []}
          people={people.data ?? []}
          names={names}
          onChange={(chosen) => setValue(property, chosen.length ? chosen : null)}
        />
      );
    if (property.type === "file")
      return <FilesField label={property.name} files={files[property.id] ?? []} missing={missingFiles(draft, files, property.id)} onChange={(list) => setFile(property.id, list)} />;
    return (
      <Cell
        prop={property}
        value={value}
        rowId={NO_ROW}
        // A plugin's cell asks about its database. Others would keep their edit for a row that isn't there.
        databaseId={property.type === "plugin" ? databaseId : undefined}
        people={names}
        editable
        variant="panel"
        related={{ ...settings!.related, ...draft.related }}
        {...offeredIn(property, settings!.properties, { values: form!.values })}
        onChange={(input) => setValue(property, input)}
      />
    );
  };

  const line = (property: DatabaseProperty) => (
    <div key={property.id} data-field={property.id} className="flex items-start gap-2">
      <PropertyLabel prop={property} />
      <div className="min-w-0 flex-1">{editor(property)}</div>
    </div>
  );

  const projectColumn = leading.project ? byId.get(leading.project) : undefined;
  const typeColumn = leading.type ? byId.get(leading.type) : undefined;
  const shown = form?.arranged.sections ?? [];
  // Shown on asking, like on a page. What a condition hides isn't for this item at all.
  const hidden = (form?.arranged.hidden ?? []).flatMap(({ propertyId, reason }) => (reason === "never" || reason === "empty" ? [byId.get(propertyId)!] : []));

  if (known && !known.length)
    return (
      <>
        <p className="text-sm text-neutral-500">{t("newItem.noDatabases")}</p>
        <div className="mt-4 flex justify-end">
          <CancelButton onClose={onClose} label={t("common.close")} />
        </div>
      </>
    );

  return (
    <form ref={root} data-new-item onSubmit={(e) => void submit(e)} onKeyDownCapture={onKeyDown} className="text-sm">
      <div className="mb-3 grid gap-2 sm:grid-cols-2">
        <label className="block min-w-0" htmlFor={ids.database}>
          <span className="mb-1 block text-xs text-neutral-500">{t("newItem.database")}</span>
          <DatabaseSelect id={ids.database} databases={known ?? []} value={databaseId ?? ""} onChange={chooseDatabase} />
        </label>
        {form && form.templates.length > 0 && (
          <label className="block min-w-0" htmlFor={ids.template}>
            <span className="mb-1 block text-xs text-neutral-500">{t("newItem.template")}</span>
            <Select id={ids.template} className="w-full" value={form.templateId ?? ""} onChange={(e) => update((now) => ({ ...now, databaseId, templateId: e.target.value || null }))}>
              <option value="">{t("newItem.blank")}</option>
              {form.templates.map(({ id, title, icon }) => (
                <option key={id} value={id}>
                  {[icon && !icon.includes(":") ? icon : "", pageTitle(title)].filter(Boolean).join(" ")}
                </option>
              ))}
            </Select>
          </label>
        )}
      </div>

      <DatabasePluginWorkspace.Provider value={settings?.workspaceId ?? null}>
        {form && (projectColumn || typeColumn) && (
          <div className="mb-3 space-y-0.5">
            {projectColumn &&
              (settings!.createIn ? (
                <div data-field={projectColumn.id} className="flex items-center gap-2">
                  <label htmlFor={ids.project} className="contents">
                    <PropertyLabel prop={projectColumn} />
                  </label>
                  <Select id={ids.project} className="min-w-0 flex-1" required value={project ?? ""} onChange={(e) => setValue(projectColumn, e.target.value ? [e.target.value] : null)}>
                    <option value="">{t("newItem.chooseProject")}</option>
                    {settings!.createIn.map((id) => (
                      <option key={id} value={id}>
                        {pageTitle(settings!.related[id]?.title ?? "")}
                      </option>
                    ))}
                  </Select>
                </div>
              ) : (
                line(projectColumn)
              ))}
            {typeColumn && (
              <div data-field={typeColumn.id} className="flex items-center gap-2">
                <label htmlFor={ids.type} className="contents">
                  <PropertyLabel prop={typeColumn} />
                </label>
                <Select
                  id={ids.type}
                  className="min-w-0 flex-1"
                  value={(form.values[typeColumn.id] as string | undefined) ?? ""}
                  onChange={(e) => setValue(typeColumn, e.target.value || null)}
                >
                  <option value="">{t("cell.empty")}</option>
                  {withChosen(typeColumn, offeredOptions(typeColumn, { properties: settings!.properties, values: form.values }), form.values[typeColumn.id]).map((option) => (
                    <option key={option.id} value={option.id}>
                      {option.name}
                    </option>
                  ))}
                </Select>
              </div>
            )}
          </div>
        )}

        <input
          ref={titleInput}
          className={`${field} font-medium`}
          value={draft.title}
          maxLength={500}
          aria-label={t("newItem.name")}
          placeholder={form?.template?.title || t("newItem.name")}
          onChange={(e) => {
            setError(null);
            const title = e.target.value;
            update((now) => ({ ...now, databaseId, title }));
          }}
        />
        <div aria-live="polite">
          {alike.length > 0 && (
            <div className="mt-2 rounded-md border border-amber-300 bg-amber-50 px-2 py-1.5 dark:border-amber-900 dark:bg-amber-950/40" data-similar>
              <p className="px-1 text-xs text-neutral-500">{t("newItem.similar")}</p>
              <ul>
                {alike.map((item) => (
                  <li key={item.id}>
                    <Link to={`/page/${item.id}`} className="flex items-center gap-1.5 rounded px-1 py-1 hover:underline">
                      <RowGlyph row={item} fallback={<FileText size={14} className="shrink-0 text-neutral-400" />} />
                      {item.key && <span className="shrink-0 tabular-nums text-neutral-500">{item.key}</span>}
                      <span className="truncate">{pageTitle(item.title)}</span>
                    </Link>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
        {textAllowed ? (
          <textarea
            className={`${field} mt-2 min-h-24 resize-y`}
            rows={4}
            value={draft.text}
            aria-label={t("newItem.description")}
            placeholder={form?.template ? t("newItem.descriptionBefore") : t("newItem.description")}
            onChange={(e) => {
              const text = e.target.value;
              update((now) => ({ ...now, databaseId, text }));
            }}
          />
        ) : (
          <p className="mt-2 px-2 text-xs text-neutral-500">{t(filesAllowed ? "newItem.noText" : "newItem.noTextOrFiles")}</p>
        )}

        {settings && form && (
          <div className="mt-3 space-y-0.5" aria-label={t("row.properties")}>
            <PropertySections databaseId={settings.id} sections={shown}>
              {(id) => line(byId.get(id)!)}
            </PropertySections>
            <HiddenProperties count={hidden.length} open={showHidden} onToggle={() => setShowHidden(!showHidden)}>
              {hidden.map(line)}
            </HiddenProperties>
          </div>
        )}
      </DatabasePluginWorkspace.Provider>

      {filesAllowed && (
        <div className="mt-2 flex items-start gap-2">
          <span className="w-32 shrink-0 py-1.5 text-sm text-neutral-500 sm:w-40">{t("newItem.files")}</span>
          <FilesField label={t("newItem.files")} files={files[""] ?? []} missing={missingFiles(draft, files, "")} onChange={(list) => setFile("", list)} />
        </div>
      )}

      {draft.kept && <p className="mt-3 text-xs text-neutral-500">{t("newItem.kept")}</p>}
      {read.error && !settings && <p className="mt-3 text-red-600 dark:text-red-400">{read.error.message}</p>}
      {databases.error && !known && <p className="mt-3 text-red-600 dark:text-red-400">{databases.error.message}</p>}
      {error && (
        <p role="alert" className="mt-3 text-red-600 dark:text-red-400">
          {error}
        </p>
      )}

      <div className="mt-4 flex flex-wrap items-center justify-between gap-2">
        <label className="flex items-center gap-2 py-1">
          <input type="checkbox" className="h-4 w-4 accent-blue-600" checked={again} onChange={(e) => (setAgain(e.target.checked), rememberUse(userId, { another: e.target.checked }))} />
          {t("newItem.another")}
        </label>
        <span className="ml-auto flex flex-wrap items-center justify-end gap-2">
          {!isEmptyDraft(draft) && (
            <Button
              type="button"
              variant="ghost"
              onClick={() => {
                from.current = undefined;
                keepFiles(userId, {});
                setFiles({});
                setError(null);
                update((now) => now.kept ?? emptyDraft(databaseId));
                titleInput.current?.focus();
              }}
            >
              {t("newItem.discard")}
            </Button>
          )}
          <CancelButton onClose={onClose} label={t("common.close")} />
          <Button type="submit" disabled={busy || !settings} title={/Mac|iPhone|iPad/.test(navigator.platform) ? "⌘↵" : "Ctrl ↵"}>
            {t("common.create")}
          </Button>
        </span>
      </div>
    </form>
  );
}

const withChosen = (property: DatabaseProperty, offered: NonNullable<DatabaseProperty["config"]["options"]>, value: CellValue | undefined) => {
  const chosen = property.config.options?.find(({ id }) => id === value);
  return chosen && !offered.includes(chosen) ? [...offered, chosen] : offered;
};

/** Titles and keys of the rows now in a relation cell, as far as the search for them told. */
function namesOfRows(qc: QueryClient, property: DatabaseProperty, value: CellValue): Record<string, RelatedRow> {
  const databaseId = property.config.databaseId;
  if (property.type !== "relation" || !databaseId || !Array.isArray(value)) return {};
  const found = qc
    .getQueriesData<{ rows: { id: string; title: string; icon: string | null; pageType: string; key?: string }[] }>({ queryKey: ["row-search", databaseId] })
    .flatMap(([, data]) => data?.rows ?? []);
  return Object.fromEntries(
    (value as string[]).flatMap((id) => {
      const row = found.find((one) => one.id === id);
      return row ? [[id, { title: row.title, icon: row.icon, pageType: row.pageType, databaseId, ...(row.key && { keys: { key: row.key } }) }]] : [];
    }),
  );
}

/** Uploads the chosen files to the new row, and puts each where it belongs. */
async function sendFiles(databaseId: string, rowId: string, chosen: [key: string, files: File[]][]) {
  for (const [column, files] of chosen) {
    const uploaded: { id: string; name: string }[] = [];
    for (const file of files) {
      const { attachment } = await uploadImage<{ attachment: { id: string; filename: string } }>(`/pages/${rowId}/attachments`, file);
      uploaded.push({ id: attachment.id, name: attachment.filename });
    }
    if (column) await api(`/databases/${databaseId}/rows/${rowId}`, { method: "PATCH", body: { values: { [column]: uploaded } } });
    else await api(`/new-item/pages/${rowId}/files`, { method: "POST", body: { ids: uploaded.map(({ id }) => id) } });
  }
}

const missingFiles = (draft: NewItemDraft, files: Record<string, File[]>, key: string) =>
  (draft.files[key] ?? []).filter((name) => !files[key]?.some((file) => file.name === name));

function DatabaseSelect({ id, databases, value, onChange }: { id: string; databases: NewItemDatabase[]; value: string; onChange: (id: string) => void }) {
  const workspaces = useWorkspaces().data ?? [];
  const option = ({ id, title, icon }: NewItemDatabase) => (
    <option key={id} value={id}>
      {[icon && !icon.includes(":") ? icon : "", pageTitle(title)].filter(Boolean).join(" ")}
    </option>
  );
  const spaces = [...new Set(databases.map(({ workspaceId }) => workspaceId))];
  return (
    <Select id={id} className="w-full" value={value} onChange={(e) => onChange(e.target.value)}>
      {spaces.length > 1
        ? spaces.map((space) => (
            <optgroup key={space} label={workspaces.find((one) => one.id === space)?.name ?? t("sidebar.shared")}>
              {databases.filter(({ workspaceId }) => workspaceId === space).map(option)}
            </optgroup>
          ))
        : databases.map(option)}
    </Select>
  );
}

function PersonField({
  property,
  selected,
  people,
  names,
  onChange,
}: {
  property: DatabaseProperty;
  selected: string[];
  people: { id: string; name: string }[];
  names: Record<string, string>;
  onChange: (ids: string[]) => void;
}) {
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const one = holdsOne(property);
  const closeList = useCallback(() => {
    anchor?.focus();
    setAnchor(null);
  }, [anchor]);
  return (
    <>
      <button
        type="button"
        aria-label={property.name}
        aria-haspopup="listbox"
        aria-expanded={!!anchor}
        onClick={(e) => setAnchor(anchor ? null : e.currentTarget)}
        className="flex min-h-[34px] w-full flex-wrap items-center gap-1 rounded px-2 py-1.5 text-left outline-none hover:bg-neutral-100 focus-visible:ring-2 focus-visible:ring-blue-400 dark:hover:bg-neutral-800"
      >
        {selected.length ? (
          selected.map((id) => (
            <span key={id} className="rounded-full bg-neutral-100 px-2 py-0.5 text-xs dark:bg-neutral-800">
              {names[id] ?? t("cell.unknownUser")}
            </span>
          ))
        ) : (
          <span className="text-neutral-300 dark:text-neutral-600">{t("cell.empty")}</span>
        )}
      </button>
      {anchor && (
        <Popover anchor={anchor} onClose={closeList}>
          <div role="listbox" aria-multiselectable={!one} aria-label={property.name} className="max-h-64 overflow-y-auto">
            {people.map((person, index) => (
              <button
                key={person.id}
                type="button"
                role="option"
                autoFocus={index === 0}
                aria-selected={selected.includes(person.id)}
                onClick={() => {
                  onChange(selected.includes(person.id) ? selected.filter((id) => id !== person.id) : one ? [person.id] : [...selected, person.id]);
                  if (one) closeList();
                }}
                className="flex w-full items-center justify-between rounded px-2 py-1.5 outline-none hover:bg-neutral-100 focus-visible:bg-neutral-100 dark:hover:bg-neutral-800 dark:focus-visible:bg-neutral-800"
              >
                <span className="truncate">{person.name}</span>
                {selected.includes(person.id) && <Check size={14} className="shrink-0" />}
              </button>
            ))}
          </div>
        </Popover>
      )}
    </>
  );
}

function FilesField({ label, files, missing, onChange }: { label: string; files: File[]; missing: string[]; onChange: (files: File[]) => void }) {
  const input = useRef<HTMLInputElement>(null);
  return (
    <div className="min-w-0">
      <div className="flex flex-wrap items-center gap-1">
        {files.map((file, index) => (
          <span key={`${file.name} ${index}`} className="flex max-w-full items-center gap-1 rounded bg-neutral-100 px-1.5 py-0.5 text-xs dark:bg-neutral-800">
            <span className="truncate">{file.name}</span>
            <button type="button" aria-label={t("newItem.removeFile", { name: file.name })} onClick={() => onChange(files.filter((_, at) => at !== index))} className="rounded p-0.5">
              <X size={12} />
            </button>
          </span>
        ))}
        <button
          type="button"
          aria-label={`${t("newItem.addFiles")}: ${label}`}
          onClick={() => input.current?.click()}
          className="flex items-center gap-1.5 rounded px-2 py-1.5 text-neutral-500 outline-none hover:bg-neutral-100 focus-visible:ring-2 focus-visible:ring-blue-400 dark:hover:bg-neutral-800"
        >
          <Paperclip size={14} />
          {t("newItem.addFiles")}
        </button>
        <input
          ref={input}
          type="file"
          multiple
          hidden
          data-files={label}
          onChange={(e) => {
            if (e.target.files?.length) onChange([...files, ...e.target.files].slice(0, 20));
            e.target.value = "";
          }}
        />
      </div>
      {missing.length > 0 && <p className="px-2 text-xs text-amber-700 dark:text-amber-400">{t("newItem.filesAgain", { names: missing.join(", ") })}</p>}
    </div>
  );
}

/** What of a form the keyboard reaches. */
const REACHABLE = "button:not(:disabled), input:not(:disabled):not([hidden]), select:not(:disabled), textarea:not(:disabled), a[href], [tabindex='0']";

/**
 * Keeps the keyboard in the window, with the menus it opens beside it in the page: the title has the focus at first, Tab
 * goes on from the field last used, also where a menu or a field's editor has closed, and what had the focus before gets it
 * back.
 */
function useFocusInside(root: React.RefObject<HTMLElement | null>, first: React.RefObject<HTMLElement | null>) {
  const [before] = useState(() => (typeof document === "undefined" ? null : document.activeElement));
  useEffect(() => {
    const form = root.current;
    if (!form) return;
    const dialog = form.closest<HTMLElement>("[role=dialog]") ?? form;
    let last: Element | null = null;
    const start = () => first.current?.focus();
    // Not on touch screens, where it would pop the keyboard up.
    if (window.matchMedia?.("(hover: hover)").matches) start();
    const resume = () => {
      const again = last?.matches(REACHABLE) && last.isConnected ? last : last?.closest("[data-field]")?.querySelector(REACHABLE);
      if (again instanceof HTMLElement) again.focus();
      else start();
    };
    const inside = (target: Element) => dialog.contains(target) || !!target.closest(".nt-pop, .nt-plugin-dialog");
    const onFocus = (e: FocusEvent) => {
      const target = e.target as Element;
      // The field of the editor that has the focus, to return to once that editor is gone.
      if (dialog.contains(target)) last = target.closest("[data-field] [tabindex='0']") ?? target;
      else if (!inside(target)) resume();
    };
    const onTab = (e: KeyboardEvent) => {
      if (e.key !== "Tab" || (document.activeElement && document.activeElement !== document.body)) return;
      e.preventDefault();
      resume();
    };
    if (form.contains(document.activeElement)) last = document.activeElement;
    document.addEventListener("focusin", onFocus);
    document.addEventListener("keydown", onTab);
    return () => {
      document.removeEventListener("focusin", onFocus);
      document.removeEventListener("keydown", onTab);
      // Back to what it was opened from, unless something else has taken the focus meanwhile.
      queueMicrotask(() => {
        if (before instanceof HTMLElement && before.isConnected && (!document.activeElement || document.activeElement === document.body)) before.focus();
      });
    };
  }, [root, first, before]);
}
