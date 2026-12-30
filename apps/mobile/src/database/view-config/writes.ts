import { discardNotSent } from "../../sync/outbox";
import { viewFilters, type DatabaseViewInfo, type RelatedRow } from "../../reuse/database";
import type { ReadTransaction, Task } from "../../storage";
import type { SyncEngine } from "../../sync/engine";
import { equalValue, type FieldValues } from "../../sync/editValues";
import type { CommandDraft } from "../../sync/types";
import { frameBodies, readableProjection } from "../model/replica";
import type { DatabaseSelection } from "../model/types";
import { EditRefused } from "../refusals";
import { isNativeView, isViewCommand, viewField, viewIntent, viewScopeKey, type ViewCommand, type ViewPatch } from "./command";
import { canConfigureViews, projectViews, storedViews, viewEntries, viewLocks } from "./projection";

export type ViewAction =
  | { kind: "create"; id: string; name: string; type: DatabaseViewInfo["type"]; duplicateOf?: string }
  /** `named`: the rows chosen here for its filters, whose titles the copy may lack until the edit was sent. */
  | { kind: "update"; id: string; patch: ViewPatch; placementId?: string; expected?: FieldValues; named?: Record<string, RelatedRow> }
  | { kind: "delete"; id: string }
  | { kind: "move"; id: string; direction: -1 | 1 };

/** Another change of the same settings came first. `current`: what they are now, to save against once the person has chosen. */
export class ViewChanged extends EditRefused {
  constructor(readonly current: FieldValues) {
    super("mobileView.changedMeanwhile", "The view settings changed while editing.");
  }
}

