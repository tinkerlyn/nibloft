import { t } from "@nibloft/shared";
import type { FastifyInstance, FastifyReply } from "fastify";
import { HttpError } from "../../http.js";

const WINDOW_MS = 60_000;
const BYTES_PER_UNIT = 512 * 1024;
const SESSION_UNITS = 32;
const ACCOUNT_UNITS = 64;

type Usage = Map<string, { until: number; units: number }>;

function currentWindow(usage: Usage, id: string, now: number) {
  const previous = usage.get(id);
  return previous && previous.until > now ? previous : { until: now + WINDOW_MS, units: 0 };
}

/** Covers full-document work even when the incoming update is small. */
export function documentWriteBudget(app: FastifyInstance) {
  const sessions: Usage = new Map();
  const accounts: Usage = new Map();
  const cleanup = setInterval(() => {
    const now = Date.now();
    for (const usage of [sessions, accounts]) {
      for (const [id, window] of usage) if (window.until <= now) usage.delete(id);
    }
  }, WINDOW_MS).unref();
  app.addHook("onClose", async () => clearInterval(cleanup));

  return (account: string, session: string, bytes: number, reply: FastifyReply) => {
    const now = Date.now();
    const units = Math.max(1, Math.ceil(bytes / BYTES_PER_UNIT));
    const device = currentWindow(sessions, session, now);
    const owner = currentWindow(accounts, account, now);
    const retryAt = Math.max(device.units + units > SESSION_UNITS ? device.until : now, owner.units + units > ACCOUNT_UNITS ? owner.until : now);
    if (retryAt > now) {
      reply.header("retry-after", Math.ceil((retryAt - now) / 1000));
      throw new HttpError(429, "too_many_requests", t("error.tooManyRequests"));
    }
    device.units += units;
    owner.units += units;
    sessions.set(session, device);
    accounts.set(account, owner);
  };
}
