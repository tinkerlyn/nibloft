import type { FastifyInstance, FastifyPluginAsync, FastifyRequest } from "fastify";
import { AsyncLocalStorage } from "node:async_hooks";
import type { ServerResponse } from "node:http";
import { atLeast } from "@nibloft/shared";
import type { PresentationDocument } from "@nibloft/shared/presentation";
import type { Db } from "./db/index.js";
import { requireUser, unauthorized } from "./http.js";
import { databaseAccess, getChain, getPageChains, getPageRole, isTrashed, pageRolesFromChains, roleFromChain, sharedPageIdsOf, type ChainEntry } from "./permissions.js";
import { listDescendants } from "./pages.js";
import { createPartEvents } from "./part-events.js";
import { opensPart, presentationFor } from "./presentations.js";
import { requestCredential, resolveCredential } from "./request-credentials.js";
import { storedPresentation } from "./stored-presentation.js";
import { guestsAllowed, isGuest } from "./guests.js";
import { guestPolicyJournalScope, installGuestPolicyJournal, ownerScope } from "./guest-policy-sql.js";
import { withTokenScope, withoutTokenScope, type TokenScope } from "./api-tokens.js";

/** Open event streams one person may hold, across tabs, devices and tokens. */
const MAX_STREAMS = 32;

/**
 * What the open tabs are told, so that they refetch it:
 * - "pages": the page tree of a space changed (a page added, renamed, moved, trashed…). Its members hear of every change,
 *   people with only some pages shared with them of those in the part they can read, where the page is or was;
 * - "access": the spaces or the pages shared with you changed, or which features are on in a space of yours or of a page
 *   shared with you;
 * - "page": a page was locked or unlocked, so that open tabs show it read-only (or editable) at once;
 * - "database": the rows, cells, columns or views of a database changed (what is typed in a row's page doesn't count). People with a
 *   part of it hear of that part alone, also of the next one and of "comments" (part-events.ts);
 * - "presentation": how the pages of a database's rows are arranged changed. `pageId`: the database, or, for somebody who can't
 *   read it, one of its rows that they can;
 * - "comments": the comments of a page changed;
 * - "notices": your inbox changed;
 * - "watching": who watches a page changed;
 * - "favorite-views": your favorite views changed, or one of them was renamed, deleted or left its page;
 * - "files": the files attached to a page changed (its section "Files");
 * - "web-links": the web links of a page changed (its section "Links");
 * - "page-links": a page got or lost a link to or from this one in "Links". Only whoever can read both is told;
 * - "annotations": the annotations of an attached file changed: readers showing it ask what changed (GET …?since=).
 * The tab asks for the changes with its usual access checks. Plugins can also send their own data to one user.
 */
export type LiveEvent =
  | { type: "pages"; workspaceId: string }
  | { type: "access" }
  | { type: "page"; pageId: string }
  | { type: "database"; pageId: string }
  | { type: "presentation"; pageId: string; databaseId: string }
  | { type: "comments"; pageId: string }
  | { type: "notices" }
  | { type: "watching"; pageId: string }
  | { type: "favorite-views" }
  | { type: "surface"; pageId: string; seq: number }
  | { type: "files"; pageId: string }
  | { type: "web-links"; pageId: string }
  | { type: "page-links"; pageId: string }
  | { type: "annotations"; attachmentId: string }
  | { type: "plugin"; pluginId: string; data: unknown };

type Reach = { chain: ChainEntry[]; roleOf: ReturnType<typeof pageRolesFromChains> };

/** One edit answered with its result, by the id its tab made up for it (X-Nibloft-Edit). */
export type Edit = { databaseId: string; userId: string; id: string };
/** Of a burst with more edits, every tab reads the database again. */
const MAX_EDITS = 100;
/** Of a burst with more pages whose watchers changed (an import that assigns people), nobody is told: a bell that is opened asks. */
const MAX_WATCHED = 20;
/** A burst that changes the files, or the web links, of more pages (a space deleted) tells of none: whoever looks at one sees it the next time. */
const MAX_FILE_PAGES = 100;

/**
 * Tells the people concerned when the page tree changes. The changes are caught by triggers of the database itself,
 * so every way of changing pages (the interface, the API, agents, buttons, automations, imports) is covered.
 */
