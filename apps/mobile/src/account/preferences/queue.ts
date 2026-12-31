import { moveShortcut, shortcutOrder, type ShortcutMove } from "../../sidebar/shortcuts";
import { readerSettingsInput, type MobileCommandOutcome, type ReaderSettingsInput, type SidebarItem } from "../../reuse/account";
import type { ReadTransaction, Replica, WriteTransaction } from "../../storage";
import {
  defaults,
  editPayload,
  fields,
  fieldValue,
  parsePreferenceCommand,
  localReader,
  readerEdits,
  readerFromValues,
  readServerField,
  supportedTheme,
  type Field,
  type FieldNotices,
  type Notice,
  type ObservedPreferences,
  type PreferenceCommand,
  type PreferenceEdit,
  type PreferenceSnapshot,
  type Theme,
} from "./model";

type StoredObservation = ObservedPreferences & { sidebarReceipt?: { id: string; base?: string } };
type StateRow = { observed: string | null; theme: string; shortcut_order: string; reader: string; notice: string | null; field_notices: string };
type CommandRow = { id: string; sequence: number; field: Field; lineage: string; incarnation: string; command: string; parked_version: string | null };
export type QueuedPreference = Omit<CommandRow, "command"> & { command: PreferenceCommand; sidebarItem?: string };

export interface PreferenceQueue {
  refresh(read: () => Promise<ObservedPreferences>): Promise<void>;
  readyBatch(): Promise<QueuedPreference[]>;
  acknowledge(item: QueuedPreference, outcome: MobileCommandOutcome, refreshed?: boolean): Promise<"refresh" | void>;
  park(item: QueuedPreference, version: string): Promise<void>;
  retryParked(version: string): Promise<void>;
  /** Moves reader settings kept on this iPad to the server once it keeps them. */
  adoptDeviceReader?(): Promise<void>;
}

const stateTable = { table: "account_preferences" };
const queueTable = { table: "preference_commands" };

function* readState(tx: ReadTransaction) {
  const [row] = yield* tx.all<StateRow>("SELECT observed, theme, shortcut_order, reader, notice, field_notices FROM account_preferences WHERE singleton = 1");
  if (!row) throw new Error("Missing preference state");
  const observed = row.observed ? (JSON.parse(row.observed) as StoredObservation) : undefined;
  return { ...row, raw: row.observed, observed, notices: JSON.parse(row.field_notices) as FieldNotices };
}

function decode({ command, ...row }: CommandRow): QueuedPreference {
  // The tapped item belongs to the local queue, never to the signed command.
  const { sidebarItem, ...wire } = JSON.parse(command) as PreferenceCommand & { sidebarItem?: unknown };
  const tapped = row.field === "sidebarHidden" && typeof sidebarItem === "string";
  return { ...row, command: parsePreferenceCommand(wire), ...(tapped && { sidebarItem }) };
}

function* readQueue(tx: ReadTransaction) {
  return (yield* tx.all<CommandRow>("SELECT * FROM preference_commands ORDER BY sequence")).map(decode);
}

// Until the first signed read, use the same account catalog as the shell.
function* cachedSidebar(tx: ReadTransaction) {
  const [row] = yield* tx.all<{ hidden: string; guest: number }>(
    `SELECT frame -> 'hidden' AS hidden, NOT EXISTS (SELECT 1 FROM sync_frames WHERE key GLOB 'space:*') AS guest
     FROM sync_frames WHERE key = 'sidebar' AND EXISTS (SELECT 1 FROM sync_catalog) AND NOT EXISTS (SELECT 1 FROM sync_recovery)`,
  );
  if (!row) return;
  const hidden = readServerField("sidebarHidden", JSON.parse(row.hidden));
  return { hidden: Array.isArray(hidden) ? hidden : [], guest: !!row.guest };
}

function changeSidebar(hidden: string[], item: string, show: boolean) {
  return show ? hidden.filter((value) => value !== item) : hidden.includes(item) ? hidden : [...hidden, item];
}

// Project a tap over the latest observed list. Only rebase may change the
// wire payload, never projection or a transport retry.
function projectSidebar(hidden: string[], edit: QueuedPreference) {
  const list = edit.command.payload.sidebarHidden!;
  return edit.sidebarItem ? changeSidebar(hidden, edit.sidebarItem, !list.includes(edit.sidebarItem)) : list;
}

