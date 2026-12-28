import { createHash, createHmac, randomBytes } from "node:crypto";
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from "fastify";
import { and, eq, isNull } from "drizzle-orm";
import { z } from "zod";
import { buttonConfigSchema, publicLinkProtectionInput, publicLinkUnlockInput, runButtonInput, t, type ButtonConfig } from "@nibloft/shared";
import { forbidden, HttpError, notFound, parseBody, requireUser } from "../http.js";
import { actingAs, findButtonBlock, requestRunner, resolveButton, runButton } from "../buttons.js";
import { withChangeOrigin } from "../change-context.js";
import type { Collab } from "../collab.js";
import type { DbLike } from "../db/index.js";
import { pages, publicForms, users } from "../db/schema.js";
import { listProperties } from "../databases.js";
import { getPageMeta } from "../pages.js";
import { getChain, isTrashed, requirePageRole } from "../permissions.js";
import { guestsAllowed, isGuest } from "../guests.js";
import { sharingAudit, sharingReceipt, sharingWrite } from "../mobile/parity/sharing/write.js";
import { verifyPassword } from "../auth/password.js";
import { isExpired, protectionInfo, protectionUpdate, requireOpen, setUnlockCookie, tooManyAttempts, UNLOCK_ATTEMPTS_PER_MINUTE } from "../public-access.js";
import { minuteLimiter } from "../rate-limit.js";
import { secretKey } from "../secrets.js";
import { featureAllowed, featureSetting, noStoreWhileManaged, publicFormsOff, publicUnavailable, requireFeature } from "../sharing-policy.js";

const blockInput = z.object({ pageId: z.string().min(1), blockId: z.string().min(1) });
const publishInput = blockInput.extend(publicLinkProtectionInput.shape).extend({ publish: buttonConfigSchema.optional() });
const submitInput = runButtonInput.omit({ source: true }).extend({ revision: z.string().max(43).optional() });

/** Hash the reviewed settings, preserving the order of steps and fields. */
function configHash(config: ButtonConfig) {
  const json = JSON.stringify(config, (_, value) =>
    value && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(
          Object.keys(value)
            .sort()
            .map((key) => [key, value[key]]),
        )
      : value,
  );
  return createHash("sha256").update(json).digest("hex");
}

const formChanged = () => new HttpError(409, "form_changed", t("publicForm.changed"));

/** The databases a form writes to, including those updated through two-way relations. */
function* formTargets(db: DbLike, config: ButtonConfig): Generator<string> {
  for (const step of config.steps) {
    if (step.type !== "add_row") continue;
    yield step.databaseId;
    const database = getPageMeta(db, step.databaseId);
    if (!database) continue;
    const defaults = database.defaultTemplateId
      ? db
          .select({ props: pages.props })
          .from(pages)
          .where(
            and(
              eq(pages.id, database.defaultTemplateId),
              eq(pages.parentId, database.id),
              eq(pages.kind, "row"),
              eq(pages.template, true),
              isNull(pages.deletedAt),
            ),
          )
          .get()?.props
      : null;
    for (const prop of listProperties(db, database.id)) {
      if (prop.type !== "relation" || !prop.config.twinPropertyId || !prop.config.databaseId) continue;
      if (Object.hasOwn(step.values, prop.id) || defaults?.[prop.id]) yield prop.config.databaseId;
    }
  }
}

/** Check all write destinations before the first step. */
function requireFormTargets(db: DbLike, userId: string, config: ButtonConfig) {
  for (const id of formTargets(db, config)) {
    if (requirePageRole(db, userId, id, "editor").page.kind !== "database") throw notFound();
  }
}

/** Whether the owner of every space the form writes to allows public forms, not only the owner of the form's page. */
function formTargetsAllowed(db: DbLike, config: ButtonConfig) {
  const spaces = new Set<string>();
  for (const id of formTargets(db, config)) {
    const database = getPageMeta(db, id);
    if (database) spaces.add(database.workspaceId);
  }
  return [...spaces].every((workspaceId) => featureAllowed(db, workspaceId, "publicForms"));
}

/** The settings of a form as they were reviewed when it was published; null when they are gone or have changed since. */
function publishedConfig(collab: Collab | null, db: DbLike, link: typeof publicForms.$inferSelect) {
  const config = findButtonBlock(collab, db, link.pageId, link.blockId);
  return config && link.configHash === configHash(config) ? config : null;
}

