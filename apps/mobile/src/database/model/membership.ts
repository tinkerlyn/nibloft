import { ConnectionError } from "../../connection/errors";
import {
  DATABASE_EVALUATOR_REVISION,
  formulaReferences,
  MOBILE_DATABASE_MEMBERSHIP_MAX_VIEWS,
  mobileDatabaseMembershipTag,
  mobileViewMembershipBasis,
  parseFormula,
  viewFilters,
  type DatabaseProperty,
  type DatabaseViewInfo,
  type MobileDatabaseMembership,
} from "../../reuse/database";
import type { Replica } from "../../storage";
import type { ReadTransaction, Task, WriteTransaction } from "../../storage/transaction";
import { forgetMemberships, MEMBERSHIP_RECHECK, membershipTable, pruneMemberships, readMemberships } from "./membershipStore";
import { knownFilter } from "../view-config/command";
import { storedViews } from "../view-config/projection";
import { orderingColumns } from "./layout";
import { frameBodies, readableProjection } from "./replica";
import { selectionKey } from "./selection";
import type { DatabaseSelection, DatabaseTransport } from "./types";

/** The computed columns a view's order depends on, with the formulas and rollups they read in turn. */
function computedInputs(columns: ReadonlySet<string>, properties: readonly DatabaseProperty[]): Set<string> {
  const byId = new Map(properties.map((property) => [property.id, property]));
  const byName = new Map(properties.map((property) => [property.name, property.id]));
  const found = new Set<string>();
  const visit = (id: string) => {
    const property = byId.get(id);
    if (!property || found.has(id) || (property.type !== "formula" && property.type !== "rollup")) return;
    found.add(id);
    if (property.type !== "formula" || !property.config.expression) return;
    try {
      for (const name of formulaReferences(parseFormula(property.config.expression))) {
        const dependency = byName.get(name);
        if (dependency) visit(dependency);
      }
    } catch {
      // An expression the parser refuses is evaluated as an error on both sides.
    }
  };
  for (const id of columns) visit(id);
  return found;
}

/** Whether a computed column is partial because of one of the computed columns it reads. */
function spreads(partial: Set<string>, properties: readonly DatabaseProperty[]) {
  const byName = new Map(properties.map((property) => [property.name, property.id]));
  for (let changed = true; changed; ) {
    changed = false;
    for (const property of properties) {
      if (property.type !== "formula" || partial.has(property.id) || !property.config.expression) continue;
      try {
        if (formulaReferences(parseFormula(property.config.expression)).some((name) => partial.has(byName.get(name) ?? ""))) {
          partial.add(property.id);
          changed = true;
        }
      } catch {
        // See computedInputs.
      }
    }
  }
}

export type MembershipNeed = { watermark: string; fence: number; views: { id: string; basis: string }[] };

/**
 * The saved views of a selection this iPad cannot order itself: those whose filters, sorts or grouping read a computed
 * column the projection marks partial (the server's flag on any row), or any computed column when the evaluator
 * revision differs or a dependency is stale. So are those with a condition this app doesn't know. A database whose views order by plain columns costs no frame scan.
 */
export function* membershipNeeds(tx: ReadTransaction, key: string): Task<MembershipNeed | undefined> {
  const projection = yield* readableProjection(tx, key);
  if (!projection?.environment) return;
  const [schema] = yield* frameBodies(tx, key, ["schema"]);
  if (schema?.type !== "schema") return;
  const { properties } = schema;
  const views = (yield* storedViews(tx, key)).sort((a, b) => a.position - b.position || (a.id < b.id ? -1 : 1));
  const columns = new Map(views.map((view) => [view.id, computedInputs(orderingColumns(view, properties), properties)]));
  const candidates = new Set([...columns.values()].flatMap((ids) => [...ids]));
  const partial = new Set<string>();
  if (candidates.size) {
    const environment = projection.environment;
    if (environment.evaluatorRevision !== DATABASE_EVALUATOR_REVISION || environment.staleDependencies.length) {
      for (const id of candidates) partial.add(id);
    } else {
      const flagged = yield* tx.all<{ id: string }>(
        `SELECT DISTINCT j.key AS id FROM database_frames f, json_each(f.body, '$.computed') j
         WHERE f.selection = ? AND f.kind = 'row' AND j.key IN (SELECT value FROM json_each(?)) AND j.value ->> 'partial' IS NOT NULL`,
        [key, JSON.stringify([...candidates])],
      );
      for (const { id } of flagged) partial.add(id);
      spreads(partial, properties);
    }
  }
  return {
    watermark: JSON.stringify(projection.environment.watermark),
    fence: projection.fence,
    views: views
      .filter((view) => [...columns.get(view.id)!].some((id) => partial.has(id)) || viewFilters(view.config).some((filter) => !knownFilter(filter)))
      .map((view) => ({ id: view.id, basis: membershipBasis(view) })),
  };
}