function encode(command: PreferenceCommand, sidebarItem?: string) {
  return JSON.stringify(sidebarItem ? { ...command, sidebarItem } : command);
}

// A replay can return an old receipt after a browser edit. Only advance a
// sidebar from its own base, including a base supplied by a prior receipt.
function mergeReceipt(observed: StoredObservation, item: QueuedPreference, target: ObservedPreferences["target"]) {
  const saved = observed.target.fields.sidebarHidden;
  if (item.field === "sidebarHidden" && saved) {
    const base = item.command.base.sidebarHidden;
    const revision = typeof base === "string" ? base : base && base.commandId === observed.sidebarReceipt?.id ? saved.revision : undefined;
    if (revision !== saved.revision && target.fields.sidebarHidden?.revision !== saved.revision) return false;
    observed.sidebarReceipt = { id: item.id, base: revision };
  }
  observed.target = { ...target, fields: { ...observed.target.fields, [item.field]: target.fields[item.field]! } };
  return true;
}

function* noticeFor(tx: WriteTransaction, field: Field, notice?: Notice) {
  const { notices } = yield* readState(tx);
  if (notice) notices[field] = notice;
  else delete notices[field];
  yield* tx.run(stateTable, "UPDATE account_preferences SET field_notices = ? WHERE singleton = 1", [JSON.stringify(notices)]);
}

function newCommand(id: string, field: Field, payload: PreferenceCommand["payload"], revision?: string, previous?: string): PreferenceCommand {
  return parsePreferenceCommand({
    id,
    type: "preferences.set",
    payload,
    dependsOn: previous ? [previous] : [],
    base: previous ? { [field]: { commandId: previous } } : revision ? { [field]: revision } : {},
  });
}

/** Rebuild unsent edits after a signed base or a device lineage changes. */
function* rebase(
  tx: WriteTransaction,
  edits: QueuedPreference[],
  observed: ObservedPreferences | undefined,
  nextId: () => string,
  shouldRebase: (edit: QueuedPreference) => boolean = () => true,
) {
  const previous = new Map<Field, string>();
  const signed = readServerField("sidebarHidden", observed?.target.fields.sidebarHidden?.value);
  let hidden = Array.isArray(signed) ? signed : [];
  for (const edit of edits) {
    if (edit.field === "sidebarHidden") hidden = projectSidebar(hidden, edit);
    if (!shouldRebase(edit)) {
      if (edit.incarnation && !edit.parked_version) previous.set(edit.field, edit.command.id);
      continue;
    }
    const field = observed?.target.fields[edit.field];
    // A carried-over setting fills only a value the account never chose; once it has one, the carried value goes.
    if (edit.command.payload.exactBases && field && field.value !== null) {
      yield* tx.run(queueTable, "DELETE FROM preference_commands WHERE sequence = ?", [edit.sequence]);
      continue;
    }
    const payload = edit.sidebarItem ? { ...edit.command.payload, sidebarHidden: hidden } : edit.command.payload;
    const command = newCommand(edit.incarnation ? nextId() : edit.command.id, edit.field, payload, field?.revision, previous.get(edit.field));
    yield* tx.run(queueTable, "UPDATE preference_commands SET id = ?, lineage = ?, incarnation = ?, command = ? WHERE sequence = ?", [
      command.id,
      field ? observed!.lineage : "",
      field ? observed!.incarnation : "",
      encode(command, edit.sidebarItem),
      edit.sequence,
    ]);
    if (field) previous.set(edit.field, command.id);
  }
}

function* rebaseDependents(tx: WriteTransaction, item: QueuedPreference, observed: StoredObservation | undefined, nextId: () => string) {
  const rows = yield* tx.all<CommandRow>("SELECT * FROM preference_commands WHERE field = ? AND sequence > ? ORDER BY sequence", [item.field, item.sequence]);
  const later = rows.map(decode);
  if (item.field === "sidebarHidden") {
    // Older installs stored only lists. A single difference from the referenced
    // predecessor still identifies the tap, even across an upgrade and restart.
    let parent = item;
    for (const edit of later) {
      const base = edit.command.base.sidebarHidden;
      if (!edit.sidebarItem && typeof base === "object" && base.commandId === parent.id) {
        const before = parent.command.payload.sidebarHidden!;
        const after = edit.command.payload.sidebarHidden!;
        const changed = [...before.filter((id) => !after.includes(id)), ...after.filter((id) => !before.includes(id))];
        if (changed.length === 1) edit.sidebarItem = changed[0];
      }
      parent = edit;
    }
  }
  yield* rebase(tx, later, observed, nextId);
}

