import type { FastifyInstance, FastifyPluginAsync, FastifyRequest } from "fastify";
import { AsyncLocalStorage } from "node:async_hooks";
import type { ServerResponse } from "node:http";
import type { Db } from "./db/index.js";
import { requireUser, unauthorized } from "./http.js";
import { getChain, getPageRole, isTrashed, pageRolesFromChains, roleFromChain, type ChainEntry } from "./permissions.js";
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
 * - "database": the rows, cells, columns or views of a database changed (what is typed in a row's page doesn't count);
 * - "comments": the comments of a page changed;
 * - "annotations": the annotations of an attached file changed: readers showing it ask what changed (GET …?since=).
 * The tab asks for the changes with its usual access checks. Plugins can also send their own data to one user.
 */
export type LiveEvent =
  | { type: "pages"; workspaceId: string }
  | { type: "access" }
  | { type: "page"; pageId: string }
  | { type: "database"; pageId: string }
  | { type: "comments"; pageId: string }
  | { type: "surface"; pageId: string; seq: number }
  | { type: "annotations"; attachmentId: string }
  | { type: "plugin"; pluginId: string; data: unknown };

type Reach = { chain: ChainEntry[]; roleOf: ReturnType<typeof pageRolesFromChains> };

/** A tab, by the id it gives itself: only ever compared with the tabs of the same person. */
const tabOf = (userId: string | undefined, id: unknown) => (userId && typeof id === "string" && /^[\w-]{8,64}$/.test(id) ? `${userId} ${id}` : null);

/**
 * Tells the people concerned when the page tree changes. The changes are caught by triggers of the database itself,
 * so every way of changing pages (the interface, the API, agents, buttons, automations, imports) is covered.
 */