export function createLiveEvents(db: Db, log?: { error: (obj: unknown, msg?: string) => void }) {
  const sqlite = db.$client;
  type Connection = {
    res: ServerResponse;
    credential: ReturnType<typeof requestCredential>;
    close(force?: boolean): void;
  };
  const clients = new Map<string, Set<Connection>>();
  const changedSpaces = new Set<string>();
  const changedUsers = new Set<string>();
  // All their members are told "access": another name.
  const spacesToTell = new Set<string>();
  // Another feature: the members, and whoever has a page of the space shared with them (it may have a section of it).
  const spacesWithOtherFeatures = new Set<string>();
  const changedPages = new Set<string>();
  const createdPages = new Set<string>();
  // Pages whose readers are told that the tree changed: those changed, and those they were moved or deleted from.
  const changedPlaces = new Set<string>();
  // Pages that took what is below them along: to the trash and back, or to another space.
  const carriedAlong = new Set<string>();
  const createdRows = new Set<string>();
  const changedFiles = new Set<string>();
  const changedSurfaces = new Set<string>();
  const changedComments = new Set<string>();
  const changedInboxes = new Set<string>();
  const changedWatchers = new Set<string>();
  // Whose favorite views changed: "user", or "user database page" where the view did, to be told only while they can open it.
  const changedFavoriteViews = new Set<string>();
  // Pages with a file added, renamed or deleted.
  const changedPageFiles = new Set<string>();
  const changedWebLinks = new Set<string>();
  // The two ends of a link between pages that came or went, as "page target".
  const changedPageLinks = new Set<string>();
  // Nobody can have the list of a page open that is made in the same burst: a batch of File pages, an import, a copy.
  const newPages = new Set<string>();
  // With the edits that made all the changes of the burst (`answeredTo`), or null when something else changed too. For the
  // views of a linked view, the id of the page showing it follows the database's.
  const changedDatabases = new Map<string, Set<Edit> | null>();
  // The document (JSON) each had before the burst: somebody who gets a part of it only hears of changes to that part.
  const changedPresentations = new Map<string, string | null>();
  let answered: Edit | null = null;
  let timer: NodeJS.Timeout | null = null;
  const parts = createPartEvents(db, { wake: () => wake(), edit: (id) => (answered?.databaseId === id ? answered : null), max: MAX_EDITS });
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
     UNION SELECT user_id FROM effective_page_access WHERE page_id IN (SELECT value FROM json_each(?))`,
  );
  const reach = (pageId: string) => {
    const chain = getChain(db, pageId);
    if (!chain.length || isTrashed(chain)) return null;
    const ids = (readers.all(chain[0].workspaceId, JSON.stringify(chain.map((entry) => entry.id))) as { userId: string }[]).map((r) => r.userId);
    const users = ids.filter((userId) => clients.has(userId));
    return { chain, users, roleOf: withoutTokenScope(() => pageRolesFromChains(db, users, new Map([[pageId, chain]]))) };
  };

  /**
   * Tells of a change of the page tree. Members of a space read all of it. Of the others, only those who can read a page
   * that changed, or the one it was in, are told: that something changed elsewhere in the space is none of their business.
   */
  const tellOfPages = (spaces: Set<string>, created: Set<string>, places: Set<string>, carried: Set<string>) => {
    const told = new Set<string>();
    const tell = (userId: string, workspaceId: string) => {
      const key = `${userId} ${workspaceId}`;
      if (told.has(key)) return;
      told.add(key);
      send(userId, { type: "pages", workspaceId });
    };
    // The triggers fire before commit: a new page is told of only if it is still there. `shared` asks the tables: for one
    // page inside a query, SQLite would work out all of effective_page_access, the shares of everybody.
    const found = sqlite
      .prepare(
        `SELECT p.id, p.workspace_id AS workspaceId, p.parent_id AS parentId,
           EXISTS (SELECT 1 FROM page_permissions WHERE page_id = p.id) OR EXISTS (SELECT 1 FROM page_group_permissions WHERE page_id = p.id)
             OR EXISTS (SELECT 1 FROM row_scopes WHERE row_id = p.id) AS shared
         FROM json_each(?) changed JOIN pages p ON p.id = changed.value`,
      )
      .all(JSON.stringify([...created, ...places])) as { id: string; workspaceId: string; parentId: string | null; shared: number }[];
    for (const page of found) if (created.has(page.id)) spaces.add(page.workspaceId);
    const members = sqlite.prepare("SELECT DISTINCT user_id AS userId FROM effective_workspace_members WHERE workspace_id = ?");
    for (const id of spaces) for (const { userId } of members.all(id) as { userId: string }[]) if (clients.has(userId)) tell(userId, id);

    const shares = sqlite
      .prepare("SELECT DISTINCT user_id AS userId, page_id AS pageId FROM effective_page_permissions WHERE user_id IN (SELECT value FROM json_each(?))")
      .all(JSON.stringify([...clients.keys()])) as { userId: string; pageId: string }[];
    if (!shares.length) return;
    // Without a share of its own, or one that a column of its row gives, a page is read by whoever reads the one above it:
    // a batch (an import, a copy) is checked once per parent, not once per page.
    const checked = new Map<string, string>();
    for (const { id, workspaceId, parentId, shared } of found) {
      if (shared) checked.set(id, id);
      else if (parentId && !checked.has(`${workspaceId}/${parentId}`)) checked.set(`${workspaceId}/${parentId}`, id);
    }
    const ids = [...checked.values()];
    // A shared page goes to the trash with a page above it that its reader may not know.
    if (carried.size)
      for (const [id, chain] of getPageChains(
        db,
        shares.map(({ pageId }) => pageId),
      ))
        if (chain.some((entry) => carried.has(entry.id))) ids.push(id);
    if (!ids.length) return;
    // In the trash or not: whoever could read a page has to hear that it went there.
    const chains = new Map([...getPageChains(db, ids)].map(([id, chain]) => [id, chain.map((entry) => ({ ...entry, deletedAt: null }))]));
    const users = new Set(shares.map(({ userId }) => userId));
    const roleOf = withoutTokenScope(() => pageRolesFromChains(db, users, chains));
    for (const [id, chain] of chains) for (const userId of users) if (roleOf(userId, id)) tell(userId, chain[0]!.workspaceId);
  };

  const rowsAmong = sqlite.prepare("SELECT id FROM pages WHERE parent_id = ? AND kind = 'row' AND deleted_at IS NULL AND id IN (SELECT value FROM json_each(?))").pluck();
  /** The rows of the database that somebody can read who can't read the database: those shared on their own. Those of a project: part-events.ts. */
  const readableRows = (userId: string, databaseId: string) => {
    const shared = sharedPageIdsOf(db, userId);
    const ids = shared.length ? (rowsAmong.all(databaseId, JSON.stringify(shared)) as string[]) : [];
    return ids.flatMap((id) => {
      const role = getPageRole(db, userId, id);
      return role ? [{ id, role }] : [];
    });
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
    const tree = [new Set(changedSpaces), new Set(createdPages), new Set(changedPlaces), new Set(carriedAlong)] as const;
    const renamed = [...spacesToTell];
    const featured = [...spacesWithOtherFeatures];
    const lockedPages = [...changedPages];
    const files = [...changedFiles];
    const rows = [...createdRows];
    const surfaces = [...changedSurfaces];
    changedSurfaces.clear();
    createdRows.clear();
    createdPages.clear();
    changedPlaces.clear();
    carriedAlong.clear();
    changedSpaces.clear();
    spacesToTell.clear();
    spacesWithOtherFeatures.clear();
    changedPages.clear();
    changedFiles.clear();
    const databaseChanges = [...changedDatabases];
    changedDatabases.clear();
    const commented = [...changedComments];
    changedComments.clear();
    const inboxes = [...changedInboxes];
    changedInboxes.clear();
    const watched = changedWatchers.size <= MAX_WATCHED ? [...changedWatchers] : [];
    changedWatchers.clear();
    const favorited = [...changedFavoriteViews];
    changedFavoriteViews.clear();
    const older = [...changedPageFiles].filter((id) => !newPages.has(id));
    const filed = older.length > MAX_FILE_PAGES ? [] : older;
    changedPageFiles.clear();
    const linked = changedWebLinks.size > MAX_FILE_PAGES ? [] : [...changedWebLinks];
    changedWebLinks.clear();
    const joined = changedPageLinks.size > MAX_FILE_PAGES ? [] : [...changedPageLinks];
    changedPageLinks.clear();
    newPages.clear();
    const arranged = [...changedPresentations];
    changedPresentations.clear();
    const ofParts = parts.take();
    if (!clients.size) return changedUsers.clear();
    const members = sqlite.prepare("SELECT DISTINCT user_id AS userId FROM effective_workspace_members WHERE workspace_id = ?");
    for (const id of [...renamed, ...featured]) for (const { userId } of members.all(id) as { userId: string }[]) changedUsers.add(userId);
    if (featured.length) {
      const sharedIn = sqlite.prepare(
        `SELECT DISTINCT s.user_id AS userId FROM effective_page_permissions s JOIN pages p ON p.id = s.page_id
         WHERE s.user_id IN (SELECT value FROM json_each(?)) AND p.workspace_id IN (SELECT value FROM json_each(?))`,
      );
      for (const { userId } of sharedIn.all(JSON.stringify([...clients.keys()]), JSON.stringify(featured)) as { userId: string }[])
        changedUsers.add(userId);
    }
    const users = [...changedUsers];
    changedUsers.clear();
    if (tree.some((ids) => ids.size)) tellOfPages(...tree);
    for (const userId of users) send(userId, { type: "access" });
    const theirs = new Set<string>();
    for (const entry of favorited) {
      const [userId, databaseId, hostId] = entry.split(" ") as [string, string?, string?];
      if (theirs.has(userId) || !clients.has(userId)) continue;
      // Whoever lost access to it learns nothing of what becomes of a view.
      if (databaseId && !withoutTokenScope(() => databaseAccess(db, userId, databaseId) && (!hostId || getPageRole(db, userId, hostId)))) continue;
      theirs.add(userId);
    }
    for (const userId of theirs) send(userId, { type: "favorite-views" });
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
    for (const [changedId, edits] of databaseChanges) {
      const [databaseId, hostId] = changedId.split(" ") as [string, string?];
      // The "page" hint just sent has the database read again too.
      if (databases.has(databaseId) || lockedPages.includes(databaseId)) continue;
      const found = reach(databaseId);
      // A linked view belongs to the page showing it: nothing is said of it to who can't read that page.
      const host = hostId ? reach(hostId) : null;
      if (hostId && !host) continue;
      for (const userId of found?.users ?? [])
        if (!host || host.roleOf(userId, hostId!)) send(userId, { type: "database", pageId: databaseId }, false, found!, edits);
    }
    const layouts = new Map(arranged.map(([id, before]) => [id, before === null ? null : (JSON.parse(before) as PresentationDocument)]));
    withoutTokenScope(() => parts.deliver(ofParts, [...clients.keys()], layouts, (userId, event, edits) => send(userId, event, false, "allowed", edits)));
    for (const [databaseId, before] of layouts) {
      const found = reach(databaseId);
      if (!found) continue;
      const whole = new Set(found.users.filter((userId) => atLeast(found.roleOf(userId, databaseId), "viewer")));
      for (const userId of whole) send(userId, { type: "presentation", pageId: databaseId, databaseId }, false, found);
      const old = { version: 0, document: before };
      const now = storedPresentation(db, databaseId);
      for (const userId of clients.keys()) {
        if (whole.has(userId)) continue;
        withoutTokenScope(() => {
          const opens = opensPart(db, userId);
          // What they get of it depends on the row. One message is enough: it names the database.
          const changed = readableRows(userId, databaseId).find((row) => {
            const [was, is] = [old, now].map((stored) => JSON.stringify(presentationFor(db, userId, databaseId, row, stored, opens)));
            return was !== is;
          });
          if (changed) send(userId, { type: "presentation", pageId: changed.id, databaseId });
        });
      }
    }
    for (const pageId of commented) {
      const found = reach(pageId);
      if (!found?.users.length) continue;
      const given = parts.givenComments(
        ofParts,
        pageId,
        found.chain.map(({ id }) => id),
      );
      for (const userId of found.users) if (given(userId)) send(userId, { type: "comments", pageId }, false, found);
    }
    // Its whole past was opened to those who have its project: also that of the pages below it.
    for (const rowId of ofParts.opened)
      for (const pageId of [rowId, ...listDescendants(db, rowId).map(({ id }) => id)].slice(0, MAX_FILE_PAGES)) {
        const found = reach(pageId);
        for (const userId of found?.users ?? []) send(userId, { type: "comments", pageId }, false, found!);
      }
    for (const userId of inboxes) send(userId, { type: "notices" });
    for (const pageId of watched) {
      const found = reach(pageId);
      for (const userId of found?.users ?? []) send(userId, { type: "watching", pageId }, false, found!);
    }
    for (const pageId of filed) {
      const found = reach(pageId);
      for (const userId of found?.users ?? []) send(userId, { type: "files", pageId }, false, found!);
    }
    for (const pageId of linked) {
      const found = reach(pageId);
      for (const userId of found?.users ?? []) send(userId, { type: "web-links", pageId }, false, found!);
    }
    // Whoever can't read one of the two would learn of it that there is a link.
    const ends = new Map<string, Set<string>>();
    for (const pair of joined) {
      const [pageId, targetId] = pair.split(" ") as [string, string];
      const [held, linked] = [reach(pageId), reach(targetId)];
      // One is in the trash or gone: the tree or the database tells of that.
      if (!held || !linked) continue;
      for (const userId of held.users) {
        if (!held.roleOf(userId, pageId) || !linked.roleOf(userId, targetId)) continue;
        let pageIds = ends.get(userId);
        if (!pageIds) ends.set(userId, (pageIds = new Set()));
        pageIds.add(pageId).add(targetId);
      }
    }
    for (const [userId, pageIds] of ends) for (const pageId of pageIds) send(userId, { type: "page-links", pageId }, false, "allowed");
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
   * Runs a write (synchronous) whose answer brings the tab that sent it the new state of that database. The event then
   * holds the id the request gave the edit, by which this tab, and no other, knows that it needn't read it again.
   */
  function answeredTo<T>(req: FastifyRequest, databaseId: string, run: () => T): T {
    const id = req.headers["x-nibloft-edit"];
    answered = req.user && typeof id === "string" && /^[\w-]{8,64}$/.test(id) ? { databaseId, userId: req.user.id, id } : null;
    try {
      return run();
    } finally {
      answered = null;
    }
  }

  const presentationChanged = (id: string, before: string | null) => {
    if (!changedPresentations.has(id)) changedPresentations.set(id, before);
    return changed("presentation", id);
  };
  const changed = (kind: string, id: string | null) => {
    if (!id || (kind === "row" && separateRowCreation) || (kind === "new-page" && separatePageCreation)) return null;
    if (kind === "database") {
      const edits = changedDatabases.has(id) ? changedDatabases.get(id) : new Set<Edit>();
      changedDatabases.set(id, answered?.databaseId === id && edits && edits.size < MAX_EDITS ? edits.add(answered) : null);
    }
    const queues: Record<string, Set<string>> = {
      space: changedSpaces,
      "new-page": createdPages,
      place: changedPlaces,
      carried: carriedAlong,
      members: spacesToTell,
      features: spacesWithOtherFeatures,
      page: changedPages,
      row: createdRows,
      "file-page": createdPages,
      file: changedFiles,
      surface: changedSurfaces,
      comments: changedComments,
      files: changedPageFiles,
      "web-links": changedWebLinks,
      "page-links": changedPageLinks,
      made: newPages,
      user: changedUsers,
      inbox: changedInboxes,
      watchers: changedWatchers,
      "favorite-views": changedFavoriteViews,
    };
    queues[kind]?.add(id);
    wake();
    return null;
  };
  const wake = () => {
    // A burst of changes (an import, a copied template) makes one message.
    timer ??= setTimeout(() => {
      try {
        outside(flush);
      } catch (err) {
        // Nobody waits for it: an error here would end the server. The tabs find what they missed when they next ask.
        log?.error({ err }, "live events");
      }
    }, 150);
  };
  sqlite.function("nibloft_changed", { deterministic: false, varargs: false }, changed);
  sqlite.function("nibloft_presentation_changed", { deterministic: false, varargs: false }, presentationChanged);
  installGuestPolicyJournal(db);

  // Temporary triggers: they live with this connection, and need no migration.
  const tree = "title, icon, parent_id, position, deleted_at, workspace_id, kind";
  // What a database shows of its rows, and of itself. Not the text of a row's page, saved every few seconds while typing.
  const cells = ["title", "icon", "cover", "cover_position", "props", "position", "parent_id", "deleted_at", "template"];
  const own = ["title", "icon", "default_template_id", "deleted_at"];
  const differ = (columns: string[]) => columns.map((c) => `OLD.${c} IS NOT NEW.${c}`).join(" OR ");
  const listed = { database_properties: "", database_views: "|| coalesce(' ' || #.owner_page_id, '')" };
  const shown = ["name", "type", "config", "position"];
  // The tables of the inbox (inbox.ts). A notice that waits isn't in it yet.
  const inbox = {
    notifications: { made: false, columns: ["delivered_at", "read_at", "later_until", "done_at"] },
    comment_notifications: { made: true, columns: ["read_at", "later_until"] },
    page_mentions: { made: true, columns: ["read_at", "later_until"] },
    reminders: { made: false, columns: ["notified_at", "dismissed_at", "later_until"] },
    mobile_personal_notification_dismissals: { made: true, columns: [] },
  };
  sqlite.exec(`
    CREATE TEMP TRIGGER IF NOT EXISTS live_row_insert AFTER INSERT ON main.pages WHEN NEW.kind = 'row'
      BEGIN SELECT nibloft_changed('database', NEW.parent_id); END;
    CREATE TEMP TRIGGER IF NOT EXISTS live_row_update AFTER UPDATE OF ${cells} ON main.pages WHEN NEW.kind = 'row' AND (${differ(cells)})
      BEGIN SELECT nibloft_changed('database', OLD.parent_id), nibloft_changed('database', NEW.parent_id); END;
    CREATE TEMP TRIGGER IF NOT EXISTS live_row_delete AFTER DELETE ON main.pages WHEN OLD.kind = 'row' AND OLD.deleted_at IS NULL
      BEGIN SELECT nibloft_changed('database', OLD.parent_id); END;
    CREATE TEMP TRIGGER IF NOT EXISTS live_database_update AFTER UPDATE OF ${own} ON main.pages WHEN NEW.kind = 'database' AND (${differ(own)})
      BEGIN SELECT nibloft_changed('database', NEW.id); END;
    ${Object.entries(listed)
      .map(([table, host]) => {
        const tell = (row: string) => `BEGIN SELECT nibloft_changed('database', ${row}.database_id ${host.replace("#", row)}); END;`;
        return `
    CREATE TEMP TRIGGER IF NOT EXISTS live_${table}_insert AFTER INSERT ON main.${table} ${tell("NEW")}
    CREATE TEMP TRIGGER IF NOT EXISTS live_${table}_update AFTER UPDATE OF ${shown} ON main.${table} WHEN ${differ(shown)} ${tell("NEW")}
    CREATE TEMP TRIGGER IF NOT EXISTS live_${table}_delete AFTER DELETE ON main.${table} ${tell("OLD")}`;
      })
      .join("")}
    CREATE TEMP TRIGGER IF NOT EXISTS live_presentation_insert AFTER INSERT ON main.database_presentations
      BEGIN SELECT nibloft_presentation_changed(NEW.database_id, NULL); END;
    CREATE TEMP TRIGGER IF NOT EXISTS live_presentation_update AFTER UPDATE OF version ON main.database_presentations
      BEGIN SELECT nibloft_presentation_changed(NEW.database_id, OLD.document); END;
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
    -- Taken back, a reaction is no news any more: the author's notice of it goes, or says less.
    ${(["INSERT", "DELETE"] as const)
      .map((op) => {
        const row = op === "DELETE" ? "OLD" : "NEW";
        return `
    CREATE TEMP TRIGGER IF NOT EXISTS live_reaction_${op.toLowerCase()} AFTER ${op} ON main.comment_reactions
      BEGIN SELECT nibloft_changed('comments', t.page_id), nibloft_changed('inbox', CASE WHEN c.author_id <> ${row}.user_id THEN c.author_id END)
        FROM main.comments c JOIN main.comment_threads t ON t.id = c.thread_id WHERE c.id = ${row}.comment_id; END;`;
      })
      .join("")}
    ${Object.entries(inbox)
      .map(([table, { made, columns }]) => {
        const tell = "BEGIN SELECT nibloft_changed('inbox', NEW.user_id); END;";
        return `
    ${made ? `CREATE TEMP TRIGGER IF NOT EXISTS live_${table}_insert AFTER INSERT ON main.${table} ${tell}` : ""}
    ${columns.length ? `CREATE TEMP TRIGGER IF NOT EXISTS live_${table}_update AFTER UPDATE OF ${columns} ON main.${table} WHEN ${differ(columns)} ${tell}` : ""}`;
      })
      .join("")}
    -- Whoever makes a page watches it: nobody has it open yet.
    CREATE TEMP TRIGGER IF NOT EXISTS live_watch_insert AFTER INSERT ON main.page_watches WHEN NEW.reason <> 'created'
      BEGIN SELECT nibloft_changed('watchers', NEW.page_id); END;
    CREATE TEMP TRIGGER IF NOT EXISTS live_watch_update AFTER UPDATE OF watching ON main.page_watches WHEN OLD.watching <> NEW.watching
      BEGIN SELECT nibloft_changed('watchers', NEW.page_id); END;
    CREATE TEMP TRIGGER IF NOT EXISTS live_page_made AFTER INSERT ON main.pages WHEN NEW.kind <> 'block'
      BEGIN SELECT nibloft_changed('made', NEW.id); END;
    -- Favorite views: to whoever starred one. Not when a star goes with its view: the triggers of the views tell of that.
    CREATE TEMP TRIGGER IF NOT EXISTS live_favorite_view_insert AFTER INSERT ON main.favorite_views
      BEGIN SELECT nibloft_changed('favorite-views', NEW.user_id); END;
    CREATE TEMP TRIGGER IF NOT EXISTS live_favorite_view_move AFTER UPDATE OF position ON main.favorite_views WHEN OLD.position <> NEW.position
      BEGIN SELECT nibloft_changed('favorite-views', NEW.user_id); END;
    CREATE TEMP TRIGGER IF NOT EXISTS live_favorite_view_delete AFTER DELETE ON main.favorite_views
      WHEN EXISTS (SELECT 1 FROM main.database_views WHERE id = OLD.view_id)
      BEGIN SELECT nibloft_changed('favorite-views', OLD.user_id); END;
    CREATE TEMP TRIGGER IF NOT EXISTS live_favorite_view_changed AFTER UPDATE OF name, type, orphaned_at ON main.database_views
      WHEN OLD.name IS NOT NEW.name OR OLD.type IS NOT NEW.type OR OLD.orphaned_at IS NOT NEW.orphaned_at
      BEGIN SELECT nibloft_changed('favorite-views', user_id || ' ' || NEW.database_id || coalesce(' ' || NEW.owner_page_id, ''))
        FROM main.favorite_views WHERE view_id = NEW.id; END;
    CREATE TEMP TRIGGER IF NOT EXISTS live_favorite_view_gone BEFORE DELETE ON main.database_views
      BEGIN SELECT nibloft_changed('favorite-views', user_id || ' ' || OLD.database_id || coalesce(' ' || OLD.owner_page_id, ''))
        FROM main.favorite_views WHERE view_id = OLD.id; END;
    CREATE TEMP TRIGGER IF NOT EXISTS live_attachment_insert AFTER INSERT ON main.attachments
      BEGIN SELECT nibloft_changed('files', NEW.page_id); END;
    CREATE TEMP TRIGGER IF NOT EXISTS live_attachment_update AFTER UPDATE OF filename ON main.attachments WHEN OLD.filename IS NOT NEW.filename
      BEGIN SELECT nibloft_changed('files', NEW.page_id); END;
    CREATE TEMP TRIGGER IF NOT EXISTS live_attachment_delete AFTER DELETE ON main.attachments
      BEGIN SELECT nibloft_changed('files', OLD.page_id); END;
    CREATE TEMP TRIGGER IF NOT EXISTS live_web_link_insert AFTER INSERT ON main.external_links
      BEGIN SELECT nibloft_changed('web-links', NEW.page_id); END;
    CREATE TEMP TRIGGER IF NOT EXISTS live_web_link_update AFTER UPDATE OF title, name, kind, state, checked_at ON main.external_links
      WHEN coalesce(OLD.name, OLD.title) IS NOT coalesce(NEW.name, NEW.title) OR OLD.kind IS NOT NEW.kind OR OLD.state IS NOT NEW.state
        -- The page says how old a state is when that is over a day (WebLinks.tsx).
        OR (NEW.state IS NOT NULL AND NEW.checked_at - OLD.checked_at > 86400000)
      BEGIN SELECT nibloft_changed('web-links', NEW.page_id); END;
    CREATE TEMP TRIGGER IF NOT EXISTS live_web_link_delete AFTER DELETE ON main.external_links
      BEGIN SELECT nibloft_changed('web-links', OLD.page_id); END;
    CREATE TEMP TRIGGER IF NOT EXISTS live_page_link_insert AFTER INSERT ON main.page_links
      BEGIN SELECT nibloft_changed('page-links', NEW.page_id || ' ' || NEW.target_id); END;
    CREATE TEMP TRIGGER IF NOT EXISTS live_page_link_delete AFTER DELETE ON main.page_links
      BEGIN SELECT nibloft_changed('page-links', OLD.page_id || ' ' || OLD.target_id); END;
    CREATE TEMP TRIGGER IF NOT EXISTS live_guest_policy AFTER INSERT ON main.mobile_catalog_changes
      WHEN NEW.entity = 'user_grants' AND NEW.scope_id = '${guestPolicyJournalScope}'
      BEGIN SELECT nibloft_changed('user', NEW.entity_id); END;
    CREATE TEMP TRIGGER IF NOT EXISTS live_page_insert AFTER INSERT ON main.pages WHEN NEW.kind NOT IN ('row', 'block')
      BEGIN SELECT nibloft_changed(
        CASE WHEN NEW.page_type IS NOT NULL AND NEW.page_type <> 'document' THEN 'file-page' ELSE 'new-page' END, NEW.id); END;
    CREATE TEMP TRIGGER IF NOT EXISTS live_typed_row_insert AFTER INSERT ON main.pages
      WHEN NEW.kind = 'row' AND NEW.page_type IS NOT NULL AND NEW.page_type <> 'document'
      BEGIN SELECT nibloft_changed('row', NEW.id); END;
    -- A new order moves every page after the one dragged: it is a change of the page they are in, not of each of them.
    CREATE TEMP TRIGGER IF NOT EXISTS live_page_update AFTER UPDATE OF ${tree} ON main.pages
      WHEN NEW.kind NOT IN ('row', 'block') OR OLD.kind NOT IN ('row', 'block')
      BEGIN SELECT nibloft_changed('space', OLD.workspace_id), nibloft_changed('space', NEW.workspace_id),
        nibloft_changed('place', CASE WHEN OLD.title IS NOT NEW.title OR OLD.icon IS NOT NEW.icon OR OLD.parent_id IS NOT NEW.parent_id
          OR OLD.deleted_at IS NOT NEW.deleted_at OR OLD.workspace_id IS NOT NEW.workspace_id OR OLD.kind IS NOT NEW.kind THEN NEW.id ELSE NEW.parent_id END),
        nibloft_changed('place', CASE WHEN OLD.parent_id IS NOT NEW.parent_id THEN OLD.parent_id END),
        nibloft_changed('carried', CASE WHEN OLD.deleted_at IS NOT NEW.deleted_at OR OLD.workspace_id IS NOT NEW.workspace_id THEN NEW.id END); END;
    CREATE TEMP TRIGGER IF NOT EXISTS live_page_delete AFTER DELETE ON main.pages WHEN OLD.kind NOT IN ('row', 'block')
      BEGIN SELECT nibloft_changed('space', OLD.workspace_id), nibloft_changed('place', OLD.parent_id); END;
    CREATE TEMP TRIGGER IF NOT EXISTS live_page_lock AFTER UPDATE OF locked ON main.pages WHEN OLD.locked IS NOT NEW.locked
      BEGIN SELECT nibloft_changed('page', NEW.id); END;
    CREATE TEMP TRIGGER IF NOT EXISTS live_surface_update AFTER UPDATE OF seq ON main.surface_heads WHEN OLD.seq <> NEW.seq
      BEGIN SELECT nibloft_changed('surface', NEW.page_id); END;
    CREATE TEMP TRIGGER IF NOT EXISTS live_annotation_insert AFTER INSERT ON main.file_annotations
      BEGIN SELECT nibloft_changed('file', NEW.attachment_id); END;
    CREATE TEMP TRIGGER IF NOT EXISTS live_annotation_update AFTER UPDATE ON main.file_annotations
      BEGIN SELECT nibloft_changed('file', NEW.attachment_id); END;
    CREATE TEMP TRIGGER IF NOT EXISTS live_space_rename AFTER UPDATE OF name ON main.workspaces
      BEGIN SELECT nibloft_changed('members', NEW.id); END;
    -- Which features are on in a space (space-features.ts): its members read the list of spaces again.
    CREATE TEMP TRIGGER IF NOT EXISTS live_feature_insert AFTER INSERT ON main.space_features WHEN NEW.enabled
      BEGIN SELECT nibloft_changed('features', NEW.workspace_id); END;
    CREATE TEMP TRIGGER IF NOT EXISTS live_feature_update AFTER UPDATE OF enabled ON main.space_features WHEN OLD.enabled <> NEW.enabled
      BEGIN SELECT nibloft_changed('features', NEW.workspace_id); END;
    -- A space that passes to another owner passes to their policy, which may forbid what is on there.
    ${(["INSERT", "UPDATE", "DELETE"] as const)
      .flatMap((op) =>
        ["workspace_members", "workspace_ownership"].map((table) => {
          const row = op === "DELETE" ? "OLD" : "NEW";
          const owner = table === "workspace_ownership" ? "" : `WHEN ${op === "UPDATE" ? "'owner' IN (OLD.role, NEW.role)" : `${row}.role = 'owner'`}`;
          return `CREATE TEMP TRIGGER IF NOT EXISTS live_feature_${table}_${op.toLowerCase()} AFTER ${op} ON main.${table} ${owner}
      BEGIN SELECT nibloft_changed('features', workspace_id) FROM main.space_features WHERE enabled AND workspace_id = ${row}.workspace_id; END;`;
        }),
      )
      .join("\n    ")}
    ${["INSERT", "UPDATE"]
      .map(
        (op) => `CREATE TEMP TRIGGER IF NOT EXISTS live_feature_plugins_${op.toLowerCase()} AFTER ${op} ON main.plugins
      BEGIN SELECT nibloft_changed('features', workspace_id) FROM main.space_features WHERE enabled AND feature = NEW.id; END;
    -- Of a policy only what it says of plugins, and only in the spaces it is for.
    CREATE TEMP TRIGGER IF NOT EXISTS live_feature_policies_${op.toLowerCase()} AFTER ${op} ON main.policies
      WHEN json_extract(NEW.features, '$.plugins') IS NOT ${op === "UPDATE" ? "json_extract(OLD.features, '$.plugins') OR NEW.plugin_allowlist IS NOT OLD.plugin_allowlist" : "NULL OR NEW.plugin_allowlist IS NOT NULL"}
      BEGIN SELECT nibloft_changed('features', f.workspace_id) FROM main.space_features f
        WHERE f.enabled AND (NEW.scope_key = 'instance' OR NEW.scope_key = ${ownerScope("f.workspace_id")}); END;`,
      )
      .join("\n    ")}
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

  /** `known`: what `reach` already read of the page the event names, or that it was found out otherwise who may hear of it. `edits`: named only to the person who made them all. */
  function send(userId: string, event: LiveEvent, lock = false, known?: Reach | "allowed", edits: Set<Edit> | null = null) {
    const tabs = clients.get(userId);
    if (!tabs) return;
    const own = edits && [...edits].every((edit) => edit.userId === userId) ? { edits: [...edits].map((edit) => edit.id) } : {};
    const frame = `data: ${JSON.stringify({ ...event, ...own })}\n\n`;
    // Tabs of one session, or of one token, share their role.
    const roles = new Map<string, boolean>();
    for (const connection of tabs) {
      const found = admit(connection);
      if (!found || (found.scope && event.type !== "surface" && !lock)) continue;
      if ("pageId" in event && known !== "allowed") {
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
    pageCreated: (id: string) => changed("new-page", id),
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
    // A tab told of these changes need not ask for them every few seconds. A named event: nothing else listens to it.
    // `account`: whose stream it is, since the cookie can be another account's than the tab believes.
    const hello = credential.kind === "session" ? `event: hello\ndata: ${JSON.stringify({ events: ["database", "comments", "notices"], account: user.id })}\n\n` : "";
    res.write("retry: 5000\n\n" + hello);
    // Keeps proxies from closing a quiet connection and ends revoked sessions.
    const ping = setInterval(stream.ping, 25_000);
    res.on("close", () => {
      clearInterval(ping);
      stream.disconnect();
    });
  });
};