/** The server keeps reader settings once its signed preferences include them. */
function syncsReader(observed: ObservedPreferences | undefined) {
  return !!observed?.target.fields["reader.defaultZoom"];
}

function* insertEdit(
  tx: WriteTransaction,
  id: string,
  field: Field,
  edit: (previous: PreferenceCommand | undefined, observed: unknown) => PreferenceEdit,
  item?: SidebarItem,
  exact = false,
) {
  const { observed, notices } = yield* readState(tx);
  const base = observed?.target.fields[field];
  const [old] = yield* tx.all<CommandRow>("SELECT * FROM preference_commands WHERE field = ? ORDER BY sequence DESC LIMIT 1", [field]);
  const edited = editPayload(edit(old && decode(old).command, base?.value));
  const payload = exact ? { ...edited, exactBases: true as const } : edited;
  // A new choice replaces an edit that the user already knows the server could not save.
  if (notices[field] === "parked") yield* tx.run(queueTable, "DELETE FROM preference_commands WHERE field = ?", [field]);
  const previous = old?.incarnation && notices[field] !== "parked" ? old.id : undefined;
  const command = newCommand(id, field, payload, base?.revision, previous);
  yield* tx.run(queueTable, "INSERT INTO preference_commands(id, field, lineage, incarnation, command) VALUES (?, ?, ?, ?, ?)", [
    id,
    field,
    base ? observed!.lineage : "",
    base ? observed!.incarnation : "",
    encode(command, item),
  ]);
  yield* noticeFor(tx, field);
  yield* tx.run(stateTable, "UPDATE account_preferences SET notice = NULL WHERE singleton = 1 AND notice IS NOT NULL");
}

export class SqlitePreferences implements PreferenceQueue {
  constructor(
    private readonly replica: Replica,
    private readonly nextId: () => string,
  ) {}

  subscribe = (listener: () => void) =>
    this.replica.subscribe(({ changes }) => {
      if (
        changes.some(
          ({ table, key }) =>
            table === stateTable.table ||
            table === queueTable.table ||
            table === "replica_metadata" ||
            table === "sync_recovery" ||
            (table === "sync_frames" && (!key || key === "sidebar" || key.startsWith("space:"))),
        )
      )
        listener();
    });

  snapshot(): Promise<PreferenceSnapshot> {
    const restored = this.replica.restoredFromBackup;
    return this.replica.readSnapshot(function* (tx) {
      const state = yield* readState(tx);
      const queue = yield* readQueue(tx);
      const catalog = restored ? undefined : yield* cachedSidebar(tx);
      const values = { ...defaults, sidebarHidden: catalog?.hidden ?? defaults.sidebarHidden };
      const unknown: PreferenceSnapshot["unknown"] = [];
      for (const field of fields) {
        const observed = state.observed?.target.fields[field];
        if (!observed) continue;
        const value = readServerField(field, observed.value);
        if (value === undefined) unknown.push(field);
        else Object.assign(values, { [field]: value });
      }
      for (const item of queue) {
        if (item.field === "sidebarHidden") values.sidebarHidden = projectSidebar(values.sidebarHidden, item);
        else Object.assign(values, { [item.field]: fieldValue(item.command.payload, item.field) });
      }
      const theme = supportedTheme(state.theme) ? state.theme : "system";
      if (!supportedTheme(state.theme)) unknown.push("theme");
      const readerSynced = syncsReader(state.observed);
      return {
        values,
        catalogGuest: catalog?.guest,
        shortcutOrder: shortcutOrder(JSON.parse(state.shortcut_order)),
        theme,
        reader: readerSynced ? readerFromValues(values) : localReader(state.reader),
        readerSynced,
        ready: true,
        served: fields.filter((field) => state.observed?.target.fields[field]),
        reset: state.notice === "reset",
        notices: state.notices,
        unknown: unknown.filter((field) => !queue.some((item) => item.field === field)),
        pending: queue.filter((item) => item.parked_version === null).length,
      };
    });
  }

  enqueue(id: string, edit: PreferenceEdit) {
    return this.enqueueComputed(id, edit.field, () => edit);
  }

