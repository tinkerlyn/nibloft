import { ConnectionError } from "../connection/errors";
import type { Migration, Replica } from "../storage";
import type { SpaceCatalog } from "../sync/types";
import { parseMembership, spaceWriteScope, type MembershipSnapshot, type SpaceAttempt } from "./admin";

export const spaceAdminMigration: Migration = {
  owner: "Spaces",
  id: 1500,
  statements: [
    `CREATE TABLE space_admin_attempt (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
      key TEXT NOT NULL,
      attempt TEXT NOT NULL
    ) STRICT`,
    `CREATE TABLE space_admin_membership (
      space TEXT PRIMARY KEY,
      session TEXT NOT NULL,
      generation TEXT NOT NULL,
      role TEXT NOT NULL,
      read_at INTEGER NOT NULL,
      membership TEXT NOT NULL
    ) STRICT`,
  ],
};

export const spaceReplayMigration: Migration = {
  owner: "Spaces",
  id: 1501,
  statements: [
    "ALTER TABLE space_admin_attempt RENAME TO space_admin_legacy_attempt",
    `CREATE TABLE space_admin_attempt (
      scope TEXT PRIMARY KEY,
      key TEXT NOT NULL UNIQUE,
      attempt TEXT NOT NULL
    ) STRICT`,
    `INSERT INTO space_admin_attempt
      SELECT coalesce('space:' || json_extract(attempt, '$.change.space'), 'create'), key, attempt FROM space_admin_legacy_attempt`,
    "DROP TABLE space_admin_legacy_attempt",
    "CREATE TABLE space_departed_pages (key TEXT PRIMARY KEY, frame TEXT NOT NULL) STRICT",
  ],
};

export type SpaceScope = Pick<SpaceCatalog, "session" | "generation"> & { space: string; role: string };

export class SpaceAdminStore {
  sending = false;

  constructor(
    private readonly replica: Replica,
    private readonly available: () => boolean,
  ) {}

  async pending(key?: string) {
    return (await this.attempts()).find((attempt) => key === undefined || attempt.key === key);
  }

  async attempts() {
    this.assertAvailable();
    const rows = await this.replica.read<{ attempt: string }>("SELECT attempt FROM space_admin_attempt ORDER BY key");
    this.assertAvailable();
    return rows.map(({ attempt }) => JSON.parse(attempt) as SpaceAttempt);
  }

  async put(attempt: SpaceAttempt, previous?: string) {
    const { available } = this;
    const { change } = attempt;
    const scope = spaceWriteScope(change);
    // The receipt keeps the wire intent. The directory scope is only needed before a new write is reserved.
    const wire = change.kind === "member" || change.kind === "group" ? { kind: change.kind, space: change.space, grant: change.grant } : change;
    await this.replica.write(function* (tx) {
      if (!available() || (yield* tx.all("SELECT 1 FROM sync_recovery")).length) throw new ConnectionError("cancelled");
      if (previous) {
        const [current] = yield* tx.all("SELECT 1 FROM space_admin_attempt WHERE key = ?", [previous]);
        if (!current) throw new ConnectionError("locked");
        yield* tx.run({ table: "space_admin_attempt" }, "DELETE FROM space_admin_attempt WHERE key = ?", [previous]);
      }
      const [occupied] = yield* tx.all("SELECT 1 FROM space_admin_attempt WHERE scope = ?", [scope]);
      if (occupied) throw new ConnectionError("locked");
      yield* tx.run({ table: "space_admin_attempt" }, "INSERT INTO space_admin_attempt VALUES (?, ?, ?)", [
        scope,
        attempt.key,
        JSON.stringify({ ...attempt, change: wire }),
      ]);
    });
  }

  clear(key: string) {
    return this.replica.write((tx) => tx.run({ table: "space_admin_attempt" }, "DELETE FROM space_admin_attempt WHERE key = ?", [key]));
  }

  async read(scope: SpaceScope): Promise<MembershipSnapshot | undefined> {
    this.assertAvailable();
    const [row] = await this.replica.read<{ read_at: number; membership: string }>(
      `SELECT read_at, membership FROM space_admin_membership
       WHERE space = ? AND session = ? AND generation = ? AND role = ? AND NOT EXISTS (SELECT 1 FROM sync_recovery)
         AND EXISTS (SELECT 1 FROM sync_catalog WHERE reset IS NULL OR reset = 'access_changed')
         AND EXISTS (SELECT 1 FROM sync_frames WHERE key = 'space:' || space AND json_extract(frame, '$.role') = space_admin_membership.role)`,
      [scope.space, scope.session, scope.generation, scope.role],
    );
    this.assertAvailable();
    return row && { ...parseMembership(JSON.parse(row.membership)), readAt: row.read_at };
  }

  watchMembership(scope: SpaceScope, invalidate: () => void) {
    const projection = () =>
      this.replica
        .read<{ seq: number; reset: string | null; session: string; generation: string; role: string | null }>(
          `SELECT json_extract(watermark, '$.seq') AS seq, reset, session, json_extract(watermark, '$.incarnation') AS generation,
                (SELECT json_extract(frame, '$.role') FROM sync_frames WHERE key = ?) AS role
           FROM sync_catalog WHERE NOT EXISTS (SELECT 1 FROM sync_recovery)`,
          ["space:" + scope.space],
        )
        .then(([row]) => row);
    let active = true;
    let current = projection().catch(() => undefined);
    const stop = this.replica.subscribe(({ changes }) => {
      if (
        !changes.some(({ table, key }) => table === "sync_catalog" || table === "sync_recovery" || (table === "sync_frames" && key === "space:" + scope.space))
      )
        return;
      const before = current;
      current = projection().catch(() => undefined);
      void Promise.all([before, current]).then(([a, b]) => {
        if (active && (JSON.stringify(a) !== JSON.stringify(b) || !b)) invalidate();
      });
    });
    return () => {
      active = false;
      stop();
    };
  }

  save(scope: SpaceScope, snapshot: MembershipSnapshot, signal: AbortSignal) {
    const { available } = this;
    const { team: _team, ...grants } = snapshot;
    return this.replica.write(function* (tx) {
      if (signal.aborted || !available()) return;
      const [valid] = yield* tx.all(
        `SELECT 1 FROM sync_catalog JOIN sync_frames ON key = ?
         WHERE session = ? AND reset IS NULL AND json_extract(watermark, '$.incarnation') = ?
           AND json_extract(frame, '$.role') = ? AND NOT EXISTS (SELECT 1 FROM sync_recovery)`,
        ["space:" + scope.space, scope.session, scope.generation, scope.role],
      );
      if (!valid) return;
      yield* tx.run({ table: "space_admin_membership", key: scope.space }, "INSERT OR REPLACE INTO space_admin_membership VALUES (?, ?, ?, ?, ?, ?)", [
        scope.space,
        scope.session,
        scope.generation,
        scope.role,
        snapshot.readAt,
        JSON.stringify(grants),
      ]);
      return true;
    });
  }

  clearMembership(space: string) {
    return this.replica.write((tx) => tx.run({ table: "space_admin_membership", key: space }, "DELETE FROM space_admin_membership WHERE space = ?", [space]));
  }

  assertAvailable() {
    if (!this.available()) throw new ConnectionError("cancelled");
  }
}
