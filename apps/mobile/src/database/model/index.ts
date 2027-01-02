import { readLockedSources, visibleCommand } from "../../policy/pending";
import { seedDocument } from "../../document/drafts";
import { seedSurface } from "../../ink/sync/create";
import { changeButtonForm, FormError, formPayload, type FormEdit } from "../../forms/admin/draft";
import { canConfigureForms } from "../../forms/admin/projection";
import { readArrangement } from "../presentation/arrangement";
import { readPresentation, writePresentation } from "../presentation/document";
import { readShownDatabase } from "../presentation/shownDatabase";
import { writeFold } from "../presentation/folds";
import { writeLastTab, type KnownTab } from "../presentation/lastTab";
import { ArrangementPreview } from "../presentation/preview";
import { isViewCommand, viewField, viewIntent, type ViewCommand } from "../view-config/command";
import { writeView, type ViewAction } from "../view-config/writes";
import { type GroupAxis, type LinkChange, type RowPlace, COMPUTED_TYPES, declaredTaskColumnIds, hasOptions, holdsOne, SEVERAL_ENTRIES_MAX, valueSchema, type DatabaseProperty, type OptionInput, type PropertiesView, type PropertyConfig, type RelatedRow, type SelectOption, type SeveralEntries } from "../../reuse/database";
import { isLinkColumn, type LinkedRow } from "../../reuse/links";
import type { PresentationDocument } from "../../reuse/presentation";
import { placed } from "../../reuse/rowRights";
import { editsSomeRows, fixedCell, keptCell, making, mayWriteRow, ordersRows, rightsBeside } from "./rights";
import { readRowProperties } from "./rowProperties";
import { ConnectionError } from "../../connection/errors";
import type { ReadTransaction, Replica, Task, WriteTransaction } from "../../storage";
import type { SyncEngine } from "../../sync/engine";
import { equalValue, type FieldValue } from "../../sync/editValues";
import { reviewed, type Entry } from "../../sync/outbox";
import type { CommandDraft, LocalEffect, NotSent, PageFrame, RowCommandWrite } from "../../sync/types";
import { visibleReceiptTarget } from "../../sync/view";
import { canConfigureProperties, canWriteProperties, readPropertyChoices } from "../schema/choices";
import { EditRefused, LinkRefused } from "../refusals";
import {
  changedColumns,
  isPropertyCommand,
  isPropertyConflict,
  maxProperties,
  parsePropertyInput,
  PropertyChangedAgain,
  propertyDatabase,
  propertyDefinition,
  PropertyEditError,
  refusedProperty,
  severalEntries,
} from "../schema/definition";
import { newOption, rebasedConfig } from "../schema/options";
import { projectColumns, propertyEntries, shownSchema, type ProjectedProperty } from "../schema/projection";
import { readOfferNames } from "../schema/offerNames";
import { planPropertyChange, type PropertyAction, type SchemaSource } from "../schema/writes";
import type { NewOption } from "../offers";
import type { CellDraftSlot } from "../cells/core/drafts";
import { linkEntries, linksAfter, overlayRow, pending, rowCommands, rowCreates, sameCell } from "./overlay";
import type { PluginCatalog } from "../../plugins/fallback/catalog";
import { canWritePluginCell } from "../../plugins/registry";
import { RatingConflict } from "../../plugins/rating/conflict";
import { applyReciprocal, reciprocalEdits } from "./reciprocal";
import { DatabaseReplica, frameBodies, frameKey, manualRowIds, readableProjection, rowLinks, selectionFromKey, type RefreshGuard, type ProjectionState } from "./replica";
import { copyStateTable, copyStop, readCopyRow, type CopyState } from "./copyState";
import { LiveCopies, type LiveViewer } from "./live";
import { countLinkedRows, readLinkedRows, readLinkProblem, type Copy, type LinkAddition } from "./links";
import { LinkKindsWriter } from "./structure";
import { ViewMemberships } from "./membership";
import { boardRelation, RelatedGroupAnswers } from "./relatedGroups";
import { namedInGroups } from "./relatedGroupsStore";
import { readFilterRows, RowSearch } from "./filterRows";
import { findKeyedItems, readLinkedItems, readRowNames, type FoundItem, type LinkedItem, type RowName } from "./linkedItems";
import { Numbering } from "./numbering";
import { RowActivity } from "./rowActivity";
import { SectionViews } from "./sectionViews";
import { PeopleDirectories } from "./people";
import { readRelationChoices, type RelationQuery } from "./relationChoices";
import { selectionKey } from "./selection";
import { followingStatus, startingStatus } from "./startingStatus";
import type { LeftRows } from "../manyRows/command";
import { planManyRows } from "../manyRows/write";
import type { CellEdits, DatabaseSchema, DatabaseSelection, DatabaseTransport, RelatedColumns, RelatedRowDraft, RowCreate, RowFrame } from "./types";
import { DatabaseView, type RowTitle, type ViewOptions } from "./view";

export type { DatabaseSelection, DatabaseTransport, ViewChange, ViewInfo, ViewRow, ViewWindow, CellMark, RelatedRowDraft, RowBlockers, RowArrangement, RowCreate, CellEdits } from "./types";
export type { ShownAt, ViewOptions, ViewWork } from "./view";
export type { CopyState, CopyStop } from "./copyState";
export { LinkRefused } from "../refusals";
export type { FoundItem, LinkedItem, RowName } from "./linkedItems";

type Dependencies = {
  accountId: string;
  sync: Pick<SyncEngine, "enqueue" | "readNotSent"> &
    Partial<
      Pick<SyncEngine, "supportsPropertyCommands" | "enqueueViews" | "enqueuePresentation" | "discardNotSent" | "enqueueRelatedRows" | "onlineWriteContext">
    >;
  transport: DatabaseTransport;
  now?: () => number;
  canRead?: () => boolean;
  offlineNotebook?: () => boolean;
  refreshWhileOnline?: () => boolean;
  cellDraft?: (databaseId: string, rowId: string, propertyId: string) => CellDraftSlot;
  plugins?: () => PluginCatalog | undefined;
  /** UUIDv7, for what is sent at once instead of queued. */
  newId?: () => string;
};

/** How long a copy that locked edits wait for is not asked for again while the person's rights stay as they are. */
const lockedAgain = 15 * 60_000;

type WriteCheck = (tx: WriteTransaction, current: ProjectionState) => Task<void> | void;

/** A cell changed between reading it and queueing an edit based on it. Read it again and retry. */
export class CellChanged extends Error {
  constructor() {
    super("The cell changed. Read it again.");
    this.name = "CellChanged";
  }
}

