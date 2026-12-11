import {
  mobilePersonalChanges,
  mobilePersonalCommentHeads,
  mobilePersonalCommentPage,
  mobilePersonalCommandBatch,
  mobilePersonalSnapshot,
  mobileTimerRequest,
  t,
} from "@nibloft/shared";
import type { FastifyReply, FastifyRequest } from "fastify";
import type { DbLike } from "../../db/index.js";
import { HttpError, parseBody } from "../../http.js";
import { dispatchStandardRowCreation } from "../../standard-row-creation.js";
import { recheckMobileAccess, type MobileRouteScope } from "../access.js";
import { catalogClockQuery, CatalogCheckpointUnavailable, observeMobileWatermark, type CatalogClock } from "../changes/generation.js";
import { assertCommandGeneration } from "../commands/generation.js";
import { commandEffects } from "../commands/effects.js";
import { createScopedCommandStore } from "../commands/store.js";
import type { MobileArea } from "../index.js";
import { personalCommentHeads, personalCommentPage } from "./comment-pages.js";
import { encodeCommentReceipt } from "./comment-commands.js";
import { personalHandlers, personalReplay, publishLiveTasks } from "./commands.js";
import { personalSequence } from "./generation.js";
import { createPersonalStream } from "./stream.js";
import { readTimer, withTimerLog, type TimerLogWrite } from "./timer.js";

export { personalEventRecipients } from "./recipients.js";

const prefix = "/v1/personal";
function accountScope(method: "GET" | "POST", route: string): { mobileScopes: MobileRouteScope[] } {
  return {
    mobileScopes: [
      { credentials: "device", methods: [method], kind: "account", target: "self", minimum: method === "GET" ? "viewer" : "full", guests: { method, route } },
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
          reminders: true,
          comments: true,
          commentPages: true,
          commentWrites: true,
          notifications: true,
          timer,
          timerSync: timer,
          reminderBadge: true,
        },
      },
    };
  },
  routes: async (app) => {
    const { db } = app;
    const secret = app.config.appSecret;
    const stream = createPersonalStream(db, secret, () => app.plugins.mobileTimer());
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
        const input = parseBody(mobilePersonalSnapshot, req.body ?? {});
        if (!input.cursor) await newBatchLimit.call(app, req, reply);
        return respond(reply, () => stream("snapshot", (tx) => authorize(tx, req), input));
      },
    );

    app.post(
      prefix + "/changes",
      {
        bodyLimit: 684 * 1024,
        config: accountScope("POST", "/api/comments/notifications/read"),
      },
      async (req, reply) => {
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

    function publishCheckpoint(reply: FastifyReply, result: unknown) {
      return respond(reply, () => {
        observeMobileWatermark(db, clock.get()!, personalSequence(db.$client));
        return result;
      });
    }

    async function apply(req: FastifyRequest, reply: FastifyReply, batch: ReturnType<typeof mobilePersonalCommandBatch.parse>, input: unknown[]) {
      const updates: Parameters<typeof publishLiveTasks>[1] = [];
      const execute = (writeLog?: TimerLogWrite) => {
        const store = createScopedCommandStore(db, secret, personalHandlers(app, updates, writeLog), { replay: personalReplay(app), encode: encodeCommentReceipt });
        return store.execute(
          batch,
          (tx) => {
            const { user, sessionId } = authorize(tx, req);
            return { userId: user.id, sessionId };
          },
          Date.now(),
          input,
        );
      };
      const first = batch.commands[0];
      const isLog = first?.type === "timer.log";
      let recorded;
      if (isLog) {
        const { user } = db.transaction((tx) => {
          const principal = authorize(tx, req);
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
      async (req) => db.transaction((tx) => readTimer(app, tx, authorize(tx, req).user.id)),
    );

    for (const operation of ["start", "stop", "log", "pause", "resume", "prefs"] as const) {
      app.post(
        prefix + "/timer/" + operation,
        {
          bodyLimit: 24 * 1024,
          config: accountScope("POST", "/api/plugins/:id/*"),
        },
        async (req, reply) => {
          const parsed = mobileTimerRequest[operation].safeParse(req.body);
          if (!parsed.success) throw new HttpError(400, "invalid_input", t("error.invalidInput"));
          const { incarnation, command } = parsed.data;
          const input = (req.body as { command: unknown }).command;
          return apply(req, reply, { incarnation, commands: [command] }, [input]);
        },
      );
    }
  },
};
