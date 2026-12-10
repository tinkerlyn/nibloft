import { readerSettingsInput, type MobileCommandOutcome, type ReaderSettingsInput, type SidebarItem } from "../../reuse/account";
import type { ReadTransaction, Replica, WriteTransaction } from "../../storage";
import {
  defaults,
  editPayload,
  fields,
  fieldValue,
  parsePreferenceCommand,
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

type StateRow = { observed: string | null; theme: string; reader: string; notice: string | null; field_notices: string };
type CommandRow = { id: string; sequence: number; field: Field; lineage: string; incarnation: string; command: string; parked_version: string | null };
export type QueuedPreference = Omit<CommandRow, "command"> & { command: PreferenceCommand };

export interface PreferenceQueue {
  observe(observed: ObservedPreferences): Promise<void>;
  readyBatch(): Promise<QueuedPreference[]>;
  acknowledge(item: QueuedPreference, outcome: MobileCommandOutcome): Promise<void>;
  park(item: QueuedPreference, version: string): Promise<void>;
  retryParked(version: string): Promise<void>;
}

const stateTable = { table: "account_preferences" };
const queueTable = { table: "preference_commands" };

function* readState(tx: ReadTransaction) {
  const [row] = yield* tx.all<StateRow>("SELECT observed, theme, reader, notice, field_notices FROM account_preferences WHERE singleton = 1");
  if (!row) throw new Error("Missing preference state");
  const observed = row.observed ? (JSON.parse(row.observed) as ObservedPreferences) : undefined;
  return { ...row, observed, notices: JSON.parse(row.field_notices) as FieldNotices };
}

function decode({ command, ...row }: CommandRow): QueuedPreference {
  return { ...row, command: parsePreferenceCommand(JSON.parse(command)) };
}

function* readQueue(tx: ReadTransaction) {
  return (yield* tx.all<CommandRow>("SELECT * FROM preference_commands ORDER BY sequence")).map(decode);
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
  for (const edit of edits) {
    if (!shouldRebase(edit)) {
      if (edit.incarnation && !edit.parked_version) previous.set(edit.field, edit.command.id);
      continue;
    }
    const field = observed?.target.fields[edit.field];
    const command = newCommand(edit.incarnation ? nextId() : edit.command.id, edit.field, edit.command.payload, field?.revision, previous.get(edit.field));
    yield* tx.run(queueTable, "UPDATE preference_commands SET id = ?, lineage = ?, incarnation = ?, command = ? WHERE sequence = ?", [
      command.id,
      field ? observed!.lineage : "",
      field ? observed!.incarnation : "",
      JSON.stringify(command),
      edit.sequence,
    ]);
    if (field) previous.set(edit.field, command.id);
  }
}

export class SqlitePreferences implements PreferenceQueue {
  constructor(
    private readonly replica: Replica,
    private readonly nextId: () => string,
  ) {}

  subscribe = (listener: () => void) =>
    this.replica.subscribe(({ changes }) => {
      if (changes.some(({ table }) => table === stateTable.table || table === queueTable.table)) listener();
    });

  snapshot(): Promise<PreferenceSnapshot> {
    return this.replica.readSnapshot(function* (tx) {
      const state = yield* readState(tx);
      const queue = yield* readQueue(tx);
      const values = { ...defaults };
      const unknown: PreferenceSnapshot["unknown"] = [];
      for (const field of fields) {
        const observed = state.observed?.target.fields[field];
        if (!observed) continue;
        const value = readServerField(field, observed.value);
        if (value === undefined) unknown.push(field);
        else Object.assign(values, { [field]: value });
      }
      for (const item of queue) Object.assign(values, { [item.field]: fieldValue(item.command.payload, item.field) });
      const theme = supportedTheme(state.theme) ? state.theme : "system";
      if (!supportedTheme(state.theme)) unknown.push("theme");
      return {
        values,
        theme,
        reader: readerSettingsInput.safeParse(JSON.parse(state.reader)).data ?? {},
        ready: true,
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
    return this.enqueueComputed(id, "sidebarHidden", (previous, observed) => {
      const value = readServerField("sidebarHidden", observed);
      const hidden = previous?.payload.sidebarHidden ?? (Array.isArray(value) ? value : []);
      return { field: "sidebarHidden", value: show ? hidden.filter((value) => value !== item) : hidden.includes(item) ? hidden : [...hidden, item] };
    });
  }

  private enqueueComputed(id: string, field: Field, edit: (previous: PreferenceCommand | undefined, observed: unknown) => PreferenceEdit) {
    return this.replica.write(function* (tx) {
      const { observed, notices } = yield* readState(tx);
      const base = observed?.target.fields[field];
      const [old] = yield* tx.all<CommandRow>("SELECT * FROM preference_commands WHERE field = ? ORDER BY sequence DESC LIMIT 1", [field]);
      const payload = editPayload(edit(old && decode(old).command, base?.value));
      // A new choice replaces an edit that the user already knows the server could not save.
      if (notices[field] === "parked") yield* tx.run(queueTable, "DELETE FROM preference_commands WHERE field = ?", [field]);
      const previous = old?.incarnation && notices[field] !== "parked" ? old.id : undefined;
      const command = newCommand(id, field, payload, base?.revision, previous);
      yield* tx.run(queueTable, "INSERT INTO preference_commands(id, field, lineage, incarnation, command) VALUES (?, ?, ?, ?, ?)", [
        id,
        field,
        base ? observed!.lineage : "",
        base ? observed!.incarnation : "",
        JSON.stringify(command),
      ]);
      yield* noticeFor(tx, field);
      yield* tx.run(stateTable, "UPDATE account_preferences SET notice = NULL WHERE singleton = 1 AND notice IS NOT NULL");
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

  observe(observed: ObservedPreferences) {
    const nextId = this.nextId;
    return this.replica.write(function* (tx) {
      const { observed: previous, notices } = yield* readState(tx);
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
    });
  }

  acknowledge(item: QueuedPreference, outcome: MobileCommandOutcome) {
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
      const removed = yield* tx.run(queueTable, "DELETE FROM preference_commands WHERE id = ?", [outcome.id]);
      if (!removed.changes) return;
      if (outcome.outcome === "applied") {
        yield* tx.run(queueTable, "DELETE FROM preference_commands WHERE field = ? AND sequence < ? AND parked_version IS NOT NULL", [
          item.field,
          item.sequence,
        ]);
      }
      const target = outcome.outcome === "applied" ? outcome.target : outcome.outcome === "conflicted" ? outcome.current : undefined;
      if (target) observed.target = { ...target, fields: { ...observed.target.fields, ...target.fields } };
      if (outcome.outcome !== "applied") {
        const later = yield* tx.all<CommandRow>("SELECT * FROM preference_commands WHERE field = ? ORDER BY sequence", [item.field]);
        yield* rebase(tx, later.map(decode), observed, nextId);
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
      const later = yield* tx.all<CommandRow>("SELECT * FROM preference_commands WHERE field = ? AND sequence > ? ORDER BY sequence", [
        item.field,
        item.sequence,
      ]);
      yield* rebase(tx, later.map(decode), observed, nextId);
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

  setTheme(theme: Theme) {
    return this.replica.write((tx) => tx.run(stateTable, "UPDATE account_preferences SET theme = ? WHERE singleton = 1", [theme]));
  }

  setReader(input: ReaderSettingsInput) {
    return this.replica.write(function* (tx) {
      const { reader } = yield* readState(tx);
      const stored = readerSettingsInput.safeParse(JSON.parse(reader)).data ?? {};
      const next = readerSettingsInput.parse({ ...stored, ...input, colorLabels: { ...stored.colorLabels, ...input.colorLabels } });
      yield* tx.run(stateTable, "UPDATE account_preferences SET reader = ? WHERE singleton = 1", [JSON.stringify(next)]);
    });
  }
}