/** Buttons in pages and databases: their steps run on the server, as the person clicking. */
export const buttonRoutes: FastifyPluginAsync = async (app) => {
  const { db } = app;

  app.post("/run", { config: { rateLimit: { max: 60, timeWindow: "1 minute" } } }, async (req) => {
    const user = requireUser(req);
    const input = parseBody(runButtonInput, req.body);
    const id = input.source.kind === "block" ? input.source.blockId : input.source.propertyId;
    return withChangeOrigin({ source: "button", executor: { type: "button", id } }, () =>
      runButton(app, requestRunner(req), resolveButton(app, user, input.source), input),
    );
  });

  const findLink = (db: DbLike, pageId: string, blockId: string) =>
    db
      .select()
      .from(publicForms)
      .where(and(eq(publicForms.pageId, pageId), eq(publicForms.blockId, blockId)))
      .get();
  const linkInfo = (db: DbLike, link: typeof publicForms.$inferSelect | undefined, userId: string) => {
    if (!link) return { link: null };
    const config = findButtonBlock(app.collab, db, link.pageId, link.blockId);
    return {
      link: {
        token: link.token,
        url: `${app.config.appUrl}/f/${link.token}`,
        ...protectionInfo(link),
        stale: !config?.form || configHash(config) !== link.configHash,
        // Visitors are refused though the page's own space allows forms: another space the form writes to doesn't.
        ...(config?.form && !formTargetsAllowed(db, config) ? { formsOff: true } : {}),
        canRepublish: link.userId === userId,
      },
    };
  };

  // The public link of a button's form: people without an account fill it in, and its steps run as the link's author.
  app.get<{ Querystring: { pageId?: string; blockId?: string } }>("/public-link", async (req) => {
    const user = requireUser(req);
    const { pageId, blockId } = parseBody(blockInput, req.query);
    requirePageRole(db, user.id, pageId, "editor");
    return linkInfo(db, findLink(db, pageId, blockId), user.id);
  });

  // Publishes reviewed settings, or changes protection without publishing any changes to the button.
  app.put("/public-link", async (req, reply) => {
    const user = requireUser(req);
    const { pageId, blockId, publish, ...input } = parseBody(publishInput, req.body);
    const { page: target } = requirePageRole(db, user.id, pageId, "editor");
    // Creating, republishing or changing a public form is refused where the owner of the page's space has turned them off. Taking one back is not.
    const check = (db: DbLike) => requireFeature(db, target.workspaceId, "publicForms", publicFormsOff);
    check(db);
    const receipt = sharingReceipt<ReturnType<typeof linkInfo>>(req, reply, { pageId, minimum: "editor", check });
    const previous = receipt?.replay();
    if (previous) return previous;
    const protection = await protectionUpdate(input);
    const write = (db: DbLike) => {
      const { page } = requirePageRole(db, user.id, pageId, "editor");
      const existing = findLink(db, pageId, blockId);
      let hash: string | undefined;
      if (publish || !existing) {
        if (existing && existing.userId !== user.id) throw forbidden();
        const config = findButtonBlock(app.collab, db, pageId, blockId);
        if (!config) throw notFound();
        if (!config.form) throw new HttpError(400, "no_form", t("button.publicNeedsForm"));
        hash = configHash(config);
        if (!publish || configHash(publish) !== hash) throw new HttpError(409, "form_review_required", t("button.publicReview"));
        requireFormTargets(db, user.id, config);
        // Only once this person is known to have access to them.
        if (!formTargetsAllowed(db, config)) throw publicFormsOff();
      } else {
        const config = publishedConfig(app.collab, db, existing);
        if (config && !formTargetsAllowed(db, config)) throw publicFormsOff();
      }
      const target = { type: "form" as const, id: pageId, label: page.title };
      const facts = (l: typeof publicForms.$inferSelect) => ({
        blockId,
        password: !!l.passwordHash,
        expiresAt: l.expiresAt?.toISOString() ?? null,
        ...(hash ? { published: true } : {}),
      });
      if (existing) {
        if (!Object.keys(protection).length && (!hash || hash === existing.configHash)) return linkInfo(db, existing, user.id);
        const changed = db
          .update(publicForms)
          .set({ ...protection, configHash: hash })
          .where(eq(publicForms.token, existing.token))
          .returning()
          .get();
        sharingAudit(db, req, { action: "form.public_link_changed", target, details: facts(changed) });
        return linkInfo(db, changed, user.id);
      }
      const link = db
        .insert(publicForms)
        .values({ token: randomBytes(18).toString("base64url"), pageId, blockId, userId: user.id, configHash: hash, ...protection })
        .returning()
        .get();
      sharingAudit(db, req, { action: "form.public_link_created", target, details: facts(link) });
      return linkInfo(db, link, user.id);
    };
    return receipt ? receipt.apply(write).result : write(db);
  });

  app.delete("/public-link", async (req, reply) => {
    const user = requireUser(req);
    const { pageId, blockId } = parseBody(blockInput, req.body);
    return sharingWrite(req, reply, { pageId, minimum: "editor" }, (db) => {
      const { page } = requirePageRole(db, user.id, pageId, "editor");
      const removed = db
        .delete(publicForms)
        .where(and(eq(publicForms.pageId, pageId), eq(publicForms.blockId, blockId)))
        .run().changes;
      if (removed) sharingAudit(db, req, { action: "form.public_link_removed", target: { type: "form", id: pageId, label: page.title }, details: { blockId } });
      return { ok: true };
    });
  });
};

