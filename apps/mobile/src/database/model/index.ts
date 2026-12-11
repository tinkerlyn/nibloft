import { equalValue } from "../../sync/editValues";
import { isViewCommand, viewField, viewIntent, type ViewCommand } from "../view-config/command";
import { writeView, type ViewAction } from "../view-config/writes";
import { COMPUTED_TYPES, valueSchema, type DatabaseProperty } from "../../reuse/database";
import type { Replica, Task, WriteTransaction } from "../../storage";
import type { SyncEngine } from "../../sync/engine";
import type { CommandDraft, LocalEffect } from "../../sync/types";
import type { CellDraftSlot } from "../cells/core/drafts";
import { overlayRow, pending, rowCommands, sameCell } from "./overlay";
import type { PluginCatalog } from "../../plugins/fallback/catalog";
import { canWritePluginCell } from "../../plugins/registry";
import { RatingConflict } from "../../plugins/rating/conflict";
import { DatabaseReplica, frameBodies, frameKey, readableProjection, selectionFromKey, type ProjectionState } from "./replica";
import { selectionKey } from "./selection";
import type { CellEdits, DatabaseSchema, DatabaseSelection, DatabaseTransport, RowCreate, RowFrame } from "./types";
import { DatabaseView, type RowTitle, type ViewOptions } from "./view";

export type { DatabaseSelection, DatabaseTransport, ViewChange, ViewInfo, ViewRow, ViewWindow, CellMark, RowCreate, CellEdits } from "./types";
export type { ViewOptions, ViewWork } from "./view";