  setSidebar(id: string, item: SidebarItem, show: boolean) {
    return this.enqueueComputed(
      id,
      "sidebarHidden",
      (previous, observed) => {
        const value = readServerField("sidebarHidden", observed);
        const hidden = previous?.payload.sidebarHidden ?? (Array.isArray(value) ? value : []);
        return { field: "sidebarHidden", value: changeSidebar(hidden, item, show) };
      },
      item,
    );
  }

  private enqueueComputed(id: string, field: Field, edit: (previous: PreferenceCommand | undefined, observed: unknown) => PreferenceEdit, item?: SidebarItem) {
    return this.replica.write((tx) => insertEdit(tx, id, field, edit, item));
  }

  /**
   * Once the server keeps reader settings, the ones chosen on this iPad before become queued edits, but only for
   * settings the account never chose (the server's value wins) and that have no edit waiting. Then this iPad stops
   * keeping its own copy.
   */
  adoptDeviceReader() {
    const nextId = this.nextId;
    return this.replica.write(function* (tx) {
      const { observed, reader } = yield* readState(tx);
      if (!syncsReader(observed) || reader === "{}") return;
      // Each carried value applies only on its exact "never chosen" base: a value someone chose meanwhile stays.
      for (const edit of readerEdits(localReader(reader))) {
        if (observed!.target.fields[edit.field]?.value !== null) continue;
        const [waiting] = yield* tx.all<{ id: string }>("SELECT id FROM preference_commands WHERE field = ? LIMIT 1", [edit.field]);
        if (!waiting) yield* insertEdit(tx, nextId(), edit.field, () => edit, undefined, true);
      }
      yield* tx.run(stateTable, "UPDATE account_preferences SET reader = '{}' WHERE singleton = 1");
    });
  }

  pending() {
    return this.replica.readSnapshot(readQueue);
  }

  readyBatch() {
    // At most one command per field crosses the wire in a batch. Later edits can
    // be safely rebuilt after an earlier command conflicts or is refused.
    return this.replica.readSnapshot(function* (tx) {
      const rows = yield* tx.all<CommandRow>(`SELECT * FROM preference_commands WHERE parked_version IS NULL AND incarnation <> ''
        AND sequence IN (SELECT MIN(sequence) FROM preference_commands WHERE parked_version IS NULL GROUP BY field) ORDER BY sequence`);
      return rows.map(decode);
    });
  }

  async refresh(read: () => Promise<ObservedPreferences>) {
    // A browser edit can have a lower clock than the preceding iPad edit.
    // Compare the local observation across the GET instead. If another window
    // committed first, fetch again without holding a SQLite transaction open.
    for (;;) {
      const [before] = await this.replica.read<{ observed: string | null }>("SELECT observed FROM account_preferences WHERE singleton = 1");
      if (await this.observe(await read(), before!.observed)) return;
    }
  }

  observe(incoming: ObservedPreferences, expected?: string | null) {
    const nextId = this.nextId;
    return this.replica.write(function* (tx) {
      const { raw, observed: previous, notices } = yield* readState(tx);
      if (expected !== undefined && raw !== expected) return false;
      let observed: StoredObservation = incoming;
      if (previous?.lineage === observed.lineage && previous.incarnation === observed.incarnation) {
        const saved = previous.target.fields.sidebarHidden;
        const next = observed.target.fields.sidebarHidden;
        // A delayed read of the exact superseded base cannot undo its receipt.
        if (saved && (!next || next.revision === previous.sidebarReceipt?.base)) {
          observed = { ...observed, target: { ...observed.target, fields: { ...observed.target.fields, sidebarHidden: saved } } };
        }
        if (previous.sidebarReceipt && observed.target.fields.sidebarHidden?.revision === saved?.revision)
          observed = { ...observed, sidebarReceipt: previous.sidebarReceipt };
        if (raw === JSON.stringify(observed)) return true;
      }
      if (previous && previous.lineage !== observed.lineage) {
        yield* tx.run(queueTable, "UPDATE preference_commands SET parked_version = NULL WHERE parked_version IS NOT NULL");
        for (const field of fields) if (notices[field] === "parked") delete notices[field];
      }
      const queue = yield* readQueue(tx);
      const stale = (item: QueuedPreference) => !!item.incarnation && (observed.lineage !== item.lineage || observed.incarnation !== item.incarnation);
      const hasStale = queue.some(stale);
      yield* rebase(tx, queue, observed, nextId, (item) => stale(item) || (!item.incarnation && !!observed.target.fields[item.field]));
      yield* tx.run(stateTable, "UPDATE account_preferences SET observed = ?, notice = COALESCE(?, notice), field_notices = ? WHERE singleton = 1", [
        JSON.stringify(observed),
        hasStale ? "reset" : null,
        JSON.stringify(notices),
      ]);
      return true;
    });
  }

