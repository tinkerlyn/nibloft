/**
 * What somebody who may read only a part of a database gets, place by place: the plan of the suite `project-leaks`.
 * Access to a part of a database is switched off (`partialDatabases`), and each place learns to keep to that part in a
 * package of its own. The package that does so takes its lines from "pending" to a test. A package that adds a route
 * adds it here, in the same pull request.
 */

/** Two projects A and B in one tracker, in a space only the owner and T are in. */
export const accounts = {
  G: "Guest, commenter on A",
  E: "Account outside the space, editor on A",
  V: "Account outside the space, viewer on A",
  S: "Account outside the space with one item of A shared alone, as editor",
  T: "Viewer on the whole tracker, editor on A",
  H: "Like E, through a group",
  O: "Owner: sees everything",
} as const;
export type Account = keyof typeof accounts;

/** Column 6 is run for: share removed, setting switched off, column deleted, project trashed, project deleted for good, tracker trashed. */
export const columns = {
  a: "1 Item in A",
  b: "2 Item in B",
  none: "3 No project, or two",
  points: "4 Item in A that points to a hidden one",
  moved: "5 Just moved from A to B",
  ended: "6 Access ended",
  counts: "7 Counts, sums, tags",
  writes: "8 Writing (E)",
} as const;

type Package = `C28.${2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10}`;
export interface Line {
  place: string;
  /** "yes": visible. "no": absent, without a trace. 404: the answer for something that doesn't exist. For G, E and V. */
  expected: Partial<Record<keyof typeof columns, string | 404>>;
  pending: Package;
  routes?: string[];
}

const hidden = { a: "yes", b: "no", none: "no" } as const;
const page = { a: "yes", b: 404, none: 404, moved: 404, ended: 404 } as const;

