import { createHmac, timingSafeEqual } from "node:crypto";
import {
  t,
  type CellValue,
  type MobileCatalogPageRevisions,
  type MobileStructuredCommand,
  type MobileCommandOutcome,
  type MobileCommandTarget,
  type PageRole,
} from "@nibloft/shared";
import { eq, sql } from "drizzle-orm";
import type { DbLike } from "../../db/index.js";
import { pages } from "../../db/schema.js";
import { canReadAs, getRowPage, listProperties, toRow } from "../../databases.js";
import { HttpError, notFound } from "../../http.js";
import { cellEntries } from "../../link-writes.js";
import { narrowedTo } from "../../narrowing.js";
import { getPageRole, hasItemAlone, isTrashed, requirePageRole } from "../../permissions.js";
import { canonicalPayloadHash } from "../../page-creation.js";

/** Whether an incoming clock beats the stored one. On ties the stored value stays. */
const newerSyncClock = (incoming: number, current = 0) => incoming > current;

export type Actor = { userId: string; sessionId: string; incarnation: string };
type Write = Pick<MobileStructuredCommand, "id" | "base"> & { type: string; payload: { id: string; exactBases?: true } };
type Applied = Extract<MobileCommandOutcome, { outcome: "applied" }>;
type FieldState = MobileCommandTarget["fields"][string];
/** `exact`: cells written as whole lists of links, which only the current state may be replaced by. `changes`: cells
 * written by the links that change, which need no base. */
type CellRules = { exact?: ReadonlySet<string>; changes?: ReadonlySet<string> };
type ProjectedCell = {
  clock: number;
  hash: string;
  value: FieldState["value"];
  trashed?: string[];
  /** The hashes of the cell before each of these went to the trash: a device that saw it then still knows it. */
  earlier?: () => string[];
  /** Instead of the hash and the clock, for links to rows that this person can't all read. */
  links?: string;
  /** A column they aren't sent: only in an answer to a command that wrote it. */
  unsent?: true;
};
type ReadDependency = (id: string) => Applied | undefined;

export class CommandConflict extends Error {
  constructor(readonly current: MobileCommandTarget) {
    super("A newer edit won.");
  }
}

export class CommandAlreadyCreated extends Error {
  constructor(
    readonly current: MobileCommandTarget,
    message = "A page you created already uses this ID.",
  ) {
    super(message);
  }
}

export class InvalidCommandCell extends HttpError {
  constructor(
    message: string,
    readonly rowId: string,
    readonly propertyId: string,
  ) {
    super(400, "validation", message);
  }
}

export function invalidCommand(message = t("error.invalidInput")) {
  return new HttpError(400, "validation", message);
}

export const commandTime = (id: string) => parseInt(id.slice(0, 8) + id.slice(9, 13), 16);

