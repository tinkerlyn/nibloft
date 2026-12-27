import { visibleCommand } from "../../policy/pending";
import { seedDocument } from "../../document/drafts";
import { seedSurface } from "../../ink/sync/create";
import { changeButtonForm, FormError, formPayload, type FormEdit } from "../../forms/admin/draft";
import { canConfigureForms } from "../../forms/admin/projection";
import { readPresentation, writePresentation } from "../presentation/document";
import { isViewCommand, viewField, viewIntent, type ViewCommand } from "../view-config/command";
import { writeView, type ViewAction } from "../view-config/writes";
import { COMPUTED_TYPES, holdsOne, valueSchema, type DatabaseProperty, type PropertiesView } from "../../reuse/database";
import type { PresentationDocument } from "../../reuse/presentation";
import { readRowProperties } from "./rowProperties";

const optionColors = ["gray", "brown", "orange", "yellow", "green", "blue", "purple", "pink", "red"] as const;
import { ConnectionError } from "../../connection/errors";
import type { Replica, Task, WriteTransaction } from "../../storage";
import type { SyncEngine } from "../../sync/engine";
import { equalValue, type FieldValue } from "../../sync/editValues";
import type { CommandDraft, LocalEffect, NotSent, PageFrame, RevisionObservation, RowCommandWrite } from "../../sync/types";
import { visibleReceiptTarget } from "../../sync/view";
import { canConfigureProperties, canWriteProperties, readPropertyChoices } from "../schema/choices";
import {
  maxProperties,
  parsePropertyInput,
  PropertyEditError,
  propertyChoicesPermit,
  propertyDefinition,
  schemaTypes,
  type EditablePropertyType,
  optionPropertyTypes,
} from "../schema/definition";
import { projectProperties, propertyEntries } from "../schema/projection";
import type { CellDraftSlot } from "../cells/core/drafts";
import { overlayRow, pending, rowCommands, rowCreates, sameCell } from "./overlay";
import type { PluginCatalog } from "../../plugins/fallback/catalog";
import { canWritePluginCell } from "../../plugins/registry";
import { RatingConflict } from "../../plugins/rating/conflict";
import { DatabaseReplica, frameBodies, frameKey, readableProjection, selectionFromKey, type RefreshGuard, type ProjectionState } from "./replica";
import { ViewMemberships } from "./membership";
import { PeopleDirectories } from "./people";
import { readRelationChoices, type RelationQuery } from "./relationChoices";
import { selectionKey } from "./selection";
import type { CellEdits, DatabaseSchema, DatabaseSelection, DatabaseTransport, RelatedRowDraft, RowCreate, RowFrame } from "./types";
import { DatabaseView, type RowTitle, type ViewOptions } from "./view";

export type { DatabaseSelection, DatabaseTransport, ViewChange, ViewInfo, ViewRow, ViewWindow, CellMark, RelatedRowDraft, RowCreate, CellEdits } from "./types";
export type { ViewOptions, ViewWork } from "./view";

type Dependencies = {
  accountId: string;
  sync: Pick<SyncEngine, "enqueue" | "readNotSent"> &
    Partial<
      Pick<SyncEngine, "supportsPropertyCommands" | "propertyRevision" | "propertyRevisionReader" | "enqueueViews" | "enqueuePresentation" | "discardNotSent" | "enqueueRelatedRows">
    >;
  transport: DatabaseTransport;
  now?: () => number;
  canRead?: () => boolean;
  offlineNotebook?: () => boolean;
  refreshWhileOnline?: () => boolean;
  cellDraft?: (databaseId: string, rowId: string, propertyId: string) => CellDraftSlot;
  plugins?: () => PluginCatalog | undefined;
};
type WriteCheck = (tx: WriteTransaction, current: ProjectionState) => Task<void> | void;

/** A cell changed between reading it and queueing an edit based on it. Read it again and retry. */
export class CellChanged extends Error {
  constructor() {
    super("The cell changed. Read it again.");
    this.name = "CellChanged";
  }
}

function writable(schema: DatabaseSchema) {
  return schema.role === "full" || schema.role === "editor";
}

function cleanValues(properties: DatabaseProperty[], input: CellEdits): CellEdits {
  const values: CellEdits = {};
  for (const [id, value] of Object.entries(input)) {
    const prop = properties.find((p) => p.id === id);
    if (!prop || COMPUTED_TYPES.includes(prop.type)) throw new Error("This property cannot be edited.");
    const parsed = valueSchema(prop.type).parse(value);
    if ((prop.type === "select" || prop.type === "status") && parsed !== null && !prop.config.options?.some((option) => option.id === parsed)) {
      throw new Error("This option is no longer available.");
    }
    if (prop.type === "multi_select" && Array.isArray(parsed) && parsed.some((value) => !prop.config.options?.some((option) => option.id === value))) {
      throw new Error("This option is no longer available.");
    }
    values[id] =
      (parsed === "" && prop.type !== "title") || (Array.isArray(parsed) && !parsed.length)
        ? null
        : Array.isArray(parsed) && prop.type !== "file"
          ? [...new Set(parsed as string[])]
          : parsed;
  }
  return values;
}

/** One model per signed-in account. Consumers close the view handles they open. */
export class DatabaseModel {
  private readonly replica: Replica;
  private readonly dependencies: Dependencies;
  private readonly data: DatabaseReplica;
  readonly canRead: () => boolean;
  /** The person picker's directory per followed database (archive issue 270). */
  readonly people: PeopleDirectories;
  /** Rows and order of the saved views this iPad cannot evaluate itself, from the server (archive issue 246). */
  readonly memberships: ViewMemberships;
  private readonly views = new Set<DatabaseView>();
  private readonly running = new Map<string, {
    controller: AbortController;
    result: ReturnType<DatabaseReplica["refresh"]>;
    guard?: RefreshGuard;
    cancelled?: boolean;
  }>();
  private instant: number | undefined;
  private readonly viewing = new Map<string, number>();
  private readonly activeSelections = () => [...this.viewing.keys()];