export const membershipBasis = (view: Pick<DatabaseViewInfo, "config">) => mobileViewMembershipBasis(view.config);

function* keep(tx: WriteTransaction, key: string, answer: MobileDatabaseMembership, watermark: string, readAt: number): Task<void> {
  for (const entry of answer.views) {
    if (entry.state === "unknown") {
      yield* tx.run({ table: membershipTable, key }, "DELETE FROM database_view_members WHERE selection = ? AND view_id = ?", [key, entry.id]);
      continue;
    }
    yield* tx.run(
      { table: membershipTable, key },
      `INSERT INTO database_view_members(selection, view_id, revision, state, basis, row_ids, watermark, read_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(selection, view_id) DO UPDATE SET revision = excluded.revision, state = excluded.state, basis = excluded.basis,
         row_ids = excluded.row_ids, watermark = excluded.watermark, read_at = excluded.read_at`,
      [key, entry.id, entry.revision, entry.state, entry.basis, JSON.stringify(entry.state === "listed" ? entry.rows : []), watermark, readAt],
    );
  }
}

/**
 * Reads and keeps the membership of the saved views a followed database or placement needs, after each successful
 * projection refresh. Nothing is held in memory: what the replica removes is gone from the views at once.
 */
export class ViewMemberships {
  constructor(
    private readonly replica: Replica,
    private readonly transport: DatabaseTransport,
    private readonly canRead: () => boolean,
    private readonly now: () => number,
  ) {}

  supported() {
    return !!this.transport.membership && this.transport.supportsMembership?.() === true;
  }

  async refresh(selection: DatabaseSelection, signal?: AbortSignal): Promise<void> {
    const request = this.transport.membership;
    if (selection.rowId || !this.canRead() || this.replica.restoredFromBackup) return;
    const key = selectionKey(selection);
    if (!request || !this.supported()) {
      // A server that no longer offers lists (downgraded, or the route turned off) cannot keep old ones current: the
      // view says it is not exact instead of showing a list that never changes again.
      if ((await this.replica.readSnapshot((tx) => readMemberships(tx, key))).length) await this.replica.write((tx) => forgetMemberships(tx, key));
      return;
    }
    const { canRead, now } = this;
    const plan = await this.replica.readSnapshot(function* (tx) {
      const need = yield* membershipNeeds(tx, key);
      return need && { need, kept: yield* readMemberships(tx, key) };
    });
    if (!plan) return;
    const { need, kept } = plan;
    const needed = new Set(need.views.map(({ id }) => id));
    if (kept.some(({ viewId }) => !needed.has(viewId))) {
      await this.replica.write(function* (tx) {
        yield* forgetMemberships(tx, key, [...needed]);
      });
    }
    const keptBy = new Map(kept.map((entry) => [entry.viewId, entry]));
    const at = now();
    const due = need.views.filter(({ id, basis }) => {
      const entry = keptBy.get(id);
      return !entry || entry.basis !== basis || entry.watermark !== need.watermark || at - entry.readAt >= MEMBERSHIP_RECHECK || at < entry.readAt;
    });
    for (let i = 0; i < due.length; i += MOBILE_DATABASE_MEMBERSHIP_MAX_VIEWS) {
      const views = due.slice(i, i + MOBILE_DATABASE_MEMBERSHIP_MAX_VIEWS).map(({ id }) => id);
      const revisions = views.map((id) => keptBy.get(id)?.revision);
      const etag = revisions.every((revision) => revision !== undefined) ? mobileDatabaseMembershipTag(revisions as string[]) : undefined;
      const session = await this.transport.session(signal);
      let answer: Awaited<ReturnType<typeof request>>;
      try {
        answer = await request({ databaseId: selection.databaseId, owner: selection.owner }, views, session, etag, signal);
      } catch (error) {
        // A refused read: the account may no longer open this database, so nothing it was told stays.
        if (error instanceof ConnectionError && (error.details.status === 403 || error.details.status === 404)) {
          await this.replica.write((tx) => forgetMemberships(tx, key));
        }
        throw error;
      }
      const readAt = now();
      await this.replica.write(function* (tx) {
        // The projection may have been cleared or refused while the request ran: keep nothing for it then.
        const current = yield* readableProjection(tx, key);
        if (!canRead() || !current || current.fence !== need.fence) return;
        if ("notModified" in answer) {
          // Open views ignore this key: the lists themselves did not change.
          yield* tx.run(
            { table: membershipTable, key: JSON.stringify(["checked", key]) },
            "UPDATE database_view_members SET watermark = ?, read_at = ? WHERE selection = ? AND view_id IN (SELECT value FROM json_each(?))",
            [need.watermark, readAt, key, JSON.stringify(views)],
          );
          return;
        }
        yield* keep(tx, key, answer, need.watermark, readAt);
        // Rows the projection lost since its watermark are not shown, and not kept.
        yield* pruneMemberships(tx, key);
      });
    }
  }
}