export function createRevisions(actor: Actor, secret: string) {
  function sign(id: string, field: string | null, body: string) {
    return createHmac("sha256", secret)
      .update(JSON.stringify(["mobile-command-revision-v2", actor.userId, actor.sessionId, actor.incarnation, id, field, body]))
      .digest("hex");
  }

  function verified(id: string, field: string, revision: string) {
    const end = revision.lastIndexOf(".");
    return timingSafeEqual(Buffer.from(revision.slice(end + 1), "hex"), Buffer.from(sign(id, field, revision.slice(0, end)), "hex"));
  }

  function revisionFor(id: string, field: string, created: number, clock: number, hash: string) {
    const body = `${clock}.${created}.${hash}`;
    return `${body}.${sign(id, field, body)}`;
  }

  function cellHash(value: unknown, epoch?: string) {
    const digest = canonicalPayloadHash(value);
    return epoch ? epoch + digest.slice(epoch.length) : digest;
  }

  function fieldVersion(
    clocks: Record<string, number>,
    value: unknown,
    order: { state: string; clock: number } | undefined,
    clockKeys: string[],
    epoch?: string,
  ) {
    const fieldClock = Math.max(0, ...clockKeys.map((key) => clocks[key] ?? 0));
    const hash = cellHash(value, epoch);
    const state = canonicalPayloadHash([fieldClock, hash]);
    // A newer write from the web app or another device changes the observed field's value or clock.
    const clock = order?.state === state ? Math.max(order.clock, fieldClock) : fieldClock;
    return { hash, state, clock };
  }

  // The catalog can mask the real parent. Blind the location hash so a device
  // cannot test guesses about the hidden parent against the signed token.
  function catalogLocationHash(id: string, hash: string) {
    return sign(id, "location", `catalog-location:${hash}`);
  }

  /** Of the links that somebody is sent of a cell which may have others. */
  function linksHash(id: string, field: string, seen: string[] | null, epoch = "") {
    return epoch + sign(id, field, `links:${canonicalPayloadHash(seen)}`).slice(epoch.length);
  }

  function privateTaskHash(id: string, field: string, value: FieldState["value"], identity: unknown) {
    return createHmac("sha256", secret).update(JSON.stringify(["personal-task-field-v1", id, field, [value, identity]])).digest("hex");
  }

  function catalogPage(
    id: string,
    row: {
      createdAt: number; title: string; icon: string | null; parentId: string | null; workspaceId: string; position: number;
      fieldClock: string | null; deletedAt: number | null; cover: string | null; coverPosition: number;
      coverCredit: string | null; coverVersion: number;
    },
    orders: Record<string, { state: string; clock: number }>,
    visibleParent: string | null,
    access: { canEdit: boolean; canMove: boolean; canReadCover: boolean; lifecycle: boolean },
  ): MobileCatalogPageRevisions {
    const clocks: Record<string, number> = JSON.parse(row.fieldClock ?? "{}");
    const location = { parentId: row.parentId, workspaceId: row.workspaceId, position: row.position };
    const encode = (field: string, value: unknown, keys: string[], basis = value) => {
      const { clock, hash } = fieldVersion(clocks, basis, orders[field], keys);
      return revisionFor(id, field, row.createdAt, clock, field === "location" ? catalogLocationHash(id, hash) : hash);
    };
    const cover = access.canReadCover ? { cover: row.cover, coverPosition: row.coverPosition, coverCredit: JSON.parse(row.coverCredit ?? "null") } : null;
    return {
      ...(access.canEdit && {
        title: { value: row.title, revision: encode("title", row.title, ["title"]) },
        icon: { value: row.icon, revision: encode("icon", row.icon, ["icon"]) },
      }),
      ...(access.canMove && { location: { value: { ...location, parentId: visibleParent }, revision: encode("location", location, ["parentId", "position"]) } }),
      ...(access.lifecycle && { lifecycle: { value: row.deletedAt, revision: encode("lifecycle", row.deletedAt, ["deletedAt"]) } }),
      ...(cover && { cover: { value: cover, revision: encode("cover", cover, ["cover", "coverPosition"], [cover, row.coverVersion]) } }),
    };
  }

  function project(id: string, created: number, clock: number, cells: ReadonlyMap<string, ProjectedCell>, binding = id) {
    function fieldState(field: string): FieldState {
      const { clock, links, hash, value } = cells.get(field)!;
      return { revision: revisionFor(binding, field, created, links ? 0 : clock, links ?? hash), value };
    }

    function snapshot(fields?: Iterable<string>, trashedLinks = false): MobileCommandTarget {
      const sent = [...cells].filter(([, cell]) => !cell.unsent);
      const hash = canonicalPayloadHash(sent.map(([field, { clock, links, hash }]) => [field, links ? 0 : clock, links ?? hash]));
      const body = `${clock}.${created}.${hash}`;
      return {
        id,
        revision: `${body}.${sign(binding, null, body)}`,
        fields: Object.fromEntries(
          [...(fields ?? sent.map(([field]) => field))].map((field) => {
            const trashed = trashedLinks ? cells.get(field)!.trashed : undefined;
            return [field, { ...fieldState(field), ...(trashed?.length && { trashed }) }];
          }),
        ),
      };
    }
    return { cells, created, fieldState, snapshot };
  }

  function target(db: DbLike, id: string, includeRowCells = true, includeCover = false) {
    const row = db
      .select({
        parentId: pages.parentId,
        workspaceId: pages.workspaceId,
        position: pages.position,
        title: pages.title,
        icon: pages.icon,
        cover: pages.cover,
        coverPosition: pages.coverPosition,
        coverCredit: pages.coverCredit,
        coverVersion: sql<number>`mobile_cover_version`,
        kind: pages.kind,
        pageType: pages.pageType,
        deletedAt: pages.deletedAt,
        createdAt: pages.createdAt,
        clocks: pages.fieldClock,
        syncClock: pages.syncClock,
      })
      .from(pages)
      .where(eq(pages.id, id))
      .get();
    if (!row) throw notFound();
    const created = row.createdAt.getTime();
    const { position: _placed, ...own } = row.clocks ?? {};
    const alone = hasItemAlone(db, actor.userId, row);
    const clocks: Record<string, number> = alone ? own : (row.clocks ?? {});
    const orders = new Map(
      db
        .all<{ field: string; state: string; clock: number }>(
          sql`
      SELECT field, state, clock FROM mobile_command_field_order WHERE page_id = ${id}
    `,
        )
        .map((entry) => [entry.field, entry]),
    );
    const cells = new Map<string, ProjectedCell & { orderKey: string; clockKeys: string[]; state: string }>();

    function add(field: string, orderKey: string, value: FieldState["value"] | CellValue, clockKeys: string[], epoch?: string, basis: unknown = value) {
      const { hash, state, clock } = fieldVersion(clocks, basis, orders.get(orderKey), clockKeys, epoch);
      cells.set(field, { value: value as FieldState["value"], hash, orderKey, clockKeys, state, clock });
    }

    add("title", "title", row.title, ["title"]);
    add("icon", "icon", row.icon, ["icon"]);
    if (includeCover) {
      const cover = { cover: row.cover, coverPosition: row.coverPosition, coverCredit: row.coverCredit };
      add("cover", "cover", cover, ["cover", "coverPosition"], undefined, [cover, row.coverVersion]);
    }
    add("pageType", "pageType", row.pageType ?? (row.kind === "database" ? null : "document"), ["pageType"]);
    add("location", "location", { parentId: row.parentId, workspaceId: row.workspaceId, position: alone ? 0 : row.position }, ["parentId", "position"]);
    add("lifecycle", "lifecycle", row.deletedAt?.getTime() ?? null, ["deletedAt"]);

    if (includeRowCells && row.kind === "row" && row.parentId) {
      const stored = getRowPage(db, row.parentId, id);
      if (stored) {
        const properties = listProperties(db, row.parentId);
        const { values } = toRow(stored, properties);
        const epochs = cellEpochs(db, row.parentId);
        const canRead = canReadAs(db, actor.userId);
        // Whoever has the item without its database isn't told of a column that they aren't sent.
        const role = canRead.grants(row.parentId) === true ? null : (getPageRole(db, actor.userId, id) ?? "viewer");
        const sent = role && new Set(narrowedTo(db, actor.userId, row.parentId, [{ values, role }], { canRead, properties }).properties.map(({ id }) => id));
        for (const property of properties) {
          const field = `p:${property.id}`;
          const clockKey = property.type === "title" ? "title" : field;
          const value = values[property.id] ?? null;
          add(field, clockKey, value, [clockKey], epochs.get(property.id));
          const cell = cells.get(field)!;
          if (sent && !sent.has(property.id)) cell.unsent = true;
          if (property.type !== "relation") continue;
          const whole = !!property.config.databaseId && canRead.grants(property.config.databaseId) === true;
          if (whole && value === null) continue;
          // As the device's copy has the cell. Its clock is still that of the whole cell, which moves with each write.
          const { shown, trashed, earlier } = cellEntries(db, property, value, canRead);
          const seen = shown.length ? shown : null;
          const hash = (entries: string[] | null) => cellHash(entries, epochs.get(property.id));
          Object.assign(cell, { value: seen, hash: hash(seen), trashed, earlier: () => earlier().map(hash) });
          // Of rows they can't all read, the proof is of those they can alone, and the same for a cell that has no others.
          if (!whole) cell.links = linksHash(id, field, seen, epochs.get(property.id));
        }
      }
    }
    // Of an item without its database, only the changes count that its reader is sent.
    const hidden = new Set([...cells].flatMap(([, { unsent, links, clockKeys }]) => (unsent || links ? clockKeys : [])));
    const syncClock = alone ? Math.max(0, ...Object.entries(own).flatMap(([key, clock]) => (hidden.has(key) ? [] : [clock]))) : row.syncClock;

    return { ...project(id, created, syncClock, cells), cells, clocks, syncClock };
  }

  function snapshot(db: DbLike, id: string, fields?: string[], trashedLinks?: boolean): MobileCommandTarget {
    return target(db, id).snapshot(fields, trashedLinks);
  }

  function frameSnapshot(db: DbLike, id: string, fields: ("location" | "lifecycle" | "icon" | "cover")[]): MobileCommandTarget {
    return target(db, id, false, fields.includes("cover")).snapshot(fields);
  }

  function assertIdentity(db: DbLike, id: string, proof: Record<string, string>) {
    const current = db.select({ createdAt: pages.createdAt }).from(pages).where(eq(pages.id, id)).get();
    if (Object.entries(proof).some(([field, rev]) => verified(id, field, rev) && (!current || Number(rev.split(".")[1]) !== current.createdAt.getTime()))) {
      throw new HttpError(404, "target_deleted", "The page no longer exists.");
    }
  }

  function assertTargetIdentity(db: DbLike, target: MobileCommandTarget) {
    const current = db.select({ createdAt: pages.createdAt }).from(pages).where(eq(pages.id, target.id)).get();
    if (!current || Number(target.revision.split(".")[1]) !== current.createdAt.getTime()) {
      throw new HttpError(404, "target_deleted", "The page no longer exists.");
    }
  }

  function currentPage(db: DbLike, id: string, min: PageRole, proof?: Record<string, string>) {
    if (proof) assertIdentity(db, id, proof);
    // A grant is needed even to distinguish a trashed page from an inaccessible one.
    const live = requirePageRole(db, actor.userId, id, min, { includeTrashed: true });
    if (live.page.kind === "block") throw notFound();
    if (isTrashed(live.chain)) throw new HttpError(409, "target_trashed", t("error.pageTrashed"));
    return live.page;
  }

  function bases(command: Write, dependency: ReadDependency, allowOrder = false) {
    return Object.fromEntries(
      Object.entries(command.base).map(([field, reference]) => {
        if (typeof reference === "string") return [field, reference];
        const target = dependency(reference.commandId)?.target;
        const revision = target?.id === command.payload.id || (allowOrder && field === "order") ? target?.fields[field]?.revision : undefined;
        if (!revision) throw invalidCommand("A base dependency must supply this field on the same target.");
        return [field, revision];
      }),
    );
  }

  function exactBase(id: string, field: string, base: Record<string, string>) {
    const revision = base[field];
    if (Object.keys(base).length !== 1 || !revision || !verified(id, field, revision)) {
      throw invalidCommand("Supply a valid base revision for the field being edited.");
    }
    return revision;
  }

  function reissue({ id, revision, fields }: MobileCommandTarget): MobileCommandTarget {
    function resign(field: string | null, revision: string) {
      const body = revision.slice(0, revision.lastIndexOf("."));
      return `${body}.${sign(id, field, body)}`;
    }
    return {
      id,
      revision: resign(null, revision),
      fields: Object.fromEntries(Object.entries(fields).map(([field, state]) => [field, { ...state, revision: resign(field, state.revision) }])),
    };
  }

  function compareFields(
    state: ReturnType<typeof project>, command: Write, base: Record<string, string>, fields: string[], workspaceMoveClock?: number,
    { exact, changes }: CellRules = {},
  ) {
    const compared = fields.filter((field) => !changes?.has(field));
    if (Object.keys(base).length !== compared.length) throw invalidCommand("Supply a base revision for each field being edited.");
    const id = command.payload.id;
    const changed = new Map<string, number>();
    const lost: string[] = [];
    const editedAt = commandTime(command.id);
    for (const field of changes ?? []) changed.set(field, Math.max(editedAt, state.cells.get(field)!.clock + 1));
    for (const field of compared) {
      const cell = state.cells.get(field);
      const revision = base[field];
      if (!cell || !revision || !verified(id, field, revision)) throw invalidCommand("The base revision is invalid for this field.");
      const fresh =
        revision === state.fieldState(field).revision ||
        !!cell.earlier?.().some((hash) => revision === revisionFor(id, field, state.created, cell.clock, hash)) ||
        // The earlier form, for a change that waits on a device.
        (!!cell.links && revision === revisionFor(id, field, state.created, cell.clock, cell.hash)) ||
        (field === "location" && revision === revisionFor(id, field, state.created, cell.clock, catalogLocationHash(id, cell.hash)));
      // A page's field_clock has no workspaceId entry. Use the page clock for a workspace-only change.
      const current =
        field === "location" && !fresh && cell.clock === Number(revision.split(".", 1)[0]) ? Math.max(cell.clock, workspaceMoveClock ?? 0) : cell.clock;
      const incoming = fresh ? Math.max(editedAt, current + 1) : editedAt;
      // Receipt replay has already run. Even an old, frozen envelope can be a
      // first delivery, so identify edits of relations from the live schema.
      const needsExactBase =
        command.type === "page.rename" ||
        command.type === "page.move" ||
        (command.type === "row.setCells" && (command.payload.exactBases || exact?.has(field) || typeof command.base[field] === "object")) ||
        // An iPad carrying over settings it kept on its own fills only values the account never chose.
        (command.type === "preferences.set" && command.payload.exactBases === true);
      if ((!fresh && needsExactBase) || !newerSyncClock(incoming, current)) lost.push(field);
      else changed.set(field, incoming);
    }
    if (lost.length) throw new CommandConflict(state.snapshot(lost));
    return changed;
  }

  function compare(db: DbLike, command: Write, base: Record<string, string>, fields: string[], rules?: CellRules) {
    const id = command.payload.id;
    const state = target(db, id);
    const changed = compareFields(state, command, base, fields, state.syncClock, rules);
    return () => {
      const { clocks } = db.select({ clocks: pages.fieldClock }).from(pages).where(eq(pages.id, id)).get()!;
      const { now } = db.get<{ now: number }>(sql`SELECT CAST(unixepoch('subsec') * 1000 AS INTEGER) AS now`)!;
      const next = { ...clocks };
      for (const [field, clock] of changed) {
        for (const key of state.cells.get(field)!.clockKeys) {
          const previous = state.clocks[key] ?? 0;
          next[key] = Math.min(clock, Math.max(now, previous + 1));
        }
      }
      db.update(pages).set({ fieldClock: next }).where(eq(pages.id, id)).run();

      const written = target(db, id);
      for (const [field, clock] of changed) {
        const { orderKey, state } = written.cells.get(field)!;
        db.run(sql`
          INSERT INTO mobile_command_field_order (page_id, field, state, clock)
          VALUES (${id}, ${orderKey}, ${state}, ${clock})
          ON CONFLICT (page_id, field) DO UPDATE SET state = excluded.state, clock = excluded.clock
        `);
      }
    };
  }

  function compareCellTypes(db: DbLike, databaseId: string, id: string, base: Record<string, string>, fields: string[]) {
    const epochs = cellEpochs(db, databaseId);
    const changed = fields.filter((field) => {
      const revision = base[field];
      const epoch = epochs.get(field.slice(2));
      return !!epoch && !!revision && verified(id, field, revision) && !revision.split(".")[2]?.startsWith(epoch);
    });
    if (changed.length) throw new CommandConflict(snapshot(db, id, changed));
  }

  function boundRevision(id: string, scope: readonly unknown[], field: string, body: string) {
    return `${body}.${sign(databaseBinding(id, scope), field, body)}`;
  }

  function exact(
    id: string,
    scope: readonly unknown[],
    identity: number,
    values: Record<string, ExactValue>,
  ) {
    const binding = databaseBinding(id, scope);
    const cells = new Map(
      Object.entries(values).map(([field, { value, basis = value, version, counters }]) => [
        field,
        { value, clock: version ?? 0, hash: counters ? counterHash(counters) : canonicalPayloadHash(basis) },
      ]),
    );
    const state = project(id, identity, 0, cells, binding);
    return {
      snapshot: state.snapshot,
      compare(base: Record<string, string>, fields: string[]) {
        if (Object.keys(base).length !== fields.length) throw invalidCommand("Supply a base revision for each field being edited.");
        const lost = fields.filter((field) => {
          const revision = base[field];
          if (!revision || !verified(binding, field, revision)) throw invalidCommand("The base revision is invalid for this field.");
          if (!cells.has(field)) return true;
          if (revision === state.fieldState(field).revision) return false;
          const [clock, created, hash] = revision.split(".") as [string, string, string];
          const { counters, ownSince, byValue } = values[field]!;
          if (byValue && Number(created) === identity && hash === cells.get(field)!.hash) return false;
          const seen = counters && readCounters(hash);
          // A digest instead of the counters says nothing about what was seen since.
          return Number(created) !== identity || (!!counters && !seen) || !ownSince?.({ version: Number(clock), counters: seen ?? [0, 0] });
        });
        if (lost.length) throw new CommandConflict(state.snapshot(lost.every((field) => cells.has(field)) ? lost : undefined));
      },
    };
  }

  function compareLifecycle(db: DbLike, id: string, base: Record<string, string>) {
    comparePageField(db, id, base, "lifecycle");
  }

  function comparePageField(db: DbLike, id: string, base: Record<string, string>, field: "lifecycle" | "icon" | "cover") {
    const revision = base[field];
    if (Object.keys(base).length !== 1 || !revision || !verified(id, field, revision)) {
      throw invalidCommand(field === "lifecycle" ? "Supply a valid Trash revision." : `Supply a valid ${field} revision.`);
    }
    const current = frameSnapshot(db, id, [field]);
    if (revision !== current.fields[field]!.revision) throw new CommandConflict(current);
  }

  return {
    snapshot,
    frameSnapshot,
    currentPage,
    assertIdentity,
    assertTargetIdentity,
    bases,
    exactBase,
    compare,
    compareLifecycle,
    comparePageField,
    project,
    compareFields,
    compareCellTypes,
    exact,
    reissue,
    boundRevision,
    catalogPage,
    privateTaskHash,
  };
}