  constructor(replica: Replica, dependencies: Dependencies) {
    this.replica = replica;
    this.dependencies = dependencies;
    this.data = new DatabaseReplica(replica, dependencies.transport, () =>
      this.supportsPropertyCommands() ? dependencies.sync.propertyRevisionReader?.bind(dependencies.sync) : undefined,
    );
    this.canRead = () => dependencies.canRead?.() ?? true;
    this.people = new PeopleDirectories(replica, dependencies.transport, this.canRead, () => (dependencies.now ?? Date.now)());
    this.memberships = new ViewMemberships(replica, dependencies.transport, this.canRead, () => (dependencies.now ?? Date.now)());
  }

  downloadAdapter() {
    return this.data.downloadAdapter();
  }

  follow(selection: DatabaseSelection) {
    return this.data.follow(selection);
  }

  cellDraft(selection: DatabaseSelection, rowId: string, propertyId: string) {
    return this.dependencies.cellDraft?.(selection.databaseId, rowId, propertyId);
  }

  setRowPropertiesView(selection: DatabaseSelection, rowId: string, workspaceId: string, view: PropertiesView) {
    const { replica, canRead } = this;
    return replica.write(function* (tx) {
      const state = yield* readableProjection(tx, selectionKey(selection));
      if (!state || replica.restoredFromBackup || !canRead() || (selection.rowId && selection.rowId !== rowId)) {
        throw new Error("The database is unavailable.");
      }
      const frames = yield* frameBodies(tx, state.key, ["schema", frameKey("row", rowId)]);
      const schema = frames.find((entry) => entry.type === "schema");
      const current = schema && (yield* readRowProperties(tx, schema, rowId));
      if (!current?.canChange || current.workspaceId !== workspaceId) throw new Error("The database access changed.");
      if (!frames.some((frame) => frame.type === "row")) {
        const overlays = yield* rowCommands(tx, selection.databaseId, state, [rowId]);
        if (!rowCreates(overlays).length) throw new Error("The row is unavailable.");
      }
      if (current.view === view) return;
      yield* tx.run(
        { table: "database_row_properties", key: selection.databaseId },
        `INSERT INTO database_row_properties(workspace_id, database_id, view) VALUES (?, ?, ?)
         ON CONFLICT(database_id, workspace_id) DO UPDATE SET view = excluded.view`,
        [workspaceId, selection.databaseId, view],
      );
    });
  }

  /** Keep a mounted editor's source until its final commit has reached the journal. */
  protectViewing(selection: DatabaseSelection): () => void {
    const key = selectionKey(selection);
    this.viewing.set(key, (this.viewing.get(key) ?? 0) + 1);
    let retained = true;
    return () => {
      if (!retained) return;
      retained = false;
      const count = this.viewing.get(key)! - 1;
      if (count) this.viewing.set(key, count);
      else this.viewing.delete(key);
      void this.data
        .releaseViewing(key, this.activeSelections)
        .then((keys) => this.cancelEvicted(keys))
        .catch(() => undefined);
    };
  }

  async retainForViewing(selection: DatabaseSelection): Promise<() => void> {
    const release = this.protectViewing(selection);
    try {
      await this.data.followForViewing(selection);
      return release;
    } catch (error) {
      release();
      throw error;
    }
  }

  private cancelEvicted(keys: readonly string[]) {
    for (const key of keys) {
      if (!this.viewing.has(key)) this.cancelRefresh(selectionFromKey(key));
    }
  }

  /** A tap is valid only for this catalog, pane and account. A row may be
   * absent from the catalog when the database itself grants access. */
  async loadForViewing(selection: DatabaseSelection, controller: AbortController, allowed: (replica: Replica) => boolean) {
    const { databaseId, rowId } = selection;
    if (selection.owner || !this.canRead() || this.replica.restoredFromBackup || controller.signal.aborted) return "superseded";
    let catalogRevision = 0;
    const stop = this.replica.subscribe(({ changes }) => {
      if (changes.some(({ table }) => table === "sync_catalog")) catalogRevision++;
      if (changes.some(({ table, key }) =>
        table === "sync_recovery" || (table === "sync_catalog" && key === "reset") ||
        (table === "download_settings" && (!key || key === "reset")) ||
        (table === "sync_frames" && (!key || key === "page:" + databaseId || (rowId && key === "page:" + rowId)))
      )) controller.abort();
    });
    let release: (() => void) | undefined;
    try {
      const read = await this.data.foregroundRead(
        selection,
        controller,
        () => this.canRead() && allowed(this.replica),
        () => catalogRevision,
      );
      if (!read) return "unavailable";
      read.check();
      // Keep the requested selection through publication, even from a row inspector.
      release = await this.retainForViewing(selection);
      read.check();
      return await this.refreshForViewing(selection, read);
    } finally {
      stop();
      release?.();
    }
  }

  async refreshForViewing(selection: DatabaseSelection, foreground?: RefreshGuard) {
    const result = await this.startRefresh(selection, false, foreground);
    if (result === "current") this.cancelEvicted(await this.data.trimViewing(this.activeSelections));
    return result;
  }

  unfollow(selection: DatabaseSelection) {
    this.cancelRefresh(selection);
    return this.data.unfollow(selection);
  }

  refresh(selection: DatabaseSelection, renewViewRevisions = false): ReturnType<DatabaseReplica["refresh"]> {
    return this.startRefresh(selection, renewViewRevisions);
  }

