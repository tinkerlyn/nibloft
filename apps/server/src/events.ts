import type { FastifyInstance, FastifyPluginAsync } from "fastify";
import type { ServerResponse } from "node:http";
import type { Db } from "./db/index.js";
import { requireUser, unauthorized } from "./http.js";
import { getChain, getPageRole, isTrashed, roleFromChain, type ChainEntry } from "./permissions.js";
import { requestCredential, resolveCredential } from "./request-credentials.js";
import { guestsAllowed, isGuest } from "./guests.js";
import { guestPolicyJournalScope, installGuestPolicyJournal } from "./guest-policy-sql.js";
import { guestBarrier } from "./sharing-policy.js";
import { withTokenScope, withoutTokenScope, type TokenScope } from "./api-tokens.js";

/** Open event streams one person may hold, across tabs, devices and tokens. */
const MAX_STREAMS = 32;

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
  | { type: "surface"; pageId: string; seq: number }
  | { type: "annotations"; attachmentId: string }
  | { type: "plugin"; pluginId: string; data: unknown };

/**
 * Tells the people concerned when the page tree changes. The changes are caught by triggers of the database itself,
 * so every way of changing pages (the interface, the API, agents, buttons, automations, imports) is covered.
 */
export function createLiveEvents(db: Db) {
  const sqlite = db.$client;
  type Connection = {
    res: ServerResponse;
    credential: ReturnType<typeof requestCredential>;
    close(force?: boolean): void;
  };
  const clients = new Map<string, Set<Connection>>();
  const changedSpaces = new Set<string>();
  const changedUsers = new Set<string>();
  const renamedSpaces = new Set<string>();
  const changedPages = new Set<string>();
  const createdFiles = new Set<string>();
  const createdRows = new Set<string>();
  const changedFiles = new Set<string>();
  const changedSurfaces = new Set<string>();
  let timer: NodeJS.Timeout | null = null;

  // A credential is checked once per flush, however many hints and open tabs it has.
  let admitted: Map<string, { scope: TokenScope | null } | null> | null = null;
  // Who could read a page: the members of its space and the people it or an ancestor is shared with (directly or
  // through a group). `send` then checks each of their connections exactly, so a hint about one page costs a few
  // queries per reader rather than per open stream on the instance.
  const readers = sqlite.prepare(
    `SELECT user_id AS userId FROM effective_workspace_members WHERE workspace_id = ?
     UNION SELECT user_id FROM effective_page_permissions WHERE page_id IN (SELECT value FROM json_each(?))`,
  );
  const reach = (pageId: string) => {
    const chain = getChain(db, pageId);
    if (!chain.length || isTrashed(chain)) return null;
    const ids = (readers.all(chain[0].workspaceId, JSON.stringify(chain.map((entry) => entry.id))) as { userId: string }[]).map((r) => r.userId);
    return { chain, users: ids.filter((userId) => clients.has(userId)) };
  };

  const flush = () => {
    admitted = new Map();
    try {
      deliver();
    } finally {
      admitted = null;
    }
  };

  const deliver = () => {
    if (timer) clearTimeout(timer);
    timer = null;
    const spaces = [...changedSpaces];
    const renamed = [...renamedSpaces];
    const lockedPages = [...changedPages];
    const files = [...changedFiles];
    const rows = [...createdRows];
    const surfaces = [...changedSurfaces];
    changedSurfaces.clear();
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
    if (spaces.length) {
      const barrier = guestBarrier(db, clients.keys());
      for (const workspaceId of spaces) {
        for (const { userId } of audience.all(workspaceId, workspaceId) as { userId: string }[]) {
          if (clients.has(userId) && !barrier.refused(userId, workspaceId)) send(userId, { type: "pages", workspaceId });
        }
      }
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
    for (const pageId of lockedPages) {
      const found = reach(pageId);
      for (const userId of found?.users ?? []) send(userId, { type: "page", pageId }, true, found!.chain);
    }
    const surfaceOf = sqlite.prepare("SELECT seq FROM surface_heads WHERE page_id = ?");
    for (const pageId of surfaces) {
      const row = surfaceOf.get(pageId) as { seq: number } | undefined;
      const found = row && reach(pageId);
      for (const userId of found ? found.users : []) send(userId, { type: "surface", pageId, seq: row!.seq }, false, found!.chain);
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
    // `send` checks each connection's reach of the page it names.
    for (const databaseId of databases) {
      const found = reach(databaseId);
      for (const userId of found?.users ?? []) send(userId, { type: "page", pageId: databaseId }, false, found!.chain);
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

  let separateRowCreation = false;
  let separatePageCreation = false;
  function routeRowCreationSeparately<T>(run: () => T): T {
    separateRowCreation = true;
    try {
      return run();
    } finally {
      separateRowCreation = false;
    }
  }

  function routePageCreationSeparately<T>(run: () => T): T {
    separatePageCreation = true;
    try {
      return run();
    } finally {
      separatePageCreation = false;
    }
  }

  const changed = (kind: string, id: string | null) => {
    if (!id || (kind === "row" && separateRowCreation) || (kind === "new-page" && separatePageCreation)) return null;
    const queues: Record<string, Set<string>> = {
      space: changedSpaces,
      "new-page": changedSpaces,
      renamed: renamedSpaces,
      page: changedPages,
      row: createdRows,
      "file-page": createdFiles,
      file: changedFiles,
      surface: changedSurfaces,
      user: changedUsers,
    };
    queues[kind]?.add(id);
    // A burst of changes (an import, a copied template) makes one message.
    timer ??= setTimeout(flush, 150);
    return null;
  };
  sqlite.function("nibloft_changed", { deterministic: false, varargs: false }, changed);
  installGuestPolicyJournal(db);

  // Temporary triggers: they live with this connection, and need no migration.
  const tree = "title, icon, parent_id, position, deleted_at, workspace_id, kind";
  sqlite.exec(`
    CREATE TEMP TRIGGER IF NOT EXISTS live_guest_policy AFTER INSERT ON main.mobile_catalog_changes
      WHEN NEW.entity = 'user_grants' AND NEW.scope_id = '${guestPolicyJournalScope}'
      BEGIN SELECT nibloft_changed('user', NEW.entity_id); END;
    CREATE TEMP TRIGGER IF NOT EXISTS live_page_insert AFTER INSERT ON main.pages WHEN NEW.kind NOT IN ('row', 'block')
      BEGIN SELECT nibloft_changed(
        CASE WHEN NEW.page_type IS NOT NULL AND NEW.page_type <> 'document' THEN 'file-page' ELSE 'new-page' END,
        CASE WHEN NEW.page_type IS NOT NULL AND NEW.page_type <> 'document' THEN NEW.id ELSE NEW.workspace_id END); END;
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
    CREATE TEMP TRIGGER IF NOT EXISTS live_surface_update AFTER UPDATE OF seq ON main.surface_heads WHEN OLD.seq <> NEW.seq
      BEGIN SELECT nibloft_changed('surface', NEW.page_id); END;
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

  function admit(connection: Connection) {
    const credential = connection.credential;
    if (!credential) return { scope: null };
    const key = [credential.kind, credential.userId, credential.kind === "token" ? credential.tokenId : "", credential.digest].join(" ");
    let found = admitted?.get(key);
    if (found === undefined) {
      const resolved = resolveCredential(db, credential);
      found = !resolved || (isGuest(resolved.user) && (!guestsAllowed(db) || resolved.scope)) ? null : resolved;
      admitted?.set(key, found);
    }
    if (!found) connection.close();
    return found;
  }

  /** `chain`: the page's chain when the caller already read it (the page named by a "surface" or "page" event). */
  function send(userId: string, event: LiveEvent, lock = false, chain?: ChainEntry[]) {
    const tabs = clients.get(userId);
    if (!tabs) return;
    const frame = `data: ${JSON.stringify(event)}\n\n`;
    // Tabs of one session, or of one token, share their role.
    const roles = new Map<string, boolean>();
    for (const connection of tabs) {
      const found = admit(connection);
      if (!found || (found.scope && event.type !== "surface" && !lock)) continue;
      if (event.type === "surface" || event.type === "page") {
        const key = found.scope?.tokenId ?? "";
        if (!roles.has(key)) {
          const role = withoutTokenScope(() =>
            withTokenScope(found.scope, () => (chain ? roleFromChain(db, userId, chain) : getPageRole(db, userId, event.pageId))),
          );
          roles.set(key, !!role);
        }
        if (!roles.get(key)) continue;
      }
      if (connection.res.write(frame) === false) connection.close(true);
    }
  }

  function connect(userId: string, res: ServerResponse, credential: ReturnType<typeof requestCredential> = null) {
    const set = clients.get(userId) ?? new Set<Connection>();
    // Tabs a sleeping device left behind still count until a write to them fails: the oldest gives way to the newest.
    if (set.size >= MAX_STREAMS) set.values().next().value?.close();
    const disconnect = () => {
      set.delete(connection);
      if (!set.size && clients.get(userId) === set) clients.delete(userId);
    };
    const connection = {
      res,
      credential,
      close(force = false) {
        disconnect();
        if (force) res.destroy();
        else res.end();
      },
    };
    set.add(connection);
    clients.set(userId, set);
    return {
      disconnect,
      ping() {
        if (admit(connection) && res.write(": ping\n\n") === false) connection.close(true);
      },
    };
  }

  function stop() {
    if (timer) clearTimeout(timer);
    for (const set of clients.values()) for (const connection of set) connection.close();
    clients.clear();
  }

  return {
    connect, send, stop, flush, routeRowCreationSeparately, routePageCreationSeparately,
    accessChanged: (userId: string) => changed("user", userId),
    rowCreated: (id: string) => changed("row", id),
    pageCreated: (workspaceId: string) => changed("space", workspaceId),
  };
}

export type LiveEvents = ReturnType<typeof createLiveEvents>;

/** GET /api/events: a stream of server-sent events for the signed-in person. */
export const liveEventRoutes: FastifyPluginAsync = async (app: FastifyInstance) => {
  app.get("/events", (req, reply) => {
    const user = requireUser(req);
    const credential = requestCredential(req);
    if (!credential) throw unauthorized();
    const res = reply.raw;
    const stream = app.liveEvents.connect(user.id, res, credential);
    reply.hijack();
    res.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      // Tells nginx not to hold the stream back.
      "x-accel-buffering": "no",
    });
    res.write("retry: 5000\n\n");
    // Keeps proxies from closing a quiet connection and ends revoked sessions.
    const ping = setInterval(stream.ping, 25_000);
    res.on("close", () => {
      clearInterval(ping);
      stream.disconnect();
    });
  });
};
