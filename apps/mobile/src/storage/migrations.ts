import { documentDraftLifecycleMigration, documentDraftMigration, documentDraftTypedMigration } from "../document/migration";
import {
  documentDraftBodyMigration,
  documentEditMigration,
  documentRecordMigration,
  documentRowSourceMigration,
  documentServerStateMigration,
  documentTrashMigration,
} from "../document/edit/migration";
import { fileCreateMigration, fileRetryMigration } from "../file/migration";
import { coverDraftMigration, preloadBudgetMigration } from "../page-actions/migration";
import { discoveryMigration, libraryDeviceMigration } from "../library/migration";
import { captureMigration } from "../capture/migration";
import { databaseMigration, databaseViewingMigration, rowPropertiesMigration } from "../database/model/migration";
import { searchLinkTitlesMigration, searchMigration, searchPagesMigration } from "../search/migration";
import { fileCellUploadMigration } from "../database/files/migration";
import { personalMigration } from "../sync/personal/migration";
import { downloadCompletionMigration } from "../downloads/completion-migration";
import { surfaceDownloadMigration } from "../downloads/surface-migration";
import { downloadAdapterMigration } from "../downloads/adapter-migration";
import { downloadRecheckMigration } from "../downloads/recheck-migration";
import { downloadSelectionMigration } from "../downloads/selection-migration";
import { downloadsMigration, downloadNetworkMigration, downloadRowMigration } from "../downloads/migration";
import { pushMigration } from "../notifications/migration";
import { timerTrackingMigration } from "../plugins/timer/tracking/migration";
import { timerMigration } from "../plugins/timer/core/migration";
import { preferencesMigration, preferenceRecoveryMigration, shortcutOrderMigration } from "../account/preferences/migration";
import { sharingMigration } from "../sharing/migration";
import { spaceAdminMigration, spaceReplayMigration } from "../spaces/store";
import { sidebarRevisionMigration } from "../sidebar/migration";
import { documentEditHoldMigration, syncMigration, syncRecoveryMigration, syncReauthorizationMigration, syncRowReceiptMigration } from "../sync/migrations";
import { abandonedUploadsMigration, baseMigration, logScrubMigration } from "./base/migrations";
import { teamDocumentDraftMigration, teamInkDraftMigration } from "../teams/recovery/migration";
import { inkCacheMigration } from "../ink/sync/cache";
import { fileInkBaseMigration, fileInkMigration, legacyAuthoredSheetsMigration, surfaceInkMigration } from "../ink/sync/migration";
import { personDirectoryMigration } from "../people/store";
import { viewMembershipMigration } from "../database/model/membershipStore";
import { databaseCopyMigration } from "../database/model/copyState";
import { rowKeysMigration } from "../database/model/rowKeys";
import { sectionFoldsMigration } from "../database/presentation/folds";
import { commentFilesMigration, commentUploadsMigration } from "../discussion/migration";
import { pageFilesMigration } from "../database/files/page/store";
import { pageWatchingMigration } from "../notices/watching/store";
import { manyRowsMigration } from "../database/manyRows/command";
import { pageLinkListsMigration } from "../pageLinks/store";
import { watchedViewsMigration } from "../notices/watching/views/store";
import { lastTabMigration } from "../database/presentation/lastTab";
import { relatedGroupsMigration } from "../database/model/relatedGroupsStore";
import { rowActivityMigration } from "../database/model/rowActivityStore";
import { sectionViewsMigration } from "../database/model/sectionViewsStore";
import type { ReplicaFiles, Row, SqlConnection } from "./driver";
import { classify, ReplicaError } from "./errors";

export const migrationRanges = {
  R01: 1,
  R02: 100,
  R03: 200,
  R04: 300,
  R05: 400,
  D02: 500,
  Document: 600,
  Surface: 700,
  Discovery: 800,
  Push: 900,
  A03: 1000,
  A02: 1100,
  Personal: 1200,
  Sharing: 1300,
  Annotations: 1400,
  Spaces: 1500,
} as const;

export interface Migration {
  owner: keyof typeof migrationRanges;
  id: number;
  statements: readonly string[];
}

// Append in release order. Version is the length of the released prefix, not a feature ID.
export const replicaMigrations: readonly Migration[] = [
  baseMigration,
  abandonedUploadsMigration,
  preferencesMigration,
  preferenceRecoveryMigration,
  syncMigration,
  syncRecoveryMigration,
  syncReauthorizationMigration,
  sidebarRevisionMigration,
  downloadsMigration,
  downloadRecheckMigration,
  timerMigration,
  personalMigration,
  sharingMigration,
  pushMigration,
  databaseMigration,
  searchMigration,
  captureMigration,
  preloadBudgetMigration,
  databaseViewingMigration,
  discoveryMigration,
  spaceAdminMigration,
  spaceReplayMigration,
  timerTrackingMigration,
  syncRowReceiptMigration,
  libraryDeviceMigration,
  coverDraftMigration,
  surfaceInkMigration,
  fileInkMigration,
  fileCreateMigration,
  fileRetryMigration,
  rowPropertiesMigration,
  shortcutOrderMigration,
  downloadSelectionMigration,
  downloadAdapterMigration,
  downloadCompletionMigration,
  downloadRowMigration,
  inkCacheMigration,
  surfaceDownloadMigration,
  legacyAuthoredSheetsMigration,
  downloadNetworkMigration,
  documentDraftMigration,
  documentDraftLifecycleMigration,
  documentEditMigration,
  searchPagesMigration,
  fileInkBaseMigration,
  documentTrashMigration,
  fileCellUploadMigration,
  personDirectoryMigration,
  viewMembershipMigration,
  documentDraftTypedMigration,
  documentServerStateMigration,
  documentRowSourceMigration,
  logScrubMigration,
  documentDraftBodyMigration,
  teamInkDraftMigration,
  documentEditHoldMigration,
  teamDocumentDraftMigration,
  documentRecordMigration,
  searchLinkTitlesMigration,
  databaseCopyMigration,
  rowKeysMigration,
  sectionFoldsMigration,
  relatedGroupsMigration,
  lastTabMigration,
  rowActivityMigration,
  sectionViewsMigration,
  pageFilesMigration,
  pageWatchingMigration,
  watchedViewsMigration,
  commentFilesMigration,
  commentUploadsMigration,
  pageLinkListsMigration,
  manyRowsMigration,
];

