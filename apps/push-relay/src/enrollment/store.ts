import { TERMINAL_STATE_TTL_SECONDS, type EnrollmentStart, type PendingEnrollment } from "@nibloft/mobile-push-contract";
import { keyedScope, targetScope } from "../delivery/crypto.js";
import type { AttemptRef, Capability, EnrollmentDelivery, InvalidToken } from "../delivery/types.js";
import type { RelayStore } from "../delivery/store.js";
import type { RevocationList } from "./revocations.js";

export type ServerState = "active" | "suspended" | "revoked";
type Server = { id: string; state: ServerState; pendingAlert: number | null; acceptedAlert: number | null };
type CapabilityRow = Omit<Capability, "target" | "suspended" | "leaseEnded"> & {
  topic: EnrollmentStart["target"]["topic"];
  environment: EnrollmentStart["target"]["environment"];
  deviceToken: string | null;
  leaseEnded: number;
  purgeAt: number;
  serverState?: ServerState;
};
type AttemptRow = AttemptRef & {
  topic: EnrollmentStart["target"]["topic"];
  environment: EnrollmentStart["target"]["environment"];
  deviceToken: string | null;
  replaces: string | null;
  expiresAt: number;
  secret: string | null;
  receipt: string | null;
  grant: string | null;
  grantExpires: number | null;
  redeemed: number;
};

const defaultServer = `s.state = 'active' AND s.pendingAlert IS NULL AND s.acceptedAlert IS NULL AND s.setupUntil <= ?`;
const unusedServer = `
  ${defaultServer} AND NOT EXISTS (
    SELECT 1 FROM enrollment_instance i WHERE i.serverId = s.id AND (
      i.instanceKey <> i.serverId
      OR EXISTS (SELECT 1 FROM enrollment_capability c WHERE c.instanceKey = i.instanceKey)
      OR EXISTS (SELECT 1 FROM enrollment_attempt a WHERE a.instanceKey = i.instanceKey)
    )
  )
`;

export class EnrollmentStore implements EnrollmentDelivery {
  constructor(
    private readonly store: RelayStore,
    private readonly budgetKey: Uint8Array,
    private readonly wallTime: () => number,
    private readonly revocations: RevocationList,
  ) {
    store.transaction(() => {
      this.db.exec(`
      CREATE TABLE IF NOT EXISTS enrollment_server (
        id TEXT PRIMARY KEY, state TEXT NOT NULL DEFAULT 'active', pendingAlert INTEGER, acceptedAlert INTEGER
      );
      CREATE TABLE IF NOT EXISTS enrollment_instance (
        instanceKey TEXT PRIMARY KEY, serverId TEXT NOT NULL REFERENCES enrollment_server(id)
      );
      CREATE INDEX IF NOT EXISTS enrollment_instance_server ON enrollment_instance(serverId, instanceKey);
      CREATE TABLE IF NOT EXISTS enrollment_capability (
        capabilityId TEXT PRIMARY KEY, instanceHandle TEXT NOT NULL, instanceKey TEXT NOT NULL,
        installationId TEXT NOT NULL, deviceToken TEXT, tokenScope TEXT, topic TEXT NOT NULL,
        environment TEXT NOT NULL, registeredAt INTEGER NOT NULL, expiresAt INTEGER NOT NULL,
        state TEXT NOT NULL DEFAULT 'active', leaseEnded INTEGER NOT NULL DEFAULT 0, purgeAt INTEGER NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS enrollment_one_active ON enrollment_capability(installationId) WHERE state = 'active' AND leaseEnded = 0;
      CREATE INDEX IF NOT EXISTS enrollment_capability_pair ON enrollment_capability(instanceKey, installationId);
      CREATE INDEX IF NOT EXISTS enrollment_capability_target ON enrollment_capability(tokenScope, expiresAt) WHERE state = 'active' AND leaseEnded = 0;
      CREATE INDEX IF NOT EXISTS enrollment_capability_expiry ON enrollment_capability(expiresAt) WHERE state = 'active' AND leaseEnded = 0;
      CREATE INDEX IF NOT EXISTS enrollment_capability_purge ON enrollment_capability(purgeAt);
      CREATE TABLE IF NOT EXISTS enrollment_attempt (
        installationId TEXT NOT NULL, nonce TEXT NOT NULL, instanceHandle TEXT NOT NULL, instanceKey TEXT NOT NULL,
        topic TEXT NOT NULL, environment TEXT NOT NULL, deviceToken TEXT, replaces TEXT,
        expiresAt INTEGER NOT NULL, secret TEXT, receipt TEXT, grant TEXT, grantKey TEXT, grantExpires INTEGER,
        redeemed INTEGER NOT NULL DEFAULT 0, purgeAt INTEGER NOT NULL,
        PRIMARY KEY (installationId, nonce)
      );
      CREATE INDEX IF NOT EXISTS enrollment_attempt_pair ON enrollment_attempt(instanceKey, installationId);
      CREATE UNIQUE INDEX IF NOT EXISTS enrollment_attempt_grant ON enrollment_attempt(instanceKey, grantKey) WHERE grantKey IS NOT NULL;
      CREATE INDEX IF NOT EXISTS enrollment_attempt_expiry ON enrollment_attempt(purgeAt);
      CREATE INDEX IF NOT EXISTS enrollment_grant_expiry ON enrollment_attempt(grantExpires) WHERE grantExpires IS NOT NULL;
      CREATE TABLE IF NOT EXISTS enrollment_tombstone (
        instanceKey TEXT NOT NULL, installationId TEXT NOT NULL, expiresAt INTEGER NOT NULL, PRIMARY KEY(instanceKey, installationId)
      );
      CREATE INDEX IF NOT EXISTS enrollment_tombstone_expiry ON enrollment_tombstone(expiresAt);
    `);
      if (
        !this.db
          .prepare("PRAGMA table_info(enrollment_server)")
          .all()
          .some(({ name }) => name === "setupUntil")
      ) {
        this.db.exec("ALTER TABLE enrollment_server ADD COLUMN setupUntil INTEGER NOT NULL DEFAULT 0");
      }
      if (
        !this.db
          .prepare("PRAGMA table_info(enrollment_instance)")
          .all()
          .some(({ name }) => name === "publicKey")
      ) {
        this.db.exec(`
          ALTER TABLE enrollment_instance ADD COLUMN publicKey TEXT;
          UPDATE enrollment_instance AS i SET publicKey = COALESCE(
            (SELECT c.instanceHandle FROM enrollment_capability c WHERE c.instanceKey = i.instanceKey LIMIT 1),
            (SELECT a.instanceHandle FROM enrollment_attempt a WHERE a.instanceKey = i.instanceKey LIMIT 1)
          );
        `);
      }
    });
  }