export const matrix: Line[] = [
  {
    place: "Page of the item, and its subpages",
    expected: { ...page, points: "yes", writes: "text in 1, else 404" },
    pending: "C28.2",
    routes: [
      "GET /api/pages/:id",
      "PATCH /api/pages/:id",
      "DELETE /api/pages/:id",
      "DELETE /api/pages/:id/permanent",
      "POST /api/pages/:id/restore",
      "POST /api/pages/:id/move",
      "POST /api/pages/:id/visit",
      "POST /api/pages/:id/duplicate",
      "POST /api/pages",
      "POST /api/file-pages",
    ],
  },
  {
    place: "Text of the item: JSON, Markdown, editing session, old version",
    expected: { ...page, points: "the link's id, no title", writes: "a link is stored without title" },
    pending: "C28.6",
    routes: [
      "GET /api/pages/:id/content",
      "PUT /api/pages/:id/content",
      "POST /api/pages/:id/content",
      "GET /api/pages/:id/body",
      "GET /api/pages/:id/links",
      "GET /api/mobile/v1/documents/snapshot",
      "POST /api/mobile/v1/documents/changes",
      "POST /api/mobile/v1/documents/updates",
      "GET /api/synced-blocks",
      "GET /api/synced-blocks/:id",
      "POST /api/pages/:pageId/synced-blocks",
      "GET /api/link-preview",
    ],
  },
  {
    place: "The database with its rows",
    expected: { ...hidden, points: "cell without it", moved: "no", ended: 404, counts: "the tag of the answer: readable only" },
    pending: "C28.3",
    routes: ["GET /api/databases/:id"],
  },
  {
    place: "The same for S, and for a row shared alone elsewhere",
    expected: { a: 404, b: 404, none: 404, points: 404, moved: 404, ended: 404, writes: 404 },
    pending: "C28.2",
  },
  {
    place: "A single row for S: conditions, prefixes, layout, options",
    expected: {
      a: "row, only readable ids",
      b: 404,
      none: 404,
      points: "cell without it",
      moved: "row, with B's options",
      ended: "as today, if the row's share remains",
      writes: "only options offered",
    },
    pending: "C28.2",
    routes: ["GET /api/databases/:id/rows/:rowId", "GET /api/databases/:id/properties", "GET /api/databases/:id/presentation"],
  },
  { place: "Empty shared project", expected: { a: "opens, no rows", ended: 404, counts: "0", writes: "first item" }, pending: "C28.3" },
  {
    place: "Linked view on the project page",
    expected: { ...hidden, points: "cell without it", moved: "no", ended: 404, writes: "E may make and change it, with readable ids" },
    pending: "C28.3",
  },
  {
    place: "Views: those of the database, conditions naming B, a text condition on a relation, folded and ordered groups",
    expected: { a: "views on the page only", b: "no", none: "no", points: "no", moved: "no", ended: 404, writes: "by id: 404" },
    pending: "C28.3",
    routes: ["POST /api/databases/:id/views", "PATCH /api/databases/:id/views/:viewId", "DELETE /api/databases/:id/views/:viewId"],
  },
  {
    place: "Query and row search",
    expected: { ...hidden, points: "cell without it", moved: "no", ended: 404, counts: "total and cursor: readable only" },
    pending: "C28.3",
    routes: ["POST /api/databases/:id/query"],
  },
  {
    place: "Groups of a board",
    expected: { a: "A", b: "no", none: "no", moved: "no", ended: 404, counts: "readable only", writes: "to B: refused" },
    pending: "C28.3",
  },
  { place: "Columns, layout, templates, buttons", expected: { a: "of A and general", b: "no", ended: 404, writes: 404 }, pending: "C28.3" },
  {
    place: "Names of options",
    expected: { a: "used; for E also those offered in A", b: "no", none: "no", moved: "no", ended: 404, writes: "not offered: refused like unknown" },
    pending: "C28.3",
  },
  {
    place: "Columns of related databases",
    expected: { a: "options of readable rows", b: "no", none: "no", points: "no", moved: "no", ended: "no" },
    pending: "C28.2",
  },
  {
    place: "Rollup, formula, progress, whether an item is blocked",
    expected: { a: "readable only", points: "without the hidden one", moved: "new value", counts: "readable only" },
    pending: "C28.2",
  },
  {
    place: "Charts, calendar, timeline, calendar feed",
    expected: { ...hidden, moved: "no", ended: "no", counts: "readable only" },
    pending: "C28.3",
    routes: [
      "GET /api/ical/:file",
      "GET /api/calendar-feeds/:pageId/:blockId",
      "POST /api/calendar-feeds/:pageId/:blockId",
      "DELETE /api/calendar-feeds/:pageId/:blockId",
    ],
  },
  {
    place: "Export as CSV and ZIP",
    expected: {
      a: "yes, and it finishes",
      b: "no",
      none: "no",
      points: "cell without it",
      moved: "no",
      ended: "404, also during the export",
      counts: "rows: readable only",
    },
    pending: "C28.3",
    routes: ["GET /api/databases/:id/export", "GET /api/pages/:id/export"],
  },
  {
    place: "Search, search for keys, suggestions",
    expected: { ...hidden, points: "extract without it", moved: "no", ended: "no", counts: "hits: readable only" },
    pending: "C28.5",
    routes: ["GET /api/search", "GET /api/search/saved", "POST /api/search/saved", "PATCH /api/search/saved/:id", "DELETE /api/search/saved/:id"],
  },
  { place: "A page by the key of an item", expected: { ...page, writes: "a wished key: refused" }, pending: "C28.5" },
  { place: "Old keys of an item that came from B", expected: { a: "not listed, 404" }, pending: "C28.2" },
  {
    place: "Backlinks, mentions, linked pages",
    expected: { ...hidden, points: "no", moved: "no", ended: "no", counts: "readable only", writes: "a link to 2: unknown row" },
    pending: "C28.5",
    routes: ["GET /api/pages/:id/backlinks", "GET /api/pages/graph", "POST /api/mobile/v1/library/links"],
  },
  {
    place: "The past: versions, activity, comments, time in status",
    expected: {
      a: "from the entry on; S and O all",
      b: 404,
      none: 404,
      points: "entry without it, or no",
      moved: 404,
      ended: 404,
      counts: "entries: readable only",
      writes: "comment in 1; restore only visible versions",
    },
    pending: "C28.6",
    routes: [
      "GET /api/pages/:id/history",
      "GET /api/pages/:id/history/:versionId",
      "POST /api/pages/:id/history/:versionId/restore",
      "GET /api/pages/:pageId/comments",
      "POST /api/pages/:pageId/comments",
      "PATCH /api/comments/:id",
      "DELETE /api/comments/:id",
      "POST /api/comments/threads/:threadId/replies",
      "POST /api/comments/threads/:threadId/resolve",
      "GET /api/mobile/v1/content/history",
      "GET /api/mobile/v1/content/history/version",
      "POST /api/mobile/v1/content/history/restore",
      "GET /api/mobile/v1/personal/comments/page",
      "POST /api/mobile/v1/personal/comments/pages",
    ],
  },
  {
    place: "Files, pictures, drawings, notes on files",
    expected: { ...page, writes: "upload in 1" },
    pending: "C28.4",
    routes: [
      "GET /api/attachments/:id",
      "GET /api/attachments/:id/info",
      "GET /api/attachments/:id/thumbnail",
      "GET /api/attachments/:id/references",
      "GET /api/attachments/:id/annotations",
      "GET /api/attachments/:id/annotations/:annotationId",
      "PUT /api/attachments/:id/annotations/:annotationId",
      "PATCH /api/attachments/:id/annotations/:annotationId",
      "DELETE /api/attachments/:id/annotations/:annotationId",
      "POST /api/attachments/:id/annotations/batch",
      "GET /api/attachments/:id/reading-state",
      "PUT /api/attachments/:id/reading-state",
      "POST /api/pages/:id/attachments",
      "POST /api/pages/:id/cover/import",
      "POST /api/pages/:id/cover/photo",
      "GET /api/pages/:id/surface",
      "POST /api/pages/:id/surface/ops",
      "GET /api/pages/:id/surface/scopes/:scopeId/items",
      "GET /api/mobile/v1/annotations",
      "POST /api/mobile/v1/annotations",
      "POST /api/mobile/v1/annotations/batch",
      "GET /api/mobile/v1/assets/download",
      "GET /api/mobile/v1/assets/manifest",
      "POST /api/mobile/v1/assets/manifest",
      "GET /api/mobile/v1/assets/uploads",
      "POST /api/mobile/v1/assets/uploads",
      "PATCH /api/mobile/v1/assets/uploads",
      "POST /api/mobile/v1/assets/uploads/finalize",
      "POST /api/mobile/v1/covers/photo",
      "POST /api/mobile/v1/covers/upload",
      "GET /api/mobile/v1/surfaces/:id/body",
      "GET /api/mobile/v1/surfaces/:id/manifest",
      "POST /api/mobile/v1/surfaces/:id/ops",
      "GET /api/mobile/v1/surfaces/:id/scopes/:scopeId/items",
      "POST /api/mobile/v1/surfaces/pages",
      "POST /api/mobile/v1/surfaces/rows",
    ],
  },
  {
    place: "Notices, e-mail, push, reminders",
    expected: { a: "yes", b: "none", none: "none", points: "without the title", moved: "none, also if waiting", ended: "none, also if waiting" },
    pending: "C28.5",
    routes: [
      "GET /api/comments/notifications",
      "POST /api/comments/notifications/read",
      "GET /api/reminders",
      "POST /api/reminders/:id/dismiss",
      "POST /api/mobile/v1/push/pending",
      "POST /api/mobile/v1/push/resolve",
    ],
  },
  {
    place: "Tasks",
    expected: { a: "yes, if assigned", b: "no", none: "no", moved: "no", ended: "no", counts: "readable only", writes: "tick in 1" },
    pending: "C28.5",
    routes: ["GET /api/tasks", "POST /api/tasks/check"],
  },
  {
    // Of the layout of an item's page too: events.ts looks for a row shared by itself (`readableRow`), not for one of a project.
    place: "Live updates",
    expected: {
      a: "yes",
      b: "none",
      none: "none",
      points: "only for the visible item",
      moved: "access changed",
      ended: "access changed",
      counts: "no message",
    },
    pending: "C28.5",
    routes: ["GET /api/events"],
  },
  {
    place: "The live update that the list of pages changed",
    expected: { a: "subpage in A: yes", b: "subpage in B: none", none: "none", moved: "once", ended: "none" },
    pending: "C28.5",
  },
  {
    place: "Editing session",
    expected: {
      a: "yes",
      b: "refused",
      none: "refused",
      moved: "ends within a second",
      ended: "ends within a second",
      writes: "nothing typed after the move is saved",
    },
    pending: "C28.5",
    routes: ["GET /collab"],
  },
  {
    place: "People in pickers, on the web and the device, for G and E",
    expected: { a: "people of A", b: "no", none: "no", ended: "no", counts: "readable only", writes: "a person outside A: refused" },
    pending: "C28.5",
    routes: ["GET /api/users", "GET /api/users/lookup", "GET /api/mobile/v1/database/people", "GET /api/mobile/v1/personal/tasks/assignees"],
  },
  {
    place: "Who has access",
    expected: { a: "people of A", b: 404, none: 404, moved: 404, ended: 404, counts: "readable only", writes: "shares from hidden pages above: no" },
    pending: "C28.6",
    routes: [
      "GET /api/pages/:id/shares",
      "PUT /api/pages/:id/shares",
      "DELETE /api/pages/:id/shares/:userId",
      "PUT /api/pages/:id/group-shares",
      "DELETE /api/pages/:id/group-shares/:groupId",
      "POST /api/pages/:id/guests",
      "DELETE /api/pages/:id/guests/:invitationId",
      "GET /api/pages/:id/public-link",
      "PUT /api/pages/:id/public-link",
      "DELETE /api/pages/:id/public-link",
    ],
  },
  {
    place: "Buttons: values in texts, formulas and web requests",
    expected: {
      a: "yes",
      b: "no",
      none: "no",
      points: "value without it",
      moved: "refused",
      ended: "refused",
      counts: "readable only",
      writes: "as the person who clicks",
    },
    pending: "C28.4",
    routes: [
      "POST /api/buttons/run",
      "GET /api/buttons/webhook-policy",
      "GET /api/buttons/public-link",
      "PUT /api/buttons/public-link",
      "DELETE /api/buttons/public-link",
      "GET /api/mobile/v1/actions/revisions",
    ],
  },
  {
    place: "Public view whose author has no role on the database any more",
    expected: { a: "no", b: "no", none: "no", points: "no", moved: "no", ended: "no", counts: "0" },
    pending: "C28.3",
  },
  {
    place: "Public link and form",
    expected: { a: "rights of the author", b: "no", none: "no", points: "cell without it", moved: "no", ended: "no", writes: "an item: 404" },
    pending: "C28.3",
    routes: [
      "GET /api/public/:token",
      "GET /api/public/:token/attachments/:id",
      "GET /api/public/:token/databases/:id",
      "GET /api/public/:token/pages/:pageId",
      "GET /api/public/:token/pages/:pageId/file",
      "GET /api/public/:token/pages/:pageId/surface",
      "GET /api/public/:token/pages/:pageId/surface/scopes/:scopeId/items",
      "POST /api/public/:token/unlock",
      "GET /api/forms/:token",
      "POST /api/forms/:token",
      "POST /api/forms/:token/unlock",
    ],
  },
  {
    place: "Token, MCP, plugin, assistant",
    expected: {
      a: "as the account",
      b: "as the account",
      none: "as the account",
      points: "as the account",
      moved: "as the account",
      ended: "as the account",
      counts: "as the account",
      writes: "as the account",
    },
    pending: "C28.5",
    routes: [
      "POST /mcp",
      "GET /mcp",
      "DELETE /mcp",
      ...["GET", "POST", "PUT", "PATCH", "DELETE", "QUERY", "TRACE"].map((method) => `${method} /api/plugins/:id/*`),
    ],
  },
  {
    place: "Activity of a token",
    expected: { a: "yes", b: "no title, no id", none: "no title, no id", moved: "no title, no id", ended: "no title, no id" },
    pending: "C28.6",
    routes: ["GET /api/tokens/activity"],
  },
  {
    place: "Lists of databases, sidebar, home, favourites",
    expected: { a: "the project, not the items", b: "no", none: "no", moved: "no", ended: "no", counts: "readable only" },
    pending: "C28.5",
    routes: [
      "GET /api/databases",
      "GET /api/search/databases",
      "GET /api/pages/shared",
      "GET /api/pages/all",
      "GET /api/pages/templates",
      "GET /api/home",
      "GET /api/recent",
      "GET /api/favorites",
      "PUT /api/favorites/:pageId",
      "DELETE /api/favorites/:pageId",
      "POST /api/favorites/order",
    ],
  },
  {
    place: "The iPad's list of pages, with subpages of items, and its library links",
    expected: { a: "the project, its partial frame, subpages", b: "no", none: "no", points: "link: no", moved: "subpage removed", ended: "removed" },
    pending: "C28.7",
    routes: [
      "GET /api/mobile/v1/catalog/snapshot",
      "POST /api/mobile/v1/catalog/changes",
      "POST /api/mobile/v1/catalog/revisions",
      "GET /api/mobile/v1/catalog/trash",
      "GET /api/mobile/v1/library/saved-searches",
    ],
  },
  {
    place: "The iPad's copy of a database",
    expected: { ...hidden, points: 'cell without it, not "unavailable"', moved: "removed", ended: "reset", counts: "limits and positions: readable only" },
    pending: "C28.8",
    routes: ["GET /api/mobile/v1/database/projection", "GET /api/mobile/v1/database/changes", "GET /api/mobile/v1/database/membership"],
  },
  {
    place: "The iPad: related rows after one of two shares ended",
    expected: { a: "yes", points: "no", ended: "reset, row gone", counts: "changed databases: readable only" },
    pending: "C28.8",
  },
  {
    place: "The iPad's commands, conflicts and what it could not send",
    expected: { a: "yes", b: 404, none: 404, points: "answer without it", moved: "refused, no server values", ended: "refused, no server values" },
    pending: "C28.8",
    routes: [
      "POST /api/mobile/v1/commands",
      "GET /api/mobile/v1/commands/revisions",
      "POST /api/mobile/v1/commands/revisions/batch",
      "POST /api/mobile/v1/personal/commands",
      "POST /api/mobile/v1/personal/snapshot",
      "POST /api/mobile/v1/personal/changes",
    ],
  },
  {
    place: "Version text of a relation cell",
    expected: { a: "yes", points: "the same as without the hidden one; not computable from a known id", ended: "none", writes: "a hidden change: no conflict" },
    pending: "C28.8",
  },
  {
    place: "New item and bulk edit",
    expected: { a: "in A", b: "refused", none: "refused", points: "hidden links kept", moved: "not found", ended: "not found", counts: "only ids sent in" },
    pending: "C28.4",
    routes: [
      "POST /api/databases/:id/rows",
      "PATCH /api/databases/:id/rows/:rowId",
      "POST /api/databases/:id/rows/:rowId/duplicate",
      "POST /api/databases/:id/rows/:rowId/move",
      "POST /api/databases/:id/rows/delete",
    ],
  },
  { place: "An item with a hidden parent gets a new one", expected: { points: "answer without it; one parent" }, pending: "C28.4" },
  {
    place: "Template with a hidden value",
    expected: { points: "stored, not in the answer" },
    pending: "C28.4",
    routes: ["GET /api/mobile/v1/content/templates/rows", "POST /api/mobile/v1/content/templates/rows"],
  },
  { place: "Trash or key of project A", expected: { writes: "refused for E, also with full" }, pending: "C28.4" },
  {
    // Whoever has full access to Projects can share a project, also with themselves, and all its items come along: with
    // nothing on the items they become their editor. The same with full access to one project, for others. Nobody can give
    // more than they have: until the places that write a share ask for that, this is a way to gain rights.
    place: "Sharing a project gives its items",
    expected: { a: "only what the person sharing has on the items", writes: "a share that gives more: refused" },
    pending: "C28.9",
  },
  {
    // The settings of a column of type button are in the answer for an own item, with the ids their steps name. The rows a
    // person can't read are left out with the settings of the other columns (C28.2), the steps as a whole in C28.3.
    place: "Settings of a button column that name a hidden project",
    expected: { a: "the button, not its steps", b: "no id of the project" },
    pending: "C28.3",
  },
  {
    place: "List before the setting is made",
    expected: { a: "O only: people, groups, invitations, names", writes: "a changed list: refused" },
    pending: "C28.9",
  },
];