  private async startRefresh(selection: DatabaseSelection, renewViewRevisions: boolean, guard?: RefreshGuard): ReturnType<DatabaseReplica["refresh"]> {
    if (!this.canRead() || guard?.controller?.signal.aborted) return "superseded";
    const key = selectionKey(selection);
    const running = this.running.get(key);
    if (running) {
      // Share a successful pull, but a cancelled pane or expired pin cannot
      // cancel another caller's independent authorization. A revision-only
      // recovery also cannot satisfy a request for the projection itself.
      let interrupted = false;
      let result: Awaited<typeof running.result>;
      try {
        result = await running.result;
        interrupted = result === "superseded" && running.controller.signal.aborted;
      } catch (error) {
        if (!(error instanceof ConnectionError && error.code === "cancelled")) throw error;
        interrupted = true;
        result = "superseded";
      }
      if (running.cancelled || guard?.controller?.signal.aborted) return "superseded";
      const needsProjection = running.guard?.retry && !guard?.retry;
      if (renewViewRevisions || needsProjection || (interrupted && running.guard)) {
        return this.startRefresh(selection, renewViewRevisions, guard);
      }
      return result;
    }
    const controller = guard?.controller ?? new AbortController();
    const result = this.data
      .refresh(selection, controller.signal, renewViewRevisions, guard)
      .then(async (outcome) => {
        // A current projection: read the lists of its saved views this iPad cannot order. Their failure leaves the
        // projection current; the views then say they are not exact.
        if (outcome === "current" && !controller.signal.aborted) await this.memberships.refresh(selection, controller.signal).catch(() => undefined);
        return outcome;
      })
      .finally(() => {
        if (this.running.get(key)?.controller === controller) this.running.delete(key);
      });
    this.running.set(key, { controller, result, guard });
    return result;
  }

  cancelRefresh(selection: DatabaseSelection): void {
    const key = selectionKey(selection);
    const running = this.running.get(key);
    if (running) {
      running.cancelled = true;
      running.controller.abort();
      this.running.delete(key);
    }
  }

  async refreshFollowed(): Promise<void> {
    if (!this.canRead()) return;
    const allowed = () => this.canRead() && (this.dependencies.refreshWhileOnline?.() ?? true);
    for await (const { selection, trim, guard } of this.data.periodicRefreshes(allowed, this.dependencies.now ?? Date.now)) {
      try {
        const result = await this.startRefresh(selection, false, guard);
        if (trim && result === "current") this.cancelEvicted(await this.data.trimViewing(this.activeSelections));
      } catch {
        // This selection can retry on the next pass. It must not starve other followed pages.
      }
    }
  }

  openView(selection: DatabaseSelection, options: ViewOptions = {}) {
    const view = new DatabaseView(
      this.replica,
      selection,
      options,
      () => (this.instant ??= (this.dependencies.now ?? Date.now)()),
      this.dependencies.accountId,
      this.canRead,
      this.viewCommandsAvailable,
    );
    this.views.add(view);
    return {
      read: view.read.bind(view),
      editorOptions: view.editorOptions.bind(view),
      readRow: view.readRow.bind(view),
      readRowWindow: view.readRowWindow.bind(view),
      indexOf: view.indexOf.bind(view),
      setFolded: view.setFolded.bind(view),
      subscribe: view.subscribe.bind(view),
      get lastWork() {
        return view.lastWork;
      },
      close: () => {
        view.close();
        this.views.delete(view);
      },
    };
  }

  observeRowTitle(databaseId: string, rowId: string, receive: (title: RowTitle) => void, scoped = false): () => void {
    const selection = scoped ? { databaseId, rowId } : { databaseId };
    const view = new DatabaseView(this.replica, selection, { rowPageId: rowId }, Date.now, this.dependencies.accountId, this.canRead, () => false);
    const stop = view.observeRowTitle(rowId, receive);
    return () => {
      stop();
      view.close();
    };
  }

  setClock(at = (this.dependencies.now ?? Date.now)()): void {
    if (!Number.isFinite(at)) throw new RangeError("Invalid database clock.");
    if (at === this.instant) return;
    this.instant = at;
    for (const view of this.views) view.clockChanged();
  }

  async readRelationChoices(selection: DatabaseSelection, propertyId: string, query: RelationQuery = {}) {
    if (!this.canRead() || this.replica.restoredFromBackup) return;
    const result = await this.replica.readSnapshot((tx) => readRelationChoices(tx, selection, propertyId, query));
    if (this.canRead()) return result;
  }

  subscribeRelationChoices(listener: () => void) {
    return this.replica.subscribe(({ changes }) => {
      if (changes.some(({ table }) => ["database_frames", "database_selections", "sync_catalog", "sync_frames", "sync_recovery"].includes(table))) listener();
    });
  }

  async readWriteFailures(selection: DatabaseSelection) {
    if (!this.canRead()) return [];
    const key = selectionKey(selection);
    const items = (await this.dependencies.sync.readNotSent()).filter(
      ({ command }) =>
        (command.type === "row.create" || command.type === "row.setCells") &&
        command.payload.databaseId === selection.databaseId &&
        (!selection.rowId || command.payload.id === selection.rowId),
    );
    if (!items.length || !this.canRead() || this.replica.restoredFromBackup) return [];
    const props = await this.replica.readSnapshot(function* (tx) {
      if (!(yield* readableProjection(tx, key))) return new Map<string, DatabaseProperty>();
      const [schema] = yield* frameBodies(tx, key, ["schema"]);
      return new Map(schema?.type === "schema" ? schema.properties.map((prop) => ["p:" + prop.id, prop]) : []);
    });
    if (!this.canRead()) return [];
    return items.map((item) => {
      const properties = Object.fromEntries(
        Object.keys(item.values).flatMap((key) => {
          const prop = props.get(key);
          return prop ? [[key, prop]] : [];
        }),
      );
      return {
        ...item,
        properties,
        propertyNames: Object.fromEntries(Object.entries(properties).map(([field, prop]) => [field, prop.name])),
      };
    });
  }

  supportsPropertyCommands() {
    return this.dependencies.sync.supportsPropertyCommands?.() === true;
  }

