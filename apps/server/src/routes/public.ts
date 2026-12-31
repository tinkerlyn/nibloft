import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from "fastify";
import { eq, inArray } from "drizzle-orm";
import { isTypedPage } from "../page-types.js";
import { filePageOriginal } from "../file-pages.js";
import { fileStore } from "../files.js";
import { attachments, pages, publicLinks } from "../db/schema.js";
import { fetchModeOf, sendAttachment } from "../attachments.js";
import { imageWidth, sendImageVariant } from "../image-variants.js";
import { pageTitlesOf, type ProseMirrorNode } from "../collab.js";
import { HttpError, notFound, parseBody } from "../http.js";
import { verifyPassword } from "../auth/password.js";
import { isExpired, isProtected, requireOpen, setUnlockCookie, tooManyAttempts, UNLOCK_ATTEMPTS_PER_MINUTE } from "../public-access.js";
import { getChain, isTrashed } from "../permissions.js";
import { minuteLimiter } from "../rate-limit.js";
import { attachmentAddresses, type AttachmentAddress } from "../attachment-addresses.js";
import { secretKey } from "../secrets.js";
import { featureSetting, noStoreWhileManaged, publicUnavailable } from "../sharing-policy.js";
import { sendSurfaceManifest, surfaceItemsPage, surfaceManifest, surfaceRateLimit } from "../surface-reads.js";
import { surfaceHead } from "../surface-store.js";
import { getPageMeta, listDescendants, treePages, toSummary } from "../pages.js";
import { listProperties } from "../databases.js";
import { publicationOf, ViewsNeeded, type PublicLink } from "../public-views.js";
import {
  calendarDateProp,
  calendarSources,
  documentPageReferenceIds,
  linkCards,
  publicLinkUnlockInput,
  resolvePageType,
  t,
  type CalendarSource,
  type DatabaseProperty,
  type DatabaseRow,
  type PublicFileBody,
} from "@nibloft/shared";