/** Public forms, reached by their link without an account. */
export const publicFormRoutes: FastifyPluginAsync = async (app) => {
  const { db } = app;
  const revisionKey = secretKey(app.config.appSecret, "public-form-revision");

  const markManaged = noStoreWhileManaged(app);

  const find = (req: FastifyRequest, reply: FastifyReply, token: string) => {
    const link = db.select().from(publicForms).where(eq(publicForms.token, token)).get();
    const chain = link ? getChain(db, link.pageId) : [];
    if (!link || !chain.length || isTrashed(chain)) throw publicUnavailable(req, markManaged);
    // Turned off by the owner of the form's space (also for forms made before): the same answer as for a form taken down.
    // Once a policy speaks of forms at all, what was shown before is not kept by browsers.
    const workspaceId = chain[0]!.workspaceId;
    const setting = featureSetting(db, workspaceId, "publicForms");
    if (setting !== undefined) {
      reply.header("cache-control", "private, no-store");
      markManaged(req);
    }
    if (setting === false) throw publicUnavailable(req, markManaged);
    // Also when the owner of a database it writes to has turned them off. Only for the settings that were reviewed when
    // the form was published: later ones don't run, and may name databases their author has no access to.
    const config = publishedConfig(app.collab, db, link);
    if (config && !formTargetsAllowed(db, config)) throw publicUnavailable(req, markManaged);
    return { link, config };
  };

  const attempts = minuteLimiter(UNLOCK_ATTEMPTS_PER_MINUTE);

  // The visitor types the form's password; the right one is remembered by a cookie for this form only.
  app.post<{ Params: { token: string } }>("/:token/unlock", { config: { rateLimit: { max: 30, timeWindow: "1 minute" } } }, async (req, reply) => {
    const { link } = find(req, reply, req.params.token);
    const { password } = parseBody(publicLinkUnlockInput, req.body);
    if (isExpired(link)) return requireOpen(app, req, reply, "form", link);
    if (!link.passwordHash) return { ok: true };
    if (!attempts(link.token)) throw tooManyAttempts();
    if (!(await verifyPassword(link.passwordHash, password))) throw new HttpError(403, "bad_password", t("public.badPassword"));
    setUnlockCookie(app, reply, "form", link);
    return { ok: true };
  });

  const resolve = (req: FastifyRequest<{ Params: { token: string } }>, reply: FastifyReply) => {
    const { link, config } = find(req, reply, req.params.token);
    requireOpen(app, req, reply, "form", link);
    reply.header("cache-control", "no-store");
    const author = db.select().from(users).where(eq(users.id, link.userId)).get();
    if (!author || author.disabled || (isGuest(author) && !guestsAllowed(db))) throw notFound();
    const { page } = requirePageRole(db, author.id, link.pageId, "editor");
    if (!config?.form) throw formChanged();
    requireFormTargets(db, author.id, config);
    // The browser echoes this version so a form opened before a re-publication can't run the new steps.
    const revision = createHmac("sha256", revisionKey).update(`${link.token}:${link.configHash}`).digest("base64url");
    return { link, config, form: config.form, author, page, revision };
  };

  app.get<{ Params: { token: string } }>("/:token", async (req, reply) => {
    const { config, form, page, revision } = resolve(req, reply);
    return {
      title: form.title || config.label || page.title,
      submitLabel: config.label,
      color: config.color,
      fields: form.fields,
      revision,
    };
  });

  app.post<{ Params: { token: string } }>("/:token", { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } }, async (req, reply) => {
    const { link, config, author, revision } = resolve(req, reply);
    const { revision: shown, ...input } = parseBody(submitInput, req.body);
    if (shown !== revision) throw formChanged();
    const ctx = { config, pageId: link.pageId, row: null };
    await withChangeOrigin({ source: "form", executor: { type: "button", id: link.blockId } }, () =>
      runButton(app, actingAs(author, req.headers["accept-language"]), ctx, {
        ...input,
        source: { kind: "block", pageId: link.pageId, blockId: link.blockId },
      }),
    );
    return { ok: true };
  });
};