  private *schemaSource(tx: Parameters<typeof readableProjection>[0], selection: DatabaseSelection) {
    if (selection.owner || selection.rowId || !this.canRead() || !this.supportsPropertyCommands() || this.replica.restoredFromBackup) return;
    const state = yield* readableProjection(tx, selectionKey(selection));
    if (!state?.session || !state.generation) return;
    const [frame] = yield* frameBodies(tx, state.key, ["schema"]);
    const [catalog] = yield* tx.all<{ frame: string }>("SELECT frame FROM sync_frames WHERE key = ?", ["page:" + selection.databaseId]);
    if (frame?.type !== "schema" || !canConfigureProperties(selection, frame) || !canWriteProperties(catalog && (JSON.parse(catalog.frame) as PageFrame)))
      return;
    const entries = yield* propertyEntries(tx, selection.databaseId, state);
    const schema = { ...frame, properties: projectProperties(frame.properties, entries) };
    return { state, schema, stored: frame, entries, context: { session: state.session, generation: state.generation } };
  }

  async readForms(selection: DatabaseSelection) {
    const source = await this.replica.readSnapshot((tx) => this.schemaSource(tx, selection));
    if (!source || !this.canRead() || !canConfigureForms(selection, source.schema)) return;
    return {
      properties: source.schema.properties.filter(({ type }) => type === "button"),
      canCreate: source.schema.properties.length < maxProperties,
    };
  }

  subscribeForms(listener: () => void) {
    return this.replica.subscribe(({ changes }) => {
      if (
        changes.some(({ table }) => ["database_frames", "database_selections", "sync_catalog", "sync_frames", "sync_recovery", "sync_outbox"].includes(table))
      )
        listener();
    });
  }

  async changeForm(selection: DatabaseSelection, edit: FormEdit) {
    const existing = edit.kind === "update" ? edit.expected : undefined;
    const { name, config } = formPayload(edit, existing);
    try {
      await this.saveProperty(selection, edit.id, "button", { type: "button", name: name ?? existing?.name, config }, existing);
    } catch (error) {
      if (!(error instanceof PropertyEditError)) throw error;
      const keys = { unavailable: "mobileForm.unavailable", changed: "mobileForm.changed", base: "mobileForm.refresh", limit: "mobileForm.limit" } as const;
      throw new FormError(keys[error.reason]);
    }
  }

  async schemaChoices(selection: DatabaseSelection) {
    const readSource = (tx: Parameters<typeof readableProjection>[0]) => this.schemaSource(tx, selection);
    const choices = await this.replica.readSnapshot(function* (tx) {
      const source = yield* readSource(tx);
      return source ? yield* readPropertyChoices(tx, source.state, source.stored) : undefined;
    });
    if (this.canRead()) return choices;
  }

  async schemaRevision(selection: DatabaseSelection, property: DatabaseProperty) {
    const proof = await this.dependencies.sync.propertyRevision?.(selection.databaseId, property.id);
    return proof && equalValue(proof.target.fields.property?.value, propertyDefinition(property) as FieldValue) ? proof : undefined;
  }

  async saveProperty(
    selection: DatabaseSelection,
    id: string,
    type: EditablePropertyType,
    input: unknown,
    existing?: DatabaseProperty,
    proof?: RevisionObservation,
    supersedes?: string,
  ) {
    if (existing && existing.type !== type) throw new PropertyEditError("changed", "The property changed.");
    const parsed = parsePropertyInput(input, type, existing);
    const revision = proof?.target.fields.property;
    if (!parsed || (existing && proof && (!revision || proof.target.id !== id || !equalValue(revision.value, propertyDefinition(existing))))) {
      throw new PropertyEditError("base", "The property edit has no matching base.");
    }
    const value = parsed;
    const readSource = (tx: Parameters<typeof readableProjection>[0]) => this.schemaSource(tx, selection);
    const target = { id, databaseId: selection.databaseId };
    function* plan(tx: Parameters<typeof readableProjection>[0]) {
      const source = yield* readSource(tx);
      if (!source || (type === "button" && !source.schema.database)) {
        throw new PropertyEditError("unavailable", "This database does not permit property changes.");
      }
      const { state, schema, stored, context, entries } = source;
      if (proof && (proof.session !== context.session || proof.generation !== context.generation)) {
        throw new PropertyEditError("unavailable", "The database access changed.");
      }
      const current = (type === "button" ? schema : stored).properties.find((property) => property.id === id);
      if (existing ? !current || !equalValue(propertyDefinition(current), propertyDefinition(existing)) : !!current) {
        throw new PropertyEditError("changed", "The property changed.");
      }
      if (!existing && schema.properties.length >= maxProperties) throw new PropertyEditError("limit", "This database has too many properties.");
      const rollupTarget =
        type === "rollup"
          ? stored.properties.find((property) => property.type === "relation" && property.id === value.config.relationPropertyId)?.config.databaseId
          : undefined;
      const config = current && type === "button" && value.config.button ? changeButtonForm(current, value.config.button.form) : value.config;
      let draft: CommandDraft = current
        ? {
            type: "property.update",
            payload: {
              ...target,
              ...(type !== "button" ? { name: value.name } : {}),
              ...(type !== "relation" && { config }),
            },
            base: {},
            dependsOn: [],
          }
        : { type: "property.create", payload: { ...value, ...target }, base: {}, dependsOn: [] };
      let replacedQueued: string | undefined;
      let propertyBase: FieldValue | undefined = current && propertyDefinition(current);
      if (current) {
        if (type === "button" && !supersedes && equalValue(current.config, config)) return;
        const previous =
          type === "button" &&
          entries.findLast(({ command }) => (command.type === "property.create" || command.type === "property.update") && command.payload.id === id);
        if (
          previous &&
          !supersedes &&
          previous.state === "queued" &&
          !previous.wire_command &&
          !previous.receipt &&
          (previous.command.type === "property.create" || previous.command.type === "property.update") &&
          previous.command.payload.config?.button
        ) {
          const { id: _previousId, ...unsent } = previous.command;
          draft = { ...unsent, payload: { ...unsent.payload, config } } as CommandDraft;
          replacedQueued = previous.id;
          propertyBase = previous.base_values.property;
        } else if (previous) {
          draft.base.property = { commandId: previous.id };
          draft.dependsOn = [previous.id];
        } else {
          const base = revision?.revision ?? state.environment?.propertyRevisions?.[id];
          if (typeof base !== "string") throw new PropertyEditError("base", "The property edit has no matching base.");
          draft.base.property = base;
        }
        // The server treats any options list as able to rewrite cells, so it also wants the cells' revision.
        if (draft.type === "property.update" && draft.payload.config?.options && optionPropertyTypes.some((entry) => entry === current.type)) {
          const cells = proof?.target.fields.cells?.revision;
          if (typeof cells !== "string" || typeof draft.base.property !== "string") {
            throw new PropertyEditError("base", "The property edit has no matching base.");
          }
          draft.base.cells = cells;
        }
      }
      if ((type === "relation" || type === "rollup") && !propertyChoicesPermit(value, yield* readPropertyChoices(tx, state, stored), existing)) {
        throw new Error("The related database or property is unavailable.");
      }
      return { context, draft, rollupTarget, propertyBase, replacedQueued, propertyName: type === "button" ? current?.name : undefined };
    }

    const next = await this.replica.readSnapshot(plan);
    if (!next) return;
    return this.dependencies.sync.enqueue(
      next.draft,
      { rollupTarget: next.rollupTarget, propertyBase: next.propertyBase, propertyName: next.propertyName },
      next.context,
      undefined,
      function* (tx) {
        const live = yield* plan(tx);
        if (
          !live ||
          !equalValue(next.draft.base, live.draft.base) ||
          live.replacedQueued !== next.replacedQueued ||
          live.context.session !== next.context.session ||
          live.context.generation !== next.context.generation ||
          live.rollupTarget !== next.rollupTarget
        )
          throw new PropertyEditError("changed", "The property changed.");
        if (live.replacedQueued) {
          const removed = yield* tx.run(
            { table: "sync_outbox" },
            `DELETE FROM sync_outbox WHERE id = ? AND state = 'queued' AND wire_command IS NULL AND receipt IS NULL AND ${visibleCommand}`,
            [live.replacedQueued],
          );
          if (removed.changes !== 1) throw new PropertyEditError("changed", "The property changed.");
        }
      },
      supersedes,
    );
  }