export function validateMigrations(migrations: readonly Migration[]): void {
  const nextId = new Map<string, number>();
  for (const { id, owner, statements } of migrations) {
    const start = migrationRanges[owner];
    if (!start || id !== (nextId.get(owner) ?? start) || id >= (owner === "R01" ? 100 : start + 100) || !statements.length) {
      throw new ReplicaError("migration", `Invalid migration allocation for ${owner} (${id}).`);
    }
    for (const statement of statements) {
      // Prepared statements never execute a second statement. Reject common
      // bundling mistakes too, while allowing delimiters inside a trigger.
      const trigger = /^\s*CREATE\s+TRIGGER\b[\s\S]*\bEND\s*$/i.test(statement);
      if (!/^\s*(CREATE|ALTER|DROP|INSERT|UPDATE|DELETE|REPLACE)\b/i.test(statement) || (!trigger && statement.includes(";"))) {
        throw new ReplicaError("migration", `Expected individually prepared statements for migration ${id}.`);
      }
    }
    nextId.set(owner, id + 1);
  }
  if (migrations[0]?.id !== 1) throw new ReplicaError("migration", "The replica base migration must come first.");
}

export interface AccountIdentity {
  canonicalOrigin: string;
  instanceId: string;
  accountId: string;
}

export class StoredIdentityMismatch extends ReplicaError {
  constructor(readonly storedIdentity: AccountIdentity) {
    super("identity-mismatch", "The stored replica belongs to a different account.");
  }
}

export class MigrationHistoryMismatch extends ReplicaError {
  constructor(cause?: unknown) {
    super("migration", "The database migration history differs from the app.", cause);
  }
}

export async function assertIdentity(db: SqlConnection, identity: AccountIdentity): Promise<void> {
  const [stored] = await db
    .all<{ canonical_origin: string; instance_id: string; account_id: string }>(
      "SELECT canonical_origin, instance_id, account_id FROM replica_metadata WHERE singleton = 1",
    )
    .catch((error: unknown) => {
      if (/no such (table|column)/i.test(String(error))) throw new MigrationHistoryMismatch(error);
      throw error;
    });
  if (!stored) throw new MigrationHistoryMismatch();
  if (stored.canonical_origin !== identity.canonicalOrigin || stored.instance_id !== identity.instanceId || stored.account_id !== identity.accountId) {
    throw new StoredIdentityMismatch({
      canonicalOrigin: stored.canonical_origin,
      instanceId: stored.instance_id,
      accountId: stored.account_id,
    });
  }
}

export async function migrate(
  db: SqlConnection,
  oldVersion: number,
  identity: AccountIdentity,
  installId: string,
  migrations: readonly Migration[],
  hash: ReplicaFiles["sha256"],
): Promise<void> {
  const checksums = await Promise.all(migrations.map((migration) => hash(JSON.stringify(migration.statements))));
  let current = oldVersion;
  try {
    if (oldVersion > 0) {
      await assertIdentity(db, identity);
      const history = await db.all<Row>("SELECT version, id, owner, checksum FROM replica_migrations ORDER BY version").catch((error: unknown) => {
        if (/no such (table|column)/i.test(String(error))) throw new MigrationHistoryMismatch(error);
        throw error;
      });
      if (
        history.length !== oldVersion ||
        history.some((row, i) => row.version !== i + 1 || row.id !== migrations[i]?.id || row.owner !== migrations[i]?.owner || row.checksum !== checksums[i])
      ) {
        throw new MigrationHistoryMismatch();
      }
    }
    if (oldVersion === migrations.length) return;
    await db.exec("BEGIN IMMEDIATE");
    if (oldVersion === 0) {
      await db.exec(`CREATE TABLE replica_migrations (
        version INTEGER PRIMARY KEY, id INTEGER NOT NULL UNIQUE, owner TEXT NOT NULL, checksum TEXT NOT NULL
      ) STRICT`);
    }
    for (let i = oldVersion; i < migrations.length; i++) {
      const migration = migrations[i]!;
      current = i + 1;
      for (const statement of migration.statements) await db.run(statement);
      if (i === 0) {
        await db.run("INSERT INTO replica_metadata(singleton, canonical_origin, instance_id, account_id, install_id) VALUES (1, ?, ?, ?, ?)", [
          identity.canonicalOrigin,
          identity.instanceId,
          identity.accountId,
          installId,
        ]);
      }
      await db.run("INSERT INTO replica_migrations VALUES (?, ?, ?, ?)", [current, migration.id, migration.owner, checksums[i]!]);
    }
    await db.exec(`PRAGMA user_version = ${current}`);
    await db.exec("COMMIT");
  } catch (error) {
    if (await db.inTransaction()) await db.exec("ROLLBACK");
    const cause = classify(error);
    if (cause instanceof ReplicaError) throw cause;
    throw new ReplicaError("migration", `Replica migration failed at version ${current}.`, cause);
  }
}
