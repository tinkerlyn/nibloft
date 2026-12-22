import type { ReplicaFiles, Row, SqlConnection, SqlDriver } from "./driver";
import { documentEditHolds } from "../policy/document-access";
import { classify, ReplicaError } from "./errors";
import { accountLayout, child, databaseName, originalHash, sidecars } from "./layout";
import { checkReadStatement } from "./transaction";

export interface RowidSalvageSpec {
  /** A rowid table using positive safe-integer row IDs. */
  readonly table: string;
  readonly columns?: readonly string[];
  /** A static SQL predicate identifying this feature's unsent rows. */
  readonly where?: string;
  /** Optional SELECT returning max_rowid from independently readable metadata. */
  readonly upperBoundQuery?: string;
  /**
   * The migration that creates the table. A replica whose migration ledger reads and lacks it never had the table, so
   * none of its rows is missing; without one, a missing table counts as unreadable.
   */
  readonly migration?: number;
}

export interface UnsentWorkRegistration {
  readonly owner: string;
  /** A SELECT that yields a row when the feature owns unsent work. */
  readonly query: string;
  readonly salvage: readonly RowidSalvageSpec[];
}

export interface SalvageCounts {
  recovered: number;
  /** Unreadable row slots (an upper bound when a range has holes or filters). */
  unreadable: number;
  /** False when SQLite cannot count the missing rows exactly. */
  exact: boolean;
}

export interface SalvagedRows<T extends Row = Row> extends SalvageCounts {
  rows: T[];
}

export interface SalvagedDocumentUpdate extends Row {
  page_id: string;
  operation_id: string;
  sequence: number;
  bytes: Uint8Array;
}

/** A row of `sync_detached_updates`: a page's recovery text, or a row an earlier build set aside when access ended. */
export interface SalvagedDetachedUpdate extends Row {
  page_id: string;
  operation_id: string;
  bytes: Uint8Array;
}

export interface QuarantineSalvage {
  documentUpdates: SalvagedDocumentUpdate[];
  detachedUpdates: SalvagedDetachedUpdate[];
  authoredOriginals: { hash: string; size: number; path: string }[];
  authoredStages: { id: string; path: string }[];
  featureWork: Record<string, Record<string, SalvagedRows>>;
  counts: { documentUpdates: SalvageCounts; detachedUpdates: SalvageCounts; blobMetadata: SalvageCounts; authoredOriginals: SalvageCounts };
  unreadable: ("database" | "document-updates" | "detached-updates" | "authored-originals")[];
}

/**
 * Document text kept as unsent work whatever a feature registered: `sync_detached_updates` holds each page's recovery
 * text (what was typed and not sent when access ended or a restore could not place it) and rows an earlier build set
 * aside. The sync feature's first migration (100) creates the table; a replica whose ledger lacks it never had one.
 */
const detachedUpdates = { table: "sync_detached_updates", columns: ["page_id", "operation_id", "bytes"], migration: 100 } as const satisfies RowidSalvageSpec;

const identifier = /^[a-z_][a-z0-9_]*$/i;
const isRowId = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value > 0;
const emptyCounts = (exact = true): SalvageCounts => ({ recovered: 0, unreadable: 0, exact });

export function validateSalvageSpec(spec: RowidSalvageSpec) {
  if (!identifier.test(spec.table) || spec.columns?.some((column) => !identifier.test(column)) || /[;\0]/.test(spec.where ?? "")) {
    throw new TypeError("Expected a rowid table, bare column names and a single SQL predicate.");
  }
  if (spec.upperBoundQuery) checkReadStatement(spec.upperBoundQuery);
}

// A transient failure must be retried, not misreported as missing data.
function salvageFailure(error: unknown): void {
  const fault = classify(error);
  if (fault instanceof ReplicaError && fault.code !== "corrupt") throw fault;
}

