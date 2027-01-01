import { createHash, createHmac } from "node:crypto";
import type { MobileCatalogSidebarVersion } from "@nibloft/shared";
import type { Db } from "../../db/index.js";
import { guestPolicyJournalScope, guestWorkspaceAllowedSql } from "../../guest-policy-sql.js";
import { readablePages } from "../../routes/library.js";
import { knownUserIds } from "../../users.js";
import { catalogBindings, catalogEntriesFor } from "../catalog/projection.js";
import { catalogSidebarSecrets } from "../catalog/revisions.js";
import { catalogPages } from "../catalog/rights.js";
import type { CatalogProjectionClock } from "../changes/watermark.js";
import type { MobilePrincipal } from "../sessions/store.js";

export const catalogProjectionVariants = [false, true].flatMap((metadata) => ([0, 1, 2] as const).map((sidebar) => ({ sidebar, metadata })));
export const catalogProjection = (sidebar: MobileCatalogSidebarVersion, metadata: boolean, extended = false) =>
  sidebar + (metadata ? 3 : 0) + (extended ? catalogProjectionVariants.length : 0);
export const catalogProjectionSecrets = (secret: string) => {
  const sidebar = catalogSidebarSecrets(secret);
  const projections = [...sidebar, ...sidebar.map((key) => createHmac("sha256", key).update("nibloft:catalog:library-metadata:v1").digest("base64url"))];
  return [...projections, ...projections.map((key) => createHmac("sha256", key).update("nibloft:catalog:extended-revisions:v1").digest("base64url"))];
};

export function libraryMetadataBindings(db: Db, user: MobilePrincipal["user"]) {
  const directory = knownUserIds(db, user);
  return {
    libraryPages: JSON.stringify(readablePages(db, user.id).map(({ id }) => id)),
    directory: directory && JSON.stringify([...directory]),
  };
}

export type AuthorProof = { digest: string; actors: string; spaces: string; metadataRevision: string; metadataSeq: string };
type Principal = MobilePrincipal;