  /**
   * Adds an option typed into a select, status or multi-select cell. Like the web, the option is new to the
   * property's settings; the cell takes it once the server has applied that change.
   */
  async addOption(selection: DatabaseSelection, property: DatabaseProperty, name: string, makeId: () => string): Promise<string> {
    const type = optionPropertyTypes.find((entry) => entry === property.type);
    const title = name.trim().slice(0, 100);
    if (!type || !title) throw new PropertyEditError("unavailable", "This property has no options.");
    const options = property.config.options ?? [];
    const same = options.find((option) => option.name.trim().toLocaleLowerCase() === title.toLocaleLowerCase());
    if (same) return same.id;
    const option = {
      id: makeId().replace(/-/g, "").slice(0, 8),
      name: title,
      color: optionColors[(options.length + 1) % optionColors.length]!,
      ...(type === "status" ? { group: "todo" as const } : {}),
    };
    const proof = await this.schemaRevision(selection, property).catch(() => undefined);
    await this.saveProperty(
      selection,
      property.id,
      type,
      { type, name: property.name, config: { ...property.config, options: [...options, option] } },
      property,
      proof,
    );
    return option.id;
  }

  async replacePropertyFailure(record: NotSent) {
    const { command } = record;
    if (command.type !== "property.update" || record.reason !== "conflicted") throw new Error("Review the current property before submitting.");
    const selection = { databaseId: command.payload.databaseId };
    const release = await this.retainForViewing(selection);
    try {
      if ((await this.refreshForViewing(selection)) !== "current") throw new Error("The property is unavailable.");
      const source = await this.replica.readSnapshot((tx) => this.schemaSource(tx, selection));
      const property = source?.stored.properties.find(({ id }) => id === command.payload.id);
      if (!property || !equalValue(propertyDefinition(property) as FieldValue, record.values.property?.current)) {
        throw new Error("The property changed again.");
      }
      const button = command.payload.config?.button;
      const type = property.type === "button" && button ? "button" : schemaTypes.find((type) => type === property.type);
      if (!type) throw new Error("The property type is unavailable for editing.");
      const proof = await this.schemaRevision(selection, property);
      if (!proof) throw new Error("The property changed again.");
      return await this.saveProperty(
        selection,
        property.id,
        type,
        {
          name: command.payload.name ?? property.name,
          config: type === "button" && button ? changeButtonForm(property, button.form) : (command.payload.config ?? property.config),
          type,
        },
        property,
        proof,
        command.id,
      );
    } finally {
      release();
    }
  }

  private viewCommandsAvailable = () => this.canRead() && this.dependencies.transport.supportsViews?.() === true;

  changeView(selection: DatabaseSelection, action: ViewAction, supersedes?: string) {
    const { sync } = this.dependencies;
    if (!sync.enqueueViews) throw new Error("View commands are unavailable.");
    return writeView(sync.enqueueViews.bind(sync), selection, action, this.viewCommandsAvailable, supersedes);
  }

  async readPresentation(selection: DatabaseSelection) {
    if (!this.canRead() || this.replica.restoredFromBackup) return;
    const presentation = await this.replica.readSnapshot((tx) => readPresentation(tx, selection));
    if (this.canRead()) return presentation;
  }