/** Closed for G, E, V and S, who have a role on neither the database nor the space: the answer of something that doesn't exist. */
export const closed: Record<string, RegExp> = {
  "The structure of a database, its templates and automations, and imports into it":
    /^\w+ \/api\/(databases\/:id\/(properties$|properties\/:propId(\/meaning)?$|structure|templates|default-template|automations|import)|automations\/)|^PUT \/api\/databases\/:id\/presentation$/,
  "Schedules and templates, which belong to the structure":
    /^\w+ \/api\/pages\/:id\/(recurrence|apply-template)$|^\w+ \/api\/mobile\/v1\/content\/templates(\/apply|\/pages)?$/,
  "A space, for its members": /^\w+ \/api\/workspaces\/:id\/(pages|trash|export|content|history-retention\/\w+)$/,
  "Imports into a space, and new databases": /^\w+ \/api\/(import\/|databases$|gallery\/(use|destination))/,
  "The timer, which writes to a database of one's own choice": /^\w+ \/api\/mobile\/v1\/personal\/timer\//,
};

/** Says nothing of rows: neither their content nor their number. */
export const aside: Record<string, RegExp> = {
  "Signing in, the account and its sessions":
    /^\w+ (\/\.well-known\/|\/api\/(auth|oauth|scim|account|account-space|me|tokens|invitations|onboarding|setup|mobile\/discovery|mobile\/v1\/(account|sessions))(\/|$))/,
  "Administrators and machine keys": /^\w+ \/api\/(admin|machine)\//,
  "Teams, groups, members and settings of a space":
    /^\w+ \/api\/(teams\/|mobile\/v1\/teams\/|mobile\/v1\/workspaces\/|groups$|workspaces(\/order|\/:id(\/(members|member-lookup|groups)(\/:\w+)?)?)?$)/,
  "The app itself": /^\w+ \/api\/(health|capabilities|branding|whats-new|demo|plugins$|plugins\/(:id\/client\.js|:id\/assets\/|accounts)|gallery$)/,
  "Pictures to choose from, and people's own": /^\w+ \/api\/(covers|icons|mobile\/v1\/covers\/(search|sources)|mobile\/v1\/icons|users\/:id\/avatar)/,
  "Where push messages go": /^\w+ \/api\/(reminders\/push-|mobile\/v1\/push\/registration)/,
  "One's own inbox": /^\w+ \/api\/(inbox|capture)(\/|$)/,
};
