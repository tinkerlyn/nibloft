import { ConnectionError } from "../connection/errors";
import { pageDeadlineCheck, visibleCommand } from "../policy/pending";
import { webLinkAddress, type MobileLinkCommand, type PageLinkEntry } from "../reuse/pageLinks";
import type { ReadTransaction, Replica, Task, WriteTransaction } from "../storage";
import { readCatalogState } from "../sync/catalog";
import { enqueueIn, recoveryLocked } from "../sync/outbox";
import type { CommandContext, LocalEffect, SyncServices } from "../sync/types";
import { forgetPageLinks, keepLinks, pageReadable, readKeptLinks, type LinkLists } from "./store";

export type ShownPage = PageLinkEntry & {
  /** Of an item whose database this iPad has a copy of: what opening it takes. */
  databaseId?: string;
  /** In `linkedFrom`: the text of that page links here too, so the list of backlinks has it already. */
  mentioned?: boolean;
};
export type ShownLinks = Omit<LinkLists, "links" | "linkedFrom"> & {
  links: ShownPage[];
  linkedFrom: ShownPage[];
  /** When the server said the rest last. Undefined: it has not been asked from this iPad yet. */
  readAt?: number;
  /** A change made here hasn't reached the server. */
  waiting: boolean;
};

/** What a person does with the section, before it is a command. */
export type LinkChange = Pick<MobileLinkCommand, "type" | "payload"> & {
  /** Of a page link that is added: the chosen page as the lists will name it, until the server says. */
  target?: PageLinkEntry;
};
/** A change as it is kept with its command, and laid over the lists. */
type Made = Pick<MobileLinkCommand, "type" | "payload"> & { link?: LocalEffect["link"] };

const ofLinks = "(json_extract(command, '$.type') GLOB 'webLink.*' OR json_extract(command, '$.type') GLOB 'pageLink.*')";
const pageOf = "json_extract(command, '$.payload.id')";
const targetOf = "json_extract(command, '$.payload.targetId')";
const pending = "state IN ('queued', 'sent')";

function* madeOffline(tx: ReadTransaction, pageId: string, anySession = true): Task<string[]> {
  const rows = yield* tx.all<{ id: string }>(
    `SELECT id FROM sync_outbox WHERE ${pending} AND json_extract(command, '$.type') IN ('page.create', 'row.create') AND ${pageOf} = ?
       AND ${visibleCommand} ${anySession ? "" : "AND session = (SELECT session FROM sync_catalog)"}`,
    [pageId],
  );
  return rows.map(({ id }) => id);
}

/** The database of an item, by this iPad's copy of it or by the command that makes the item. */
function* databaseOfItem(tx: ReadTransaction, id: string): Task<string | undefined> {
  const [row] = yield* tx.all<{ database: string }>(
    `SELECT source AS [database] FROM database_frames WHERE kind = 'row' AND subject = ?1
     UNION ALL SELECT json_extract(command, '$.payload.databaseId') FROM sync_outbox
     WHERE json_extract(command, '$.type') = 'row.create' AND ${pageOf} = ?1 LIMIT 1`,
    [id],
  );
  return row?.database;
}

/**
 * Whether the offline limit still lets this iPad show a page and take changes of it, as for its text (docs/CLIENT-POLICY.md,
 * "Locked edits"). What was kept stays here for when the server allows it again.
 */
function* withinLimit(tx: ReadTransaction, replica: Replica, id: string): Task<boolean> {
  const [catalog] = yield* tx.all<{ session: string }>("SELECT session FROM sync_catalog WHERE reset IS NULL");
  return (yield* pageDeadlineCheck(tx, replica, id, catalog?.session, yield* databaseOfItem(tx, id)))();
}

const addressOf = (url: string) => {
  try {
    return webLinkAddress(new URL(url));
  } catch {
    return url;
  }
};

/** One change, on the lists of `pageId`: the page that holds the link, or the one that a page link leads to. */
export function applyLinkChange(lists: LinkLists, { type, payload, link }: Made, pageId: string): LinkLists {
  const holds = payload.id === pageId;
  switch (type) {
    case "webLink.add": {
      const { linkId, url } = payload as Extract<MobileLinkCommand, { type: "webLink.add" }>["payload"];
      let address: URL;
      try {
        address = new URL(url);
      } catch {
        return lists;
      }
      // As the server keeps it.
      address.username = address.password = "";
      if (!holds || lists.web.some((one) => one.id === linkId || addressOf(one.url) === webLinkAddress(address))) return lists;
      return { ...lists, web: [...lists.web, { id: linkId, url: address.href, title: null }] };
    }
    case "webLink.rename": {
      const { linkId, title } = payload as Extract<MobileLinkCommand, { type: "webLink.rename" }>["payload"];
      return { ...lists, web: lists.web.map((one) => (holds && one.id === linkId ? { ...one, title: title.trim() || null } : one)) };
    }
    case "webLink.remove": {
      const { linkId } = payload as Extract<MobileLinkCommand, { type: "webLink.remove" }>["payload"];
      return holds ? { ...lists, web: lists.web.filter((one) => one.id !== linkId) } : lists;
    }
    case "pageLink.add": {
      const { targetId } = payload as Extract<MobileLinkCommand, { type: "pageLink.add" }>["payload"];
      const other: PageLinkEntry | undefined = holds ? link?.target : link?.holder;
      const otherId = holds ? targetId : payload.id;
      // Linked already, either way round: it is shown.
      if (!other || [...lists.links, ...lists.linkedFrom].some(({ id }) => id === otherId)) return lists;
      return holds ? { ...lists, links: [...lists.links, other] } : { ...lists, linkedFrom: [...lists.linkedFrom, other] };
    }
    case "pageLink.remove": {
      const { targetId } = payload as Extract<MobileLinkCommand, { type: "pageLink.remove" }>["payload"];
      return holds
        ? { ...lists, links: lists.links.filter(({ id }) => id !== targetId) }
        : { ...lists, linkedFrom: lists.linkedFrom.filter(({ id }) => id !== payload.id) };
    }
  }
}