type Dependencies = {
  accountId: string;
  sync: Pick<SyncEngine, "enqueue" | "readNotSent"> & Partial<Pick<SyncEngine, "enqueueViews" | "discardNotSent">>;
  transport: DatabaseTransport;
  now?: () => number;
  canRead?: () => boolean;
  cellDraft?: (databaseId: string, rowId: string, propertyId: string) => CellDraftSlot;
  plugins?: () => PluginCatalog | undefined;
};
type WriteCheck = (tx: WriteTransaction, current: ProjectionState) => Task<void> | void;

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
  private readonly canRead: () => boolean;
  private readonly views = new Set<DatabaseView>();
  private readonly running = new Map<string, { controller: AbortController; result: ReturnType<DatabaseReplica["refresh"]> }>();
  private instant: number | undefined;
  private readonly viewing = new Map<string, number>();
  private readonly activeSelections = () => [...this.viewing.keys()];

  constructor(replica: Replica, dependencies: Dependencies) {
    this.replica = replica;
    this.dependencies = dependencies;
    this.data = new DatabaseReplica(replica, dependencies.transport);
    this.canRead = () => dependencies.canRead?.() ?? true;
  }

  follow(selection: DatabaseSelection) {
    return this.data.follow(selection);
  }

  cellDraft(selection: DatabaseSelection, rowId: string, propertyId: string) {
    return this.dependencies.cellDraft?.(selection.databaseId, rowId, propertyId);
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

  async refreshForViewing(selection: DatabaseSelection) {
    const result = await this.refresh(selection);
    if (result === "current") this.cancelEvicted(await this.data.trimViewing(this.activeSelections));
    return result;
  }

  unfollow(selection: DatabaseSelection) {
    this.cancelRefresh(selection);
    return this.data.unfollow(selection);
  }

  refresh(selection: DatabaseSelection, renewViewRevisions = false): ReturnType<DatabaseReplica["refresh"]> {
    if (!this.canRead()) return Promise.resolve("superseded" as const);
    const key = selectionKey(selection);
    const running = this.running.get(key);
    if (running) return renewViewRevisions ? running.result.then(() => this.refresh(selection, true)) : running.result;
    const controller = new AbortController();
    const result = this.data.refresh(selection, controller.signal, renewViewRevisions).finally(() => {
      if (this.running.get(key)?.controller === controller) this.running.delete(key);
    });
    this.running.set(key, { controller, result });
    return result;
  }

  cancelRefresh(selection: DatabaseSelection): void {
    const key = selectionKey(selection);
    this.running.get(key)?.controller.abort();
    this.running.delete(key);
  }

  async refreshFollowed(): Promise<void> {
    if (!this.canRead()) return;
    const registrations = await this.replica.read<{ key: string; state: string | null; viewed_order: number }>(
      `SELECT key, state, viewed_order FROM database_selections
       WHERE state IS NOT NULL OR viewed_order = 0 OR key IN (SELECT value FROM json_each(?))
       ORDER BY registration`,
      [JSON.stringify(this.activeSelections())],
    );
    for (const { key, state, viewed_order } of registrations) {
      try {
        if (state === null && viewed_order) await this.refreshForViewing(selectionFromKey(key));
        else await this.refresh(selectionFromKey(key));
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

  observeRowTitle(databaseId: string, rowId: string, receive: (title: RowTitle) => void): () => void {
    const view = new DatabaseView(this.replica, { databaseId }, {}, Date.now, this.dependencies.accountId, this.canRead, () => false);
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

  private viewCommandsAvailable = () => this.canRead() && this.dependencies.transport.supportsViews?.() === true;

  changeView(selection: DatabaseSelection, action: ViewAction, supersedes?: string) {
    const { sync } = this.dependencies;
    if (!sync.enqueueViews) throw new Error("View commands are unavailable.");
    return writeView(sync.enqueueViews.bind(sync), selection, action, this.viewCommandsAvailable, supersedes);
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
    if (await this.refresh(selection, true) !== "current") throw new Error("The placement is unavailable.");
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

  async createRow(selection: DatabaseSelection, input: RowCreate): Promise<string> {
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
    const draft: CommandDraft = {
      type: "row.create",
      payload: { id, databaseId: selection.databaseId, title, pageType, after, values: cleanValues(schema.properties, values) },
      base: {},
      dependsOn: [],
    };
    return this.submit(state, schema, draft, {}, pluginProperties.length ? [checkPluginDefaults] : []);
  }

  async setCells(selection: DatabaseSelection, rowId: string, input: CellEdits, { expected }: { expected?: CellEdits } = {}): Promise<string> {
    if (selection.rowId && selection.rowId !== rowId) throw new Error("This row is outside the database selection.");
    const { state, schema, frame, entries } = await this.writeInputs(selection, rowId);
    if (!frame && !entries.some(({ command }) => command.type === "row.create")) throw new Error("The row is unavailable offline.");
    const values = cleanValues(schema.properties, input);
    const pluginProperties = schema.properties.filter((prop) => prop.type === "plugin" && Object.hasOwn(values, prop.id));
    if (!Object.keys(values).length) throw new Error("Supply at least one cell to edit.");
    const base: CommandDraft["base"] = {};
    const dependsOn = new Set<string>();
    const originals: NonNullable<LocalEffect["rowBase"]>["values"] = {};
    const title = schema.properties.find((p) => p.type === "title");
    for (const id of Object.keys(values)) {
      const previous = entries.findLast(
        ({ command, state }) =>
          (state === "applied" || state === "queued" || state === "sent") &&
          (command.type === "row.create" || (command.type === "row.setCells" && Object.hasOwn(command.payload.values, id))),
      );
      const field = "p:" + id;
      if (previous) {
        base[field] = { commandId: previous.id };
        dependsOn.add(previous.id);
      } else {
        originals[field] = id === title?.id ? frame!.row.title : ((frame!.row.values[id] ?? null) as NonNullable<typeof originals>[string]);
      }
    }
    const effect: LocalEffect =
      frame && Object.keys(originals).length
        ? {
            rowBase: { createdAt: Date.parse(frame.row.createdAt), updatedAt: Date.parse(frame.row.updatedAt), values: originals },
          }
        : {};
    const draft: CommandDraft = { type: "row.setCells", payload: { id: rowId, databaseId: selection.databaseId, values }, base, dependsOn: [...dependsOn] };
    const { plugins, accountId } = this.dependencies;
    function* checkPluginEdits(tx: WriteTransaction, current: ProjectionState): Task<void> {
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
    }
    return this.submit(state, schema, draft, effect, pluginProperties.length ? [checkPluginEdits] : []);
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

  private submit(state: ProjectionState, schema: DatabaseSchema, draft: CommandDraft, effect: LocalEffect = {}, checks: readonly WriteCheck[] = []) {
    const { canRead } = this;
    const guard = function* (tx: WriteTransaction): Task<void> {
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
    return this.dependencies.sync.enqueue(draft, effect, { session: state.session!, generation: state.generation! }, undefined, guard);
  }
}