/** Reads the read-only SQLite image in bounded rowid ranges, splitting failed ranges down to a single row. */
export async function salvageRows<T extends Row = Row>(db: SqlConnection, spec: RowidSalvageSpec): Promise<SalvagedRows<T>> {
  validateSalvageSpec(spec);
  const from = `FROM "${spec.table}" NOT INDEXED`;
  const filter = spec.where ? `(${spec.where})` : "1";
  const projection = spec.columns?.length ? spec.columns.map((column) => `"${column}"`).join(", ") : "*";
  const query = `SELECT ${projection} ${from} WHERE ${filter}`;
  try {
    const rows = await db.all<T>(`${query} ORDER BY rowid`);
    const [integrity] = await db.all(`PRAGMA quick_check("${spec.table}")`);
    if (integrity && Object.values(integrity)[0] === "ok") return { rows, ...emptyCounts(), recovered: rows.length };
  } catch (error) {
    salvageFailure(error);
    if (/no such table/i.test(String(error))) return { rows: [], ...emptyCounts(false) };
  }
  async function bound(sql: string, args: readonly (string | number)[] = []) {
    try {
      const [row] = await db.all(sql, args);
      const value = row && Object.values(row)[0];
      return isRowId(value) ? value : undefined;
    } catch (error) {
      salvageFailure(error);
      return undefined;
    }
  }

  const [last, sequence, registered] = await Promise.all([
    bound(`SELECT rowid ${from} ORDER BY rowid DESC LIMIT 1`),
    bound("SELECT seq FROM sqlite_sequence WHERE name = ?", [spec.table]),
    spec.upperBoundQuery ? bound(spec.upperBoundQuery) : Promise.resolve(undefined),
  ]);
  let upper = Math.max(last ?? 0, sequence ?? 0, registered ?? 0);
  const knownUpperBound = upper > 0;
  if (!upper) {
    // Older ordinary rowid tables may lack an independent high-water mark.
    // Probe a conservative dense-ID range and disclose the unknown extent.
    const pages = await bound("PRAGMA page_count");
    if (!pages) return { rows: [], ...emptyCounts(false) };
    upper = pages * 2048;
  }

  const rows: T[] = [];
  let unreadable = 0;
  let exact = knownUpperBound;
  const batchSize = 64;
  const seek = `${query} AND rowid = ?`;
  const stack: [number, number][] = [];
  let next = 1;
  let probes = 0;
  while (stack.length || next <= upper) {
    if (!stack.length) {
      const end = Math.min(next + batchSize - 1, upper);
      stack.push([next, end]);
      next = end + 1;
    }
    const [low, high] = stack.pop()!;
    // An unreadable search root can fail for every point, even when the rowid
    // space is very sparse. Keep an untrusted bound from wedging recovery.
    if (!knownUpperBound && ++probes > 4096) {
      unreadable += upper - low + 1;
      break;
    }
    try {
      // Point lookups use independent B-tree seeks. A range cursor can skip
      // readable rows past a damaged interior page, or step onto a bad leaf
      // after a readable row. Batch the seeks and split only failed batches.
      const args = Array.from({ length: high - low + 1 }, (_, index) => low + index);
      const batch = await db.all<T>(args.map(() => seek).join(" UNION ALL "), args);
      for (const row of batch) rows.push(row);
    } catch (error) {
      salvageFailure(error);
      if (low === high) {
        unreadable++;
        exact = false;
      } else {
        const middle = low + Math.floor((high - low) / 2);
        stack.push([middle + 1, high], [low, middle]);
      }
    }
  }
  return { rows, recovered: rows.length, unreadable, exact };
}

export async function* authoredStages(files: ReplicaFiles, layout: ReturnType<typeof accountLayout>) {
  if (!(await files.exists(layout.staging))) return;
  for (const name of await files.list(layout.staging)) {
    if (!/^[a-f0-9]{32}\.authored$/.test(name)) continue;
    const id = name.slice(0, 32);
    const path = child(layout.staging, id);
    if (!(await files.exists(path + ".provisional")) && (await files.exists(path))) yield { id, path };
  }
}

export function replicaReadProbe(probes: string, key: string): string {
  return child(probes, `${key}.read`);
}

/** The namespace lease must be held and its normal connections closed. */
export async function readReplicaImage<T>(
  files: ReplicaFiles,
  driver: SqlDriver,
  directory: string,
  probes: string,
  read: (db: SqlConnection) => Promise<T>,
): Promise<T> {
  const key = directory.slice(directory.lastIndexOf("/") + 1);
  if (!originalHash.test(key)) throw new TypeError("Invalid replica image namespace.");
  const scratch = replicaReadProbe(probes, key);
  let db: SqlConnection | undefined;
  try {
    await files.remove(scratch);
    await files.mkdir(scratch, true);
    for (const name of [databaseName, ...sidecars.filter((file) => !file.endsWith("-shm"))]) {
      const path = child(directory, name);
      if (name === databaseName || (await files.exists(path))) await files.copy(path, child(scratch, name), true);
    }
    // Expo SQLite supports query_only on a connection, but does not expose
    // SQLITE_OPEN_READONLY. The source files are never opened by this driver.
    db = await driver.open(scratch);
    await db.exec("PRAGMA query_only = ON");
    return await read(db);
  } finally {
    try {
      await db?.close();
    } finally {
      await files.remove(scratch);
    }
  }
}

export async function hasPendingRows(db: SqlConnection, checks: readonly UnsentWorkRegistration[], olderReplica = false): Promise<boolean> {
  const queries = [
    "SELECT 1 FROM document_updates WHERE origin = 'local' AND acknowledged = 0 LIMIT 1",
    "SELECT 1 FROM replica_blob_holds WHERE reason = 'pending_upload' LIMIT 1",
    `SELECT 1 FROM ${detachedUpdates.table} LIMIT 1`,
    `SELECT 1 FROM ${documentEditHolds} LIMIT 1`,
    ...checks.map(({ query }) => query),
  ];
  for (const [index, query] of queries.entries()) {
    checkReadStatement(query);
    try {
      if ((await db.all(query)).length) return true;
    } catch (error) {
      const missing = /no such table/i.test(String(error));
      // A replica opened with a migration list that lacks the sync feature has no recovery text.
      if ((index === 2 || index === 3) && missing) continue;
      // A replica from an earlier release has no table for a feature added since, so it holds none of its work.
      if (!olderReplica || index < 3 || !missing) throw error;
    }
  }
  return false;
}

