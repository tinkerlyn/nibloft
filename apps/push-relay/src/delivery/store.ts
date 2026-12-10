import { closeSync, openSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import type { PushAlertKind, RateWindow } from "@nibloft/mobile-push-contract";
import type { Lane } from "./types.js";

export type Queued = {
  id: string;
  lane: Lane;
  route: string;
  instanceHandle: string;
  installationId: string;
  reference: string;
  tokenScope: string;
  kind: PushAlertKind | null;
  idempotencyKey: string | null;
  acceptedAt: number;
  expiresAt: number;
  queueUntil: number;
  readyAt: number;
  claim: string | null;
  ambiguous: number;
  failures: number;
  lastStatus: number | null;
  quotaGroup: string | null;
  authRetried: number;
};

export type BudgetSpace = "admitAlert" | "sendAlert" | "admitChallenge" | "feedback" | "nonce" | "unverifiedControl" | "verifiedControl";
type Use = { key: string; seconds: number };
export type RouteBlock = { reason: string; until: number; delay: number };
export type MintedToken = { value: string; issuedAt: number; monotonicAt: number };
export type TokenState = { current?: MintedToken; previous?: MintedToken; preferPreviousUntil?: number; renewedAfterExpiry?: boolean };
const BUSY_TIMEOUT_MS = 100;
const USAGE_PURGE_BATCH = 500;
const VACUUM_BATCH_PAGES = 16;

export function databaseBusy(error: unknown): boolean {
  if (!(error instanceof Error) || !("errcode" in error) || typeof error.errcode !== "number") return false;
  return (error.errcode & 255) === 5 || (error.errcode & 255) === 6;
}

export class RelayStore {
  readonly db: DatabaseSync;
  private readonly incrementalVacuum: boolean;
  private depth = 0;
  private readonly committed: (() => void)[] = [];

  constructor(path: string) {
    if (path !== ":memory:") closeSync(openSync(path, "a", 0o600));
    this.db = new DatabaseSync(path);
    this.db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
    if (this.db.prepare("PRAGMA page_count").get()!.page_count === 0) this.db.exec("PRAGMA auto_vacuum = INCREMENTAL");
    this.incrementalVacuum = this.db.prepare("PRAGMA auto_vacuum").get()!.auto_vacuum === 2;
    this.db.exec(`
      PRAGMA journal_mode = DELETE;
      PRAGMA synchronous = FULL;
      PRAGMA secure_delete = ON;
      CREATE TABLE IF NOT EXISTS delivery (
        id TEXT PRIMARY KEY, lane TEXT NOT NULL, route TEXT NOT NULL,
        instanceHandle TEXT NOT NULL, installationId TEXT NOT NULL, reference TEXT NOT NULL,
        tokenScope TEXT NOT NULL, kind TEXT, idempotencyKey TEXT, acceptedAt INTEGER NOT NULL,
        expiresAt INTEGER NOT NULL, queueUntil INTEGER NOT NULL, readyAt INTEGER NOT NULL,
        pending INTEGER NOT NULL DEFAULT 1, claim TEXT, ambiguous INTEGER NOT NULL DEFAULT 0,
        failures INTEGER NOT NULL DEFAULT 0, lastStatus INTEGER
      );
      CREATE UNIQUE INDEX IF NOT EXISTS delivery_idempotency ON delivery(instanceHandle, installationId, idempotencyKey)
        WHERE idempotencyKey IS NOT NULL;
      CREATE UNIQUE INDEX IF NOT EXISTS delivery_attempt ON delivery(instanceHandle, installationId, reference) WHERE lane = 'challenge';
      CREATE INDEX IF NOT EXISTS delivery_schedule ON delivery(lane, route, queueUntil, readyAt) WHERE pending = 1;
      CREATE INDEX IF NOT EXISTS delivery_expiry ON delivery(expiresAt);
      CREATE INDEX IF NOT EXISTS delivery_lease_end ON delivery(queueUntil) WHERE pending = 1;
      CREATE INDEX IF NOT EXISTS delivery_capability ON delivery(instanceHandle, reference) WHERE pending = 1;
      CREATE TABLE IF NOT EXISTS delivery_usage (
        space TEXT NOT NULL, scope TEXT NOT NULL, at INTEGER NOT NULL, until INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS delivery_usage_scope ON delivery_usage(space, scope, at);
      CREATE INDEX IF NOT EXISTS delivery_usage_expiry ON delivery_usage(until);
      CREATE TABLE IF NOT EXISTS delivery_usage_count (space TEXT PRIMARY KEY, total INTEGER NOT NULL);
      CREATE TRIGGER IF NOT EXISTS delivery_usage_add AFTER INSERT ON delivery_usage BEGIN
        INSERT INTO delivery_usage_count VALUES (new.space, 1)
          ON CONFLICT(space) DO UPDATE SET total = total + 1;
      END;
      CREATE TRIGGER IF NOT EXISTS delivery_usage_remove AFTER DELETE ON delivery_usage BEGIN
        UPDATE delivery_usage_count SET total = total - 1 WHERE space = old.space;
      END;
      CREATE TABLE IF NOT EXISTS delivery_cooldown (
        lane TEXT NOT NULL, scope TEXT NOT NULL, until INTEGER NOT NULL, retainUntil INTEGER NOT NULL, PRIMARY KEY(lane, scope)
      );
      CREATE INDEX IF NOT EXISTS delivery_cooldown_expiry ON delivery_cooldown(retainUntil);
      CREATE TABLE IF NOT EXISTS delivery_clock (id INTEGER PRIMARY KEY CHECK(id = 1), time INTEGER NOT NULL);
      INSERT OR IGNORE INTO delivery_clock VALUES (1, 0);
      CREATE TABLE IF NOT EXISTS delivery_route_block (route TEXT PRIMARY KEY, reason TEXT NOT NULL, until INTEGER NOT NULL, delay INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS delivery_provider_token (route TEXT PRIMARY KEY, credential TEXT NOT NULL, token TEXT NOT NULL);
    `);
    this.transaction(() => {
      const delivery = this.db.prepare("PRAGMA table_info(delivery)").all();
      if (!delivery.some(({ name }) => name === "quotaGroup")) this.db.exec("ALTER TABLE delivery ADD COLUMN quotaGroup TEXT");
      if (!delivery.some(({ name }) => name === "authRetried")) this.db.exec("ALTER TABLE delivery ADD COLUMN authRetried INTEGER NOT NULL DEFAULT 0");
      if (!delivery.some(({ name }) => name === "challengeRenewal"))
        this.db.exec("ALTER TABLE delivery ADD COLUMN challengeRenewal INTEGER NOT NULL DEFAULT 0");
      if (
        !this.db
          .prepare("PRAGMA table_info(delivery_usage)")
          .all()
          .some(({ name }) => name === "seq")
      ) {
        this.db.exec(`
          ALTER TABLE delivery_usage ADD COLUMN seq INTEGER;
          WITH ordered AS (
            SELECT rowid AS id, ROW_NUMBER() OVER (PARTITION BY space, scope ORDER BY at, rowid) AS position FROM delivery_usage
          )
          UPDATE delivery_usage SET seq = ordered.position, until = at + CASE space WHEN 'feedback' THEN 60 ELSE 3600 END
            FROM ordered WHERE delivery_usage.rowid = ordered.id;
          UPDATE delivery_clock SET time = MAX(time, COALESCE((SELECT MAX(at) * 1000 FROM delivery_usage), time));
        `);
      }
      this.db.exec(`
        CREATE INDEX IF NOT EXISTS delivery_instance_quota ON delivery(lane, instanceHandle);
        CREATE INDEX IF NOT EXISTS delivery_group_quota ON delivery(lane, quotaGroup);
        CREATE INDEX IF NOT EXISTS delivery_challenge_class ON delivery(challengeRenewal, expiresAt) WHERE lane = 'challenge';
        CREATE INDEX IF NOT EXISTS delivery_pending_route ON delivery(route, queueUntil) WHERE pending = 1;
        CREATE INDEX IF NOT EXISTS delivery_usage_window ON delivery_usage(space, scope, at, seq);
        CREATE UNIQUE INDEX IF NOT EXISTS delivery_usage_rank ON delivery_usage(space, scope, seq);
        CREATE INDEX IF NOT EXISTS delivery_usage_capacity ON delivery_usage(space, until);
      `);
    });
  }

  /** The callback must finish synchronously. A shared connection lets P02a compose atomic state changes. */
  transaction<T>(work: () => T): T {
    return this.lockWhenNeeded((lock) => {
      lock();
      return work();
    });
  }

  /** Verify first, then acquire the write lock at the first state lookup. */
  lockWhenNeeded<T>(work: (lock: () => void) => T): T {
    const savepoint = `delivery_${this.depth}`;
    const outer = this.depth === 0;
    const callbacksBefore = this.committed.length;
    let locked = false;
    const lock = () => {
      if (locked) return;
      this.db.exec(outer ? "BEGIN IMMEDIATE" : `SAVEPOINT ${savepoint}`);
      this.depth++;
      locked = true;
    };
    let result: T;
    try {
      result = work(lock);
      if (locked) this.db.exec(outer ? "COMMIT" : `RELEASE ${savepoint}`);
    } catch (error) {
      this.committed.length = callbacksBefore;
      if (locked) this.db.exec(outer ? "ROLLBACK" : `ROLLBACK TO ${savepoint}; RELEASE ${savepoint}`);
      throw error;
    } finally {
      if (locked) this.depth--;
    }
    if (locked && outer) {
      for (const callback of this.committed.splice(0)) callback();
    }
    return result;
  }

  /** Outcome recording yields between lock attempts, so other streams can finish. */
  record<T>(work: () => T): T {
    this.db.exec("PRAGMA busy_timeout = 0");
    try {
      return this.transaction(work);
    } finally {
      this.db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
    }
  }

  relayTime(): number {
    return this.db.prepare("SELECT time FROM delivery_clock WHERE id = 1").get()!.time as number;
  }

  checkpointRelayTime(relayMs: number) {
    this.db.prepare("UPDATE delivery_clock SET time = ? WHERE time < ?").run(relayMs, relayMs);
  }

  needsPurge(wallMs: number, relayMs: number): boolean {
    const wall = Math.floor(wallMs / 1000);
    return Boolean(
      this.db
        .prepare(
          `
      SELECT EXISTS(SELECT 1 FROM delivery WHERE expiresAt <= ?)
        OR EXISTS(SELECT 1 FROM delivery WHERE pending = 1 AND queueUntil <= ?)
        OR EXISTS(SELECT 1 FROM delivery_cooldown WHERE retainUntil <= ?) AS due
    `,
        )
        .get(wall, wall, relayMs)?.due,
    );
  }

  /** One short write transaction per scheduler pass. Admission does not wait for the full backlog to drain. */
  maintainUsage(now: number) {
    const expired = this.db.prepare("SELECT 1 FROM delivery_usage WHERE until <= ? LIMIT 1").get(now);
    const compact = this.incrementalVacuum && Number(this.db.prepare("PRAGMA freelist_count").get()!.freelist_count) > VACUUM_BATCH_PAGES;
    if (!expired && !compact) return;
    this.record(() => {
      if (expired) {
        this.db
          .prepare(
            `
          DELETE FROM delivery_usage WHERE rowid IN (
            SELECT rowid FROM delivery_usage WHERE until <= ? ORDER BY until LIMIT ?
          )
        `,
          )
          .run(now, USAGE_PURGE_BATCH);
      }
      if (compact) this.db.exec(`PRAGMA incremental_vacuum(${VACUUM_BATCH_PAGES})`);
    });
  }

  blocked(route: string): RouteBlock | undefined {
    return this.db.prepare("SELECT reason, until, delay FROM delivery_route_block WHERE route = ?").get(route) as RouteBlock | undefined;
  }

  block(route: string, value: RouteBlock) {
    this.db.prepare("INSERT OR REPLACE INTO delivery_route_block VALUES (?, ?, ?, ?)").run(route, value.reason, value.until, value.delay);
  }

  unblock(route: string) {
    this.db.prepare("DELETE FROM delivery_route_block WHERE route = ?").run(route);
  }

  hasProbeWork(route: string, now: number): boolean {
    return !!this.db.prepare("SELECT 1 FROM delivery WHERE route = ? AND pending = 1 AND queueUntil > ? LIMIT 1").get(route, now);
  }

  tokens(route: string, credential: string): TokenState {
    const row = this.db.prepare("SELECT token FROM delivery_provider_token WHERE route = ? AND credential = ?").get(route, credential);
    return row ? (JSON.parse(row.token as string) as TokenState) : {};
  }

  saveTokens(route: string, credential: string, state: TokenState) {
    this.db.prepare("INSERT OR REPLACE INTO delivery_provider_token VALUES (?, ?, ?)").run(route, credential, JSON.stringify(state));
  }

  afterCommit(callback: () => void) {
    if (this.depth > 0) this.committed.push(callback);
    else callback();
  }

  close() {
    this.db.close();
  }

  purge(nowMs: number, relayMs: number): Queued[] {
    const now = Math.floor(nowMs / 1000);
    const expired = this.db.prepare("SELECT * FROM delivery WHERE pending = 1 AND queueUntil <= ?").all(now) as unknown as Queued[];
    this.db.prepare("DELETE FROM delivery WHERE expiresAt <= ?").run(now);
    this.db.prepare("UPDATE delivery SET pending = 0, claim = NULL, tokenScope = '' WHERE pending = 1 AND queueUntil <= ?").run(now);
    this.db.prepare("DELETE FROM delivery_cooldown WHERE retainUntil <= ?").run(relayMs);
    return expired;
  }

  accepted(instance: string, installation: string, key: string): Queued | undefined {
    return this.db
      .prepare("SELECT * FROM delivery WHERE instanceHandle = ? AND installationId = ? AND idempotencyKey = ? AND lane = 'alert'")
      .get(instance, installation, key) as Queued | undefined;
  }

  attempt(instance: string, installation: string, nonce: string): Queued | undefined {
    return this.db
      .prepare("SELECT * FROM delivery WHERE instanceHandle = ? AND installationId = ? AND reference = ? AND lane = 'challenge'")
      .get(instance, installation, nonce) as Queued | undefined;
  }

  sizes(lane: Lane) {
    return this.db.prepare("SELECT COUNT(*) AS records, COALESCE(SUM(pending), 0) AS pending FROM delivery WHERE lane = ?").get(lane) as {
      records: number;
      pending: number;
    };
  }

  capacity(
    lane: Lane,
    column: "pending" | "records",
    limit: number,
    now: number,
    scope?: { field: "instanceHandle" | "quotaGroup"; key: string },
    challengeRenewal?: boolean,
  ): number | null {
    if (limit === 0) return 3600;
    const filter = `lane = ?${column === "pending" ? " AND pending = 1" : ""}${scope ? ` AND ${scope.field} = ?` : ""}`;
    const args = scope ? [lane, scope.key] : [lane];
    const classFilter = challengeRenewal === undefined ? filter : `${filter} AND challengeRenewal = ?`;
    const classArgs = challengeRenewal === undefined ? args : [...args, Number(challengeRenewal)];
    const total = this.db.prepare(`SELECT COUNT(*) AS total FROM delivery WHERE ${classFilter}`).get(...classArgs)!.total as number;
    if (total < limit) return null;
    const deadline = column === "pending" ? "queueUntil" : "expiresAt";
    const row = this.db
      .prepare(`SELECT ${deadline} AS deadline FROM delivery WHERE ${classFilter} ORDER BY ${deadline} LIMIT 1 OFFSET ?`)
      .get(...classArgs, total - limit);
    return Math.max(1, Number(row?.deadline ?? now + 1) - now);
  }

  add(
    row: Omit<Queued, "claim" | "ambiguous" | "failures" | "lastStatus" | "quotaGroup" | "authRetried"> & { quotaGroup?: string; challengeRenewal?: boolean },
  ) {
    this.db
      .prepare(
        `
      INSERT INTO delivery (id, lane, route, instanceHandle, installationId, reference, tokenScope, kind, idempotencyKey,
        acceptedAt, expiresAt, queueUntil, readyAt, quotaGroup, challengeRenewal)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `,
      )
      .run(
        row.id,
        row.lane,
        row.route,
        row.instanceHandle,
        row.installationId,
        row.reference,
        row.tokenScope,
        row.kind,
        row.idempotencyKey,
        row.acceptedAt,
        row.expiresAt,
        row.queueUntil,
        row.readyAt,
        row.quotaGroup ?? null,
        Number(row.challengeRenewal ?? false),
      );
  }

  next(lane: Lane, route: string, nowMs: number): Queued | undefined {
    return this.db
      .prepare(
        `
      SELECT d.* FROM delivery d LEFT JOIN delivery_cooldown c ON c.lane = d.lane AND c.scope = d.tokenScope
      WHERE d.lane = ? AND d.route = ? AND d.pending = 1 AND d.readyAt <= ? AND (c.until IS NULL OR c.until <= ?)
      ORDER BY d.queueUntil, d.expiresAt, d.rowid LIMIT 1
    `,
      )
      .get(lane, route, nowMs, nowMs) as Queued | undefined;
  }

  claim(id: string, claim: string, recoverAt: number) {
    this.db.prepare("UPDATE delivery SET claim = ?, readyAt = ? WHERE id = ?").run(claim, recoverAt, id);
  }

  claimed(id: string, claim: string): Queued | undefined {
    return this.db.prepare("SELECT * FROM delivery WHERE id = ? AND claim = ? AND pending = 1").get(id, claim) as Queued | undefined;
  }

  reschedule(id: string, readyAt: number, ambiguous: number, failures: number, status: number | null) {
    this.db
      .prepare("UPDATE delivery SET readyAt = ?, claim = NULL, ambiguous = ?, failures = ?, lastStatus = ? WHERE id = ?")
      .run(readyAt, ambiguous, failures, status, id);
  }

  finish(id: string) {
    this.db.prepare("UPDATE delivery SET pending = 0, claim = NULL, tokenScope = '' WHERE id = ?").run(id);
  }

  cancelCapability(instance: string, capability: string): Queued[] {
    return this.db
      .prepare(
        `
      UPDATE delivery SET pending = 0, claim = NULL, tokenScope = ''
      WHERE lane = 'alert' AND pending = 1 AND instanceHandle = ? AND reference = ? RETURNING *
    `,
      )
      .all(instance, capability) as unknown as Queued[];
  }

  cancelChallenges(instance: string, installation: string, nonce?: string): Queued[] {
    return this.db
      .prepare(
        `
      DELETE FROM delivery WHERE lane = 'challenge' AND instanceHandle = ? AND installationId = ? AND (? IS NULL OR reference = ?)
        RETURNING *
    `,
      )
      .all(instance, installation, nonce ?? null, nonce ?? null) as unknown as Queued[];
  }

  markAuthRetry(id: string) {
    this.db.prepare("UPDATE delivery SET authRetried = 1 WHERE id = ?").run(id);
  }

  usageWait(space: BudgetSpace, key: string, windows: readonly RateWindow[], now: number): number | null {
    const newest = this.db
      .prepare("SELECT seq FROM delivery_usage INDEXED BY delivery_usage_window WHERE space = ? AND scope = ? AND at <= ? ORDER BY at DESC, seq DESC LIMIT 1")
      .get(space, key, now)?.seq as number | undefined;
    if (newest === undefined) return null;
    let wait = 0;
    for (const window of windows) {
      const rank = newest - window.count + 1;
      if (rank < 1) continue;
      const at = this.db.prepare("SELECT at FROM delivery_usage WHERE space = ? AND scope = ? AND seq = ?").get(space, key, rank)?.at as number | undefined;
      // Retention removes a prefix in each scope. The indexed rank is the Nth newest admission.
      if (at !== undefined) wait = Math.max(wait, at + window.seconds - now);
    }
    return wait > 0 ? wait : null;
  }

  budgetCapacity(space: BudgetSpace, count: number, limit: number, now: number): number | null {
    const total = this.db.prepare("SELECT total FROM delivery_usage_count WHERE space = ?").get(space)?.total as number | undefined;
    const excess = (total ?? 0) + count - limit;
    if (excess <= 0) return null;
    const row = this.db.prepare("SELECT until FROM delivery_usage WHERE space = ? ORDER BY until LIMIT 1 OFFSET ?").get(space, excess - 1);
    const until = Number(row?.until ?? now + 1);
    // Expired rows awaiting a maintenance batch need no capacity.
    return until <= now ? null : until - now;
  }

  count(space: BudgetSpace, uses: readonly Use[], now: number) {
    const insert = this.db.prepare(`
      INSERT INTO delivery_usage (space, scope, at, until, seq)
      VALUES (?, ?, ?, ?, COALESCE((SELECT seq FROM delivery_usage WHERE space = ? AND scope = ? ORDER BY seq DESC LIMIT 1), 0) + 1)
    `);
    for (const use of uses) insert.run(space, use.key, now, now + use.seconds, space, use.key);
  }

  reserveCooldown(lane: Lane, scope: string, retainUntil: number, limit: number): boolean {
    const known = this.db.prepare("SELECT 1 FROM delivery_cooldown WHERE lane = ? AND scope = ?").get(lane, scope);
    if (!known) {
      const total = this.db.prepare("SELECT COUNT(*) AS size FROM delivery_cooldown WHERE lane = ?").get(lane)?.size as number;
      if (total >= limit) return false;
    }
    this.db
      .prepare(
        `
      INSERT INTO delivery_cooldown VALUES (?, ?, ?, ?)
      ON CONFLICT(lane, scope) DO UPDATE SET retainUntil = MAX(retainUntil, excluded.retainUntil)
    `,
      )
      .run(lane, scope, 0, retainUntil);
    return true;
  }

  pauseToken(lane: Lane, scope: string, until: number) {
    this.db
      .prepare("UPDATE delivery_cooldown SET until = MAX(until, ?), retainUntil = MAX(retainUntil, ?) WHERE lane = ? AND scope = ?")
      .run(until, until, lane, scope);
  }
}
