import { createHmac } from "node:crypto";
import {
  hasDocumentBody,
  MOBILE_ASSET_DOWNLOADS_PER_MINUTE,
  mobileCommentFileQuery,
  mobileCommentPeopleQuery,
  mobilePersonalChanges,
  mobilePersonalCommentHeads,
  mobilePersonalCommentPage,
  mobilePersonalCommandBatch,
  mobilePersonalSnapshot,
  mobileTaskAssigneeDirectoryQuery,
  mobileTimerRequest,
  t,
} from "@nibloft/shared";
import type { FastifyReply, FastifyRequest } from "fastify";
import type { DbLike } from "../../db/index.js";
import { HttpError, isNotModified, notFound, parseBody } from "../../http.js";
import { assertUnlocked } from "../../locks.js";
import { requirePageRole } from "../../permissions.js";
import { requirePlugins } from "../../plugins.js";
import { commentPageAccess } from "../../routes/comments.js";
import { dispatchStandardRowCreation } from "../../standard-row-creation.js";
import { recheckMobileAccess, type MobileRouteScope } from "../access.js";
import { catalogClockQuery, CatalogCheckpointUnavailable, observeMobileWatermark, type CatalogClock } from "../changes/generation.js";
import { assertCommandGeneration } from "../commands/generation.js";
import { commandEffects } from "../commands/effects.js";
import { createScopedCommandStore } from "../commands/store.js";
import type { MobileArea } from "../index.js";
import { sendDeviceCommentFile } from "./comment-file.js";
import { personalCommentHeads, personalCommentPage } from "./comment-pages.js";
import { encodeCommentReceipt } from "./comment-commands.js";
import { personalHandlers, personalReplay, publishLiveTasks } from "./commands.js";
import { deviceFeatureSpaces } from "./space-features.js";
import { personalSequence } from "./generation.js";
import { createPersonalStream } from "./stream.js";
import { taskMentionDirectory } from "./task-assignees.js";
import { checkTimerReplay, readTimer, withTimerLog, type TimerLogWrite } from "./timer.js";

const prefix = "/v1/personal";
function accountScope(method: "GET" | "POST" | "PUT" | "DELETE", route: string, timerPath?: string): { mobileScopes: MobileRouteScope[] } {
  return {
    mobileScopes: [
      {
        credentials: "device",
        methods: [method],
        kind: "account",
        target: "self",
        minimum: method === "GET" ? "viewer" : "full",
        guests: { method, route },
        ...(timerPath && { nonResourceParams: Object.fromEntries([...timerPath.matchAll(/:([a-zA-Z]+)/g)].map((match) => [match[1]!, "timer"])) }),
      },
    ],
  };
}

function authorize(tx: DbLike, req: FastifyRequest) {
  recheckMobileAccess(tx, req);
  return req.mobilePrincipal!;
}

function respond(reply: FastifyReply, run: () => unknown) {
  try {
    return run();
  } catch (error) {
    if (error instanceof CatalogCheckpointUnavailable) {
      reply.header("retry-after", "5");
      throw new HttpError(503, "personal_checkpoint_unavailable", t("error.mobilePersonalReset"));
    }
    if (error instanceof HttpError && error.statusCode === 429) reply.header("retry-after", "60");
    throw error;
  }
}

