import { devicePolicyCheck } from "../policy/file-access";
import { visibleCommand } from "../policy/pending";
import { SavedSearchRefusal } from "./savedSearchCommands";
import type { MobileSavedSearch, MobileSavedSearchCommand } from "../reuse/discovery";
import { savedSearchInput, type SearchFilters } from "../reuse/search";
import { ConnectionError } from "../connection/errors";
import type { ReadTransaction, Replica, Task } from "../storage";
import { readCatalogState } from "../sync/catalog";
import { commandTime, enqueueIn, newCommandId, recoveryLocked } from "../sync/outbox";
import { readPersonalFrames, readPersonalState } from "../sync/personal/store";
import type { CommandDraft, SyncServices } from "../sync/types";

export type DeviceSavedSearch = Omit<MobileSavedSearch, "revision"> & { revision?: string; after?: string };
type Search = DeviceSavedSearch;
type SearchDraft = Extract<CommandDraft, { type: MobileSavedSearchCommand["type"] }>;
type Intent =
  | { type: "create"; name: string; query: string; filters: SearchFilters }
  | { type: "rename"; search: Search; name: string }
  | { type: "delete"; search: Search }
  | { type: "reorder"; ids: string[] };

// The device feed combines explicit positions and the SQLite NOCASE name order.
const foldedName = (name: string) => name.replace(/[A-Z]/g, (letter) => letter.toLowerCase());
function byName(a: Search, b: Search) {
  const x = foldedName(a.name);
  const y = foldedName(b.name);
  return x < y ? -1 : x > y ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

function* readSearches(tx: ReadTransaction, generation: string, session: string, includePending = true): Task<Search[]> {
  const personal = yield* readPersonalState(tx);
  const frames =
    personal?.savedSearches && personal.session === session && personal.cursor.generation === generation ? yield* readPersonalFrames(tx, "savedSearch") : [];
  let list: Search[] = frames.flatMap((frame) => (frame.kind === "savedSearch" ? [frame.value] : [])).sort((a, b) => a.order - b.order);
  // Preserve the observed explicit order where it differs from alphabetical order.
  let ordered = 0;
  for (let i = 1; i < list.length; i++) if (byName(list[i - 1]!, list[i]!) > 0) ordered = i + 1;
  const queued = includePending ? yield* tx.all<{ command: string; id: string }>(
    `SELECT command, id FROM sync_outbox WHERE generation = ? AND state IN ('queued', 'sent', 'applied')
       AND ${visibleCommand} AND command ->> 'type' GLOB 'savedSearch.*' ORDER BY sequence`,
    [generation],
  ) : [];
  for (const { command: json, id } of queued) {
    const command = JSON.parse(json) as MobileSavedSearchCommand;
    switch (command.type) {
      case "savedSearch.create": {
        if (list.some((item) => item.id === command.payload.id)) break;
        const search = { ...command.payload, createdAt: new Date(commandTime(id)).toISOString(), order: list.length, after: id };
        const before = list.findIndex((item, index) => index >= ordered && byName(search, item) < 0);
        list.splice(before === -1 ? list.length : before, 0, search);
        break;
      }
      case "savedSearch.rename":
        list = list.map((item) => (item.id === command.payload.id ? { ...item, name: command.payload.name, after: id } : item));
        break;
      case "savedSearch.delete":
        if (list.slice(0, ordered).some((item) => item.id === command.payload.id)) ordered--;
        list = list.filter((item) => item.id !== command.payload.id);
        break;
      case "savedSearch.reorder": {
        const ids = new Set(command.payload.ids);
        const byId = new Map(list.map((item) => [item.id, item]));
        list = [...[...ids].flatMap((key) => byId.get(key) ?? []), ...list.filter((item) => !ids.has(item.id))];
        ordered = list.length;
        break;
      }
    }
  }
  return list;
}

export class SavedSearches {
  constructor(
    private readonly replica: Replica,
    private readonly services: SyncServices,
    private readonly active: () => boolean,
    private readonly subscribeStatus: (listener: () => void) => () => void,
  ) {}

  supported = () => this.services.transport.personal?.support().savedSearches === true;

  subscribe = (listener: () => void) => {
    let readable = this.active() && this.supported();
    const status = this.subscribeStatus(() => {
      const current = this.active() && this.supported();
      if (current === readable) return;
      readable = current;
      listener();
    });
    const data = this.replica.subscribe(({ changes }) => {
      if (changes.some(({ table }) => ["personal_sync", "personal_frames", "sync_catalog", "sync_outbox", "sync_recovery"].includes(table))) listener();
    });
    return () => {
      status();
      data();
    };
  };

  read = async (): Promise<Search[]> => {
    const available = () => this.active() && this.supported();
    if (!available()) return [];
    const replica = this.replica;
    const result = await replica.readSnapshot(function* (tx) {
      const catalog = yield* readCatalogState(tx);
      if (!catalog || catalog.reset || (yield* recoveryLocked(tx))) return [];
      const permitted = yield* devicePolicyCheck(tx, replica, catalog.session, false);
      return yield* readSearches(tx, catalog.watermark.incarnation, catalog.session, permitted([""]));
    });
    return available() ? result : [];
  };

  async queue(intent: Intent) {
    const { replica, services } = this;
    const available = () => this.supported() && this.active();
    if (!available()) throw new ConnectionError("forbidden");
    const catalog = await replica.readSnapshot(readCatalogState);
    if (!catalog || catalog.reset) throw new ConnectionError("cancelled");
    const context = { session: catalog.session, generation: catalog.watermark.incarnation };
    const order =
      intent.type === "reorder"
        ? await (async () => {
            if ((await services.transport.session()) !== context.session) throw new ConnectionError("cancelled");
            return services.transport.personal?.savedSearchOrder?.(context.session);
          })()
        : undefined;
    return replica.write(function* (tx) {
      const current = yield* readCatalogState(tx);
      if (
        !available() ||
        (yield* recoveryLocked(tx)) ||
        current?.reset ||
        current?.session !== context.session ||
        current.watermark.incarnation !== context.generation
      )
        throw new ConnectionError("cancelled");
      const searches = yield* readSearches(tx, context.generation, context.session);
      let draft: SearchDraft;
      if (intent.type === "create") {
        const input = savedSearchInput.parse({ name: intent.name, query: intent.query, filters: intent.filters });
        if (searches.length >= 100) throw new SavedSearchRefusal("limit");
        if (searches.some((search) => foldedName(search.name) === foldedName(input.name))) throw new SavedSearchRefusal("duplicate");
        draft = {
          type: "savedSearch.create",
          payload: { ...input, id: newCommandId(services) },
          dependsOn: [],
          base: {},
        };
      } else if (intent.type === "reorder") {
        if (!order) throw new ConnectionError("forbidden");
        const [earlier] = yield* tx.all<{ id: string }>(
          `SELECT id FROM sync_outbox WHERE generation = ? AND session = ? AND state IN ('queued', 'sent')
             AND ${visibleCommand} AND command ->> 'type' = 'savedSearch.reorder' ORDER BY sequence DESC LIMIT 1`,
          [context.generation, context.session],
        );
        draft = {
          type: "savedSearch.reorder",
          payload: { id: "savedSearches", ids: intent.ids },
          dependsOn: earlier ? [earlier.id] : [],
          base: { order: earlier ? { commandId: earlier.id } : order },
        };
      } else {
        const observed = intent.search;
        const live = searches.find((search) => search.id === observed.id);
        if (!live || live.revision !== observed.revision || live.after !== observed.after) throw new ConnectionError("cancelled");
        const search = observed.after ? { commandId: observed.after } : observed.revision;
        if (!search) throw new ConnectionError("cancelled");
        const base = { search };
        const dependsOn = observed.after ? [observed.after] : [];
        const name = intent.type === "rename" ? savedSearchInput.shape.name.parse(intent.name) : undefined;
        if (name && searches.some((item) => item.id !== observed.id && foldedName(item.name) === foldedName(name))) throw new SavedSearchRefusal("duplicate");
        draft =
          intent.type === "delete"
            ? { type: "savedSearch.delete", payload: { id: observed.id }, base, dependsOn }
            : { type: "savedSearch.rename", payload: { id: observed.id, name: name! }, base, dependsOn };
      }
      return yield* enqueueIn(tx, services, draft, {}, context);
    });
  }
}
