import { hash, randomBytes } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import type { ProseMirrorNode } from "../../../collab.js";
import type { DbLike } from "../../../db/index.js";
import { pages } from "../../../db/schema.js";

function buttonHashes(document: ProseMirrorNode | null) {
  const found: Record<string, string> = Object.create(null);
  function visit(node: ProseMirrorNode) {
    if (node.type === "buttonBlock") {
      const { id, config } = node.attrs ?? {};
      if (typeof id === "string" && !Object.hasOwn(found, id)) found[id] = hash("sha256", JSON.stringify(config ?? {}));
    }
    if (node.content) for (const child of node.content) visit(child);
  }
  if (document) visit(document);
  return found;
}

/** Update block revisions and the stored body in the same transaction. */
export function writeWithButtonVersions(db: DbLike, pageId: string, document: ProseMirrorNode, write: (tx: DbLike) => void) {
  const next = buttonHashes(document);
  const ids = Object.keys(next);
  // A removed button needs no new revision. If it returns, the previous body has no matching definition.
  if (!ids.length) {
    write(db);
    return;
  }
  db.transaction(
    (tx) => {
      const previous = tx.get<{ hashes: string | null }>(sql`
        SELECT h.hashes FROM pages p LEFT JOIN mobile_action_block_hashes h ON h.page_id = p.id WHERE p.id = ${pageId}
      `);
      if (previous) {
        const old =
          previous.hashes === null
            ? buttonHashes(tx.select({ json: pages.contentJson }).from(pages).where(eq(pages.id, pageId)).get()!.json as ProseMirrorNode | null)
            : (JSON.parse(previous.hashes) as Record<string, string>);
        for (const id of ids) {
          if (Object.hasOwn(old, id) && old[id] === next[id]) continue;
          tx.run(sql`
          INSERT INTO mobile_action_versions (kind, page_id, action_id, version)
          VALUES ('block', ${pageId}, ${id}, ${randomBytes(16).toString("hex")})
          ON CONFLICT (kind, page_id, action_id) DO UPDATE SET version = excluded.version
        `);
        }
      }
      write(tx);
      if (previous) tx.run(sql`INSERT INTO mobile_action_block_hashes (page_id, hashes) VALUES (${pageId}, ${JSON.stringify(next)})`);
    },
    { behavior: "immediate" },
  );
}