/** Undefined: the page can't be opened here. */
export function* readShownLinks(tx: ReadTransaction, replica: Replica, pageId: string): Task<ShownLinks | undefined> {
  if (yield* recoveryLocked(tx)) return;
  if (!(yield* pageReadable(tx, pageId)) && !(yield* madeOffline(tx, pageId)).length) return;
  if (!(yield* withinLimit(tx, replica, pageId))) return;
  const kept = yield* readKeptLinks(tx, pageId);
  const made = yield* tx.all<{ command: string; effect: string }>(
    `SELECT command, effect FROM sync_outbox WHERE ${pending} AND ${ofLinks} AND (${pageOf} = ?1 OR ${targetOf} = ?1) AND ${visibleCommand} ORDER BY sequence`,
    [pageId],
  );
  let lists: LinkLists = { web: kept?.web ?? [], links: kept?.links ?? [], linkedFrom: kept?.linkedFrom ?? [] };
  for (const { command, effect } of made) {
    const { type, payload } = JSON.parse(command) as MobileLinkCommand;
    lists = applyLinkChange(lists, { type, payload, link: (JSON.parse(effect) as LocalEffect).link }, pageId);
  }
  const shown: ShownLinks = { web: lists.web, links: [], linkedFrom: [], readAt: kept?.readAt, waiting: made.length > 0 };
  // Of a page past its offline limit nothing is named, also not on another page.
  for (const entry of lists.links) {
    if (yield* withinLimit(tx, replica, entry.id)) shown.links.push({ ...entry, ...(yield* databaseOf(tx, entry)) });
  }
  const mentioned = yield* mentioning(tx, pageId, lists.linkedFrom.map(({ id }) => id));
  for (const entry of lists.linkedFrom) {
    if (yield* withinLimit(tx, replica, entry.id)) shown.linkedFrom.push({ ...entry, ...(yield* databaseOf(tx, entry)), ...(mentioned.has(entry.id) && { mentioned: true }) });
  }
  return shown;
}

function* databaseOf(tx: ReadTransaction, { id, kind }: PageLinkEntry): Task<{ databaseId?: string }> {
  const databaseId = kind === "row" ? yield* databaseOfItem(tx, id) : undefined;
  return databaseId ? { databaseId } : {};
}

/** Which of these pages link to the page in their text, as far as this iPad's list of backlinks knows. */
function* mentioning(tx: ReadTransaction, pageId: string, ids: string[]): Task<Set<string>> {
  if (!ids.length) return new Set();
  const rows = yield* tx.all<{ id: string }>(
    `SELECT value AS id FROM json_each(?1) WHERE value IN (
       SELECT source FROM library_links WHERE target = ?2 AND backlink UNION SELECT page_id FROM discovery_links WHERE target_id = ?2)`,
    [JSON.stringify(ids), pageId],
  );
  return new Set(rows.map(({ id }) => id));
}

/** A page as the other end of a link names it, from what this iPad has of it. */
function* entryOf(tx: ReadTransaction, pageId: string): Task<PageLinkEntry> {
  const [frame] = yield* tx.all<{ frame: string }>("SELECT frame FROM sync_frames WHERE key = 'page:' || ?", [pageId]);
  const [row] = frame ? [] : yield* tx.all<{ body: string }>("SELECT body FROM database_frames WHERE kind = 'row' AND subject = ? LIMIT 1", [pageId]);
  const [made] = frame || row ? [] : yield* tx.all<{ command: string }>(
    `SELECT command FROM sync_outbox WHERE ${pending} AND json_extract(command, '$.type') IN ('page.create', 'row.create') AND ${pageOf} = ?`,
    [pageId],
  );
  const page = (frame ? JSON.parse(frame.frame) : row ? { ...JSON.parse(row.body).row, kind: "row" } : made ? JSON.parse(made.command).payload : {}) as Partial<PageLinkEntry> & {
    databaseId?: string;
  };
  return {
    id: pageId,
    title: page.title ?? "",
    icon: page.icon ?? null,
    kind: page.kind ?? (page.databaseId ? "row" : "page"),
    pageType: page.pageType ?? null,
  };
}