  /** `from`: the document that was read and edited. Throws `PresentationChanged` when it is no longer the present one. */
  changePresentation(databaseId: string, from: PresentationDocument | null, document: PresentationDocument | null, supersedes?: string) {
    const { sync } = this.dependencies;
    if (!sync.enqueuePresentation) throw new Error("Presentation commands are unavailable.");
    return writePresentation(sync.enqueuePresentation.bind(sync), databaseId, from, document, this.canRead, supersedes);
  }

  async reapplyView(id: string) {
    const { sync } = this.dependencies;
    const item = (await sync.readNotSent()).find(({ command }) => command.id === id);
    if (!item || !isViewCommand(item.command) || !sync.discardNotSent) throw new Error("The edit is no longer available for review.");
    const { command } = item;
    const { databaseId, owner } = command.payload;
    const selection = owner ? { databaseId, owner } : { databaseId };
    const release = await this.retainForViewing(selection);
    try {
      await this.reviewView(selection, id, command);
    } finally {
      release();
    }
  }

  private async reviewView(selection: DatabaseSelection, id: string, command: ViewCommand) {
    if ((await this.refresh(selection, true)) !== "current") throw new Error("The placement is unavailable.");
    const view = this.openView(selection);
    let views;
    try {
      views = (await view.read(0, 0))?.info.views;
    } finally {
      view.close();
    }
    if (!views) throw new Error("The placement is unavailable.");
    const { id: viewId } = command.payload;
    const { discardNotSent } = this.dependencies.sync;
    const exists = views.some(({ id }) => id === viewId);
    if ((command.type === "view.create" && exists) || (command.type === "view.delete" && !exists)) {
      if (!(await discardNotSent?.(id))) throw new Error("The edit is no longer available for review.");
      return;
    }
    if (command.type === "view.create") {
      const { name, type, duplicateOf } = command.payload;
      await this.changeView(selection, { kind: "create", id: viewId, name, type, duplicateOf }, id);
    } else if (command.type === "view.delete") {
      await this.changeView(selection, { kind: "delete", id: viewId }, id);
    } else {
      const { name, type, position, config, unsetConfig } = command.payload;
      const compare = views.find(({ id }) => id === viewId);
      if (compare && Object.entries(viewIntent(command)).every(([field, value]) => equalValue(value, viewField(compare, field)))) {
        if (!(await discardNotSent?.(id))) throw new Error("The edit is no longer available for review.");
        return;
      }
      await this.changeView(selection, { kind: "update", id: viewId, patch: { name, type, position, config, unsetConfig } }, id);
    }
  }

  async createRelatedRow(selection: DatabaseSelection, propertyId: string, id: string, title: string) {
    const { draft, context, guard } = await this.prepareRelatedRow(selection, propertyId, { id, title });
    return this.dependencies.sync.enqueue(draft, {}, context, undefined, guard);
  }

  private async prepareRelatedRow(selection: DatabaseSelection, propertyId: string, row: RelatedRowDraft) {
    const choices = await this.readRelationChoices(selection, propertyId, { ids: [] });
    if (!choices?.canCreate || selection.rowId) throw new Error("The related database does not permit new rows.");
    return this.prepareRowCreate({ databaseId: choices.databaseId }, row, [
      function* (tx) {
        const source = yield* readRelationChoices(tx, selection, propertyId, { ids: [] });
        if (!source?.canCreate || source.databaseId !== choices.databaseId) throw new Error("The related database access changed.");
      },
    ]);
  }

  async createRow(selection: DatabaseSelection, input: RowCreate, checks: readonly WriteCheck[] = []): Promise<string> {
    const { draft, context, guard } = await this.prepareRowCreate(selection, input, checks);
    return this.dependencies.sync.enqueue(draft, {}, context, function* (tx, command) {
      const { id, pageType, databaseId, initialSheetId } = draft.payload;
      if (!pageType || pageType === "document") yield* seedDocument(tx, id, command, databaseId);
      if (pageType === "whiteboard" || (pageType === "notebook" && initialSheetId === id)) yield* seedSurface(tx, id, pageType);
    }, guard);
  }

  private async prepareRowCreate(selection: DatabaseSelection, input: RowCreate, checks: readonly WriteCheck[]): Promise<RowCommandWrite<"row.create">> {
    if (selection.rowId) throw new Error("Open the database to create a row.");
    const { state, schema } = await this.writeInputs(selection, input.id);
    const { id, title, pageType, after } = input;
    const values = input.values ?? {};
    const pluginProperties = schema.properties.filter((prop) => prop.type === "plugin" && Object.hasOwn(values, prop.id));
    const plugins = this.dependencies.plugins;
    function checkPluginDefaults() {
      const catalog = plugins?.();
      if (pluginProperties.some((prop) => !canWritePluginCell(prop, values[prop.id], catalog))) {
        throw new Error("This plugin property cannot be edited.");
      }
    }
    const draft: RowCommandWrite<"row.create">["draft"] = {
      type: "row.create",
      payload: {
        id, databaseId: selection.databaseId, title, pageType, after, links: input.links, values: cleanValues(schema.properties, values),
        ...(pageType === "notebook" && this.dependencies.offlineNotebook?.() && { initialSheetId: id }),
      },
      base: {},
      dependsOn: [],
    };
    return {
      draft,
      context: { session: state.session!, generation: state.generation! },
      guard: this.writeGuard(state, schema, draft, pluginProperties.length ? [...checks, checkPluginDefaults] : checks),
    };
  }