  private get db() {
    return this.store.db;
  }

  private instanceKey(instanceHandle: string) {
    return keyedScope(this.budgetKey, ["enrollment-instance", instanceHandle]);
  }

  private grantKey(grant: string) {
    return keyedScope(this.budgetKey, ["enrollment-grant", grant]);
  }

  checkPolicy() {
    this.revocations.keys();
  }

  private server(instanceHandle: string) {
    return this.db
      .prepare("SELECT s.* FROM enrollment_instance i JOIN enrollment_server s ON s.id = i.serverId WHERE i.instanceKey = ?")
      .get(this.instanceKey(instanceHandle)) as Server | undefined;
  }

  state(instanceHandle: string): ServerState {
    return this.revocations.has(instanceHandle) ? "revoked" : (this.server(instanceHandle)?.state ?? "active");
  }

  quota(instanceHandle: string) {
    const server = this.server(instanceHandle);
    return (
      server && {
        serverId: server.id,
        share: {
          ...(server.pendingAlert === null ? {} : { pendingAlert: server.pendingAlert }),
          ...(server.acceptedAlert === null ? {} : { acceptedAlert: server.acceptedAlert }),
        },
      }
    );
  }

  ensureServer(instanceHandle: string, setupUntil = 0) {
    const known = this.server(instanceHandle);
    const instance = this.instanceKey(instanceHandle);
    const id = known?.id ?? instance;
    if (!known || setupUntil > 0) {
      this.db
        .prepare(
          `
        INSERT INTO enrollment_server(id, setupUntil) VALUES (?, ?)
        ON CONFLICT(id) DO UPDATE SET setupUntil = MAX(setupUntil, excluded.setupUntil)
      `,
        )
        .run(id, setupUntil);
    }
    this.db
      .prepare(
        `
      INSERT INTO enrollment_instance(instanceKey, serverId, publicKey) VALUES (?, ?, ?)
      ON CONFLICT(instanceKey) DO UPDATE SET publicKey = excluded.publicKey
    `,
      )
      .run(instance, id, instanceHandle);
    return id;
  }