type ExactValue = {
  value: FieldState["value"];
  basis?: FieldState["value"];
  version?: number;
  /** Two change counters, kept readable in the signed proof instead of a digest. */
  counters?: [number, number];
  /** An older proof holds as long as it is of the value that is there now, however often that changed in between. */
  byValue?: boolean;
  /** Whether every change since this older proof was made by the same session, so that it still knows the current state. */
  ownSince?: (proof: { version: number; counters: [number, number] }) => boolean;
};

const counterHash = (counters: [number, number]) => counters.map((count) => count.toString(16).padStart(32, "0")).join("");
/** The counters of a proof, or nothing if it holds a digest: counters are safe integers, so each starts with zeros. */
const readCounters = (hash: string): [number, number] | undefined =>
  /^(?:0{18}[0-9a-f]{14}){2}$/.test(hash) ? [parseInt(hash.slice(0, 32), 16), parseInt(hash.slice(32), 16)] : undefined;

// Keep the existing wire format and cell merge clocks. A changed column type
// stamps the value digest so a signed edit to an old type can be identified.
function cellEpochs(db: DbLike, databaseId: string) {
  return new Map(
    db
      .all<{ id: string; epoch: number }>(
        sql`
    SELECT p.id, v.type_epoch AS epoch
    FROM database_properties p JOIN mobile_database_property_versions v ON p.id = v.property_id
    WHERE p.database_id = ${databaseId} AND v.type_epoch <> 0
  `,
      )
      .map(({ id, epoch }) => [id, epoch.toString(16).padStart(13, "0")]),
  );
}

function databaseBinding(id: string, scope: readonly unknown[]) {
  return JSON.stringify(["database-command", scope, id]);
}