/** `changes`: relation cells that are sent as links to add and remove. Such a cell can have grown past what a list may hold. */
function cleanValues(properties: DatabaseProperty[], input: CellEdits, changes: Record<string, LinkChange> = {}): CellEdits {
  const values: CellEdits = {};
  for (const [id, value] of Object.entries(input)) {
    const prop: ProjectedProperty | undefined = properties.find((p) => p.id === id);
    if (!prop || prop.pending || COMPUTED_TYPES.includes(prop.type))
      throw new EditRefused("mobileDatabase.propertyReadOnly", "This property cannot be edited.");
    const parsed = changes[id] && prop.type === "relation" ? linkEntries(value) : valueSchema(prop.type).parse(value);
    if ((prop.type === "select" || prop.type === "status") && parsed !== null && !prop.config.options?.some((option) => option.id === parsed)) {
      throw new EditRefused("mobileDatabase.optionGone", "This option is no longer available.");
    }
    if (prop.type === "multi_select" && Array.isArray(parsed) && parsed.some((value) => !prop.config.options?.some((option) => option.id === value))) {
      throw new EditRefused("mobileDatabase.optionGone", "This option is no longer available.");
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

/** The unsent commands that give a column the options a cell takes: the cell can only follow them. */
function optionPrerequisites({ properties }: DatabaseSchema, definitions: readonly Entry[], values: CellEdits): string[] {
  const commands = new Set<string>();
  for (const { id, type, config } of properties) {
    if (!hasOptions(type) || !Object.hasOwn(values, id)) continue;
    for (const option of [values[id]].flat()) {
      if (typeof option !== "string" || config.options?.some((known) => known.id === option)) continue;
      const adds = definitions.find(({ command }) => command.type === "property.update" && command.payload.id === id && command.payload.config?.options?.some((added) => added.id === option));
      if (adds) commands.add(adds.id);
    }
  }
  return [...commands];
}

/** The unsent commands that make the rows a new one is linked with or put after: it can only follow them. */
function* rowsToWaitFor(
  tx: Parameters<typeof readableProjection>[0],
  state: ProjectionState,
  properties: readonly DatabaseProperty[],
  cells: CellEdits,
  after: { databaseId: string; id?: string | null },
): Task<string[]> {
  const rows = new Map<string, string[]>(after.id ? [[after.databaseId, [after.id]]] : []);
  for (const { id, type, config } of properties) {
    const linked = type === "relation" ? linkEntries(cells[id]) : [];
    if (config.databaseId && linked.length) rows.set(config.databaseId, [...(rows.get(config.databaseId) ?? []), ...linked]);
  }
  const commands: string[] = [];
  for (const [databaseId, ids] of rows) {
    for (const entry of rowCreates(yield* rowCommands(tx, databaseId, state, ids))) if (pending(entry)) commands.push(entry.id);
  }
  return commands;
}

function* shownProjection(tx: Parameters<typeof readableProjection>[0], { databaseId }: DatabaseSelection, projection: ProjectionState): Task<DatabaseSchema | undefined> {
  const [schema] = yield* frameBodies(tx, projection.key, ["schema"]);
  return schema?.type === "schema" ? (yield* shownSchema(tx, databaseId, projection, schema)).schema : undefined;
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
  /** The columns of boards grouped by a related database, those without a card too, from the server. */
  readonly relatedGroups: RelatedGroupAnswers;
  /** Who changed what in a row, from the server. */
  readonly activity: RowActivity;
  /** The views that sections on the pages of rows show. */
  readonly sectionViews: SectionViews;
  /** The server's rows of related databases that aren't all on this iPad, for the filter menu. */
  readonly rowSearch: RowSearch;
  /** "Number per project" of an ID column, which only the server can set up. */
  readonly numbering: Numbering;
  /** Kinds of links switched on and off, which only the server can do. */
  readonly linkKinds: LinkKindsWriter;
  /** What new conditions of "Customise page" would do to the views. */
  readonly arrangementPreview: ArrangementPreview;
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
  private readonly live: LiveCopies;

  constructor(replica: Replica, dependencies: Dependencies) {
    this.replica = replica;
    this.dependencies = dependencies;
    this.data = new DatabaseReplica(replica, dependencies.transport, () => this.supportsPropertyCommands(), () => (dependencies.now ?? Date.now)());
    this.canRead = () => dependencies.canRead?.() ?? true;
    this.people = new PeopleDirectories(replica, dependencies.transport, this.canRead, () => (dependencies.now ?? Date.now)());
    this.rowSearch = new RowSearch(dependencies.transport, this.canRead);
    this.numbering = new Numbering(dependencies.transport, this.canRead, async () => dependencies.sync.onlineWriteContext?.(), dependencies.newId);
    this.linkKinds = new LinkKindsWriter(dependencies.transport, this.canRead, async () => dependencies.sync.onlineWriteContext?.(), dependencies.newId);
    this.arrangementPreview = new ArrangementPreview(dependencies.transport, this.canRead);
    this.memberships = new ViewMemberships(replica, dependencies.transport, this.canRead, () => (dependencies.now ?? Date.now)());
    this.relatedGroups = new RelatedGroupAnswers(replica, dependencies.transport, this.canRead, () => (dependencies.now ?? Date.now)());
    this.activity = new RowActivity(replica, dependencies.transport, this.canRead, () => (dependencies.now ?? Date.now)());
    this.sectionViews = new SectionViews(replica, dependencies.transport, this.canRead);
    this.live = new LiveCopies({
      ready: () => this.canRead() && (dependencies.refreshWhileOnline?.() ?? true),
      ask: async (selection, controller, allowed) => {
        const since = (dependencies.now ?? Date.now)();
        const outcome = await this.foregroundRead(selection, controller, allowed, (guard) => this.startRefresh(selection, false, guard, true));
        // A new sprint changes nothing in the copy of the tasks.
        if (outcome === "current") await this.relatedGroups.follow(selection, since, controller.signal);
        return outcome;
      },
    });
    replica.subscribe(({ changes }) => {
      if (dependencies.transport.supportsRowTemplates?.() !== true) return;
      for (const { table, key } of changes) if (table === "sync_outbox" && key?.startsWith('["database-row",')) void this.newRowArrived(key).catch(() => undefined);
    });
  }

  /** The server has a new row of this iPad, and made it from its database's template: what that gave it is fetched at once. */
  private async newRowArrived(key: string) {
    const [, databaseId, rowId, cells] = JSON.parse(key) as [string, string, string, string[] | null];
    if (cells) return;
    const [made] = await this.replica.read(
      "SELECT 1 FROM sync_outbox WHERE state = 'applied' AND json_extract(command, '$.type') = 'row.create' AND json_extract(command, '$.payload.id') = ?", [rowId]);
    if (made) this.live.soon(databaseId);
  }

  /** The rows this iPad has to choose from for a filter on a relation. */
  async readFilterRows(selection: DatabaseSelection, propertyId: string) {
    if (!this.canRead() || this.replica.restoredFromBackup) return;
    const rows = await this.replica.readSnapshot((tx) => readFilterRows(tx, selection, propertyId, this.dependencies.accountId));
    if (this.canRead()) return rows;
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
      const current = schema && (yield* readRowProperties(tx, schema, rowId, frames.find((entry) => entry.type === "row")));
      if (!current?.canChange || current.workspaceId !== workspaceId) throw new EditRefused("mobileDatabase.changedMeanwhile", "The database access changed.");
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

  /** On this iPad only, for the pages of all rows of the database. */
  foldSection(selection: DatabaseSelection, section: string, folded: boolean) {
    const { replica, canRead } = this;
    return replica.write(function* (tx) {
      if (!canRead() || !(yield* readableProjection(tx, selectionKey(selection)))) throw new Error("The database is unavailable.");
      yield* writeFold(tx, selection.databaseId, section, folded);
    });
  }

  /** The tab chosen on the page of a row: on this iPad, for the pages of all rows of the database. */
  rememberTab(selection: DatabaseSelection, tab: KnownTab) {
    const { replica, canRead } = this;
    return replica.write(function* (tx) {
      if (!canRead() || !(yield* readableProjection(tx, selectionKey(selection)))) throw new Error("The database is unavailable.");
      yield* writeLastTab(tx, selection.databaseId, tab);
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

  /**
   * Follows a copy that is on screen and was just loaded: what others change shows within a few seconds, until the returned
   * function is called. It keeps the pace itself, and everyone who follows the same copy shares it.
   */
  followLive(selection: DatabaseSelection, viewer: LiveViewer, stopped?: boolean): () => void {
    return this.live.watch(selection, viewer, stopped);
  }

  /** Whether the app is in front and online may have changed. */
  readinessChanged() {
    this.live.changed();
  }

  async loadForViewing(selection: DatabaseSelection, controller: AbortController, allowed: (replica: Replica) => boolean) {
    return this.foregroundRead(selection, controller, allowed, async (read) => {
      // Keep the requested selection through publication, even from a row inspector.
      const release = await this.retainForViewing(selection);
      try {
        read.check();
        return await this.refreshForViewing(selection, read);
      } finally {
        release();
      }
    });
  }

  /** A tap is valid only for this catalog, pane and account. A row may be
   * absent from the catalog when the database itself grants access. */
  private async foregroundRead(
    selection: DatabaseSelection, controller: AbortController, allowed: (replica: Replica) => boolean,
    run: (guard: RefreshGuard) => ReturnType<DatabaseReplica["refresh"]>,
  ) {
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
    try {
      const read = await this.data.foregroundRead(
        selection,
        controller,
        () => this.canRead() && allowed(this.replica),
        () => catalogRevision,
      );
      if (!read) return "unavailable";
      read.check();
      return await run(read);
    } finally {
      stop();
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

  private async startRefresh(
    selection: DatabaseSelection, renewViewRevisions: boolean, guard?: RefreshGuard, polls = false,
  ): ReturnType<DatabaseReplica["refresh"]> {
    if (!this.canRead() || guard?.controller?.signal.aborted) return "superseded";
    const key = selectionKey(selection);
    const running = this.running.get(key);
    if (running) {
      // Share a successful pull, but a cancelled pane or expired pin cannot
      // cancel another caller's independent authorization.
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
      if (renewViewRevisions || (interrupted && running.guard)) {
        return this.startRefresh(selection, renewViewRevisions, guard, polls);
      }
      return result;
    }
    const controller = guard?.controller ?? new AbortController();
    const { signal } = controller;
    const result = (polls && guard ? this.data.poll(selection, signal, guard) : this.data.refresh(selection, signal, renewViewRevisions, guard))
      .then(async (outcome) => {
        if (outcome === "unchanged") return "current";
        // A current projection: read the lists of its saved views this iPad cannot order. Their failure leaves the
        // projection current; the views then say they are not exact.
        if (outcome === "current" && !controller.signal.aborted) {
          await this.memberships.refresh(selection, controller.signal).catch(() => undefined);
          // The empty columns of its boards. Nobody waits for them: the board shows them when they come.
          void this.relatedGroups.refresh(selection, undefined, controller.signal).catch(() => undefined);
        }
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
    this.readinessChanged();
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
    if (allowed()) await this.refreshLocked(allowed);
  }

  /** For which rights, and when, the copy that locked edits wait for was last asked for. */
  private readonly askedForLocked = new Map<string, { grants: string; at: number }>();

  /** Somebody who doesn't open the database again would never have their locked edits sent, though they may edit its items. */
  private async refreshLocked(allowed: () => boolean) {
    const { now = Date.now } = this.dependencies;
    const locked = this.replica.restoredFromBackup ? undefined : await this.replica.readSnapshot(readLockedSources);
    for (const databaseId of locked?.databases ?? []) {
      const { grants } = locked!;
      const asked = this.askedForLocked.get(databaseId);
      // An item can also move back to where they may edit it: the catalog doesn't say so.
      if (asked?.grants === grants && Math.abs(now() - asked.at) < lockedAgain) continue;
      this.askedForLocked.set(databaseId, { grants, at: now() });
      try {
        const result = await this.loadForViewing({ databaseId }, new AbortController(), allowed);
        if (result === "superseded") this.askedForLocked.delete(databaseId);
      } catch (error) {
        // One that passes by itself is tried again with the next pass.
        if (!copyStop(error)) this.askedForLocked.delete(databaseId);
      }
    }
  }

  /** The columns of a related database: from the copy here, and without one from the server while there is a connection. */
  async relatedColumns(databaseId: string, online: boolean): Promise<RelatedColumns | undefined> {
    const selection = { databaseId };
    const release = await this.retainForViewing(selection);
    const view = this.openView(selection);
    try {
      let info = (await view.read(0, 0))?.info;
      if (!info && online) {
        await this.refreshForViewing(selection);
        info = (await view.read(0, 0))?.info;
      }
      return info && { title: info.schema.database?.title ?? "", properties: info.schema.properties };
    } finally {
      view.close();
      release();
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
      this.supportsRowPlace,
    );
    this.views.add(view);
    return {
      read: view.read.bind(view),
      editorOptions: view.editorOptions.bind(view),
      readRow: view.readRow.bind(view),
      readRowWindow: view.readRowWindow.bind(view),
      indexOf: view.indexOf.bind(view),
      setFolded: view.setFolded.bind(view),
      stepOf: view.stepOf.bind(view),
      selectable: view.selectable.bind(view),
      /** The next columns, or rows of columns, of a board grouped by a relation. */
      showMoreGroups: async (axis: GroupAxis) => {
        if (view.showMoreGroups(axis)) return;
        const info = (await view.read(0, 0))?.info;
        const prop = info?.view && boardRelation(info.view, info.schema.properties, axis);
        if (info?.view && prop) await this.relatedGroups.more(selection, info.view.id, prop.id);
      },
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

  /** How current the kept copy of `selection` is, as that changes. `undefined` while there is no copy to show. */
  observeCopy(selection: DatabaseSelection, receive: (copy: CopyState | undefined) => void): () => void {
    const { replica, canRead } = this;
    const key = selectionKey(selection);
    let active = true;
    let revision = 0;
    const load = () => {
      const reading = ++revision;
      if (!canRead() || replica.restoredFromBackup) return receive(undefined);
      void replica
        .readSnapshot(function* (tx) {
          const state = yield* readableProjection(tx, key);
          if (!state) return;
          const row = yield* readCopyRow(tx, key);
          // A copy kept from before these dates were written has the time of its last evaluation.
          return { asOf: row?.updatedAt ?? state.environment!.evaluatedAt, ...(row?.stopped && { stopped: row.stopped }) };
        })
        .then((copy) => {
          if (active && reading === revision) receive(copy);
        })
        .catch(() => {
          if (active && reading === revision) receive(undefined);
        });
    };
    const stop = replica.subscribe(({ changes }) => {
      if (changes.some(({ table }) => table === copyStateTable || table === "database_selections" || table === "sync_catalog" || table === "sync_recovery")) load();
    });
    load();
    return () => {
      active = false;
      stop();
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
    const result = await this.replica.readSnapshot((tx) => readRelationChoices(tx, selection, propertyId, query, this.dependencies.accountId));
    if (this.canRead()) return result;
  }

  /** What this iPad knows of those of these pages that are rows of databases kept here; undefined while nothing may be read. */
  readLinkedItems(ids: readonly string[]): Promise<Map<string, LinkedItem> | undefined> {
    return this.readItems((tx) => readLinkedItems(tx, ids, this.dependencies.accountId));
  }

  /** The titles of all rows kept here, for the "@" of a text. */
  async readRowNames(): Promise<RowName[]> {
    return (await this.readItems((tx) => readRowNames(tx, this.dependencies.accountId))) ?? [];
  }

  /** The rows here that a key names, and `longer` whose key begins with it. */
  async findKeyedItems(text: string, longer = 0): Promise<FoundItem[]> {
    return (await this.readItems((tx) => findKeyedItems(tx, text, this.dependencies.accountId, longer))) ?? [];
  }

  private async readItems<T>(read: (tx: ReadTransaction) => Task<T>): Promise<T | undefined> {
    if (!this.canRead() || this.replica.restoredFromBackup) return;
    const result = await this.replica.readSnapshot(read);
    return this.canRead() ? result : undefined;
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
        command.type === "rows.setCells"
          ? command.payload.databaseId === selection.databaseId && !selection.rowId
          : (command.type === "row.create" || command.type === "row.setCells") &&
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

  private *schemaSource(tx: Parameters<typeof readableProjection>[0], selection: DatabaseSelection): Task<SchemaSource | undefined> {
    if (selection.owner || selection.rowId || !this.canRead() || !this.supportsPropertyCommands() || this.replica.restoredFromBackup) return;
    const state = yield* readableProjection(tx, selectionKey(selection));
    if (!state?.session || !state.generation) return;
    const [frame] = yield* frameBodies(tx, state.key, ["schema"]);
    const [catalog] = yield* tx.all<{ frame: string }>("SELECT frame FROM sync_frames WHERE key = ?", ["page:" + selection.databaseId]);
    if (frame?.type !== "schema" || !frame.database || !canConfigureProperties(selection, frame) || !canWriteProperties(catalog && (JSON.parse(catalog.frame) as PageFrame)))
      return;
    const entries = yield* propertyEntries(tx, selection.databaseId, state);
    const columns = projectColumns(frame.properties, entries);
    return { state, schema: { ...frame, properties: columns.properties }, columns, entries, context: { session: state.session, generation: state.generation } };
  }

  async readForms(selection: DatabaseSelection) {
    const source = await this.replica.readSnapshot((tx) => this.schemaSource(tx, selection));
    if (!source || !this.canRead() || !canConfigureForms(selection, source.schema)) return;
    return {
      properties: source.schema.properties.filter(({ type }) => type === "button"),
      canCreate: source.schema.properties.length < maxProperties,
    };
  }

  subscribeColumns(listener: () => void) {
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
      if (existing) await this.changeProperty(selection, { kind: "update", expected: existing, config });
      else await this.createProperty(selection, edit.id, { type: "button", name, config });
    } catch (error) {
      if (!(error instanceof PropertyEditError)) throw error;
      const keys = {
        unavailable: "mobileForm.unavailable", changed: "mobileForm.changed", base: "mobileForm.refresh", waiting: "mobileForm.refresh", limit: "mobileForm.limit",
        related: "mobileProperty.relatedGone", deleted: "mobileProperty.deleted",
      } as const;
      throw new FormError(keys[error.reason]);
    }
  }

  /** The columns as the editor shows them, with what new ones can point to. */
  async readColumns(selection: DatabaseSelection) {
    const { accountId } = this.dependencies;
    const readSource = (tx: Parameters<typeof readableProjection>[0]) => this.schemaSource(tx, selection);
    const result = await this.replica.readSnapshot(function* (tx) {
      const source = yield* readSource(tx);
      if (!source) return;
      const { schema, columns, state, entries } = source;
      return {
        properties: schema.properties,
        /** What the rows and people are called that options are offered for. */
        names: yield* readOfferNames(tx, state, selection.databaseId, schema.properties, accountId),
        /** Those whose settings wait until the server has converted their cells. */
        retyped: new Set(columns.retyped.keys()) as ReadonlySet<string>,
        /** Those with a change the server doesn't have yet. */
        unsent: new Set(
          entries.flatMap(({ state, command }) => (state !== "applied" && isPropertyCommand(command) ? changedColumns(command) : [])),
        ) as ReadonlySet<string>,
        choices: yield* readPropertyChoices(tx, state, schema),
        canCreate: schema.properties.length < maxProperties,
      };
    });
    if (this.canRead()) return result;
  }

  /** The rows whose cell in this column has more than one entry, as far as this iPad has them. */
  async readSeveralEntries(selection: DatabaseSelection, propertyId: string): Promise<SeveralEntries | undefined> {
    const { accountId } = this.dependencies;
    const readSource = (tx: Parameters<typeof readableProjection>[0]) => this.schemaSource(tx, selection);
    return this.replica.readSnapshot(function* (tx) {
      const source = yield* readSource(tx);
      if (!source) return;
      const { state, schema } = source;
      const bodies = yield* tx.all<{ body: string }>("SELECT body FROM database_frames WHERE selection = ? AND kind = 'row'", [state.key]);
      const raw = new Map(bodies.map(({ body }) => JSON.parse(body) as RowFrame).map((frame) => [frame.row.id, frame]));
      const edits = new Map((yield* rowCommands(tx, selection.databaseId, state)).map(({ target, entries }) => [target, entries]));
      const reciprocal = yield* reciprocalEdits(tx, state, schema.properties, accountId);
      const order = new Set([...manualRowIds(yield* rowLinks(tx, state.key)), ...edits.keys()]);
      const rows = [...order].flatMap((id) => {
        const own = { raw: raw.get(id), entries: edits.get(id) ?? [] };
        const row = applyReciprocal(overlayRow(schema.properties, own.raw, own.entries, accountId), reciprocal.get(id), own)?.row;
        const value = row?.values[propertyId];
        return row && Array.isArray(value) && value.length > 1 ? [{ id, title: row.title, entries: value.length }] : [];
      });
      return rows.length ? { total: rows.length, rows: rows.slice(0, SEVERAL_ENTRIES_MAX) } : undefined;
    });
  }

  createProperty(selection: DatabaseSelection, id: string, value: unknown) {
    const input = parsePropertyInput(value);
    if (!input) return Promise.reject(new PropertyEditError("base", "The settings of the new property are incomplete."));
    return this.changeProperty(selection, { kind: "create", id, input });
  }

  /** Queues one change of the columns. It shows at once and is sent, in order, when the server can be reached. */
  async changeProperty(selection: DatabaseSelection, action: PropertyAction, supersedes?: string): Promise<string | undefined> {
    const readSource = (tx: Parameters<typeof readableProjection>[0]) => this.schemaSource(tx, selection);
    const plan = function* (tx: Parameters<typeof readableProjection>[0]) {
      const source = yield* readSource(tx);
      if (!source) throw new PropertyEditError("unavailable", "This database does not permit property changes.");
      const planned = yield* planPropertyChange(tx, source, selection.databaseId, action, supersedes);
      return planned && { ...planned, context: source.context };
    };
    const next = await this.replica.readSnapshot(plan);
    if (!next) return;
    const { draft, effect, context } = next;
    // The replica can change between the plan and the write. Nothing is queued on another base.
    const replace = function* (tx: WriteTransaction) {
      const live = yield* plan(tx);
      if (!live || live.replaces !== next.replaces || !equalValue(live.context, context) || !equalValue(live.draft as FieldValue | undefined, draft as FieldValue | undefined)) {
        throw new PropertyEditError("changed", "The property changed.");
      }
      if (!live.replaces) return;
      const removed = yield* tx.run(
        { table: "sync_outbox", key: JSON.stringify(["database-schema", selection.databaseId]) },
        `DELETE FROM sync_outbox WHERE id = ? AND state = 'queued' AND wire_command IS NULL AND receipt IS NULL AND ${visibleCommand}`,
        [live.replaces],
      );
      if (removed.changes !== 1) throw new PropertyEditError("changed", "The property changed.");
    };
    if (draft) return this.dependencies.sync.enqueue(draft, effect, context, undefined, replace, supersedes);
    await this.replica.write(replace);
  }

  /**
   * Adds an option typed into a select, status or multi-select cell to the property's settings, or offers one that is there
   * for other rows in this one too.
   */
  async addOption(selection: DatabaseSelection, property: DatabaseProperty, name: string, makeId: () => string, chosen: NewOption = { kind: "create" }): Promise<string> {
    const title = name.trim().slice(0, 100);
    if (!hasOptions(property.type) || !title || (property as ProjectedProperty).pending) throw new PropertyEditError("unavailable", "This property has no options.");
    const options = property.config.options ?? [];
    const save = (next: OptionInput[]) =>
      this.changeProperty(selection, { kind: "update", expected: property, config: { ...property.config, options: next as SelectOption[] } });
    if (chosen.kind === "offer") {
      const option = options.find(({ id }) => id === chosen.id);
      if (!option) throw new PropertyEditError("changed", "The option is gone.");
      const { id, when: now } = option;
      const when = chosen.when && { ...chosen.when, isAnyOf: [...new Set([...(now?.propertyId === chosen.when.propertyId ? now.isAnyOf : []), ...chosen.when.isAnyOf])] };
      // Offered everywhere meanwhile: nothing is left to do.
      if (now) await save(options.map((entry) => (entry.id === id ? { ...entry, when } : entry)));
      return id;
    }
    const { when } = chosen;
    // Made for what a row is of: one of the same name is for others, and the person was offered that one first.
    const same = !when && options.find((option) => option.name?.trim().toLocaleLowerCase() === title.toLocaleLowerCase());
    if (same) return same.id;
    const option = newOption(title, options, makeId(), property.type === "status" ? "todo" : undefined);
    await save([...options, { ...option, ...(when && { when }) }]);
    return option.id;
  }

  /**
   * Applies a refused change again, on top of the column as it is now and as the person has just seen it. If it isn't what they
   * saw, nothing is changed: the record keeps the column as it is now, and `PropertyChangedAgain` brings it for another choice.
   */
  async replacePropertyFailure(record: NotSent) {
    const { command, values } = record;
    // Refused with the rows that have several: the answer is to keep the first entry in each.
    const several = command.type === "property.setMeaning" && !!severalEntries(record);
    if (!isPropertyCommand(command) || command.type === "property.create" || (!isPropertyConflict(record.reason) && !several)) {
      throw new EditRefused("mobileSidebar.notAccepted", "Review the current property before submitting.");
    }
    const selection = { databaseId: propertyDatabase(command) };
    const release = await this.retainForViewing(selection);
    try {
      if ((await this.refreshForViewing(selection)) !== "current") throw new PropertyEditError("unavailable", "The property is unavailable.");
      const source = await this.replica.readSnapshot((tx) => this.schemaSource(tx, selection));
      if (!source) throw new PropertyEditError("unavailable", "This database does not permit property changes.");
      const { properties } = source.schema;
      if (command.type === "properties.reorder") {
        const wanted = command.payload.propertyIds.filter((id) => properties.some((property) => property.id === id));
        const order = [...wanted, ...properties.flatMap(({ id }) => (wanted.includes(id) ? [] : [id]))];
        const queued = await this.changeProperty(selection, { kind: "move", order }, command.id);
        if (!queued) await this.dependencies.sync.discardNotSent?.(command.id);
        return queued;
      }
      if (command.type === "properties.setTaskColumns") {
        const { status, assignee, due } = command.payload;
        const chosen = [status, assignee, due].filter((id) => id !== null);
        if (chosen.some((id) => !properties.some((property) => property.id === id))) throw new PropertyEditError("deleted", "A column of the task list was deleted.");
        const current = declaredTaskColumnIds(source.schema);
        if (!equalValue(current, values.taskColumns?.current)) {
          const taskColumns = { intent: { status, assignee, due }, current };
          await this.replica.write((tx) => reviewed(tx, command.id, { taskColumns: current }));
          throw new PropertyChangedAgain({ ...record, values: { taskColumns } }, "mobileTaskList.changedAgain");
        }
        const queued = await this.changeProperty(selection, { kind: "tasks", columns: { status, assignee, due } }, command.id);
        if (!queued) await this.dependencies.sync.discardNotSent?.(command.id);
        return queued;
      }
      const expected = properties.find(({ id }) => id === command.payload.id);
      if (!expected && command.type === "property.delete") {
        await this.dependencies.sync.discardNotSent?.(command.id);
        return;
      }
      const present = expected ? (propertyDefinition(expected) as FieldValue) : null;
      if (!expected || (!several && !equalValue(present, refusedProperty(record)))) {
        await this.replica.write(function* (tx) {
          yield* reviewed(tx, command.id, { property: present });
        });
        if (!expected) throw new PropertyEditError("deleted", "The property was deleted.");
        throw new PropertyChangedAgain({ ...record, values: { ...record.values, property: { ...record.values.property!, current: present } } });
      }
      let action: PropertyAction;
      if (command.type === "property.delete") action = { kind: "delete", expected };
      else if (command.type === "property.setMeaning") action = { kind: "meaning", expected, change: { single: command.payload.single, keep: several ? "first" : command.payload.keep } };
      else {
        const { name, type } = command.payload;
        const mine = command.payload.config as PropertyConfig | undefined;
        const before = values.property?.base as { config?: PropertyConfig } | undefined;
        const config = mine?.button && expected.type === "button" ? changeButtonForm(expected, mine.button.form) : mine && rebasedConfig(before?.config, mine, expected.config);
        action = { kind: "update", expected, name, type, config, named: record.offers?.related };
      }
      const queued = await this.changeProperty(selection, action, command.id);
      // The column already is what the person wanted.
      if (!queued) await this.dependencies.sync.discardNotSent?.(command.id);
      return queued;
    } finally {
      release();
    }
  }

  /** Whether the server takes a row's place in the manual order. Without a connection, as it said last. */
  private supportsRowPlace = () => this.dependencies.transport.supportsRowPlace?.() === true;

  private supportsLinkChanges = () => this.dependencies.transport.supportsLinkChanges?.() === true;

  private viewCommandsAvailable = () => this.canRead() && this.dependencies.transport.supportsViews?.() === true;

  changeView(selection: DatabaseSelection, action: ViewAction, supersedes?: string) {
    const { sync } = this.dependencies;
    if (!sync.enqueueViews) throw new EditRefused("mobileView.unavailable", "View commands are unavailable.");
    return writeView(sync.enqueueViews.bind(sync), selection, action, this.viewCommandsAvailable, supersedes);
  }

  async readPresentation(selection: DatabaseSelection) {
    if (!this.canRead() || this.replica.restoredFromBackup) return;
    const presentation = await this.replica.readSnapshot((tx) => readPresentation(tx, selection));
    if (this.canRead()) return presentation;
  }

  /** `from`: the document that was read and edited. Throws `PresentationChanged` when it is no longer the present one. */
  changePresentation(
    databaseId: string,
    from: PresentationDocument | null,
    document: PresentationDocument | null,
    supersedes?: string,
    /** Rows chosen for its conditions: this iPad's copy names them only once the server has them. */
    named?: Record<string, RelatedRow>,
  ) {
    const { sync } = this.dependencies;
    if (!sync.enqueuePresentation) throw new Error("Presentation commands are unavailable.");
    return writePresentation(sync.enqueuePresentation.bind(sync), databaseId, from, document, this.canRead, supersedes, named);
  }

  /** For the editor "Customise page". `heldId`: a change in "Not sent" that is reviewed. */
  async readArrangement(databaseId: string, heldId?: string) {
    if (!this.canRead() || this.replica.restoredFromBackup) return;
    const arrangement = await this.replica.readSnapshot((tx) => readArrangement(tx, databaseId, this.dependencies.accountId, heldId));
    if (this.canRead()) return arrangement;
  }

  /** What the pages of another database can show of this one. */
  async readShownDatabase(databaseId: string) {
    if (!this.canRead() || this.replica.restoredFromBackup) return;
    const shown = await this.replica.readSnapshot((tx) => readShownDatabase(tx, databaseId));
    if (this.canRead()) return shown;
  }

  subscribeArrangement(listener: () => void) {
    const stop = [this.subscribeColumns(listener), this.people.subscribe(listener)];
    return () => stop.forEach((end) => end());
  }

  /** Takes the arrangement away that wasn't sent: the one the server has stays. */
  discardArrangement(heldId: string) {
    return this.dependencies.sync.discardNotSent?.(heldId) ?? Promise.resolve(false);
  }

  async reapplyView(id: string) {
    const { sync } = this.dependencies;
    const item = (await sync.readNotSent()).find(({ command }) => command.id === id);
    if (!item || !isViewCommand(item.command) || !sync.discardNotSent)
      throw new EditRefused("mobileSidebar.heldGone", "The edit is no longer available for review.");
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
    if ((await this.refresh(selection, true)) !== "current") throw new EditRefused("mobileDatabase.unavailableHere", "The placement is unavailable.");
    const view = this.openView(selection);
    let views;
    try {
      views = (await view.read(0, 0))?.info.views;
    } finally {
      view.close();
    }
    if (!views) throw new EditRefused("mobileDatabase.unavailableHere", "The placement is unavailable.");
    const { id: viewId } = command.payload;
    const { discardNotSent } = this.dependencies.sync;
    const exists = views.some(({ id }) => id === viewId);
    if ((command.type === "view.create" && exists) || (command.type === "view.delete" && !exists)) {
      if (!(await discardNotSent?.(id))) throw new EditRefused("mobileSidebar.heldGone", "The edit is no longer available for review.");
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
        if (!(await discardNotSent?.(id))) throw new EditRefused("mobileSidebar.heldGone", "The edit is no longer available for review.");
        return;
      }
      await this.changeView(selection, { kind: "update", id: viewId, patch: { name, type, position, config, unsetConfig } }, id);
    }
  }

  async createRelatedRow(selection: DatabaseSelection, propertyId: string, id: string, title: string) {
    const { draft, effect, context, guard } = await this.prepareRelatedRow(selection, propertyId, { id, title });
    return this.dependencies.sync.enqueue(draft, effect ?? {}, context, undefined, guard);
  }

  private async prepareRelatedRow(selection: DatabaseSelection, propertyId: string, row: RelatedRowDraft) {
    const choices = await this.readRelationChoices(selection, propertyId, { ids: [] });
    if (!choices?.canCreate || selection.rowId) throw new EditRefused("mobileDatabase.readOnly", "The related database does not permit new rows.");
    return this.prepareRowCreate({ databaseId: choices.databaseId }, row, [
      function* (tx) {
        const source = yield* readRelationChoices(tx, selection, propertyId, { ids: [] });
        if (!source?.canCreate || source.databaseId !== choices.databaseId)
          throw new EditRefused("mobileDatabase.changedMeanwhile", "The related database access changed.");
      },
    ]);
  }

  async createRow(selection: DatabaseSelection, input: RowCreate, checks: readonly WriteCheck[] = []): Promise<string> {
    const { draft, effect, context, guard } = await this.prepareRowCreate(selection, input, checks);
    return this.dependencies.sync.enqueue(draft, effect ?? {}, context, function* (tx, command) {
      const { id, pageType, databaseId, initialSheetId } = draft.payload;
      if (!pageType || pageType === "document") yield* seedDocument(tx, id, command, databaseId);
      if (pageType === "whiteboard" || (pageType === "notebook" && initialSheetId === id)) yield* seedSurface(tx, id, pageType);
    }, guard);
  }

  private async prepareRowCreate(selection: DatabaseSelection, input: RowCreate, checks: readonly WriteCheck[]): Promise<RowCommandWrite<"row.create">> {
    if (selection.rowId) throw new Error("Open the database to create a row.");
    const { state, schema, optionCommands } = await this.writeInputs(selection, input.id);
    const { id, title, pageType, after } = input;
    const { databaseId } = selection;
    const values = input.values ?? {};
    const pluginProperties = schema.properties.filter((prop) => prop.type === "plugin" && Object.hasOwn(values, prop.id));
    const plugins = this.dependencies.plugins;
    function checkPluginDefaults() {
      const catalog = plugins?.();
      if (pluginProperties.some((prop) => !canWritePluginCell(prop, values[prop.id], catalog))) {
        throw new EditRefused("mobileDatabase.propertyReadOnly", "This plugin property cannot be edited.");
      }
    }
    // The project of the only one they may make rows in, where none is named. Another one is refused here, and not once it is sent.
    const row = placed({ ...making(schema), related: {} }, { values: cleanValues(schema.properties, values), links: input.links });
    if (!row || row === "ask") throw new EditRefused("mobileDatabase.noNewRowHere", "No row can be made there.");
    const { values: cells, links } = row;
    const draft: RowCommandWrite<"row.create">["draft"] = {
      type: "row.create",
      payload: {
        id, databaseId: selection.databaseId, title, pageType, after, links, values: cells,
        ...(pageType === "notebook" && this.dependencies.offlineNotebook?.() && { initialSheetId: id }),
      },
      base: {},
      dependsOn: [...new Set([...optionCommands(cells), ...(await this.replica.readSnapshot((tx) => rowsToWaitFor(tx, state, schema.properties, cells, { databaseId, id: after })))])],
    };
    const started = startingStatus(schema.properties, cells, links);
    return {
      draft,
      ...(started && { effect: { startingStatus: started } }),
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
      place,
      links: changes,
      dependsOn: after,
    }: {
      expected?: CellEdits;
      checkAdvancedChoices?: boolean;
      relatedRows?: { propertyId: string; rows: readonly RelatedRowDraft[] };
      /** The cells must still read these values, local edits included, when the edit is queued. */
      live?: CellEdits;
      /** Runs in the transaction that queues the edit, with its command ID. A throw queues nothing. */
      project?: (tx: WriteTransaction, id: string) => Task<void>;
      fileUploadId?: string;
      /** Where the row goes in the manual order, with its cells or on its own: one edit, that is made whole or not at all. */
      place?: RowPlace;
      /** What changes in the relation cells among them, by column: sent in place of their lists, if the server takes it. */
      links?: Record<string, LinkChange>;
      /** Commands that have to succeed first: the edit goes with them, or not at all. */
      dependsOn?: readonly string[];
    } = {},
  ): Promise<string> {
    if (selection.rowId && selection.rowId !== rowId) throw new Error("This row is outside the database selection.");
    if (place && (selection.rowId || !this.supportsRowPlace())) throw new EditRefused("mobileDatabase.reorderUnavailable", "Rows can't be put in order here.");
    const beside = place && ("before" in place ? place.before : place.after);
    if (beside === rowId) throw new Error("A row can't be put beside itself.");
    const { state, schema, frame, entries, optionCommands, besideCreate } = await this.writeInputs(selection, rowId, beside);
    if (!frame && !entries.some(({ command }) => command.type === "row.create"))
      throw new EditRefused("mobileDatabase.rowGone", "The row is unavailable offline.");
    if (place && !ordersRows(schema)) throw new EditRefused("mobileDatabase.reorderUnavailable", "Rows can't be put in order here.");
    const values = cleanValues(schema.properties, input, this.supportsLinkChanges() ? changes : undefined);
    const pluginProperties = schema.properties.filter((prop) => prop.type === "plugin" && Object.hasOwn(values, prop.id));
    if (!Object.keys(values).length && !place) throw new Error("Supply at least one cell to edit.");
    const previous = overlayRow(schema.properties, frame, entries, this.dependencies.accountId);
    for (const { id, name } of schema.properties) {
      if (!Object.hasOwn(values, id) || sameCell(values[id] ?? null, previous?.row.values[id] ?? null)) continue;
      if (fixedCell(schema, id)) throw new EditRefused("mobileDatabase.propertyReadOnly", "This property cannot be edited.");
      const beside = rightsBeside(schema);
      const [now, next] = [linkEntries(previous?.row.values[id]), linkEntries(values[id])];
      const project = beside?.accessPropertyId === id;
      if ((project && next.some((entry) => !now.includes(entry) && !beside.createIn.includes(entry))) || (keptCell(schema, id) && now.length && !next.length))
        throw new LinkRefused("error.projectNeeded", name);
    }
    const followed = followingStatus(schema.properties, entries, previous?.row.values ?? {}, values);
    Object.assign(values, followed);
    const base: CommandDraft["base"] = {};
    const dependsOn = new Set([...optionCommands(values), ...(after ?? [])]);
    const originals: NonNullable<NonNullable<LocalEffect["rowBase"]>["values"]> = {};
    const over: NonNullable<NonNullable<LocalEffect["rowBase"]>["over"]> = {};
    const effect: LocalEffect = followed ? { startingStatus: followed } : {};
    if (place) {
      // Both rows have to be there first: this one, and the one it goes beside. Without that one, its cells still go out.
      const create = entries.find((entry) => pending(entry) && entry.command.type === "row.create");
      if (create) dependsOn.add(create.id);
      if (besideCreate) dependsOn.add((effect.placeOn = besideCreate));
    }
    const birth = frame && Date.parse(frame.row.createdAt);
    const title = schema.properties.find((p) => p.type === "title");
    const writesCell = ({ command }: Entry, id: string) =>
      command.type === "row.create" || (command.type === "row.setCells" && Object.hasOwn(command.payload.values, id));
    for (const id of Object.keys(values)) {
      const field = "p:" + id;
      const column = schema.properties.find((prop) => prop.id === id)!;
      const seen = (previous?.row.values[id] ?? null) as string[] | null;
      const change = this.supportsLinkChanges() ? (changes?.[id] ?? (holdsOne(column) ? undefined : linksAfter(entries, field, seen, values[id]))) : undefined;
      if (change) {
        // No base: it goes with whatever the cell holds by then. What was written here before it still goes first: a card
        // dragged twice would otherwise end in both columns if the first drag has to be sent again.
        (effect.links ??= {})[field] = change;
        originals[field] = seen;
        const earlier = entries.findLast((entry) => pending(entry) && writesCell(entry, id));
        if (earlier) dependsOn.add(earlier.id);
        continue;
      }
      // Use the same latest visible value as the overlay. A ready receipt is
      // an observation, while a pending write is still a prerequisite.
      for (let index = entries.length - 1; index >= 0; index--) {
        const entry = entries[index]!;
        const { command } = entry;
        if (entry.effect.ofMany && writesCell(entry, id)) {
          // Given to many rows at once: there is nothing of it to go by for a single one. The cell counts as this edit has seen it
          // if it holds that value, or what it held before, should the server refuse this row in the change.
          const before: FieldValue[] = [];
          for (let at = index; pending(entries[at]!) && entries[at]!.effect.ofMany; at--) {
            if (writesCell(entries[at]!, id)) before.push((overlayRow(schema.properties, frame, entries.slice(0, at), this.dependencies.accountId)?.row.values[id] ?? null) as FieldValue);
            if (!at) break;
          }
          originals[field] = seen;
          if (before.length) over[field] = before;
          const create = entries.find((entry) => pending(entry) && entry.command.type === "row.create");
          if (create) dependsOn.add(create.id);
          break;
        }
        if (pending(entry) && writesCell(entry, id)) {
          base[field] = { commandId: entry.id };
          dependsOn.add(entry.id);
          break;
        }
        const observed = visibleReceiptTarget(entry)?.fields[field];
        if (observed) {
          const [observedClock, observedBirth] = observed.revision.split(".").map(Number);
          if (!Number.isSafeInteger(observedClock) || !Number.isSafeInteger(observedBirth) || (birth !== undefined && birth !== observedBirth))
            throw new EditRefused("mobileDatabase.changedMeanwhile", "The row changed. Refresh it before editing.");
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
        if (!frame) throw new EditRefused("mobileDatabase.rowGone", "The row is unavailable offline.");
        originals[field] = id === title?.id ? frame.row.title : ((frame.row.values[id] ?? null) as FieldValue);
      }
    }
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
          throw new EditRefused("mobileDatabase.personUnavailable", "The selected person is unavailable.");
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
      throw new EditRefused("mobileDatabase.sharedRow", "Advanced cells require access to the database.");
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
        const barred = choices?.rows.find((row) => row.barred);
        if (barred) throw new LinkRefused(barred.barred!, property.name);
        // An empty column of a board: the server named its row to this account, and nothing else here does.
        const missing = ids.filter((id) => !choices?.rows.some((row) => row.id === id));
        const named = yield* namedInGroups(tx, selectionKey(selection), property.config.databaseId ?? "", missing);
        if (named.length !== missing.length) throw new EditRefused("mobileDatabase.rowGone", "The related row is unavailable.");
        Object.assign(prerequisites, choices?.prerequisites);
      }
      return prerequisites;
    };
    if (checkAdvancedChoices) await this.checkLinks(selection, rowId, additions);
    if (additions.length) {
      const targets = await this.replica.readSnapshot(verifyChoices);
      for (const id of Object.keys(targets)) dependsOn.add(id);
      if (Object.keys(targets).length) effect.relatedRowTargets = targets;
    }
    const afterMany = Object.keys(over).length > 0;
    if ((frame || afterMany) && Object.keys(originals).length)
      effect.rowBase = { ...(frame && { createdAt: Date.parse(frame.row.createdAt) }), values: originals, ...(afterMany && { over }) };
    effect.twinProperties = {};
    for (const { id, type, config } of schema.properties) {
      if (type !== "relation" || !config.twinPropertyId || !Object.hasOwn(values, id)) continue;
      const field = "p:" + id;
      if (config.databaseId) effect.twinProperties[field] = { databaseId: config.databaseId, propertyId: config.twinPropertyId };
      if (effect.links?.[field]) continue;
      (effect.twinFields ??= []).push(field);
      const revision = frame?.twinRevisions?.[field];
      if (revision && !base[field]) {
        base[field] = revision;
        (effect.projectedTwinFields ??= []).push(field);
      }
    }
    const draft: RowCommandWrite<"row.setCells">["draft"] = {
      type: "row.setCells",
      payload: { id: rowId, databaseId: selection.databaseId, values, ...place, ...(fileUploadId && { fileUploadId, exactBases: true }) },
      base,
      dependsOn: [...dependsOn],
    };
    const checks: WriteCheck[] = [];
    if (additions.length) {
      checks.push(function* (tx) {
        for (const id of Object.keys(yield* verifyChoices(tx))) {
          if (!dependsOn.has(id)) throw new EditRefused("mobileDatabase.changedMeanwhile", "The related row changed.");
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
            throw new EditRefused("mobileDatabase.propertyReadOnly", "This plugin property cannot be edited.");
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

  supportsManyRows() {
    return this.dependencies.transport.supportsManyRows?.() === true;
  }

  /**
   * Gives many rows the same values: one change, that shows at once and is sent as one. It takes those of the rows that can be
   * changed here, and says how many. The server judges each of them again.
   */
  async setManyCells(selection: DatabaseSelection, ids: readonly string[], input: CellEdits): Promise<{ id: string; rows: number }> {
    if (!this.supportsManyRows()) throw new EditRefused("mobileDatabase.manyRowsOlderServer", "The server can't change many rows at once.");
    if (!this.canRead() || this.replica.restoredFromBackup) throw new EditRefused("mobileDatabase.unavailableHere", "The database is unavailable offline.");
    const directory = Object.values(input).some(Array.isArray) ? await this.people.read(selection) : undefined;
    const people = new Set([this.dependencies.accountId, ...(directory?.users.map(({ id }) => id) ?? [])]);
    const plan = (tx: ReadTransaction) =>
      planManyRows(tx, selection, ids, input, { people, clean: cleanValues, prerequisites: optionPrerequisites });
    const planned = await this.replica.readSnapshot(plan);
    const { draft, context } = planned;
    const { canRead } = this;
    const id = await this.dependencies.sync.enqueue(draft, {}, context, undefined, function* (tx) {
      if (!canRead() || !sameCell(yield* plan(tx), planned)) throw new EditRefused("mobileDatabase.changedMeanwhile", "The rows changed.");
    });
    return { id, rows: draft.payload.ids.length };
  }

  /** The rows that a change of many, once it is answered, left as they were: those refused, and how many are gone. */
  async readLeftRows(id: string): Promise<{ refused: string[]; missing: number } | undefined> {
    const [entry] = await this.replica.read<{ left: string | null; ids: string }>(
      "SELECT json_extract(effect, '$.leftRows') AS left, json_extract(command, '$.payload.ids') AS ids FROM sync_outbox WHERE id = ? AND state = 'not_sent'",
      [id],
    );
    if (!entry || !this.canRead()) return;
    const left: LeftRows = entry.left ? JSON.parse(entry.left) : { refused: [{ reason: "", ids: JSON.parse(entry.ids) }], missing: [] };
    return { refused: left.refused.flatMap(({ ids }) => ids), missing: left.missing.length };
  }

  /** Refuses links that the server would refuse, where the copy can tell: to the row itself, or going round in a circle. */
  private async checkLinks(selection: DatabaseSelection, rowId: string, additions: readonly LinkAddition[]) {
    if (!additions.some(({ property }) => isLinkColumn(property))) return;
    const { accountId } = this.dependencies;
    const problem = await this.replica.readSnapshot((tx) => readLinkProblem(tx, selection, rowId, additions, accountId));
    if (problem) throw new LinkRefused(problem.label, problem.column);
  }

  /** These rows of the database as links show them, without those that aren't on this iPad. */
  async readLinkedRows(selection: DatabaseSelection, ids: readonly string[]): Promise<Map<string, LinkedRow>> {
    return (await this.readCopy(selection, (tx, copy) => readLinkedRows(tx, copy, ids))) ?? new Map();
  }

  /** How many rows here lose an entry when these columns go. */
  async countLinkedRows(selection: DatabaseSelection, columns: readonly string[]): Promise<number> {
    return (await this.readCopy(selection, (tx, copy) => countLinkedRows(tx, copy, columns))) ?? 0;
  }

  private async readCopy<T>(selection: DatabaseSelection, read: (tx: ReadTransaction, copy: Copy) => Task<T>): Promise<T | undefined> {
    const account = this.dependencies.accountId;
    if (!this.canRead() || this.replica.restoredFromBackup) return;
    const result = await this.replica.readSnapshot(function* (tx) {
      const projection = yield* readableProjection(tx, selectionKey(selection));
      const schema = projection && (yield* shownProjection(tx, selection, projection));
      return projection && schema ? yield* read(tx, { projection, selection, properties: schema.properties, account }) : undefined;
    });
    return this.canRead() ? result : undefined;
  }

  /** A row's cells as the next edit would see them: the cached row with its queued local edits. */
  async readLiveRow(selection: DatabaseSelection, rowId: string) {
    const { schema, frame, entries } = await this.writeInputs(selection, rowId);
    return { schema, row: overlayRow(schema.properties, frame, entries, this.dependencies.accountId)?.row };
  }

  private writeInputs(selection: DatabaseSelection, id: string, beside?: string | null) {
    const key = selectionKey(selection);
    const { replica } = this;
    if (!this.canRead() || replica.restoredFromBackup) throw new EditRefused("mobileDatabase.unavailableHere", "The database is unavailable offline.");
    return replica.readSnapshot(function* (tx) {
      const state = yield* readableProjection(tx, key);
      if (!state) throw new EditRefused("mobileDatabase.unavailableHere", "The database is unavailable offline.");
      const bodies = yield* frameBodies(tx, key, ["schema", frameKey("row", id)]);
      const stored = bodies.find((frame): frame is DatabaseSchema => frame.type === "schema");
      if (!stored || !editsSomeRows(stored)) throw new EditRefused("mobileDatabase.readOnly", "This database does not permit edits.");
      const { schema, entries: definitions } = yield* shownSchema(tx, selection.databaseId, state, stored);
      const frame = bodies.find((frame): frame is RowFrame => frame.type === "row");
      const [overlay] = yield* rowCommands(tx, selection.databaseId, state, [id]);
      if (!mayWriteRow(stored, frame, true)) throw new EditRefused("mobileDatabase.readOnly", "This row does not permit edits.");
      let besideCreate: string | undefined;
      if (beside) {
        const [other] = yield* rowCommands(tx, selection.databaseId, state, [beside]);
        besideCreate = other?.entries.find((entry) => pending(entry) && entry.command.type === "row.create")?.id;
        const [known] = yield* frameBodies(tx, key, [frameKey("row", beside)]);
        if (!known && !other?.entries.some((entry) => entry.command.type === "row.create"))
          throw new EditRefused("mobileDatabase.rowGone", "The row beside it is unavailable.");
      }
      return { state, schema, frame, entries: overlay?.entries ?? [], besideCreate, optionCommands: (values: CellEdits) => optionPrerequisites(stored, definitions, values) };
    });
  }

  private writeGuard(state: ProjectionState, schema: DatabaseSchema, draft: CommandDraft, checks: readonly WriteCheck[]) {
    const { canRead } = this;
    const { databaseId } = selectionFromKey(state.key);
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
        throw new EditRefused("mobileDatabase.changedMeanwhile", "The database access changed.");
      // Its place isn't part of a locked row.
      if (draft.type === "row.setCells" && Object.keys(draft.payload.values).length) {
        const [row] = yield* tx.all<{ locked: number | null }>("SELECT json_extract(frame, '$.locked') AS locked FROM sync_frames WHERE key = ?", [
          "page:" + draft.payload.id,
        ]);
        if (row?.locked) throw new EditRefused("error.pageLocked", "This row is locked.");
      }
      if (current.position !== state.position) {
        const [stored] = yield* frameBodies(tx, state.key, ["schema"]);
        const live = stored?.type === "schema" && editsSomeRows(stored) ? (yield* shownSchema(tx, databaseId, current, stored)).schema : undefined;
        if (!live || !sameCell(live.properties, schema.properties))
          throw new EditRefused("mobileDatabase.changedMeanwhile", "The database properties changed.");
        if (draft.type === "row.setCells") {
          const [frame] = yield* frameBodies(tx, state.key, [frameKey("row", draft.payload.id)]);
          const [overlay] = yield* rowCommands(tx, draft.payload.databaseId, current, [draft.payload.id]);
          if (frame?.type !== "row" && !overlay?.entries.some((entry) => entry.command.type === "row.create" && pending(entry))) {
            throw new EditRefused("mobileDatabase.rowGone", "The row is unavailable offline.");
          }
          if (stored?.type !== "schema" || !mayWriteRow(stored, frame?.type === "row" ? frame : undefined, true))
            throw new EditRefused("mobileDatabase.changedMeanwhile", "The database access changed.");
        }
      }
      for (const check of checks) {
        const work = check(tx, current);
        if (work) yield* work;
      }
    };
  }
}
