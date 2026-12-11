import { canonicalPayloadHash } from "../../page-creation.js";
import type { DbLike } from "../../db/index.js";
import type { CommandContext } from "../commands/handlers.js";
import { CommandConflict, type createRevisions } from "../commands/revisions.js";
import { sql } from "drizzle-orm";
import type { MobilePersonalCommand } from "@nibloft/shared";

type Revisions = ReturnType<typeof createRevisions>;
type Field = { value: boolean | string | null; clock: number; identity?: unknown; wireIdentity?: unknown };

export function taskTargetId(pageId: string, key: string) {
  return `task:${canonicalPayloadHash([pageId, key])}`;
}

export function personalTarget(db: DbLike, revisions: Revisions, kind: string, id: string, created: number, fields: Record<string, Field>) {
  const key = `${kind}:${id}`;
  const orders = db.all<{ field: string; state: string; clock: number }>(sql`
    SELECT field, state, clock FROM mobile_personal_field_orders WHERE target = ${key}
  `);
  const cells = new Map(
    Object.entries(fields).map(([field, { value, identity, wireIdentity, clock }]) => {
      const internalHash = canonicalPayloadHash([value, identity ?? null]);
      const hash = wireIdentity === undefined ? internalHash : canonicalPayloadHash([value, wireIdentity]);
      const state = canonicalPayloadHash([internalHash, clock]);
      const order = orders.find((o) => o.field === field);
      return [field, { value, hash, clock: order?.state === state ? order.clock : clock, state }];
    }),
  );
  return { ...revisions.project(id, created, Math.max(0, ...[...cells.values()].map(({ clock }) => clock)), cells), cells, key };
}

export function comparePersonal(
  ctx: CommandContext,
  command: MobilePersonalCommand,
  before: ReturnType<typeof personalTarget>,
  field: string,
  { requireFresh = false } = {},
) {
  const { tx, revisions, dependency } = ctx;
  const base = revisions.bases(command, dependency);
  const order = revisions.compareFields(before, command, base, [field]).get(field)!;
  if (requireFresh && base[field] !== before.fieldState(field).revision) throw new CommandConflict(before.snapshot([field]));
  return (pageId: string, current: ReturnType<typeof personalTarget>) => {
    tx.run(sql`
      INSERT INTO mobile_personal_field_orders (target, field, page_id, state, clock)
      VALUES (${current.key}, ${field}, ${pageId}, ${current.cells.get(field)!.state}, ${order})
      ON CONFLICT (target, field) DO UPDATE SET state = excluded.state, clock = excluded.clock
    `);
  };
}
