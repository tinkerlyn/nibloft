import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { buildApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { openDb, type Db } from "../src/db/index.js";
import { outsideReads } from "../src/formula-turns.js";
import { partialDatabases } from "../src/permissions.js";

export async function makeApp(
  prepare?: (dataDir: string) => void,
  env: Record<string, string> = {},
  extra: Pick<
    Parameters<typeof buildApp>[0],
    "pushSender" | "mobilePushTransport" | "mailSender" | "coverEndpoints" | "logger" | "spaceFeatures" | "linkProviders"
  > = {},
  db = openDb(":memory:"),
): Promise<FastifyInstance> {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "nibloft-test-"));
  prepare?.(dataDir);
  outsideReads.forbidden = true;
  const config = loadConfig({ APP_SECRET: "test-secret-0123456789", APP_URL: "http://localhost:3000", DATA_DIR: dataDir, DEMO_PAGE: "false", UPDATE_CHECK: "false", ...env });
  return buildApp({ db, config, ...extra });
}

/** Turns access to a part of a database on (it is still switched off), or off again, for the rest of a test file. */
export function usePartialDatabases(on = true) {
  partialDatabases.on = on;
}

/**
 * How often somebody's rights were read while this ran: the pages above a page, or a role in a space. These statements are
 * kept (`kept` in permissions.ts), so what is prepared meanwhile doesn't show them.
 */
export async function accessReads(db: Db, run: () => unknown): Promise<number> {
  const statement = Object.getPrototypeOf(db.$client.prepare("SELECT 1")) as { source: string; all(...params: unknown[]): unknown };
  const { all } = statement;
  let count = 0;
  statement.all = function (...params) {
    if (/WITH RECURSIVE chain\(|effective_workspace_members/.test(this.source)) count++;
    return all.apply(this, params);
  };
  try {
    await run();
    return count;
  } finally {
    statement.all = all;
  }
}

/** A tiny cookie-keeping client around app.inject. */
export class Client {
  cookie = "";
  constructor(private app: FastifyInstance) {}

  async request(method: string, url: string, body?: unknown, headers: Record<string, string> = {}): Promise<LightMyRequestResponse> {
    const res = await this.app.inject({
      method: method as "GET",
      url,
      payload: body as object,
      headers: { ...(this.cookie ? { cookie: this.cookie } : {}), ...headers },
    });
    const set = res.cookies.find((c) => c.name === "nibloft_session");
    if (set) this.cookie = set.value ? `nibloft_session=${set.value}` : "";
    return res;
  }
  get(url: string) {
    return this.request("GET", url);
  }
  post(url: string, body: unknown = {}, headers?: Record<string, string>) {
    return this.request("POST", url, body, headers);
  }
  patch(url: string, body: unknown) {
    return this.request("PATCH", url, body);
  }
  put(url: string, body: unknown) {
    return this.request("PUT", url, body);
  }
  delete(url: string) {
    return this.request("DELETE", url);
  }
  async id(): Promise<string> {
    return (await this.get("/api/auth/me")).json().user.id;
  }
  /** The space every member starts with ("Personal space"): the oldest they own, listed first until they reorder. */
  async personalWorkspace(): Promise<string> {
    return (await this.get("/api/workspaces")).json().workspaces.find((w: { role: string }) => w.role === "owner").id;
  }
  async createPage(workspaceId: string, title: string, parentId: string | null = null): Promise<string> {
    const res = await this.post("/api/pages", { workspaceId, title, parentId });
    if (res.statusCode !== 200) throw new Error(res.body);
    return res.json().page.id;
  }
}

// Most tests check French texts; i18n.test.ts covers English.
export const ADMIN = { name: "Boris", email: "boris@example.com", password: "motdepasse-admin", locale: "fr" };

export async function setupAdmin(app: FastifyInstance): Promise<Client> {
  const c = new Client(app);
  const res = await c.post("/api/setup", ADMIN);
  if (res.statusCode !== 200) throw new Error(res.body);
  return c;
}

export async function inviteUser(app: FastifyInstance, admin: Client, user: { name: string; email: string; password: string; locale?: string }) {
  const inv = await admin.post("/api/admin/invitations", { role: "member" });
  const token = inv.json().url.split("/invite/")[1];
  const c = new Client(app);
  const res = await c.post(`/api/invitations/${token}/accept`, { locale: "fr", ...user });
  if (res.statusCode !== 200) throw new Error(res.body);
  return c;
}

/** An administrator makes every feature for spaces available: its routes then ask who somebody is, instead of not being there. */
export async function offerSpaceFeatures(app: FastifyInstance, admin: Client) {
  for (const { id } of app.spaceFeatures.all) {
    const { statusCode } = await admin.patch(`/api/admin/plugins/${id}`, { enabled: true });
    if (statusCode !== 200) throw new Error(`${id} isn't available: ${statusCode}`);
  }
}