export function writeView(
  enqueue: SyncEngine["enqueueViews"],
  selection: DatabaseSelection,
  action: ViewAction,
  canWrite: () => boolean,
  supersedes?: string,
): Promise<string> {
  const key = viewScopeKey(selection);
  return enqueue(function* (tx, queue) {
    if (!canWrite() || selection.rowId) throw new EditRefused("mobileView.unavailable", "View commands are unavailable.");
    const state = yield* readableProjection(tx, key);
    if (!state?.session || !state.generation) throw new EditRefused("mobileDatabase.unavailableHere", "The database is unavailable offline.");
    const context = { session: state.session, generation: state.generation };
    const [schema] = yield* frameBodies(tx, key, ["schema"]);
    const { sourceLocked, hostLocked } = yield* viewLocks(tx, selection);
    if (schema?.type !== "schema" || !canConfigureViews(selection, schema, sourceLocked, hostLocked)) {
      throw new EditRefused("mobileView.unavailable", "This placement does not permit view changes.");
    }
    const saved = yield* storedViews(tx, key);
    const entries = yield* viewEntries(tx, state);
    const views = projectViews(saved, entries, schema.linked?.inherited === true);
    const view = views.find(({ id }) => id === action.id);
    const payload = (id: string) => ({ id, databaseId: selection.databaseId, owner: selection.owner });

    function* create(input: Extract<ViewAction, { kind: "create" }>, source?: DatabaseViewInfo) {
      if (views.some(({ id }) => id === input.id) || !canWrite()) throw new Error("This view cannot be created.");
      const owned = schema?.type === "schema" && schema.linked?.inherited ? views.some(({ id }) => !saved.some((view) => view.id === id)) : true;
      if (owned && views.length >= 64) throw new EditRefused("mobileView.limit", "This placement has too many views.");
      if (input.duplicateOf && !source) throw new EditRefused("mobileView.deleted", "The view to duplicate is unavailable.");
      const previous =
        source && entries.findLast(({ command }) => isViewCommand(command) && command.payload.id === source.id && command.type !== "view.delete");
      const { id, name, type, duplicateOf } = input;
      return yield* queue(
        {
          type: "view.create",
          payload: { ...payload(id), name, type, duplicateOf },
          base: {},
          dependsOn: previous ? [previous.id] : [],
        },
        {
          view: {
            created: {
              id,
              name: name.trim(),
              type,
              config: source?.config ?? {},
              position: owned ? Math.max(-1, ...views.map(({ position }) => position)) + 1 : 0,
            },
          },
        },
        context,
        supersedes,
      );
    }

    function* change(command: Extract<ViewCommand, { type: "view.update" | "view.delete" }>, current: DatabaseViewInfo, named?: Record<string, RelatedRow>) {
      const fields = Object.keys(viewIntent(command));
      const base: CommandDraft["base"] = {};
      const original: FieldValues = {};
      const dependsOn = new Set(command.dependsOn);
      for (const field of fields) {
        const previous = entries.findLast(
          ({ command: earlier }) =>
            isViewCommand(earlier) &&
            earlier.payload.id === current.id &&
            (earlier.type === "view.create" || (earlier.type === "view.update" && (field === "view" || Object.hasOwn(viewIntent(earlier), field)))),
        );
        original[field] = viewField(current, field);
        if (previous) {
          base[field] = { commandId: previous.id };
          dependsOn.add(previous.id);
        } else {
          const revision = state?.environment?.viewRevisions?.[current.id]?.[field];
          if (revision) base[field] = revision;
        }
      }
      if (supersedes && fields.some((field) => !base[field]))
        throw new EditRefused("mobileView.refreshFirst", "Refresh the placement before reapplying this edit.");
      if (!canWrite()) throw new EditRefused("mobileView.unavailable", "View commands are unavailable.");
      const { id: _id, ...draft } = command;
      return yield* queue({ ...draft, base, dependsOn: [...dependsOn] }, { view: { original, named } }, context, supersedes);
    }

    if (action.kind === "create") {
      yield* create(
        action,
        views.find(({ id }) => id === action.duplicateOf),
      );
      return action.id;
    }
    if (!view) throw new EditRefused("mobileView.deleted", "This view is unavailable.");
    const inherited = schema.linked?.inherited === true && saved.some(({ id }) => id === view.id);
    if (action.kind === "delete") {
      if (inherited || views.length <= 1) throw new EditRefused("error.lastView", "Keep at least one view in this placement.");
      yield* change({ id: "", type: "view.delete", payload: payload(view.id), base: {}, dependsOn: [] }, view);
      return view.id;
    }
    if (action.kind === "move") {
      const at = views.indexOf(view);
      const next = views[at + action.direction];
      if (!next || inherited) return view.id;
      const ordered = [...views];
      ordered[at] = next;
      ordered[at + action.direction] = view;
      const uniquePositions = new Set(views.map(({ position }) => position)).size === views.length;
      let previous: string | undefined;
      for (const [index, item] of ordered.entries()) {
        const position = uniquePositions ? views[index]!.position : index;
        if (item.position !== position) {
          previous = yield* change(
            {
              id: "",
              type: "view.update",
              payload: { ...payload(item.id), position },
              base: {},
              dependsOn: previous ? [previous] : [],
            },
            item,
          );
        }
      }
      return view.id;
    }
    if (!isNativeView(view.type) && (action.patch.config || action.patch.unsetConfig)) throw new Error("This view cannot be configured on iPad.");
    const update: Extract<ViewCommand, { type: "view.update" }> = {
      id: "",
      type: "view.update",
      payload: { ...payload(view.id), ...action.patch },
      base: {},
      dependsOn: [],
    };
    const intent = viewIntent(update);
    if (!Object.keys(intent).length) return view.id;
    // What the view already is needs no question, whoever made it so.
    const { expected } = action;
    if (
      expected &&
      Object.keys(intent).some((field) => !equalValue(expected[field], viewField(view, field)) && !equalValue(intent[field], viewField(view, field)))
    ) {
      throw new ViewChanged(Object.fromEntries(Object.keys(intent).map((field) => [field, viewField(view, field)])));
    }
    if (Object.entries(intent).every(([field, value]) => equalValue(value, viewField(view, field)))) {
      if (supersedes && !(yield* discardNotSent(tx, supersedes)))
        throw new EditRefused("mobileSidebar.heldGone", "The edit is no longer available for review.");
      return view.id;
    }
    // Also those of the edits still waiting: if the server refuses them all, this one may be applied again alone.
    const waiting = entries.map(({ effect }) => effect.view?.named);
    const named = yield* titlesOf(tx, { ...action, named: Object.assign({}, ...waiting, action.named) }, supersedes);
    if (inherited) {
      if (!action.placementId) throw new Error("Supply an ID for the linked view.");
      const id = action.placementId;
      const created = yield* create({ kind: "create", id, name: view.name, type: view.type, duplicateOf: view.id }, view);
      const base = Object.fromEntries(Object.keys(intent).map((field) => [field, { commandId: created }]));
      yield* queue({ ...update, payload: { ...update.payload, id }, base, dependsOn: [created] }, { view: { named } }, context);
      return id;
    }
    yield* change(update, view, named);
    return view.id;
  });
}

/** The titles to keep with an edit: only of the rows its filters name, also when it is written again after a review. */
function* titlesOf(tx: ReadTransaction, { patch, named }: Extract<ViewAction, { kind: "update" }>, supersedes?: string): Task<Record<string, RelatedRow> | undefined> {
  const ids = new Set(viewFilters(patch.config ?? {}).flatMap(({ rowIds }) => rowIds ?? []));
  if (!ids.size) return;
  const [earlier] = supersedes ? yield* tx.all<{ named: string | null }>("SELECT effect->'$.view.named' AS named FROM sync_outbox WHERE id = ?", [supersedes]) : [];
  const known = { ...(earlier?.named ? (JSON.parse(earlier.named) as Record<string, RelatedRow>) : {}), ...named };
  const kept = Object.entries(known).filter(([id]) => ids.has(id));
  return kept.length ? Object.fromEntries(kept) : undefined;
}