  async setCells(
    selection: DatabaseSelection,
    rowId: string,
    input: CellEdits,
    {
      expected,
      checkAdvancedChoices,
      relatedRows,
      live,
      project,
      fileUploadId,
    }: {
      expected?: CellEdits;
      checkAdvancedChoices?: boolean;
      relatedRows?: { propertyId: string; rows: readonly RelatedRowDraft[] };
      /** The cells must still read these values, local edits included, when the edit is queued. */
      live?: CellEdits;
      /** Runs in the transaction that queues the edit, with its command ID. A throw queues nothing. */
      project?: (tx: WriteTransaction, id: string) => Task<void>;
      fileUploadId?: string;
    } = {},
  ): Promise<string> {
    if (selection.rowId && selection.rowId !== rowId) throw new Error("This row is outside the database selection.");
    const { state, schema, frame, entries } = await this.writeInputs(selection, rowId);
    if (!frame && !entries.some(({ command }) => command.type === "row.create")) throw new Error("The row is unavailable offline.");
    const values = cleanValues(schema.properties, input);
    const pluginProperties = schema.properties.filter((prop) => prop.type === "plugin" && Object.hasOwn(values, prop.id));
    if (!Object.keys(values).length) throw new Error("Supply at least one cell to edit.");
    const base: CommandDraft["base"] = {};
    const dependsOn = new Set<string>();
    const originals: NonNullable<NonNullable<LocalEffect["rowBase"]>["values"]> = {};
    const effect: LocalEffect = {};
    const birth = frame && Date.parse(frame.row.createdAt);
    const title = schema.properties.find((p) => p.type === "title");
    for (const id of Object.keys(values)) {
      const field = "p:" + id;
      // Use the same latest visible value as the overlay. A ready receipt is
      // an observation, while a pending write is still a prerequisite.
      for (let index = entries.length - 1; index >= 0; index--) {
        const entry = entries[index]!;
        const { command } = entry;
        if (pending(entry) && (command.type === "row.create" || (command.type === "row.setCells" && Object.hasOwn(command.payload.values, id)))) {
          base[field] = { commandId: entry.id };
          dependsOn.add(entry.id);
          break;
        }
        const observed = visibleReceiptTarget(entry)?.fields[field];
        if (observed) {
          const [observedClock, observedBirth] = observed.revision.split(".").map(Number);
          if (!Number.isSafeInteger(observedClock) || !Number.isSafeInteger(observedBirth) || (birth !== undefined && birth !== observedBirth))
            throw new Error("The row changed. Refresh it before editing.");
          base[field] = observed.revision;
          // A skipped cell has a signed observation, but no server receipt field.
          // Keep it exact even after the earlier proof expires or is compacted.
          if (entry.state === "applied" && command.type === "row.setCells" && (!entry.wire_command || entry.effect.adoptedRowBases?.[field])) {
            (effect.skippedBaseFields ??= []).push(field);
          }
          originals[field] = observed.value;
          break;
        }
      }
      if (!base[field] && !Object.hasOwn(originals, field)) {
        if (!frame) throw new Error("The row is unavailable offline.");
        originals[field] = id === title?.id ? frame.row.title : ((frame.row.values[id] ?? null) as FieldValue);
      }
    }
    const previous = overlayRow(schema.properties, frame, entries, this.dependencies.accountId);
    // A person picker offers the people of its directory (kept or read this session), or only this account without one.
    const writesPeople = schema.properties.some((property) => property.type === "person" && Array.isArray(values[property.id]));
    const directory = checkAdvancedChoices && writesPeople ? await this.people.read(selection) : undefined;
    const choosable = new Set([this.dependencies.accountId, ...(directory?.users.map(({ id }) => id) ?? [])]);
    const additions = schema.properties.flatMap((property) => {
      const next = values[property.id];
      const saved = previous?.row.values[property.id];
      if (!Array.isArray(next)) return [];
      if (checkAdvancedChoices && next.length > 1 && holdsOne(property)) throw new Error("This column takes one entry.");
      if (property.type === "person") {
        if (checkAdvancedChoices && (next as string[]).some((id) => !choosable.has(id) && !(saved as string[] | null)?.includes(id))) {
          throw new Error("The selected person is unavailable.");
        }
        return [];
      }
      if (property.type !== "relation" || !checkAdvancedChoices) return [];
      const ids = (next as string[]).filter((id) => !(saved as string[] | null)?.includes(id));
      return ids.length ? [{ property, ids }] : [];
    });
    if (
      checkAdvancedChoices &&
      selection.rowId &&
      schema.properties.some((property) => ["date", "person", "file", "relation"].includes(property.type) && Object.hasOwn(values, property.id))
    ) {
      throw new Error("Advanced cells require access to the database.");
    }
    const creates: RowCommandWrite<"row.create">[] = [];
    if (relatedRows?.rows.length) {
      const relation = additions.find(({ property }) => property.id === relatedRows.propertyId);
      const ids = new Set(relatedRows.rows.map(({ id }) => id));
      if (
        !relation ||
        ids.size !== relatedRows.rows.length ||
        relatedRows.rows.some(({ id, title }) => !relation.ids.includes(id) || !title.trim() || title.length > 500)
      )
        throw new Error("The new rows must belong to this relation edit.");
      for (const row of relatedRows.rows) creates.push(await this.prepareRelatedRow(selection, relatedRows.propertyId, row));
      relation.ids = relation.ids.filter((id) => !ids.has(id));
    }
    const verifyChoices = function* (tx: Parameters<typeof readableProjection>[0]) {
      const prerequisites: Record<string, string> = {};
      for (const { property, ids } of additions) {
        if (!ids.length) continue;
        const choices = yield* readRelationChoices(tx, selection, property.id, { ids });
        if (choices?.rows.length !== ids.length) throw new Error("The related row is unavailable.");
        Object.assign(prerequisites, choices.prerequisites);
      }
      return prerequisites;
    };
    if (additions.length) {
      const targets = await this.replica.readSnapshot(verifyChoices);
      for (const id of Object.keys(targets)) dependsOn.add(id);
      if (Object.keys(targets).length) effect.relatedRowTargets = targets;
    }
    if (frame && Object.keys(originals).length) effect.rowBase = { createdAt: Date.parse(frame.row.createdAt), values: originals };
    effect.twinProperties = {};
    for (const { id, type, config } of schema.properties) {
      if (type !== "relation" || !config.twinPropertyId || !Object.hasOwn(values, id)) continue;
      const field = "p:" + id;
      (effect.twinFields ??= []).push(field);
      if (config.databaseId) effect.twinProperties[field] = { databaseId: config.databaseId, propertyId: config.twinPropertyId };
      const revision = frame?.twinRevisions?.[field];
      if (revision && !base[field]) {
        base[field] = revision;
        (effect.projectedTwinFields ??= []).push(field);
      }
    }
    const draft: RowCommandWrite<"row.setCells">["draft"] = {
      type: "row.setCells",
      payload: { id: rowId, databaseId: selection.databaseId, values, ...(fileUploadId && { fileUploadId, exactBases: true }) },
      base,
      dependsOn: [...dependsOn],
    };
    const checks: WriteCheck[] = [];
    if (additions.length) {
      checks.push(function* (tx) {
        for (const id of Object.keys(yield* verifyChoices(tx))) {
          if (!dependsOn.has(id)) throw new Error("The related row changed.");
        }
      });
    }
    const { plugins, accountId } = this.dependencies;
    if (live) {
      checks.push(function* (tx, current) {
        const [liveFrame] = yield* frameBodies(tx, current.key, [frameKey("row", rowId)]);
        const [overlay] = yield* rowCommands(tx, selection.databaseId, current, [rowId]);
        const row = overlayRow(schema.properties, liveFrame?.type === "row" ? liveFrame : undefined, overlay?.entries ?? [], accountId)?.row;
        for (const [id, value] of Object.entries(live)) {
          if (!sameCell(row?.values[id] ?? null, value ?? null)) throw new CellChanged();
        }
      });
    }
    if (pluginProperties.length) {
      checks.push(function* (tx, current) {
        const catalog = plugins?.();
        const [liveFrame] = yield* frameBodies(tx, current.key, [frameKey("row", rowId)]);
        const [overlay] = yield* rowCommands(tx, selection.databaseId, current, [rowId]);
        const live = overlayRow(schema.properties, liveFrame?.type === "row" ? liveFrame : undefined, overlay?.entries ?? [], accountId);
        for (const prop of pluginProperties) {
          if (!expected || !Object.hasOwn(expected, prop.id) || !canWritePluginCell(prop, input[prop.id], catalog)) {
            throw new Error("This plugin property cannot be edited.");
          }
          const actual = live?.row.values[prop.id] ?? null;
          if (!sameCell(actual, expected[prop.id])) throw new RatingConflict(actual);
        }
      });
    }
    const sync = this.dependencies.sync;
    const context = { session: state.session!, generation: state.generation! };
    const guard = this.writeGuard(state, schema, draft, checks);
    if (creates.length) {
      if (!sync.enqueueRelatedRows) throw new Error("Creating related rows is unavailable.");
      if (project) throw new Error("Creating related rows cannot be combined with another write.");
      return sync.enqueueRelatedRows({ draft, context, guard }, effect, creates);
    }
    return sync.enqueue(draft, effect, context, project, guard);
  }