export function createLiveEvents(db: Db, log?: { error: (obj: unknown, msg?: string) => void }) {
  const sqlite = db.$client;
  type Connection = {
    res: ServerResponse;
    credential: ReturnType<typeof requestCredential>;
    tab: string | null;
    /** Of all tabs of a browser: an event says which tab made the change, where that tab needn't be told. */
    shared: boolean;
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
  const changedComments = new Set<string>();
  // With the tab that made all the changes of the burst and was answered with their result (`answeredTo`), if any. For
  // the views of a linked view, the id of the page showing it follows the database's.
  const changedDatabases = new Map<string, string | null>();
  let answered: { databaseId: string; tab: string } | null = null;
  let timer: NodeJS.Timeout | null = null;
  // The timer starts in the request that makes the first change of a burst: what its token or plugin may reach says
  // nothing of the people told.
  const outside = AsyncLocalStorage.snapshot();

  // A credential is checked once per flush, however many hints and open tabs it has.
  let admitted: Map<string, { scope: TokenScope | null } | null> | null = null;
  // Who could read a page: the members of its space and the people it or an ancestor is shared with (directly or
  // through a group). Their roles are read together for those signed in; `send` checks each connection exactly, so a hint
  // about one page costs a few queries, and one per session or token, rather than some per open stream on the instance.
  const readers = sqlite.prepare(
    `SELECT user_id AS userId FROM effective_workspace_members WHERE workspace_id = ?
     UNION SELECT user_id FROM effective_page_permissions WHERE page_id IN (SELECT value FROM json_each(?))`,
  );
  const reach = (pageId: string) => {
    const chain = getChain(db, pageId);
    if (!chain.length || isTrashed(chain)) return null;
    const ids = (readers.all(chain[0].workspaceId, JSON.stringify(chain.map((entry) => entry.id))) as { userId: string }[]).map((r) => r.userId);
    const users = ids.filter((userId) => clients.has(userId));
    return { chain, users, roleOf: withoutTokenScope(() => pageRolesFromChains(db, users, new Map([[pageId, chain]]))) };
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
    const databaseChanges = [...changedDatabases];
    changedDatabases.clear();
    const commented = [...changedComments];
    changedComments.clear();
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
      for (const userId of found?.users ?? []) send(userId, { type: "page", pageId }, true, found!);
    }
    const surfaceOf = sqlite.prepare("SELECT seq FROM surface_heads WHERE page_id = ?");
    for (const pageId of surfaces) {
      const row = surfaceOf.get(pageId) as { seq: number } | undefined;
      const found = row && reach(pageId);
      for (const userId of found ? found.users : []) send(userId, { type: "surface", pageId, seq: row!.seq }, false, found!);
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
      for (const userId of found?.users ?? []) send(userId, { type: "page", pageId: databaseId }, false, found!);
    }
    for (const [changedId, tab] of databaseChanges) {
      const [databaseId, hostId] = changedId.split(" ") as [string, string?];
      // The "page" hint just sent has the database read again too.
      if (databases.has(databaseId) || lockedPages.includes(databaseId)) continue;
      const found = reach(databaseId);
      // A linked view belongs to the page showing it: nothing is said of it to who can't read that page.
      const host = hostId ? reach(hostId) : null;
      if (hostId && !host) continue;
      for (const userId of found?.users ?? [])
        if (!host || host.roleOf(userId, hostId!)) send(userId, { type: "database", pageId: databaseId }, false, found!, tab);
    }
    for (const pageId of commented) {
      const found = reach(pageId);
      for (const userId of found?.users ?? []) send(userId, { type: "comments", pageId }, false, found!);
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

  /**
   * Runs a write (synchronous) whose answer brings the tab that sent it the new state of that database: this tab isn't
   * told to read it again. Only for a request whose sender puts the whole answer in what it shows.
   */
  function answeredTo<T>(req: FastifyRequest, databaseId: string, run: () => T): T {
    const tab = tabOf(req.user?.id, req.headers["x-nibloft-tab"]);
    answered = tab ? { databaseId, tab } : null;
    try {
      return run();
    } finally {
      answered = null;
    }
  }

  const changed = (kind: string, id: string | null) => {
    if (!id || (kind === "row" && separateRowCreation) || (kind === "new-page" && separatePageCreation)) return null;
    if (kind === "database") {
      const tab = answered?.databaseId === id ? answered.tab : null;
      changedDatabases.set(id, changedDatabases.has(id) && changedDatabases.get(id) !== tab ? null : tab);
    }
    const queues: Record<string, Set<string>> = {
      space: changedSpaces,
      "new-page": changedSpaces,
      renamed: renamedSpaces,
      page: changedPages,
      row: createdRows,
      "file-page": createdFiles,
      file: changedFiles,
      surface: changedSurfaces,
      comments: changedComments,
      user: changedUsers,
    };
    queues[kind]?.add(id);
    // A burst of changes (an import, a copied template) makes one message.
    timer ??= setTimeout(() => {
      try {
        outside(flush);
      } catch (err) {
        // Nobody waits for it: an error here would end the server. The tabs find what they missed when they next ask.
        log?.error({ err }, "live events");
      }
    }, 150);
    return null;
  };
  sqlite.function("nibloft_changed", { deterministic: false, varargs: false }, changed);
  installGuestPolicyJournal(db);

  // Temporary triggers: they live with this connection, and need no migration.
  const tree = "title, icon, parent_id, position, deleted_at, workspace_id, kind";
  // What a database shows of its rows, and of itself. Not the text of a row's page, saved every few seconds while typing.
  const cells = ["title", "icon", "cover", "cover_position", "props", "position", "parent_id", "deleted_at", "template"];
  const own = ["title", "icon", "default_template_id", "deleted_at"];
  const differ = (columns: string[]) => columns.map((c) => `OLD.${c} IS NOT NEW.${c}`).join(" OR ");
  const parts = { database_properties: "", database_views: "|| coalesce(' ' || #.owner_page_id, '')" };
  const shown = ["name", "type", "config", "position"];
  sqlite.exec(`
    CREATE TEMP TRIGGER IF NOT EXISTS live_row_insert AFTER INSERT ON main.pages WHEN NEW.kind = 'row'
      BEGIN SELECT nibloft_changed('database', NEW.parent_id); END;
    CREATE TEMP TRIGGER IF NOT EXISTS live_row_update AFTER UPDATE OF ${cells} ON main.pages WHEN NEW.kind = 'row' AND (${differ(cells)})
      BEGIN SELECT nibloft_changed('database', OLD.parent_id), nibloft_changed('database', NEW.parent_id); END;
    CREATE TEMP TRIGGER IF NOT EXISTS live_row_delete AFTER DELETE ON main.pages WHEN OLD.kind = 'row' AND OLD.deleted_at IS NULL
      BEGIN SELECT nibloft_changed('database', OLD.parent_id); END;
    CREATE TEMP TRIGGER IF NOT EXISTS live_database_update AFTER UPDATE OF ${own} ON main.pages WHEN NEW.kind = 'database' AND (${differ(own)})
      BEGIN SELECT nibloft_changed('database', NEW.id); END;
    ${Object.entries(parts)
      .map(([table, host]) => {
        const tell = (row: string) => `BEGIN SELECT nibloft_changed('database', ${row}.database_id ${host.replace("#", row)}); END;`;
        return `
    CREATE TEMP TRIGGER IF NOT EXISTS live_${table}_insert AFTER INSERT ON main.${table} ${tell("NEW")}
    CREATE TEMP TRIGGER IF NOT EXISTS live_${table}_update AFTER UPDATE OF ${shown} ON main.${table} WHEN ${differ(shown)} ${tell("NEW")}
    CREATE TEMP TRIGGER IF NOT EXISTS live_${table}_delete AFTER DELETE ON main.${table} ${tell("OLD")}`;
      })
      .join("")}
    ${(["INSERT", "UPDATE", "DELETE"] as const)
      .map((op) => {
        const row = op === "DELETE" ? "OLD" : "NEW";
        return `
    CREATE TEMP TRIGGER IF NOT EXISTS live_thread_${op.toLowerCase()} AFTER ${op} ON main.comment_threads
      BEGIN SELECT nibloft_changed('comments', ${row}.page_id); END;
    CREATE TEMP TRIGGER IF NOT EXISTS live_comment_${op.toLowerCase()} AFTER ${op} ON main.comments
      BEGIN SELECT nibloft_changed('comments', page_id) FROM main.comment_threads WHERE id = ${row}.thread_id; END;`;
      })
      .join("")}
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

  /** `known`: what `reach` already read of the page the event names. `except`: a tab not told. */
  function send(userId: string, event: LiveEvent, lock = false, known?: Reach, except: string | null = null) {
    const tabs = clients.get(userId);
    if (!tabs) return;
    const frame = `data: ${JSON.stringify(event)}\n\n`;
    const own = except?.startsWith(`${userId} `) ? `data: ${JSON.stringify({ ...event, tab: except.slice(userId.length + 1) })}\n\n` : frame;
    // Tabs of one session, or of one token, share their role.
    const roles = new Map<string, boolean>();
    for (const connection of tabs) {
      if (except && connection.tab === except) continue;
      const found = admit(connection);
      if (!found || (found.scope && event.type !== "surface" && !lock)) continue;
      if ("pageId" in event) {
        const key = found.scope?.tokenId ?? "";
        if (!roles.has(key)) {
          const role = withoutTokenScope(() =>
            withTokenScope(found.scope, () => {
              if (!known) return getPageRole(db, userId, event.pageId);
              return found.scope ? roleFromChain(db, userId, known.chain) : known.roleOf(userId, event.pageId);
            }),
          );
          roles.set(key, !!role);
        }
        if (!roles.get(key)) continue;
      }
      if (connection.res.write(connection.shared ? own : frame) === false) connection.close(true);
    }
  }

  function connect(userId: string, res: ServerResponse, credential: ReturnType<typeof requestCredential> = null, tabId?: unknown) {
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
      tab: tabOf(userId, tabId),
      shared: tabId === "*",
      close(force = false) {
        disconnect();
        if (force) res.destroy();
        else res.end();
      },
    };
    set.add(connection);
    clients.set(userId, set);
    // The app takes a stream that says nothing for a minute for lost (lib/live.ts); a comment never reaches its code.
    const beat = credential?.kind === "session" ? "event: ping\ndata: 1\n\n" : ": ping\n\n";
    return {
      disconnect,
      ping() {
        if (admit(connection) && res.write(beat) === false) connection.close(true);
      },
    };
  }

  function stop() {
    if (timer) clearTimeout(timer);
    for (const set of clients.values()) for (const connection of set) connection.close();
    clients.clear();
  }

  return {
    connect, send, stop, flush, answeredTo, routeRowCreationSeparately, routePageCreationSeparately,
    accessChanged: (userId: string) => changed("user", userId),
    rowCreated: (id: string) => changed("row", id),
    pageCreated: (workspaceId: string) => changed("space", workspaceId),
  };
}

export type LiveEvents = ReturnType<typeof createLiveEvents>;

/** GET /api/events: a stream of server-sent events for the signed-in person. */
export const liveEventRoutes: FastifyPluginAsync = async (app: FastifyInstance) => {
  // `tab`: an id the tab makes up and repeats in X-Nibloft-Tab (see `answeredTo`), or "*" for a stream its tabs share.
  app.get<{ Querystring: { tab?: string } }>("/events", (req, reply) => {
    const user = requireUser(req);
    const credential = requestCredential(req);
    if (!credential) throw unauthorized();
    const res = reply.raw;
    const stream = app.liveEvents.connect(user.id, res, credential, req.query.tab);
    reply.hijack();
    res.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      // Tells nginx not to hold the stream back.
      "x-accel-buffering": "no",
    });
    // A tab told of these changes need not ask for them every few seconds. A named event: nothing else listens to it.
    // `account`: whose stream it is, since the cookie can be another account's than the tab believes.
    const hello = credential.kind === "session" ? `event: hello\ndata: ${JSON.stringify({ events: ["database", "comments"], account: user.id })}\n\n` : "";
    res.write("retry: 5000\n\n" + hello);
    // Keeps proxies from closing a quiet connection and ends revoked sessions.
    const ping = setInterval(stream.ping, 25_000);
    res.on("close", () => {
      clearInterval(ping);
      stream.disconnect();
    });
  });
};