export async function salvage(
  files: ReplicaFiles,
  driver: SqlDriver,
  layout: ReturnType<typeof accountLayout>,
  probes: string,
  work: readonly UnsentWorkRegistration[],
  verifyIdentity: (db: SqlConnection) => Promise<void>,
): Promise<QuarantineSalvage> {
  const result: QuarantineSalvage = {
    documentUpdates: [],
    detachedUpdates: [],
    authoredOriginals: [],
    authoredStages: [],
    featureWork: Object.create(null),
    counts: { documentUpdates: emptyCounts(false), detachedUpdates: emptyCounts(false), blobMetadata: emptyCounts(false), authoredOriginals: emptyCounts() },
    unreadable: [],
  };
  const authored = new Map<string, number | undefined>();
  if (await files.exists(layout.authored)) {
    for (const hash of await files.list(layout.authored)) if (originalHash.test(hash)) authored.set(hash, undefined);
  }

  for await (const stage of authoredStages(files, layout)) result.authoredStages.push(stage);
  if (!(await files.exists(layout.database))) result.unreadable.push("database");
  else {
    try {
      await readReplicaImage(files, driver, layout.directory, probes, async (db) => {
        await verifyIdentity(db);
        const { rows, ...counts } = await salvageRows<SalvagedDocumentUpdate>(db, {
          table: "document_updates",
          columns: ["page_id", "operation_id", "sequence", "bytes"],
          where: "origin = 'local' AND acknowledged = 0",
        });
        result.documentUpdates = rows;
        result.counts.documentUpdates = counts;
        if (!counts.exact) result.unreadable.push("document-updates");

        const { rows: metadata, ...blobCounts } = await salvageRows<{ hash: string; size: number }>(db, {
          table: "replica_blobs",
          columns: ["hash", "size"],
          where: "backed_up = 1 AND verified = 1",
        });
        result.counts.blobMetadata = blobCounts;
        for (const row of metadata) if (originalHash.test(row.hash)) authored.set(row.hash, row.size);
        if (!blobCounts.exact) result.unreadable.push("authored-originals");

        const applied = await db.all<{ id: number }>("SELECT id FROM replica_migrations").then(
          (rows) => new Set(rows.map(({ id }) => id)),
          (error: unknown) => {
            salvageFailure(error);
            return undefined;
          },
        );
        const neverDetached = applied !== undefined && !applied.has(detachedUpdates.migration);
        const { rows: detached, ...detachedCounts } = neverDetached ? { rows: [], ...emptyCounts() } : await salvageRows<SalvagedDetachedUpdate>(db, detachedUpdates);
        result.detachedUpdates = detached;
        result.counts.detachedUpdates = detachedCounts;
        if (!detachedCounts.exact) result.unreadable.push("detached-updates");
        for (const hook of work) {
          const tables: Record<string, SalvagedRows> = Object.create(null);
          for (const spec of hook.salvage) {
            const never = spec.migration !== undefined && applied !== undefined && !applied.has(spec.migration);
            tables[spec.table] = never ? { rows: [], ...emptyCounts() } : await salvageRows(db, spec);
          }
          result.featureWork[hook.owner] = tables;
        }
      });
    } catch (error) {
      salvageFailure(error);
      result.unreadable.push("database");
    }
  }

  for (const [hash, recordedSize] of authored) {
    const path = child(layout.originals, hash);
    try {
      const digest = (await files.exists(path)) ? await files.digest(path) : undefined;
      if (digest?.hash === hash) {
        result.authoredOriginals.push({ hash, size: digest.size, path });
        if (recordedSize !== undefined && recordedSize !== digest.size) {
          result.counts.blobMetadata.unreadable++;
          if (!result.unreadable.includes("authored-originals")) result.unreadable.push("authored-originals");
        }
      } else {
        result.counts.authoredOriginals.unreadable++;
      }
    } catch (error) {
      const fault = classify(error, true);
      if (fault instanceof ReplicaError && fault.code !== "file-io") salvageFailure(fault);
      result.counts.authoredOriginals.unreadable++;
    }
  }
  result.counts.authoredOriginals.recovered = result.authoredOriginals.length;
  result.counts.authoredOriginals.exact = result.counts.blobMetadata.exact;
  if (result.counts.authoredOriginals.unreadable && !result.unreadable.includes("authored-originals")) result.unreadable.push("authored-originals");
  return result;
}