  assignInstance(serverId: string, instanceHandle: string): boolean {
    const existing = this.server(instanceHandle);
    const target = this.db.prepare("SELECT state FROM enrollment_server WHERE id = ?").get(serverId);
    if (target?.state !== "active" || (existing && existing.state !== "active") || this.revocations.has(instanceHandle)) return false;
    this.db
      .prepare(
        `
        INSERT INTO enrollment_instance(instanceKey, serverId, publicKey) VALUES (?, ?, ?)
        ON CONFLICT(instanceKey) DO UPDATE SET serverId = excluded.serverId, publicKey = excluded.publicKey
      `,
      )
      .run(this.instanceKey(instanceHandle), serverId, instanceHandle);
    const group = keyedScope(this.budgetKey, ["quota", serverId]);
    this.db.prepare("UPDATE delivery SET quotaGroup = ? WHERE lane = 'alert' AND instanceHandle = ?").run(group, instanceHandle);
    return true;
  }

  listServers(after: string, limit: number, now: number) {
    return this.db
      .prepare(
        `
        SELECT s.id, s.state, s.pendingAlert, s.acceptedAlert,
          (SELECT COUNT(*) FROM enrollment_instance WHERE serverId = s.id) AS instances,
          (SELECT COUNT(*) FROM enrollment_capability c JOIN enrollment_instance i USING (instanceKey)
           WHERE i.serverId = s.id AND c.state = 'active' AND c.leaseEnded = 0 AND c.expiresAt > ?) AS activeInstallations
        FROM enrollment_server s WHERE id > ? ORDER BY id LIMIT ?
      `,
      )
      .all(now, after, limit)
      .map((server) => {
        const scope = keyedScope(this.budgetKey, ["quota", server.id as string]);
        const usage = this.db
          .prepare(
            `SELECT COUNT(*) AS records, COUNT(CASE WHEN pending = 1 AND queueUntil > ? THEN 1 END) AS pending
                    FROM delivery WHERE lane = 'alert' AND quotaGroup = ? AND expiresAt > ?`,
          )
          .get(now, scope, now);
        return { ...server, id: server.id as string, usage };
      });
  }

  setQuota(serverId: string, pendingAlert: number | null, acceptedAlert: number | null): boolean {
    return (
      this.db.prepare("UPDATE enrollment_server SET pendingAlert = ?, acceptedAlert = ? WHERE id = ?").run(pendingAlert, acceptedAlert, serverId).changes === 1
    );
  }

  setState(serverId: string, state: ServerState): boolean {
    return (
      this.db.prepare("UPDATE enrollment_server SET state = ? WHERE id = ? AND (state != 'revoked' OR ? = 'revoked')").run(state, serverId, state).changes === 1
    );
  }

  serverKeys(serverId: string) {
    return this.db.prepare("SELECT publicKey FROM enrollment_instance WHERE serverId = ?").all(serverId) as { publicKey: string | null }[];
  }

  reconcileRevokedGroups(keys: ReadonlySet<string>) {
    const revoked = new Set(Array.from(keys, (key) => this.instanceKey(key)));
    const groups = new Map<string, { state: ServerState; instances: number; blocked: number }>();
    const rows = this.db
      .prepare(
        `
      SELECT s.id, s.state, i.instanceKey FROM enrollment_server s JOIN enrollment_instance i ON i.serverId = s.id
    `,
      )
      .all() as { id: string; state: ServerState; instanceKey: string }[];
    for (const { id, state, instanceKey } of rows) {
      const group = groups.get(id) ?? { state, instances: 0, blocked: 0 };
      group.instances++;
      if (revoked.has(instanceKey)) group.blocked++;
      groups.set(id, group);
    }
    const update = this.db.prepare("UPDATE enrollment_server SET state = ? WHERE id = ?");
    for (const [id, { state, instances, blocked }] of groups) {
      if (blocked === instances && state !== "revoked") update.run("revoked", id);
      if (blocked === 0 && state === "revoked") update.run("active", id);
    }
  }

  instancePairs(instanceHandle: string): Omit<AttemptRef, "nonce">[] {
    const key = this.instanceKey(instanceHandle);
    return this.db
      .prepare(
        `
      SELECT instanceHandle, installationId FROM enrollment_capability
        WHERE instanceKey = ? AND state = 'active' AND leaseEnded = 0
      UNION
      SELECT instanceHandle, installationId FROM enrollment_attempt WHERE instanceKey = ?
    `,
      )
      .all(key, key) as Omit<AttemptRef, "nonce">[];
  }

