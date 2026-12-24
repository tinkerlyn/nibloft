import { createHash } from "node:crypto";
import { and, asc, eq, exists, inArray, isNull, or, sql } from "drizzle-orm";
import type { Db, DbLike } from "./db/index.js";
import {
  attachments,
  databaseProperties,
  filePageBodies,
  pages,
  surfaceHeads,
  syncInstance,
  teamMembers,
  teams,
  users,
  workspaceMembers,
  workspaceOwnership,
  workspaces,
} from "./db/schema.js";
import type { BackupScope } from "./machine/backup-destinations.js";
import { effectivePolicy, workspaceScope } from "./policy.js";

export type ScopedBackupScope = Exclude<BackupScope, { kind: "instance" }>;
export type ScopedBackupLimitation =
  | "content_only"
  | "legacy_markdown_import"
  | "trash_and_templates"
  | "page_settings"
  | "document_formatting"
  | "out_of_archive_reference"
  | "external_target"
  | "unsupported_document_node"
  | "flattened_synced_block"
  | "unreferenced_synced_block"
  | "flattened_file_quote"
  | "database_projection"
  | "separate_file_import"
  | "typed_page_extra_attachment";

export class ScopedBackupError extends Error {
  constructor(
    readonly code: "scope_not_allowed" | "ownership_unverified" | "source_changed" | "unsupported_content" | "archive_unavailable" | "integrity_failed",
  ) {
    super(`Scoped backup: ${code}`);
  }
}

/**
 * The spaces of a scope. A team has the shared spaces recorded as its own. An account has its Home space, first, and
 * every shared space it owns, whoever else is in it. The owner is the one policies and storage use (workspaceScope), so
 * a space with several owners is in the backup of one of them only, and a team's space in none.
 */
export function scopedWorkspaces(db: DbLike, scope: ScopedBackupScope) {
  const selection = db
    .select({ space: workspaces, owner: workspaceOwnership })
    .from(workspaces)
    .leftJoin(workspaceOwnership, eq(workspaceOwnership.workspaceId, workspaces.id));
  const badOwner = () => new ScopedBackupError("ownership_unverified");
  if (scope.kind === "team") {
    if (!db.select({ id: teams.id }).from(teams).where(eq(teams.id, scope.id)).get()) throw badOwner();
    const rows = selection.where(eq(workspaceOwnership.teamId, scope.id)).orderBy(asc(workspaces.id)).all();
    if (rows.some(({ space, owner }) => space.kind !== "shared" || owner?.accountId !== null)) throw badOwner();
    return rows;
  }
  if (scope.kind !== "account") throw badOwner();
  const account = db.select({ role: users.role, disabled: users.disabled }).from(users).where(eq(users.id, scope.id)).get();
  if (!account || account.disabled || account.role === "guest") throw new ScopedBackupError("scope_not_allowed");
  const teamsOfAccount = db.select({ id: teamMembers.teamId }).from(teamMembers).where(eq(teamMembers.userId, scope.id)).all();
  if (
    effectivePolicy(db, scope).features.personalBackups === false ||
    teamsOfAccount.some(({ id }) => effectivePolicy(db, { kind: "team", id }).features.personalBackups === false)
  ) {
    throw new ScopedBackupError("scope_not_allowed");
  }
  // The account-space lifecycle uses both created_by and a single direct owner. A disagreement in its records blocks capture.
  const membership = db
    .select({ id: workspaceMembers.userId })
    .from(workspaceMembers)
    .where(and(eq(workspaceMembers.workspaceId, workspaces.id), eq(workspaceMembers.userId, scope.id)));
  const rows = selection
    .where(and(eq(workspaces.kind, "account"), or(eq(workspaces.createdBy, scope.id), eq(workspaceOwnership.accountId, scope.id), exists(membership))))
    .all();
  if (rows.length !== 1) throw badOwner();
  const { space, owner } = rows[0]!;
  const members = db.select().from(workspaceMembers).where(eq(workspaceMembers.workspaceId, space.id)).all();
  if (
    space.createdBy !== scope.id ||
    (owner && (owner.teamId !== null || owner.accountId !== scope.id)) ||
    members.length !== 1 ||
    members[0]?.userId !== scope.id ||
    members[0].role !== "owner"
  )
    throw badOwner();
  const directlyOwned = db
    .select({ id: workspaceMembers.workspaceId })
    .from(workspaceMembers)
    .where(and(eq(workspaceMembers.userId, scope.id), eq(workspaceMembers.role, "owner")));
  const shared = selection
    .where(
      and(
        eq(workspaces.kind, "shared"),
        or(eq(workspaceOwnership.accountId, scope.id), and(isNull(workspaceOwnership.workspaceId), inArray(workspaces.id, directlyOwned))),
      ),
    )
    .orderBy(asc(workspaces.id))
    .all()
    .filter(({ space }) => {
      const policyOwner = workspaceScope(db, space.id);
      return policyOwner.kind === "account" && policyOwner.id === scope.id;
    });
  // Recorded as the owner of a space they were taken out of: neither copying nor skipping it is safe to assume.
  const direct = new Set(directlyOwned.all().map(({ id }) => id));
  if (shared.some(({ space }) => !direct.has(space.id))) throw badOwner();
  return [...rows, ...shared];
}