  /** A row's cells as the next edit would see them: the cached row with its queued local edits. */
  async readLiveRow(selection: DatabaseSelection, rowId: string) {
    const { schema, frame, entries } = await this.writeInputs(selection, rowId);
    return { schema, row: overlayRow(schema.properties, frame, entries, this.dependencies.accountId)?.row };
  }

  private writeInputs(selection: DatabaseSelection, id: string) {
    const key = selectionKey(selection);
    const { replica } = this;
    if (!this.canRead() || replica.restoredFromBackup) throw new Error("The database is unavailable offline.");
    return replica.readSnapshot(function* (tx) {
      const state = yield* readableProjection(tx, key);
      if (!state) throw new Error("The database is unavailable offline.");
      const bodies = yield* frameBodies(tx, key, ["schema", frameKey("row", id)]);
      const schema = bodies.find((frame): frame is DatabaseSchema => frame.type === "schema");
      if (!schema || !writable(schema)) throw new Error("This database does not permit edits.");
      const frame = bodies.find((frame): frame is RowFrame => frame.type === "row");
      const [overlay] = yield* rowCommands(tx, selection.databaseId, state, [id]);
      return { state, schema, frame, entries: overlay?.entries ?? [] };
    });
  }

  private writeGuard(state: ProjectionState, schema: DatabaseSchema, draft: CommandDraft, checks: readonly WriteCheck[]) {
    const { canRead } = this;
    return function* (tx: WriteTransaction): Task<void> {
      const current = yield* readableProjection(tx, state.key);
      if (
        !canRead() ||
        !current ||
        current.registration !== state.registration ||
        current.fence !== state.fence ||
        current.session !== state.session ||
        current.generation !== state.generation
      )
        throw new Error("The database access changed.");
      if (draft.type === "row.setCells") {
        const [row] = yield* tx.all<{ locked: number | null }>("SELECT json_extract(frame, '$.locked') AS locked FROM sync_frames WHERE key = ?", [
          "page:" + draft.payload.id,
        ]);
        if (row?.locked) throw new Error("This row is locked.");
      }
      if (current.position !== state.position) {
        const [live] = yield* frameBodies(tx, state.key, ["schema"]);
        if (live?.type !== "schema" || !writable(live) || !sameCell(live.properties, schema.properties)) throw new Error("The database properties changed.");
        if (draft.type === "row.setCells") {
          const [frame] = yield* frameBodies(tx, state.key, [frameKey("row", draft.payload.id)]);
          const [overlay] = yield* rowCommands(tx, draft.payload.databaseId, current, [draft.payload.id]);
          if (frame?.type !== "row" && !overlay?.entries.some((entry) => entry.command.type === "row.create" && pending(entry))) {
            throw new Error("The row is unavailable offline.");
          }
        }
      }
      for (const check of checks) {
        const work = check(tx, current);
        if (work) yield* work;
      }
    };
  }
}