  serverPairs(serverId: string): Omit<AttemptRef, "nonce">[] {
    return this.db
      .prepare(
        `
        SELECT c.instanceHandle, c.installationId FROM enrollment_capability c JOIN enrollment_instance i USING (instanceKey)
          WHERE i.serverId = ? AND c.state = 'active' AND c.leaseEnded = 0
        UNION
        SELECT a.instanceHandle, a.installationId FROM enrollment_attempt a JOIN enrollment_instance i USING (instanceKey) WHERE i.serverId = ?
      `,
      )
      .all(serverId, serverId) as Omit<AttemptRef, "nonce">[];
  }

  readCapability(instanceHandle: string, capabilityId: string): Capability | undefined {
    const row = this.db
      .prepare(
        `
        SELECT c.*, s.state AS serverState FROM enrollment_capability c
        JOIN enrollment_instance i USING (instanceKey) JOIN enrollment_server s ON s.id = i.serverId
        WHERE c.capabilityId = ? AND c.instanceKey = ? AND c.instanceHandle = ?
      `,
      )
      .get(capabilityId, this.instanceKey(instanceHandle), instanceHandle) as CapabilityRow | undefined;
    if (!row) return undefined;
    const now = this.wallTime();
    if (row.state === "active" && !row.leaseEnded && row.expiresAt <= now) {
      this.expire(row.capabilityId);
      row.leaseEnded = 1;
    }
    if (row.purgeAt <= now) return undefined;
    const revoked = row.state === "active" && !row.leaseEnded && this.revocations.has(instanceHandle);
    return {
      instanceHandle: row.instanceHandle,
      installationId: row.installationId,
      capabilityId: row.capabilityId,
      expiresAt: row.expiresAt,
      registeredAt: row.registeredAt,
      state: revoked ? "capability_revoked" : row.state,
      suspended: row.serverState === "suspended",
      leaseEnded: Boolean(row.leaseEnded),
      target: row.deviceToken && !row.leaseEnded && !revoked ? { topic: row.topic, environment: row.environment, deviceToken: row.deviceToken } : undefined,
    };
  }

  private expire(capabilityId: string) {
    this.db.prepare("UPDATE enrollment_capability SET leaseEnded = 1, deviceToken = NULL, tokenScope = NULL WHERE capabilityId = ?").run(capabilityId);
  }

  current(installationId: string) {
    return this.db.prepare("SELECT * FROM enrollment_capability WHERE installationId = ? AND state = 'active' AND leaseEnded = 0").get(installationId) as
      CapabilityRow | undefined;
  }

  pairCapability(instanceHandle: string, installationId: string) {
    return this.db
      .prepare("SELECT * FROM enrollment_capability WHERE instanceKey = ? AND installationId = ? AND state = 'active' AND leaseEnded = 0")
      .get(this.instanceKey(instanceHandle), installationId) as CapabilityRow | undefined;
  }

  countTarget(target: EnrollmentStart["target"], now: number, except: string | null) {
    return this.db
      .prepare(
        `SELECT COUNT(*) AS count FROM enrollment_capability WHERE tokenScope = ? AND expiresAt > ?
                 AND state = 'active' AND leaseEnded = 0 AND capabilityId IS NOT ?`,
      )
      .get(targetScope(this.budgetKey, target), now, except)!.count as number;
  }

  issue(start: EnrollmentStart, capabilityId: string, expiresAt: number, now: number) {
    const { instanceHandle, installationId, target } = start;
    this.ensureServer(instanceHandle);
    this.db
      .prepare(
        `
      INSERT INTO enrollment_capability
        (capabilityId, instanceHandle, instanceKey, installationId, deviceToken, tokenScope, topic, environment, registeredAt, expiresAt, purgeAt)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `,
      )
      .run(
        capabilityId,
        instanceHandle,
        this.instanceKey(instanceHandle),
        installationId,
        target.deviceToken,
        targetScope(this.budgetKey, target),
        target.topic,
        target.environment,
        now,
        expiresAt,
        expiresAt + TERMINAL_STATE_TTL_SECONDS,
      );
  }

