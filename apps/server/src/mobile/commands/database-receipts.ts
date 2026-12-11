import type { MobileCommandTarget, ViewOwner } from "@nibloft/shared";
import { sql } from "drizzle-orm";
import type { DbLike } from "../../db/index.js";
import type { DatabaseSelection } from "../database/projection.js";
import type { CommandContext } from "./handlers.js";
import { commandTime } from "./revisions.js";

export function recordDatabaseReceipt({ tx, actor }: CommandContext, commandId: string, databaseId: string, viewCommand: boolean, owner?: ViewOwner) {
  tx.run(sql`
    INSERT INTO mobile_database_command_receipts
      (user_id, session_id, incarnation, command_id, database_id, page_id, block_id, view_command, seq)
    SELECT ${actor.userId}, ${actor.sessionId}, ${actor.incarnation}, ${commandId}, ${databaseId},
      ${owner?.pageId ?? null}, ${owner?.blockId ?? null}, ${Number(viewCommand)}, seq
    FROM mobile_database_clock WHERE id = 1
  `);
}

export function settledDatabaseCommands(
  tx: DbLike,
  selection: DatabaseSelection,
  userId: string,
  sessionId: string,
  incarnation: string,
  seq: string,
  commandIds: string[],
) {
  if (selection.rowId) return [];
  return tx
    .all<{ id: string }>(
      sql`
    SELECT r.command_id AS id
    FROM json_each(${JSON.stringify(commandIds)}) ids
    JOIN mobile_database_command_receipts r ON r.command_id = ids.value
    WHERE r.user_id = ${userId} AND r.session_id = ${sessionId} AND r.incarnation = ${incarnation}
      AND r.database_id = ${selection.databaseId} AND r.seq <= CAST(${seq} AS INTEGER)
      AND (r.view_command = 0 OR (r.page_id IS ${selection.owner?.pageId ?? null} AND r.block_id IS ${selection.owner?.blockId ?? null}))
    ORDER BY ids.key
  `,
    )
    .map(({ id }) => id);
}

export type CreateReceipt = {
  payloadHash: string;
  targetId: string;
  identity: number;
  databaseId: string;
  kind: "view" | "property";
  pageId: string | null;
  blockId: string | null;
  revisions: string;
};

export function readDatabaseCreate(tx: DbLike, { userId, incarnation }: CommandContext["actor"], commandId: string) {
  return tx.get<CreateReceipt>(sql`
    SELECT payload_hash AS payloadHash, target_id AS targetId, identity, database_id AS databaseId, kind,
      owner_page_id AS pageId, owner_block_id AS blockId, revisions
    FROM mobile_database_create_receipts
    WHERE user_id = ${userId} AND incarnation = ${incarnation} AND command_id = ${commandId}
  `);
}

export function recordDatabaseCreate(
  { tx, actor, payloadHash }: CommandContext,
  commandId: string,
  kind: CreateReceipt["kind"],
  databaseId: string,
  current: MobileCommandTarget,
  identity: number,
  owner?: ViewOwner,
) {
  const bodies = Object.fromEntries(Object.entries(current.fields).map(([field, { revision }]) => [field, revision.slice(0, revision.lastIndexOf("."))]));
  tx.run(sql`
    INSERT INTO mobile_database_create_receipts
      (user_id, incarnation, command_id, issued_at, payload_hash, target_id, identity, database_id, kind,
       owner_page_id, owner_block_id, revisions)
    VALUES (${actor.userId}, ${actor.incarnation}, ${commandId}, ${commandTime(commandId)}, ${payloadHash},
      ${current.id}, ${identity}, ${databaseId}, ${kind}, ${owner?.pageId ?? null}, ${owner?.blockId ?? null}, ${JSON.stringify(bodies)})
  `);
}

export function expireDatabaseCreates(tx: DbLike, cutoff: number) {
  const result = tx.get<{ issuedAt: number | null }>(sql`
    SELECT max(issued_at) AS issuedAt FROM mobile_database_create_receipts WHERE issued_at <= ${cutoff}
  `)!;
  if (result.issuedAt !== null) tx.run(sql`DELETE FROM mobile_database_create_receipts WHERE issued_at <= ${cutoff}`);
  return result.issuedAt;
}