export const mobileArea: MobileArea = {
  describe: (app) => {
    const timer = !!app.plugins.mobileTimer();
    return {
      operations: {
        personal: {
          tasks: true,
          taskSetDueDate: true,
          taskSetAssignees: true,
          taskAssigneeDirectory: true,
          savedSearches: true,
          reminders: true,
          comments: true,
          commentPages: true,
          commentWrites: true,
          commentFormats: true,
          commentReactions: true,
          commentFiles: true,
          commentFileWrites: true,
          notifications: true,
          notices: true,
          watchedViews: true,
          timer,
          timerSync: timer,
          timerTracking: timer,
          timerLogRenewal: timer,
          timerLogReuseNotice: timer,
          timerLogDestination: timer,
          reminderBadge: true,
          spaceFeatures: true,
        },
      },
    };
  },
  routes: async (app) => {
    const { db } = app;
    const secret = app.config.appSecret;
    const stream = createPersonalStream(db, secret, (tx, userId) => app.plugins.mobileTimer(userId, tx), (tx, userId) =>
      deviceFeatureSpaces(tx, app.spaceFeatures, userId),
    );
    const effects = commandEffects(app);
    const clock = db.$client.prepare<[], CatalogClock>(catalogClockQuery);
    const newBatchLimit = app.rateLimit({
      max: 12,
      timeWindow: "1 minute",
      keyGenerator: (req) => req.mobilePrincipal!.sessionId,
      errorResponseBuilder: () => new HttpError(429, "too_many_requests", t("error.tooManyRequests")),
    });

    app.post(
      prefix + "/snapshot",
      {
        bodyLimit: 1024,
        config: accountScope("POST", "/api/comments/notifications/read"),
      },
      async (req, reply) => {
        reply.header("cache-control", "private, no-store");
        const input = parseBody(mobilePersonalSnapshot, req.body ?? {});
        if (!input.cursor) await newBatchLimit.call(app, req, reply);
        return respond(reply, () => stream("snapshot", (tx) => authorize(tx, req), input));
      },
    );

    app.post(
      prefix + "/changes",
      {
        bodyLimit: 700 * 1024,
        config: accountScope("POST", "/api/comments/notifications/read"),
      },
      async (req, reply) => {
        reply.header("cache-control", "private, no-store");
        const input = parseBody(mobilePersonalChanges, req.body);
        if (input.baseline !== undefined) await newBatchLimit.call(app, req, reply);
        return respond(reply, () => stream("changes", (tx) => authorize(tx, req), input));
      },
    );

    app.post(
      prefix + "/comments/pages",
      {
        bodyLimit: 16 * 1024,
        config: accountScope("POST", "/api/comments/notifications/read"),
      },
      async (req, reply) => {
        const body = parseBody(mobilePersonalCommentHeads, req.body);
        const result = db.transaction((tx) => personalCommentHeads(tx, authorize(tx, req), body, secret));
        return publishCheckpoint(reply, result);
      },
    );
    app.get(
      prefix + "/tasks/assignees",
      {
        exposeHeadRoute: false,
        // A document task can belong to a page or a database row. Resolve the live grant before listing candidates.
        config: accountScope("GET", "/api/users"),
      },
      async (req, reply) => {
        const { pageId } = parseBody(mobileTaskAssigneeDirectoryQuery, req.query);
        const directory = db.transaction((tx) => {
          const { user, sessionId } = authorize(tx, req);
          const { page } = requirePageRole(tx, user.id, pageId, "editor");
          if (!hasDocumentBody(page) || page.template) throw notFound();
          assertUnlocked(page);
          const { people, groups } = taskMentionDirectory(tx, user);
          const revision = directoryRevision(["task-assignee-directory", sessionId, user.id, user.role, pageId, page.createdAt, people, groups]);
          return { revision, users: people, groups };
        });
        return sendDirectory(reply, directory);
      },
    );
    app.get(
      prefix + "/comments/people",
      { exposeHeadRoute: false, config: accountScope("GET", "/api/users") },
      async (req, reply) => {
        const { pageId } = parseBody(mobileCommentPeopleQuery, req.query);
        const directory = db.transaction((tx) => {
          const { user, sessionId } = authorize(tx, req);
          const { page } = commentPageAccess(tx, user.id, pageId, true);
          const { people } = taskMentionDirectory(tx, user);
          return { revision: directoryRevision(["comment-people", sessionId, user.id, user.role, pageId, page.createdAt, people]), users: people };
        });
        return sendDirectory(reply, directory);
      },
    );
    function directoryRevision(of: unknown[]) {
      return createHmac("sha256", secret).update(JSON.stringify(of)).digest("base64url");
    }
    function sendDirectory<T extends { revision: string }>(reply: FastifyReply, directory: T) {
      reply.header("cache-control", "private, no-cache").header("vary", "authorization");
      return isNotModified(reply, `"${directory.revision}"`) ? reply.send() : directory;
    }

    app.get(
      prefix + "/comments/page",
      {
        exposeHeadRoute: false,
        config: accountScope("GET", "/api/pages/:pageId/comments"),
      },
      async (req, reply) => {
        const query = parseBody(mobilePersonalCommentPage, req.query);
        const result = db.transaction((tx) => personalCommentPage(tx, authorize(tx, req), query, secret));
        return publishCheckpoint(reply, result);
      },
    );

    app.get(
      prefix + "/comments/file",
      {
        exposeHeadRoute: false,
        config: {
          ...accountScope("GET", "/api/comments/files/:id"),
          rateLimit: {
            max: MOBILE_ASSET_DOWNLOADS_PER_MINUTE,
            timeWindow: "1 minute",
            hook: "preHandler",
            keyGenerator: (req) => req.mobilePrincipal!.sessionId,
            errorResponseBuilder: () => new HttpError(429, "too_many_requests", t("error.tooManyRequests")),
          },
        },
      },
      (req, reply) => sendDeviceCommentFile(reply, app, parseBody(mobileCommentFileQuery, req.query), (tx) => authorize(tx, req).user.id),
    );

    function publishCheckpoint(reply: FastifyReply, result: unknown) {
      return respond(reply, () => {
        observeMobileWatermark(db, clock.get()!, personalSequence(db.$client));
        return result;
      });
    }

    async function apply(
      req: FastifyRequest,
      reply: FastifyReply,
      batch: ReturnType<typeof mobilePersonalCommandBatch.parse>,
      input: unknown[],
      retryLog = false,
    ) {
      const updates: Parameters<typeof publishLiveTasks>[1] = [];
      const loading = batch.commands.flatMap((command) => {
        if (command.type !== "task.check" && command.type !== "task.setDueDate" && command.type !== "task.setAssignees") return [];
        const pending = app.collab.loadingDocuments.get(command.payload.pageId);
        return pending ? [pending] : [];
      });
      if (loading.length) await Promise.allSettled(loading);
      const first = batch.commands[0];
      const isTimer = first?.type.startsWith("timer.");
      const authorizeCommand = (tx: DbLike) => {
        const principal = authorize(tx, req);
        // Policy refusals are temporary. Stop before S06 reads or records any receipt.
        if (isTimer) requirePlugins(tx, { kind: "account", id: principal.user.id });
        return principal;
      };
      const execute = (writeLog?: TimerLogWrite) => {
        const store = createScopedCommandStore(db, secret, personalHandlers(app, updates, writeLog), {
          replay: personalReplay(app),
          encode: encodeCommentReceipt,
          accountSavedSearches: true,
          retryRefusal: (command, reason) =>
            retryLog && command.type === "timer.log" && (
              ["no_permission", "locked", "target_deleted", "target_trashed", "validation"].includes(reason) ||
              (reason === "definition_edited" && command.payload.input.destination !== undefined)
            ),
        });
        return store.execute(
          batch,
          (tx) => {
            const { user, sessionId } = authorizeCommand(tx);
            return { userId: user.id, sessionId };
          },
          Date.now(),
          input,
        );
      };
      const isLog = first?.type === "timer.log";
      let recorded;
      if (isLog) {
        const { user } = db.transaction((tx) => {
          const principal = authorizeCommand(tx);
          assertCommandGeneration(tx, batch.incarnation);
          return principal;
        });
        recorded = await withTimerLog(app, user.id, first, execute);
      } else {
        recorded = app.liveEvents.routeRowCreationSeparately(execute);
      }
      const { applied, result } = recorded;
      publishLiveTasks(app, updates);
      if (applied) {
        const tasks = [effects.wake()];
        if (isLog) tasks.push(dispatchStandardRowCreation(app, req));
        await Promise.race([Promise.all(tasks), new Promise((resolve) => setTimeout(resolve, 2000).unref())]);
      }
      if (isTimer) {
        db.transaction((tx) => {
          const { user } = authorizeCommand(tx);
          if (isLog && result.outcomes[0]?.outcome === "applied") checkTimerReplay(app, tx, { userId: user.id }, first);
        });
      }
      return publishCheckpoint(reply, result);
    }

    app.post(
      prefix + "/commands",
      {
        bodyLimit: 256 * 1024,
        config: accountScope("POST", "/api/comments/threads/:threadId/replies"),
      },
      async (req, reply) => {
        const batch = parseBody(mobilePersonalCommandBatch, req.body);
        if (batch.commands.some((command) => command.type.startsWith("timer."))) throw new HttpError(400, "invalid_input", t("error.invalidInput"));
        return apply(req, reply, batch, (req.body as { commands: unknown[] }).commands);
      },
    );

    app.get(
      prefix + "/timer/state",
      {
        exposeHeadRoute: false,
        config: accountScope("GET", "/api/plugins/:id/*"),
      },
      async (req, reply) => {
        reply.header("cache-control", "private, no-store");
        return db.transaction((tx) => readTimer(app, tx, authorize(tx, req).user.id));
      },
    );

    for (const [method, suffix] of [
      ["GET", "/trackers"],
      ["PUT", "/trackers/:id"],
      ["DELETE", "/trackers/:id"],
      ["GET", "/databases"],
      ["GET", "/databases/:id/columns"],
      ["POST", "/databases/:id/columns"],
      ["GET", "/context/:databaseId"],
      ["GET", "/trackers/:id/options/:propertyId"],
      ["POST", "/trackers/:id/options/:propertyId"],
      ["GET", "/trackers/:id/totals"],
      ["GET", "/trackers/:id/history"],
      ["DELETE", "/log/:rowId"],
      ["GET", "/template-spaces"],
      ["POST", "/templates/:kind"],
    ] as const) {
      app.route({
        method,
        url: prefix + "/timer" + suffix,
        exposeHeadRoute: false,
        bodyLimit: 256 * 1024,
        config: accountScope(method, "/api/plugins/:id/*", suffix),
        async handler(req, reply) {
          reply.header("cache-control", "private, no-store");
          const recheck = () => authorize(db, req);
          const { user } = recheck();
          requirePlugins(db, { kind: "account", id: user.id });
          if (!app.plugins.mobileTimer(user.id)) throw notFound();
          const params = req.params as Record<string, string>;
          const path = suffix.replace(/:([a-zA-Z]+)/g, (_, key) => encodeURIComponent(params[key]!));
          return app.plugins.handle("timer", path, req, reply, recheck);
        },
      });
    }

    for (const operation of ["start", "stop", "log", "pause", "resume", "prefs"] as const) {
      app.post(
        prefix + "/timer/" + operation,
        {
          bodyLimit: 24 * 1024,
          config: accountScope("POST", "/api/plugins/:id/*"),
        },
        async (req, reply) => {
          reply.header("cache-control", "private, no-store");
          const parsed = mobileTimerRequest[operation].safeParse(req.body);
          if (!parsed.success) throw new HttpError(400, "invalid_input", t("error.invalidInput"));
          const { incarnation, command } = parsed.data;
          const input = (req.body as { command: unknown }).command;
          return apply(req, reply, { incarnation, commands: [command] }, [input], "retry" in parsed.data && parsed.data.retry === true);
        },
      );
    }
  },
};