export function scopedAttachments(db: DbLike, workspaceId: string) {
  return db
    .select({
      id: attachments.id,
      pageId: attachments.pageId,
      filename: attachments.filename,
      mimeType: attachments.mimeType,
      size: attachments.size,
      sha256: attachments.sha256,
      bodyPageId: filePageBodies.pageId,
    })
    .from(attachments)
    .innerJoin(pages, eq(pages.id, attachments.pageId))
    .leftJoin(filePageBodies, eq(filePageBodies.attachmentId, attachments.id))
    .where(eq(pages.workspaceId, workspaceId))
    .orderBy(asc(attachments.id))
    .all();
}

export type ScopedAttachment = ReturnType<typeof scopedAttachments>[number];

/** A synchronous projection pins SQLite throughout planning. This stamp is checked again after asynchronous I/O. */
export function scopedSourceStamp(db: DbLike, sqlite: Db["$client"], selection: ReturnType<typeof scopedWorkspaces>) {
  const hash = createHash("sha256");
  const add = (value: unknown) => hash.update(JSON.stringify(value)).update("\n");
  add(db.select({ id: syncInstance.incarnation }).from(syncInstance).get());
  const pageStamp = sqlite
    .prepare(
      `
    SELECT id, sync_clock, parent_id, kind, page_type, title, icon, cover, deleted_at, template, position,
           created_at, updated_at, content_json, props, content_state IS NOT NULL
    FROM pages WHERE workspace_id = ? ORDER BY id
  `,
    )
    .raw();
  for (const workspace of selection) {
    add(workspace);
    const inSpace = eq(pages.workspaceId, workspace.space.id);
    // Any edge of the page hierarchy crossing a workspace is ambiguous, including edges from foreign children.
    const ids = db.select({ id: pages.id }).from(pages).where(inSpace);
    if (db.get(sql`SELECT 1 FROM ${pages} WHERE ${pages.workspaceId} <> ${workspace.space.id} AND ${inArray(pages.parentId, ids)} LIMIT 1`)) {
      throw new ScopedBackupError("ownership_unverified");
    }
    for (const row of pageStamp.iterate(workspace.space.id)) add(row);
    add(scopedAttachments(db, workspace.space.id));
    add(db.select().from(filePageBodies).where(inArray(filePageBodies.pageId, ids)).orderBy(asc(filePageBodies.pageId)).all());
    add(
      db
        .select({ id: surfaceHeads.pageId, seq: surfaceHeads.seq, gen: surfaceHeads.generation, version: surfaceHeads.schemaVersion })
        .from(surfaceHeads)
        .where(inArray(surfaceHeads.pageId, ids))
        .orderBy(asc(surfaceHeads.pageId))
        .all(),
    );
    add(db.select().from(databaseProperties).where(inArray(databaseProperties.databaseId, ids)).orderBy(asc(databaseProperties.id)).all());
  }
  return hash.digest("hex");
}