/** The server has a change made here: the kept lists say so too, until they are read again. */
export function* receiveLinkChange(tx: WriteTransaction, change: Made): Task<void> {
  const pages = [change.payload.id, ...(change.type.startsWith("pageLink.") ? [(change.payload as { targetId: string }).targetId] : [])];
  for (const pageId of pages) {
    if (!(yield* pageReadable(tx, pageId))) continue;
    const kept = yield* readKeptLinks(tx, pageId);
    // Never asked about: the change alone would pass for all there is.
    if (!kept) continue;
    yield* keepLinks(tx, pageId, applyLinkChange(kept, change, pageId), kept.readAt, kept.changed + 1);
  }
}

/**
 * Puts one change in the account's queue. A removal of what was added here and never sent takes the addition back instead.
 * What waits for an addition, or for the page to be made, is sent after it.
 */
export function* queueLinkChangeIn(
  tx: WriteTransaction,
  replica: Replica,
  services: Pick<SyncServices, "randomBytes" | "now">,
  change: LinkChange,
  supersedes?: string,
): Task<void> {
  const { type, payload, target } = change;
  const { id } = payload;
  const targetId = "targetId" in payload ? (payload.targetId as string) : undefined;
  const linkId = "linkId" in payload ? (payload.linkId as string) : undefined;
  if (!(yield* pageReadable(tx, id)) && !(yield* madeOffline(tx, id)).length) throw new ConnectionError("cancelled");
  if (!(yield* withinLimit(tx, replica, id))) throw new ConnectionError("cancelled");
  // The additions and renamings of this very link that the server doesn't have yet.
  const same = linkId ? "json_extract(command, '$.payload.linkId') = ?2" : `${targetOf} = ?2`;
  const before = yield* tx.all<{ id: string; type: string; unsent: number; session: string }>(
    `SELECT id, json_extract(command, '$.type') AS type, state = 'queued' AND wire_command IS NULL AS unsent, session
     FROM sync_outbox WHERE ${pending} AND ${ofLinks} AND ${pageOf} = ?1 AND ${same} ORDER BY sequence`,
    [id, linkId ?? targetId!],
  );
  const adds = before.filter((one) => one.type.endsWith(".add"));
  if (type.endsWith(".remove") && adds.at(-1)?.unsent) {
    for (const one of before.filter((one) => one.unsent)) yield* tx.run({ table: "sync_outbox" }, "DELETE FROM sync_outbox WHERE id = ?", [one.id]);
    return;
  }
  const [state] = yield* tx.all<{ session: string }>("SELECT session FROM sync_catalog");
  const dependsOn = [
    ...(yield* madeOffline(tx, id, false)),
    ...(targetId ? yield* madeOffline(tx, targetId, false) : []),
    ...(type.endsWith(".add") ? [] : adds.filter((one) => one.session === state?.session).map((one) => one.id)),
  ];
  const link = target && { target, holder: yield* entryOf(tx, id) };
  const linkDatabase = yield* databaseOfItem(tx, id);
  const effect = { ...(link && { link }), ...(linkDatabase && { linkDatabase }) };
  yield* enqueueIn(tx, services, { type, payload, base: {}, dependsOn } as Parameters<typeof enqueueIn>[2], effect, undefined, supersedes);
}

export type AskLinksDeps = {
  active: () => boolean;
  context: () => Promise<CommandContext | undefined>;
  ask: (pageId: string) => Promise<LinkLists>;
  now: () => number;
};

/** Asks the server for a page's lists and keeps the answer. */
export async function askLinks(replica: Replica, deps: AskLinksDeps, pageId: string): Promise<void> {
  const context = await deps.context();
  const before = await replica.readSnapshot(function* (tx) {
    return (yield* pageReadable(tx, pageId)) ? ((yield* readKeptLinks(tx, pageId))?.changed ?? 0) : undefined;
  });
  if (!context || before === undefined) return;
  let lists: LinkLists;
  try {
    lists = await deps.ask(pageId);
  } catch (error) {
    // Not theirs to see, or gone: what was kept goes.
    if (error instanceof ConnectionError && [400, 403, 404].includes(error.details.status ?? 0)) await replica.write((tx) => forgetPageLinks(tx, pageId));
    throw error;
  }
  await replica.write(function* (tx) {
    // The page may have been taken away while the server was asked, somebody else may have signed in, or the account's
    // access may be about to be read anew.
    const catalog = yield* readCatalogState(tx);
    if (!deps.active() || (yield* recoveryLocked(tx)) || !catalog || catalog.reset) return;
    if (catalog.session !== context.session || catalog.watermark.incarnation !== context.generation || !(yield* pageReadable(tx, pageId))) return;
    // A change made here reached the server first: this answer may be from before it, and the section asks again.
    if (((yield* readKeptLinks(tx, pageId))?.changed ?? 0) !== before) return;
    yield* keepLinks(tx, pageId, lists, deps.now(), before);
  });
}