/** Read-only access through a public link. No account needed. */
export const publicRoutes: FastifyPluginAsync = async (app) => {
  const db = app.db;

  const markManaged = noStoreWhileManaged(app);

  /** What each link publishes, worked out once per run of a request (`find` reads the link anew for each). */
  const publications = new WeakMap<PublicLink, ReturnType<typeof publicationOf>>();
  const publication = (link: PublicLink) => publications.get(link)!;
  /** Links whose answer depends on another space with a policy for public links. */
  const managed = new WeakSet<PublicLink>();

  const find = (req: FastifyRequest, reply: FastifyReply, token: string) => {
    const link = db.select().from(publicLinks).where(eq(publicLinks.token, token)).get();
    if (!link) throw publicUnavailable(req, markManaged);
    const chain = getChain(db, link.pageId);
    if (!chain.length || isTrashed(chain) || chain.some((entry) => entry.template)) throw publicUnavailable(req, markManaged);
    // Turned off by the owner of the page's space (also for links made before): the same answer as for a link taken down,
    // for the page, its files, its databases and its surfaces alike. Once a policy speaks of public links at all, what
    // was shown before is not kept by browsers either, so that a later "off" takes effect at once.
    const workspaceId = chain[0]!.workspaceId;
    const setting = featureSetting(db, workspaceId, "publicLinks");
    if (setting !== undefined) {
      reply.header("cache-control", "private, no-store");
      markManaged(req);
    }
    if (setting === false) throw publicUnavailable(req, markManaged);
    // Synced blocks, and in old data pages below, can be of a space with a policy of its own: see public-views.ts.
    publications.set(
      link,
      publicationOf(db, link, publicRow, () => {
        managed.add(link);
        markManaged(req);
      }),
    );
    return link;
  };

  /** The link, once it is known to be open to this visitor: not expired, and its password typed if it has one. */
  const resolve = (req: FastifyRequest<{ Params: { token: string } }>, reply: FastifyReply) => {
    const link = find(req, reply, req.params.token);
    requireOpen(app, req, reply, "page", link);
    return link;
  };

  /**
   * Reads what a link publishes. That takes turns with others (database-reads.ts), and visitors who ask for the same
   * (`what`) while it is worked out get one answer: `read` must not look at the request.
   */
  const visit = async <T>(req: FastifyRequest<{ Params: { token: string } }>, reply: FastifyReply, what: string, read: (link: PublicLink) => T, options?: { always: true }): Promise<T> => {
    const answer = await app.reads.visitor(
      req,
      req.params.token,
      what,
      () => resolve(req, reply),
      (link) => {
        const value = read(link);
        return { value, managed: managed.has(link) };
      },
      options,
    );
    if (answer.managed) markManaged(req);
    return answer.value;
  };
  /**
   * Finds a file the link gives out. A page can show hundreds, so they don't wait for turns: which rows the link shows is
   * worked out once, for all of them and for the page. Access is checked for each file, after any wait.
   */
  const visitFile = async <T>(req: FastifyRequest<{ Params: { token: string } }>, reply: FastifyReply, find: (link: PublicLink) => T): Promise<T> => {
    const known: Parameters<ReturnType<typeof publicationOf>["know"]>[] = [];
    for (;;) {
      const link = resolve(req, reply);
      for (const views of known) publication(link).know(...views);
      try {
        return find(link);
      } catch (error) {
        if (!(error instanceof ViewsNeeded)) throw error;
        const { databaseId } = error;
        known.push([databaseId, await visit(req, reply, `views ${databaseId}`, (link) => publication(link).viewsOf(databaseId), { always: true })]);
      }
    }
  };
  /** Large answers are written out once for all who get them. */
  const sendJson = (reply: FastifyReply, json: string) => reply.type("application/json; charset=utf-8").send(json);

  const attempts = minuteLimiter(UNLOCK_ATTEMPTS_PER_MINUTE);

  // The visitor types the link's password; the right one is remembered by a cookie for this link only.
  app.post<{ Params: { token: string } }>("/:token/unlock", { config: { rateLimit: { max: 30, timeWindow: "1 minute" } } }, async (req, reply) => {
    const link = find(req, reply, req.params.token);
    const { password } = parseBody(publicLinkUnlockInput, req.body);
    if (isExpired(link)) return requireOpen(app, req, reply, "page", link);
    if (!link.passwordHash) return { ok: true };
    if (!attempts(link.token)) throw tooManyAttempts();
    if (!(await verifyPassword(link.passwordHash, password))) throw new HttpError(403, "bad_password", t("public.badPassword"));
    setUnlockCookie(app, reply, "page", link);
    return { ok: true };
  });

  const inScope = (link: PublicLink, pageId: string) => publication(link).inScope(pageId);

  const surfaceRate = surfaceRateLimit(120);
  const surfaceKey = secretKey(app.config.appSecret, "nibloft-surface-continuation-v1");
  const limitSurface = (req: FastifyRequest, reply: FastifyReply) => {
    reply.header("cache-control", "no-store");
    surfaceRate(req.ip, reply);
  };
  const surfaceOf = (link: PublicLink, pageId: string) => {
    if (!inScope(link, pageId)) throw notFound();
    const page = getPageMeta(db, pageId);
    if (!page) throw notFound();
    return surfaceHead(db, page, app.log);
  };

  /** Whether visitors learn when a page was made and changed: of a row, that is a column's business. */
  const tellsTimes = (link: PublicLink, pageId: string) => {
    const page = db.select().from(pages).where(eq(pages.id, pageId)).get()!;
    return page.kind !== "row" || !page.parentId || publication(link).showsTimes(page.parentId, page);
  };
  const untimed = <T extends { createdAt: string; updatedAt: string }>(entries: T[]) => entries.map((entry) => ({ ...entry, createdAt: "", updatedAt: "" }));

  app.get<{ Params: { token: string; pageId: string } }>("/:token/pages/:pageId/surface", async (req, reply) => {
    limitSurface(req, reply);
    const { pageId } = req.params;
    const manifest = await visit(req, reply, `surface ${pageId}`, (link) =>
      db.transaction(() => {
        const manifest = surfaceManifest(db, surfaceOf(link, pageId));
        return tellsTimes(link, pageId) ? manifest : { ...manifest, scopes: untimed(manifest.scopes) };
      }),
    );
    return sendSurfaceManifest(reply, manifest);
  });

  app.get<{ Params: { token: string; pageId: string; scopeId: string } }>("/:token/pages/:pageId/surface/scopes/:scopeId/items", async (req, reply) => {
    limitSurface(req, reply);
    const { url, params } = req;
    const answer = await visit(req, reply, url, (link) =>
      db.transaction(() => {
        const answer = surfaceItemsPage(db, surfaceOf(link, params.pageId), params.scopeId, url, surfaceKey, JSON.stringify(["public", link.token]), true);
        return tellsTimes(link, params.pageId) ? answer : { ...answer, items: untimed(answer.items) };
      }),
    );
    return reply.send(answer);
  });

  const fileAttachment = (id: string) => {
    const owner = db
      .select({ kind: pages.kind, pageType: pages.pageType })
      .from(attachments)
      .innerJoin(pages, eq(attachments.pageId, pages.id))
      .where(eq(attachments.id, id))
      .get();
    return !!owner && resolvePageType(owner.kind, owner.pageType) === "file";
  };
  const publicCover = (link: PublicLink, cover: string | null, filePage: boolean) => {
    const id = cover?.match(/^\/api\/attachments\/(.+)$/)?.[1];
    if (!id) return cover;
    if (filePage || fileAttachment(id)) return null;
    return `/api/public/${link.token}/attachments/${id}`;
  };

  function publicRow(row: DatabaseRow, properties: DatabaseProperty[]) {
    if (row.pageType !== "file") return;
    if (row.cover?.startsWith("/api/attachments/")) row.cover = null;
    for (const prop of properties) if (prop.type === "file") row.values[prop.id] = null;
  }

  /** The file sits in a column of the row the link doesn't publish, and nowhere visitors can see it. */
  const inHiddenCell = (link: PublicLink, databaseId: string, rowId: string, fileId: string) => {
    const columns = publication(link).columnsOf(databaseId, rowId);
    if (!columns) return false;
    const at = eq(pages.id, rowId);
    const row = db.select({ props: pages.props }).from(pages).where(at).get();
    const named = (value: unknown) => JSON.stringify(value ?? null).includes(fileId);
    const cells = Object.entries((row?.props ?? {}) as Record<string, unknown>).filter(([, value]) => named(value));
    if (!cells.length || cells.some(([id]) => columns.has(id))) return false;
    // Asked for each picture on the page: the content is read only for a file that a cell names.
    const page = db.select({ content: pages.contentJson, cover: pages.cover }).from(pages).where(at).get();
    return !named(page?.content) && !named(page?.cover);
  };

  /**
   * The files of this server named `ids` (in any letter case), by their exact id, and whether this link serves each:
   * one uploaded to a page the link publishes, not a File page's PDF, which is reached through its page
   * (`/pages/:pageId/file`). The public file route and published content both follow this. Looked up together.
   */
  const servedFiles = (link: PublicLink, ids: Iterable<string>) => {
    const wanted = [...new Set([...ids].flatMap((id) => [id, id.toLowerCase()]))];
    const files = new Map<string, boolean>();
    const published = new Map<string, boolean>();
    for (let i = 0; i < wanted.length; i += 500) {
      const rows = db
        .select({ id: attachments.id, pageId: attachments.pageId, kind: pages.kind, pageType: pages.pageType, databaseId: pages.parentId })
        .from(attachments)
        .innerJoin(pages, eq(attachments.pageId, pages.id))
        .where(inArray(attachments.id, wanted.slice(i, i + 500)))
        .all();
      for (const row of rows) {
        let inside = published.get(row.pageId);
        if (inside === undefined) published.set(row.pageId, (inside = inScope(link, row.pageId)));
        const cellOnly = () => row.kind === "row" && !!row.databaseId && inHiddenCell(link, row.databaseId, row.pageId, row.id);
        files.set(row.id, inside && resolvePageType(row.kind, row.pageType) !== "file" && !cellOnly());
      }
    }
    return files;
  };
  /** The file the public route gives out: only under its exact id. */
  const servedAttachment = (link: PublicLink, id: string) =>
    servedFiles(link, [id]).get(id) === true ? db.select().from(attachments).where(eq(attachments.id, id)).get() : undefined;

  /** A calendar's database, when the link publishes it with the date column its rows are placed on. */
  const publicSource = (link: PublicLink, source: CalendarSource): CalendarSource | null => {
    if (!inScope(link, source.databaseId)) return null;
    const prop = calendarDateProp(listProperties(db, source.databaseId), source.propertyId);
    if (!prop) return source;
    return publication(link).showsColumn(source.databaseId, prop.id) ? { ...source, propertyId: prop.id } : null;
  };

  /**
   * Makes stored content safe to publish: links to pages outside the link's scope lose their title, and files are
   * served through the public link instead of the private API. A file the link doesn't serve (one of a page outside
   * its scope, or the PDF of a File page, which has its own route) leaves no trace: no id, address, name or size,
   * wherever its address sits in a block's or a mark's settings and whatever host it names (attachment-addresses.ts).
   */
  const sanitize = (link: PublicLink, root: ProseMirrorNode): ProseMirrorNode => {
    const addresses = new Map<string, AttachmentAddress[]>();
    const addressOf = (value: string) => {
      let found = addresses.get(value);
      if (found === undefined) addresses.set(value, (found = attachmentAddresses(value, app.config.appUrl)));
      return found;
    };
    // First every file the page names, so that they are looked up in one go.
    const named = new Set<string>();
    const gather = (value: unknown): void => {
      if (typeof value === "string") {
        for (const address of addressOf(value)) named.add(address.id);
      } else if (Array.isArray(value)) {
        for (const entry of value) if (entry && (typeof entry === "string" || typeof entry === "object")) gather(entry);
      } else if (value && typeof value === "object") {
        for (const key in value) gather((value as Record<string, unknown>)[key]);
      }
    };
    const visit = (node: ProseMirrorNode) => {
      if (node.type === "fileQuote" && typeof node.attrs?.attachmentId === "string") named.add(node.attrs.attachmentId);
      if (node.attrs) gather(node.attrs);
      for (const mark of node.marks ?? []) if (mark.attrs) gather(mark.attrs);
      for (const child of node.content ?? []) visit(child);
    };
    visit(root);
    // By lower-case id: served only if every file of that name in any letter case is (ids are lower case anyway).
    const found = new Map<string, { id: string; served: boolean }>();
    const learn = (files: Map<string, boolean>) => {
      for (const [id, served] of files) {
        const known = found.get(id.toLowerCase());
        if (!known || (known.served && !served)) found.set(id.toLowerCase(), { id, served });
      }
    };
    learn(servedFiles(link, named));
    const lookup = (written: string) => {
      // Anything not gathered above (none is expected) is looked up on its own.
      if (!named.has(written)) {
        named.add(written);
        learn(servedFiles(link, [written]));
      }
      return found.get(written.toLowerCase()) ?? null;
    };
    /**
     * What a value becomes in the published page. Decided by the file's id, whatever host the address names: an id of
     * no file of this server leaves the value as it is (ordinary text, another site's address); a file the link serves
     * gets its public address; any other file of this server is left out (null). So a foreign site's address with the
     * same path shape and the id of a real, unserved file of this server is left out too: ids are random, so such an
     * address is in fact a reference to this server.
     */
    const seen = new Map<string, string | null>();
    const publicFile = (value: string): string | null => {
      let result = seen.get(value);
      if (result === undefined) {
        // Any file of this server it names that the link doesn't serve: left out. Otherwise, the first one it serves.
        const files = addressOf(value).flatMap((address) => {
          const file = lookup(address.id);
          return file ? [{ ...file, address }] : [];
        });
        const served = files.every((file) => file.served) ? files[0] : undefined;
        result = !files.length ? value : served ? `/api/public/${link.token}/attachments/${served.id}${served.address.search}${served.address.hash}` : null;
        seen.set(value, result);
      }
      return result;
    };
    const unserved = (value: unknown) => typeof value === "string" && publicFile(value) === null;
    /**
     * Every string of a block's or a mark's settings, at any depth: addresses of files rewritten, or dropped (from a
     * list) and null (elsewhere). Only what changes is copied; numbers, such as a drawing's points, are skipped.
     */
    const scrub = (value: unknown): unknown => {
      if (typeof value === "string") return publicFile(value);
      if (!value || typeof value !== "object") return value;
      if (Array.isArray(value)) {
        let copy: unknown[] | undefined;
        for (let i = 0; i < value.length; i++) {
          const entry: unknown = value[i];
          const next = entry && (typeof entry === "string" || typeof entry === "object") ? scrub(entry) : entry;
          if (next !== entry) copy ??= value.slice(0, i);
          if (copy && next !== null) copy.push(next);
          else if (copy && entry === null) copy.push(entry);
        }
        return copy ?? value;
      }
      let copy: Record<string, unknown> | undefined;
      for (const key in value) {
        const entry = (value as Record<string, unknown>)[key];
        if (!entry || (typeof entry !== "string" && typeof entry !== "object")) continue;
        const next = scrub(entry);
        if (next !== entry) (copy ??= { ...value })[key] = next;
      }
      return copy ?? value;
    };

    // The titles of the pages the link publishes, looked up in one go. Its visitors don't learn those of any other.
    const linked = [...documentPageReferenceIds(root)].filter((id) => inScope(link, id));
    const titles = pageTitlesOf(db, linked);

    const walk = (node: ProseMirrorNode): ProseMirrorNode => {
      if (node.type === "fileQuote" && typeof node.attrs?.attachmentId === "string" && lookup(node.attrs.attachmentId)?.served === false)
        return { type: "paragraph" };
      // A file block of a file the link doesn't serve would still give its name and size.
      if (node.type === "fileAttachment" && unserved(node.attrs?.url)) return { type: "paragraph" };
      const out: ProseMirrorNode = { ...node };
      let attrs = node.attrs ? { ...node.attrs } : undefined;
      if (attrs && node.type === "databaseBlock" && (typeof attrs.pageId !== "string" || !inScope(link, attrs.pageId))) attrs.pageId = null;
      // Calendars only show the databases the link already publishes.
      if (attrs && node.type === "calendarBlock") attrs.sources = calendarSources(attrs.sources).flatMap((s) => publicSource(link, s) ?? []);
      if (attrs && (node.type === "pageLink" || node.type === "pageMention")) {
        const title = titles.get(attrs.pageId as string);
        Object.assign(attrs, title === undefined ? { pageId: null, title: t("page.private") } : { title });
      }
      // What buttons do (databases, webhooks) is not published: they show without it, and do nothing.
      if (attrs && node.type === "buttonBlock") attrs.config = { label: (attrs.config as { label?: string } | undefined)?.label ?? "", steps: [], form: null };
      // Who set a reminder, and when, is nobody else's business.
      if (attrs && node.type === "dateMention") Object.assign(attrs, { reminder: null, remindAt: null, remindUser: null });
      // A card for a file the link doesn't serve goes; the other cards' files are served through the link.
      if (attrs && node.type === "linkCards") attrs.cards = linkCards(attrs.cards).filter((c) => !unserved(c.href));
      if (attrs && "databaseId" in attrs) Object.assign(attrs, { databaseId: null, viewId: null });
      if (attrs) {
        // Images, videos, carousels, cards, chips…: files are served through the link, or left out.
        attrs = scrub(attrs) as Record<string, unknown>;
        // A link chip keeps its name, not where it led.
        if (node.type === "linkChip" && attrs.href === null && node.attrs?.href !== null) attrs.href = "";
        out.attrs = attrs;
      }
      // A text link to a file the link doesn't serve keeps its text.
      if (node.marks) {
        let changed = false;
        const marks = node.marks.flatMap((m) => {
          const markAttrs = m.attrs && (scrub(m.attrs) as Record<string, unknown>);
          if (markAttrs === m.attrs) return [m];
          changed = true;
          return m.type === "link" && markAttrs!.href === null ? [] : [{ ...m, attrs: markAttrs }];
        });
        if (changed && marks.length) out.marks = marks;
        else if (changed) delete out.marks;
      }
      if (node.content) out.content = node.content.map(walk);
      return out;
    };
    return walk(root);
  };

  const emptyLine = ({ type, content }: ProseMirrorNode) => type === "paragraph" && !content?.length;
  /** The content of a page the link publishes and, of a row, its cells and how its page is arranged. */
  const published = (link: PublicLink, p: typeof pages.$inferSelect) => {
    const typed = isTypedPage(p);
    const content = !typed && p.contentJson ? sanitize(link, publication(link).contentOf(p.contentJson as ProseMirrorNode)) : null;
    const text = !!content?.content?.some((node) => !emptyLine(node));
    return {
      times: tellsTimes(link, p.id),
      ofRow: p.kind === "row" && p.parentId ? publication(link).rowPage(p.parentId, p, { typed, text }) : null,
      content,
      // Of the links that are left in it: those to pages the link doesn't publish name none any more.
      items: content ? publication(link).itemMarks(documentPageReferenceIds(content)) : {},
    };
  };
  const publicPage = async (link: PublicLink, p: typeof pages.$inferSelect, { ofRow, content, items, times }: ReturnType<typeof published>) => {
    const filePage = resolvePageType(p.kind, p.pageType) === "file";
    const original = filePage ? filePageOriginal(db, p.id) : undefined;
    // The frame only offers a PDF that the file route can serve: the stored bytes may be gone (a damaged or partial restore).
    const stored = original
      ? await fileStore(app.config.dataDir)
          .size(original.id)
          .catch(() => null)
      : null;
    const file = original && stored === original.size ? original : undefined;
    const body: PublicFileBody | undefined = file
      ? {
          pageType: "file",
          filename: file.filename,
          mimeType: file.mimeType,
          size: file.size,
          ...(file.pageCount !== null ? { pageCount: file.pageCount } : {}),
          url: `/api/public/${link.token}/pages/${p.id}/file`,
        }
      : undefined;
    const cover = ofRow?.cover === false ? null : publicCover(link, p.cover, filePage);
    // Of a row, its place among the others isn't published, nor when it changed unless a column may say so.
    const quiet = p.kind === "row" && !link.wholeDatabases;
    return {
      ...toSummary(p),
      ...(quiet && { position: 0 }),
      updatedAt: !times ? "" : p.updatedAt.toISOString(),
      description: p.description,
      fullWidth: p.fullWidth,
      propertiesView: p.propertiesView,
      cover,
      coverPosition: cover ? p.coverPosition : 50,
      coverCredit: cover ? (p.coverCredit ?? null) : null,
      content,
      items,
      embeds: content ? app.plugins.publishedEmbeds(content) : [],
      row: ofRow?.row ?? null,
      ...(ofRow && { layout: ofRow.layout }),
      ...(body && { body }),
    };
  };

  app.get<{ Params: { token: string } }>("/:token", async (req, reply) =>
    visit(req, reply, "pages", (link) => {
      const root = getPageMeta(db, link.pageId)!;
      const subpages = link.includeSubpages
        ? treePages(listDescendants(db, root.id))
            .filter((page) => page.workspaceId === root.workspaceId || publication(link).allows(page.workspaceId))
            .map(toSummary)
        : [];
      return { root: { ...toSummary(root), parentId: null, position: 0 }, pages: subpages };
    }),
  );

  app.get<{ Params: { token: string; pageId: string } }>("/:token/pages/:pageId", async (req, reply) => {
    const { pageId } = req.params;
    const { link, page, shown } = await visit(req, reply, `page ${pageId}`, (link) => {
      if (!inScope(link, pageId)) throw notFound();
      const page = db.select().from(pages).where(eq(pages.id, pageId)).get();
      if (!page) throw notFound();
      return { link, page, shown: published(link, page) };
    });
    if (resolvePageType(page.kind, page.pageType) === "file") reply.header("cache-control", "private, no-store");
    return { page: await publicPage(link, page, shown) };
  });

  app.get<{ Params: { token: string; pageId: string } }>("/:token/pages/:pageId/file", async (req, reply) => {
    reply.header("cache-control", "private, no-store");
    const { pageId } = req.params;
    const file = await visitFile(req, reply, (link) => {
      if (!inScope(link, pageId)) throw notFound();
      const page = getPageMeta(db, pageId);
      if (!page || resolvePageType(page.kind, page.pageType) !== "file") throw notFound();
      return filePageOriginal(db, page.id);
    });
    if (!file) throw notFound();
    return sendAttachment(reply, app.config.dataDir, file, { range: req.headers.range, noStore: true });
  });

  // Read-only database. Names of people are not published.
  // `page` and `block`: shown in a linked view, with that block's views (the database's own until it has some).
  app.get<{ Params: { token: string; id: string }; Querystring: { page?: string; block?: string } }>("/:token/databases/:id", async (req, reply) => {
    const { id } = req.params;
    const owner = req.query.page && req.query.block ? { pageId: req.query.page, blockId: req.query.block } : null;
    const json = await visit(req, reply, JSON.stringify(["database", id, owner]), (link) => {
      if (!inScope(link, id)) throw notFound();
      const meta = getPageMeta(db, id);
      if (!meta || meta.kind !== "database") throw notFound();
      return JSON.stringify({ database: publication(link).database(meta, owner) });
    });
    return sendJson(reply, json);
  });

  app.get<{ Params: { token: string; id: string }; Querystring: { w?: string } }>("/:token/attachments/:id", async (req, reply) => {
    const { id } = req.params;
    const { link, a } = await visitFile(req, reply, (link) => ({ link, a: servedAttachment(link, id) }));
    if (!a) throw notFound();
    // Said again as the answer leaves: a file or a resized image sets a header of its own.
    const noStore = isProtected(link);
    if (noStore) markManaged(req);
    const width = imageWidth(req.query.w);
    if (width && (await sendImageVariant(reply, app.config.dataDir, a, width))) return reply;
    // A bucket's own answer would say nothing about keeping the file, and its link outlive the public one: a protected
    // link's files are sent by the server.
    return sendAttachment(reply, app.config.dataDir, a, { range: req.headers.range, fetchMode: fetchModeOf(req), noStore });
  });
};