  acknowledge(item: QueuedPreference, outcome: MobileCommandOutcome, refreshed = false) {
    const nextId = this.nextId;
    return this.replica.write(function* (tx) {
      if (outcome.id !== item.command.id) throw new Error("Unexpected preference receipt");
      const { observed, notices } = yield* readState(tx);
      if (observed?.lineage !== item.lineage || observed.incarnation !== item.incarnation) return;
      if (outcome.outcome === "blocked") return;
      if (outcome.outcome === "refused" && outcome.reason === "clock_skew") {
        yield* noticeFor(tx, item.field, "clock");
        return;
      }
      const target = outcome.outcome === "applied" ? outcome.target : outcome.outcome === "conflicted" ? outcome.current : undefined;
      const current = target && mergeReceipt(observed, item, target);
      // Both a replay and a browser write between GET and POST can return a
      // third revision. Keep the queue intact until a fresh read resolves it.
      if (current === false && !refreshed) return "refresh" as const;
      const removed = yield* tx.run(queueTable, "DELETE FROM preference_commands WHERE id = ?", [outcome.id]);
      if (!removed.changes) return;
      if (outcome.outcome === "applied") {
        yield* tx.run(queueTable, "DELETE FROM preference_commands WHERE field = ? AND sequence < ? AND parked_version IS NOT NULL", [
          item.field,
          item.sequence,
        ]);
      }
      if (outcome.outcome !== "applied" || !current) yield* rebaseDependents(tx, item, observed, nextId);
      // A carried-over setting that conflicts gives way to the account's value without a notice: nobody chose it here just now.
      if (outcome.outcome === "conflicted" && item.command.payload.exactBases) {
        if (notices[item.field] === "clock" || notices[item.field] === "parked") yield* noticeFor(tx, item.field);
      } else if (outcome.outcome !== "applied") {
        yield* noticeFor(tx, item.field, outcome.outcome === "conflicted" ? "conflict" : "refused");
      } else if (notices[item.field] === "clock" || notices[item.field] === "parked") yield* noticeFor(tx, item.field);
      yield* tx.run(stateTable, "UPDATE account_preferences SET observed = ? WHERE singleton = 1", [JSON.stringify(observed)]);
    });
  }

  park(item: QueuedPreference, version: string) {
    const nextId = this.nextId;
    return this.replica.write(function* (tx) {
      const changed = yield* tx.run(queueTable, "UPDATE preference_commands SET parked_version = ? WHERE id = ?", [version, item.command.id]);
      if (!changed.changes) return;
      const { observed } = yield* readState(tx);
      yield* rebaseDependents(tx, item, observed, nextId);
      yield* noticeFor(tx, item.field, "parked");
    });
  }

  retryParked(version: string) {
    return this.replica
      .write((tx) => tx.run(queueTable, "UPDATE preference_commands SET parked_version = NULL WHERE parked_version <> ?", [version]))
      .then(() => undefined);
  }

  retryField(field: Field) {
    return this.replica.write((tx) =>
      tx.run(queueTable, "UPDATE preference_commands SET parked_version = NULL WHERE field = ? AND parked_version IS NOT NULL", [field]),
    );
  }

  moveShortcut(move: ShortcutMove) {
    return this.replica.write(function* (tx) {
      const { shortcut_order } = yield* readState(tx);
      const order = moveShortcut(shortcutOrder(JSON.parse(shortcut_order)), move);
      yield* tx.run(stateTable, "UPDATE account_preferences SET shortcut_order = ? WHERE singleton = 1", [JSON.stringify(order)]);
    });
  }

  setTheme(theme: Theme) {
    return this.replica.write((tx) => tx.run(stateTable, "UPDATE account_preferences SET theme = ? WHERE singleton = 1", [theme]));
  }

  setReader(input: ReaderSettingsInput) {
    return this.replica.write(function* (tx) {
      const { reader } = yield* readState(tx);
      const stored = localReader(reader);
      const next = readerSettingsInput.parse({ ...stored, ...input, colorLabels: { ...stored.colorLabels, ...input.colorLabels } });
      yield* tx.run(stateTable, "UPDATE account_preferences SET reader = ? WHERE singleton = 1", [JSON.stringify(next)]);
    });
  }
}