export function libraryMetadataCheckpoints(db: Db) {
  const sql = db.$client;
  const sequence = sql.prepare<[], string>("SELECT CAST(seq AS TEXT) FROM mobile_library_metadata_clock WHERE id = 1").pluck();
  const read = sql.prepare<{ session: string; projection: number } & CatalogProjectionClock, AuthorProof>(`
    SELECT digest, actors, spaces, revision AS metadataRevision, metadata_seq AS metadataSeq FROM mobile_library_metadata_checkpoints
    WHERE session_id = @session AND projection = @projection AND incarnation = @incarnation AND seq = @seq AND revision = @metadataRevision
  `);
  const save = sql.prepare(`
    INSERT INTO mobile_library_metadata_checkpoints(session_id, projection, incarnation, seq, revision, metadata_seq, digest, actors, spaces)
    VALUES (@session, @projection, @incarnation, @seq, @metadataRevision, @metadataSeq, @digest, @actors, @spaces)
    ON CONFLICT(session_id, projection, incarnation, seq, revision) DO UPDATE SET
      metadata_seq = excluded.metadata_seq, digest = excluded.digest, actors = excluded.actors, spaces = excluded.spaces
  `);
  const trim = sql.prepare(`
    DELETE FROM mobile_library_metadata_checkpoints WHERE session_id = @session AND projection = @projection
      AND rowid NOT IN (SELECT rowid FROM mobile_library_metadata_checkpoints WHERE session_id = @session AND projection = @projection
        ORDER BY rowid DESC LIMIT 16)
  `);
  const subscribe = sql.prepare("INSERT OR IGNORE INTO mobile_library_metadata_sessions(session_id) VALUES (?)");
  const authorRows = sql.prepare<
    ReturnType<typeof catalogBindings> & ReturnType<typeof libraryMetadataBindings>,
    {
      id: string;
      creator_name: string | null;
      editor_name: string | null;
      creator_actor: string | null;
      editor_actor: string | null;
      created_at: number;
      updated_at: number;
    }
  >(`
    ${catalogEntriesFor(0, true)}
    SELECT id, creator_name, editor_name, creator_actor, editor_actor, created_at, updated_at FROM ordered_pages ORDER BY id
  `);
  const stage = catalogPages(db);
  const clear = sql.prepare("DELETE FROM mobile_catalog_projection");
  const spaces = sql
    .prepare<{ userId: string; guest: number }, string>(
      `
    SELECT m.workspace_id FROM effective_workspace_members m WHERE m.user_id = @userId AND NOT @guest
    UNION
    SELECT p.workspace_id FROM effective_page_permissions g JOIN pages p ON p.id = g.page_id
    WHERE g.user_id = @userId AND ${guestWorkspaceAllowedSql("p.workspace_id")}
  `,
    )
    .pluck();
  const possible = sql
    .prepare<{ since: string; metadataSeq: string; userId: string; actors: string; spaces: string; guest: number }, number>(
      `
    WITH actors(id) AS MATERIALIZED (SELECT value FROM json_each(@actors) UNION SELECT @userId),
      spaces(id) AS MATERIALIZED (SELECT value FROM json_each(@spaces)),
    -- The pages whose people are in the directory (sharedPagePeople), and those that decide whether they still are.
    shared_ancestors(id) AS (
      SELECT g.page_id FROM effective_page_permissions g JOIN pages p ON p.id = g.page_id
      WHERE g.user_id = @userId AND ${guestWorkspaceAllowedSql("p.workspace_id")}
      UNION SELECT p.parent_id FROM shared_ancestors a JOIN pages p ON p.id = a.id WHERE p.parent_id IS NOT NULL
    )
    SELECT EXISTS (SELECT 1 FROM mobile_catalog_changes c WHERE c.seq > @since AND (
      -- Cascaded grant deletion is also covered by the page delete below.
      (c.entity IN ('user_grants', 'user_page_grant_delete') AND c.entity_id IN (SELECT id FROM actors)
        AND (c.scope_id IS NOT '${guestPolicyJournalScope}' OR c.entity_id = @userId))
      OR (c.entity IN ('group_grants', 'group_page_grant_delete') AND EXISTS (
        SELECT 1 FROM group_members gm WHERE gm.group_id = c.entity_id AND gm.user_id IN (SELECT id FROM actors)
      ))
      OR ((c.entity IN ('page_move', 'page_delete') OR (c.entity = 'page' AND c.structural)) AND c.entity_id IN (SELECT id FROM shared_ancestors))
      OR (NOT @guest AND c.entity = 'page_move' AND c.scope_id IS NOT c.previous_scope_id AND (
        c.scope_id IN (SELECT id FROM spaces) OR c.previous_scope_id IN (SELECT id FROM spaces)
      ) AND EXISTS (SELECT 1 FROM effective_page_permissions p
        WHERE p.page_id = c.entity_id AND p.user_id IN (SELECT id FROM actors)))
    )) OR EXISTS (SELECT 1 FROM mobile_library_metadata_changes c WHERE c.seq > @metadataSeq AND (
      (c.entity = 'library_identity' AND c.entity_id IN (SELECT id FROM actors))
      OR (c.entity = 'library_directory_page' AND c.entity_id IN (SELECT id FROM shared_ancestors))
    ))
  `,
    )
    .pluck();

  function proof(user: Principal["user"], bindings = libraryMetadataBindings(db, user)): AuthorProof {
    const hash = createHash("sha256");
    const revision = createHash("sha256").update(user.id);
    const actors = new Set<string>();
    for (const row of authorRows.iterate({ ...catalogBindings(db, user), ...bindings })) {
      if (row.creator_actor) actors.add(row.creator_actor);
      if (row.editor_actor) actors.add(row.editor_actor);
      if (row.creator_name !== null || row.editor_name !== null) hash.update(JSON.stringify([row.id, row.creator_name, row.editor_name]));
      revision.update(JSON.stringify([row.id, row.created_at, row.updated_at, row.creator_name, row.editor_name]));
    }
    return {
      digest: hash.digest("base64url"),
      actors: JSON.stringify([...actors]),
      spaces: JSON.stringify(spaces.all({ userId: user.id, guest: Number(user.role === "guest") })),
      metadataRevision: revision.digest("base64url"),
      metadataSeq: sequence.get()!,
    };
  }

  const possiblyChanged = (user: Principal["user"], since: string, checkpoint: AuthorProof) =>
    possible.get({ userId: user.id, guest: Number(user.role === "guest"), since, ...checkpoint }) === 1;
  return {
    proof,
    sequence: () => sequence.get()!,
    subscribe: (session: string) => subscribe.run(session),
    read: (session: string, projection: number, mark: CatalogProjectionClock) =>
      mark.metadataRevision ? read.get({ session, projection, ...mark }) : undefined,
    remember(session: string, projection: number, mark: CatalogProjectionClock, value: AuthorProof) {
      save.run({ session, projection, ...mark, ...value });
      trim.run({ session, projection });
    },
    possible: possiblyChanged,
    changed(user: Principal["user"], since: string, checkpoint: AuthorProof, gap = false) {
      if (!gap && !possiblyChanged(user, since, checkpoint)) return false;
      stage({ ...catalogBindings(db, user), snapshotId: "" });
      try {
        return proof(user).digest !== checkpoint.digest;
      } finally {
        clear.run();
      }
    },
  };
}

export function libraryMetadataPublisher(db: Db) {
  const sql = db.$client;
  const ready = sql
    .prepare<[number], string>(
      `
    SELECT page_id FROM mobile_library_page_metadata WHERE due_at <= ? ORDER BY due_at, page_id LIMIT 500
  `,
    )
    .pluck();
  const publish = sql.prepare(`
    UPDATE mobile_library_page_metadata SET (updated_at, updated_by) = (
      SELECT updated_at, updated_by FROM pages WHERE id = @id
    ), due_at = NULL WHERE page_id = @id
  `);
  const event = sql.prepare(`
    INSERT INTO mobile_library_metadata_publications(entity, entity_id)
    SELECT 'library_metadata', p.id FROM pages p WHERE p.id = ?
      AND (p.kind <> 'row' OR EXISTS (SELECT 1 FROM mobile_catalog_row_references r WHERE r.page_id = p.id))
      AND EXISTS (SELECT 1 FROM mobile_library_active_metadata_sessions)
  `);
  const flush = sql.transaction((now: number) => {
    const ids = ready.all(now);
    for (const id of ids) {
      publish.run({ id });
      event.run(id);
    }
    return ids.length;
  });
  return (now = Date.now()) => (ready.get(now) === undefined ? 0 : flush.immediate(now));
}