  retire(row: CapabilityRow, now: number, state: "token_invalid" | "capability_revoked") {
    return (
      this.db
        .prepare(
          `
      UPDATE enrollment_capability SET state = ?, deviceToken = NULL, tokenScope = NULL, purgeAt = ?
      WHERE capabilityId = ? AND instanceKey = ? AND state = 'active' AND leaseEnded = 0
    `,
        )
        .run(state, now + TERMINAL_STATE_TTL_SECONDS, row.capabilityId, this.instanceKey(row.instanceHandle)).changes === 1
    );
  }

  retireInvalidToken({ instanceHandle, capabilityId, observedAt, invalidatedAtMs }: InvalidToken): boolean {
    const row = this.db
      .prepare("SELECT * FROM enrollment_capability WHERE instanceKey = ? AND capabilityId = ?")
      .get(this.instanceKey(instanceHandle), capabilityId) as CapabilityRow | undefined;
    return Boolean(
      row &&
      row.expiresAt > observedAt &&
      (invalidatedAtMs === undefined || invalidatedAtMs >= row.registeredAt * 1000) &&
      this.retire(row, observedAt, "token_invalid"),
    );
  }

  attempt(installationId: string, nonce: string) {
    return this.db.prepare("SELECT * FROM enrollment_attempt WHERE installationId = ? AND nonce = ?").get(installationId, nonce) as AttemptRow | undefined;
  }

  startOf(row: AttemptRow): EnrollmentStart {
    const { instanceHandle, installationId, nonce, topic, environment, deviceToken, replaces } = row;
    return { instanceHandle, installationId, nonce, target: { topic, environment, deviceToken: deviceToken ?? "" }, replaces };
  }

  pending(row: AttemptRow | undefined, forProof = false): PendingEnrollment | undefined {
    if (!row) return undefined;
    const { expiresAt, secret, grant, grantExpires, receipt } = row;
    return {
      start: this.startOf(row),
      expiresAt: forProof && grantExpires !== null ? Math.max(expiresAt, grantExpires) : expiresAt,
      consumed: secret === null,
      secret: secret ?? "",
      grant: grant && grantExpires !== null && receipt ? { grant, expiresAt: grantExpires, receipt } : undefined,
    };
  }

  readAttempt(ref: AttemptRef) {
    const row = this.attempt(ref.installationId, ref.nonce);
    return row?.instanceHandle === ref.instanceHandle && row.secret !== null && !this.revocations.has(ref.instanceHandle) ? this.pending(row) : undefined;
  }

  saveAttempt(attempt: PendingEnrollment) {
    const { start, secret, expiresAt } = attempt;
    const { installationId, nonce, instanceHandle, target, replaces } = start;
    this.db
      .prepare(
        `
      INSERT INTO enrollment_attempt(installationId, nonce, instanceHandle, instanceKey, topic, environment, deviceToken, replaces, expiresAt, secret, purgeAt)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `,
      )
      .run(
        installationId,
        nonce,
        instanceHandle,
        this.instanceKey(instanceHandle),
        target.topic,
        target.environment,
        target.deviceToken,
        replaces,
        expiresAt,
        secret,
        expiresAt,
      );
  }

  saveGrant(row: AttemptRow, receipt: string, grant: string, expiresAt: number) {
    this.db
      .prepare(
        `
      UPDATE enrollment_attempt SET secret = NULL, receipt = ?, grant = ?, grantKey = ?, grantExpires = ?, purgeAt = MAX(expiresAt, ?)
      WHERE installationId = ? AND nonce = ?
    `,
      )
      .run(receipt, grant, this.grantKey(grant), expiresAt, expiresAt, row.installationId, row.nonce);
  }

  grant(instanceHandle: string, grant: string) {
    return this.db
      .prepare("SELECT * FROM enrollment_attempt WHERE instanceKey = ? AND grantKey = ?")
      .get(this.instanceKey(instanceHandle), this.grantKey(grant)) as AttemptRow | undefined;
  }

  consumeGrant(row: AttemptRow) {
    this.db.prepare("UPDATE enrollment_attempt SET redeemed = 1, deviceToken = NULL WHERE installationId = ? AND nonce = ?").run(row.installationId, row.nonce);
  }

  tombstone(instanceHandle: string, installationId: string) {
    return this.db
      .prepare("SELECT expiresAt FROM enrollment_tombstone WHERE instanceKey = ? AND installationId = ?")
      .get(this.instanceKey(instanceHandle), installationId) as { expiresAt: number } | undefined;
  }

