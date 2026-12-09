import type { FastifyInstance, FastifyPluginAsync } from "fastify";
import type { ServerResponse } from "node:http";
import type { Db } from "./db/index.js";
import { requireUser } from "./http.js";
import { getPageRole } from "./permissions.js";
import { withoutTokenScope } from "./api-tokens.js";

/**
 * What the open tabs are told, so that they refetch it:
 * - "pages": the page tree of a space changed (a page added, renamed, moved, trashed…);
 * - "access": the spaces or the pages shared with you changed;
 * - "page": a page was locked or unlocked, so that open tabs show it read-only (or editable) at once;
 * - "annotations": the annotations of an attached file changed: readers showing it ask what changed (GET …?since=).
 * The tab asks for the changes with its usual access checks. Plugins can also send their own data to one user.
 */
export type LiveEvent =
  | { type: "pages"; workspaceId: string }
  | { type: "access" }
  | { type: "page"; pageId: string }
  | { type: "annotations"; attachmentId: string }
  | { type: "plugin"; pluginId: string; data: unknown };

/**
 * Tells the people concerned when the page tree changes. The changes are caught by triggers of the database itself,
 * so every way of changing pages (the interface, the API, agents, buttons, automations, imports) is covered.
 */
export function createLiveEvents(db: Db) {
  const sqlite = db.$client;
  const clients = new Map<string, Set<ServerResponse>>();
  const changedSpaces = new Set<string>();
  const changedUsers = new Set<string>();
  const renamedSpaces = new Set<string>();
  const changedPages = new Set<string>();
  const createdFiles = new Set<string>();
  const createdRows = new Set<string>();
  const changedFiles = new Set<string>();
  let timer: NodeJS.Timeout | null = null;

  const flush = () => {
    timer = null;
    const spaces = [...changedSpaces];
    const renamed = [...renamedSpaces];
    const lockedPages = [...changedPages];
    const files = [...changedFiles];
    const rows = [...createdRows];
    createdRows.clear();
    const filePages = [...createdFiles];
    createdFiles.clear();
    changedSpaces.clear();
    renamedSpaces.clear();
    changedPages.clear();
    changedFiles.clear();
    if (!clients.size) return changedUsers.clear();
    const audience = sqlite.prepare(
      `SELECT user_id AS userId FROM effective_workspace_members WHERE workspace_id = ?
       UNION SELECT pp.user_id FROM effective_page_permissions pp JOIN pages p ON p.id = pp.page_id WHERE p.workspace_id = ?`,
    );
    const members = sqlite.prepare("SELECT DISTINCT user_id AS userId FROM effective_workspace_members WHERE workspace_id = ?");
    for (const id of renamed) for (const { userId } of members.all(id) as { userId: string }[]) changedUsers.add(userId);
    const users = [...changedUsers];
    changedUsers.clear();
    for (const workspaceId of spaces) {
      for (const { userId } of audience.all(workspaceId, workspaceId) as { userId: string }[]) send(userId, { type: "pages", workspaceId });
    }
    // The trigger fires before commit. Send a hint only if the new page survived the transaction.
    // A new page has no share of its own yet: whoever can read one of the pages added under a parent can read them all,
    // so a batch (an import, a copy) is checked once per parent and open tab, not once per page.
    const placeOf = sqlite.prepare("SELECT workspace_id AS workspaceId, parent_id AS parentId FROM pages WHERE id = ?");
    const fileParents = new Map<string, { workspaceId: string; pageId: string }>();
    for (const pageId of filePages) {
      const row = placeOf.get(pageId) as { workspaceId: string; parentId: string | null } | undefined;
      const key = row && `${row.workspaceId}/${row.parentId ?? ""}`;
      if (row && key && !fileParents.has(key)) fileParents.set(key, { workspaceId: row.workspaceId, pageId });
    }
    for (const userId of clients.keys()) {
      const told = new Set<string>();
      for (const { workspaceId, pageId } of fileParents.values()) {
        if (told.has(workspaceId) || !withoutTokenScope(() => getPageRole(db, userId, pageId))) continue;
        told.add(workspaceId);
        send(userId, { type: "pages", workspaceId });
      }
    }
    for (const userId of users) send(userId, { type: "access" });
    const spaceOf = sqlite.prepare("SELECT workspace_id AS workspaceId FROM pages WHERE id = ?");
    for (const pageId of lockedPages) {
      const row = spaceOf.get(pageId) as { workspaceId: string } | undefined;
      if (!row) continue;
      for (const { userId } of audience.all(row.workspaceId, row.workspaceId) as { userId: string }[]) send(userId, { type: "page", pageId });
    }
    // A typed row added by any path (upload, copy, import): the "page" hint invalidates the database query too.
    // The trigger fires before commit: check that the row survived, and the reader's access, at delivery.
    // Reading the database is reading its rows (a role is the best one along the chain): one check per database.
    const databaseOf = sqlite.prepare("SELECT parent_id AS databaseId FROM pages WHERE id = ? AND kind = 'row'");
    const databases = new Set<string>();
    for (const rowId of rows) {
      const databaseId = (databaseOf.get(rowId) as { databaseId: string | null } | undefined)?.databaseId;
      if (databaseId) databases.add(databaseId);
    }
    for (const databaseId of databases) {
      for (const userId of clients.keys()) {
        if (withoutTokenScope(() => getPageRole(db, userId, databaseId))) send(userId, { type: "page", pageId: databaseId });
      }
    }
    // Annotations: only to the people connected who can read the file's page.
    const pageOf = sqlite.prepare("SELECT page_id AS pageId FROM attachments WHERE id = ?");
    for (const attachmentId of files) {
      const row = pageOf.get(attachmentId) as { pageId: string } | undefined;
      if (!row) continue;
      // The timer runs in the context of the request that made the change: its token's limits are not the readers'.
      for (const userId of clients.keys())
        if (withoutTokenScope(() => getPageRole(db, userId, row.pageId))) send(userId, { type: "annotations", attachmentId });
    }
  };

  const changed = (kind: string, id: string | null) => {
    if (!id) return null;
    (kind === "space"
      ? changedSpaces
      : kind === "renamed"
        ? renamedSpaces
        : kind === "page"
          ? changedPages
          : kind === "row"
            ? createdRows
            : kind === "file-page"
              ? createdFiles
              : kind === "file"
                ? changedFiles
                : changedUsers
    ).add(id);
    // A burst of changes (an import, a copied template) makes one message.
    timer ??= setTimeout(flush, 150);
    return null;
  };
  sqlite.function("nibloft_changed", { deterministic: false, varargs: false }, changed);

  // Temporary triggers: they live with this connection, and need no migration.
  const tree = "title, icon, parent_id, position, deleted_at, workspace_id, kind";
  sqlite.exec(`
    CREATE TEMP TRIGGER IF NOT EXISTS live_page_insert AFTER INSERT ON main.pages WHEN NEW.kind NOT IN ('row', 'block')
      BEGIN SELECT nibloft_changed(
        CASE WHEN NEW.page_type = 'file' THEN 'file-page' ELSE 'space' END,
        CASE WHEN NEW.page_type = 'file' THEN NEW.id ELSE NEW.workspace_id END); END;
    CREATE TEMP TRIGGER IF NOT EXISTS live_typed_row_insert AFTER INSERT ON main.pages
      WHEN NEW.kind = 'row' AND NEW.page_type IS NOT NULL AND NEW.page_type <> 'document'
      BEGIN SELECT nibloft_changed('row', NEW.id); END;
    CREATE TEMP TRIGGER IF NOT EXISTS live_page_update AFTER UPDATE OF ${tree} ON main.pages
      WHEN NEW.kind NOT IN ('row', 'block') OR OLD.kind NOT IN ('row', 'block')
      BEGIN SELECT nibloft_changed('space', OLD.workspace_id), nibloft_changed('space', NEW.workspace_id); END;
    CREATE TEMP TRIGGER IF NOT EXISTS live_page_delete AFTER DELETE ON main.pages WHEN OLD.kind NOT IN ('row', 'block')
      BEGIN SELECT nibloft_changed('space', OLD.workspace_id); END;
    CREATE TEMP TRIGGER IF NOT EXISTS live_page_lock AFTER UPDATE OF locked ON main.pages WHEN OLD.locked IS NOT NEW.locked
      BEGIN SELECT nibloft_changed('page', NEW.id); END;
    CREATE TEMP TRIGGER IF NOT EXISTS live_annotation_insert AFTER INSERT ON main.file_annotations
      BEGIN SELECT nibloft_changed('file', NEW.attachment_id); END;
    CREATE TEMP TRIGGER IF NOT EXISTS live_annotation_update AFTER UPDATE ON main.file_annotations
      BEGIN SELECT nibloft_changed('file', NEW.attachment_id); END;
    CREATE TEMP TRIGGER IF NOT EXISTS live_space_rename AFTER UPDATE OF name ON main.workspaces
      BEGIN SELECT nibloft_changed('renamed', NEW.id); END;
    CREATE TEMP TRIGGER IF NOT EXISTS live_member_insert AFTER INSERT ON main.workspace_members
      BEGIN SELECT nibloft_changed('user', NEW.user_id); END;
    CREATE TEMP TRIGGER IF NOT EXISTS live_member_update AFTER UPDATE ON main.workspace_members
      BEGIN SELECT nibloft_changed('user', NEW.user_id); END;
    CREATE TEMP TRIGGER IF NOT EXISTS live_member_delete AFTER DELETE ON main.workspace_members
      BEGIN SELECT nibloft_changed('user', OLD.user_id); END;
    CREATE TEMP TRIGGER IF NOT EXISTS live_share_insert AFTER INSERT ON main.page_permissions
      BEGIN SELECT nibloft_changed('user', NEW.user_id); END;
    CREATE TEMP TRIGGER IF NOT EXISTS live_share_update AFTER UPDATE ON main.page_permissions
      BEGIN SELECT nibloft_changed('user', NEW.user_id); END;
    CREATE TEMP TRIGGER IF NOT EXISTS live_share_delete AFTER DELETE ON main.page_permissions
      BEGIN SELECT nibloft_changed('user', OLD.user_id); END;
    CREATE TEMP TRIGGER IF NOT EXISTS live_group_member_insert AFTER INSERT ON main.group_members
      BEGIN SELECT nibloft_changed('user', NEW.user_id); END;
    CREATE TEMP TRIGGER IF NOT EXISTS live_group_member_delete AFTER DELETE ON main.group_members
      BEGIN SELECT nibloft_changed('user', OLD.user_id); END;
    ${["workspace_group_members", "page_group_permissions"]
      .flatMap((table) =>
        (["INSERT", "UPDATE", "DELETE"] as const).map(
          (op) => `CREATE TEMP TRIGGER IF NOT EXISTS live_${table}_${op.toLowerCase()} AFTER ${op} ON main.${table}
      BEGIN SELECT nibloft_changed('user', user_id) FROM main.group_members WHERE group_id = ${op === "DELETE" ? "OLD" : "NEW"}.group_id; END;`,
        ),
      )
      .join("\n    ")}
  `);

  function send(userId: string, event: LiveEvent) {
    const tabs = clients.get(userId);
    if (!tabs) return;
    const frame = `data: ${JSON.stringify(event)}\n\n`;
    for (const res of tabs) res.write(frame);
  }

  function connect(userId: string, res: ServerResponse) {
    const set = clients.get(userId) ?? new Set();
    set.add(res);
    clients.set(userId, set);
    return () => {
      set.delete(res);
      if (!set.size) clients.delete(userId);
    };
  }

  function stop() {
    if (timer) clearTimeout(timer);
    for (const set of clients.values()) for (const res of set) res.end();
    clients.clear();
  }

  return { connect, send, stop, flush };
}

export type LiveEvents = ReturnType<typeof createLiveEvents>;

/** GET /api/events: a stream of server-sent events for the signed-in person. */
export const liveEventRoutes: FastifyPluginAsync = async (app: FastifyInstance) => {
  app.get("/events", (req, reply) => {
    const user = requireUser(req);
    reply.hijack();
    const res = reply.raw;
    res.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      // Tells nginx not to hold the stream back.
      "x-accel-buffering": "no",
    });
    res.write("retry: 5000\n\n");
    const disconnect = app.liveEvents.connect(user.id, res);
    // Keeps proxies from closing a quiet connection.
    const ping = setInterval(() => res.write(": ping\n\n"), 25_000);
    req.raw.on("close", () => {
      clearInterval(ping);
      disconnect();
    });
  });
};