  pairKnown(instanceHandle: string, installationId: string, now: number) {
    const key = this.instanceKey(instanceHandle);
    return Boolean(
      this.db
        .prepare(
          `
      SELECT EXISTS(SELECT 1 FROM enrollment_tombstone WHERE instanceKey = ? AND installationId = ? AND expiresAt > ?)
        OR EXISTS(SELECT 1 FROM enrollment_capability WHERE instanceKey = ? AND installationId = ? AND purgeAt > ?)
        OR EXISTS(SELECT 1 FROM enrollment_attempt WHERE instanceKey = ? AND installationId = ? AND purgeAt > ?) AS known
    `,
        )
        .get(key, installationId, now, key, installationId, now, key, installationId, now)!.known,
    );
  }

  revokePair(instanceHandle: string, installationId: string, expiresAt: number) {
    const key = this.instanceKey(instanceHandle);
    this.db
      .prepare(
        `
      INSERT INTO enrollment_tombstone VALUES (?, ?, ?)
      ON CONFLICT(instanceKey, installationId) DO UPDATE SET expiresAt = MAX(expiresAt, excluded.expiresAt)
    `,
      )
      .run(key, installationId, expiresAt);
    this.dropAttempts(instanceHandle, installationId);
  }

  dropAttempts(instanceHandle: string, installationId: string) {
    this.db.prepare("DELETE FROM enrollment_attempt WHERE instanceKey = ? AND installationId = ?").run(this.instanceKey(instanceHandle), installationId);
  }

  supersedeChallenges(ref: Omit<AttemptRef, "nonce">, capabilityId: string) {
    return this.db
      .prepare(
        `
      UPDATE enrollment_attempt SET secret = NULL, deviceToken = NULL
      WHERE instanceKey = ? AND installationId = ? AND replaces = ? AND secret IS NOT NULL
      RETURNING nonce
    `,
      )
      .all(this.instanceKey(ref.instanceHandle), ref.installationId, capabilityId) as { nonce: string }[];
  }

  clean(now: number) {
    this.db.prepare("DELETE FROM enrollment_capability WHERE purgeAt <= ?").run(now);
    this.db
      .prepare(
        "UPDATE enrollment_capability SET leaseEnded = 1, deviceToken = NULL, tokenScope = NULL WHERE state = 'active' AND leaseEnded = 0 AND expiresAt <= ?",
      )
      .run(now);
    this.db.prepare("DELETE FROM enrollment_attempt WHERE purgeAt <= ?").run(now);
    this.db
      .prepare("UPDATE enrollment_attempt SET grant = NULL, grantKey = NULL, grantExpires = NULL, receipt = NULL, deviceToken = NULL WHERE grantExpires <= ?")
      .run(now);
    this.db
      .prepare(
        `
      DELETE FROM enrollment_tombstone WHERE rowid IN (
        SELECT rowid FROM enrollment_tombstone WHERE expiresAt <= ? ORDER BY expiresAt LIMIT 500
      )
    `,
      )
      .run(now);
  }

  needsCleanup(now: number) {
    return Boolean(
      this.db
        .prepare(
          `
      SELECT EXISTS(SELECT 1 FROM enrollment_capability WHERE purgeAt <= ?)
        OR EXISTS(SELECT 1 FROM enrollment_capability WHERE state = 'active' AND leaseEnded = 0 AND expiresAt <= ?)
        OR EXISTS(SELECT 1 FROM enrollment_attempt WHERE purgeAt <= ?)
        OR EXISTS(SELECT 1 FROM enrollment_attempt WHERE grantExpires <= ?)
        OR EXISTS(SELECT 1 FROM enrollment_tombstone WHERE expiresAt <= ?) AS due
    `,
        )
        .get(now, now, now, now, now)!.due,
    );
  }

  pruneServers(now: number) {
    this.db
      .prepare(
        `
      DELETE FROM enrollment_instance WHERE serverId IN (SELECT s.id FROM enrollment_server s WHERE ${unusedServer})
    `,
      )
      .run(now);
    this.db
      .prepare(
        `
      DELETE FROM enrollment_server AS s WHERE ${defaultServer}
        AND NOT EXISTS(SELECT 1 FROM enrollment_instance WHERE serverId = s.id)
    `,
      )
      .run(now);
  }

  hasUnusedServers(now: number) {
    return Boolean(this.db.prepare(`SELECT 1 FROM enrollment_server s WHERE ${unusedServer} LIMIT 1`).get(now));
  }
}
