import path from "node:path";
import type { ServerResponse } from "node:http";
import type { GitHubConnection } from "@nibloft/shared/github";
import type { WebLink } from "@nibloft/shared";
import { eq } from "drizzle-orm";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { afterEach, beforeEach, expect, vi } from "vitest";
import { makeTestTempDir, removeTestTempDirSync } from "../../../scripts/test-temp.mjs";
import { openDb, type Db } from "../src/db/index.js";
import { githubItems } from "../src/db/schema.js";
import { NOTICE_WAIT } from "../src/notices.js";
import { startFakeGitHub, TOKEN, type FakeGitHub, type FakeRepository } from "./github-fake.js";
import { Client, inviteUser, makeApp, setupAdmin } from "./helpers.js";

/**
 * For the tests of GitHub repositories connected with a space (github.ts): a space with its people, and a server that answers like GitHub
 * (github-fake.ts). Everything here is new for each test.
 */

export const SECOND = 1000;
export const MINUTE = 60 * SECOND;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;
export const FEATURE = "/api/features/product_management";
export const OTHER_TOKEN = TOKEN.replace("madeup0000", "another111");

export let app: FastifyInstance;
export let fake: FakeGitHub;
export let website: FakeRepository;
/** Owns the space; also the administrator. */
export let anna: Client;
/** An editor of it, a viewer of it, somebody with one item of it, somebody with nothing. */
export let ada: Client;
export let vera: Client;
export let gus: Client;
export let bob: Client;
export let space: string;
export let items: string;
export let dir: string;
export let db: Db;
export const logged: string[] = [];

export const ok = <T = any>(res: LightMyRequestResponse): T => {
  expect(res.statusCode, res.body).toBe(200);
  return res.json();
};
export const refused = (res: LightMyRequestResponse) => [res.statusCode, res.json().error];
export const person = (name: string) => inviteUser(app, anna, { name, email: `${name.toLowerCase()}@example.com`, password: `${name}-password`, locale: "en" });
export const row = async (title = "Item", database = items) => ok(await anna.post(`/api/databases/${database}/rows`, { title })).row.id as string;
export const add = async (page: string, url: string, by = anna) => ok<{ link: WebLink }>(await by.post(`/api/pages/${page}/web-links`, { url })).link;
export const links = async (page: string, by = anna) => ok<{ links: WebLink[] }>(await by.get(`/api/pages/${page}/web-links`)).links;
/** Title and state of each, as people see them. */
export const shown = async (page: string, by = anna) => (await links(page, by)).map(({ title, state }) => [title, state?.label ?? null]);
export const pull = (number: number, name = "acme/website") => `https://github.com/${name}/pull/${number}`;
export const input = (more = {}) => ({ repository: "acme/website", token: TOKEN, titles: true, ...more });
export const post = (more = {}, by = anna, where = space) => by.post(`${FEATURE}/spaces/${where}/github`, input(more));
export const listed = async (by = anna, where = space) =>
  ok<{ connections: GitHubConnection[] }>(await by.get(`${FEATURE}/spaces/${where}/github`)).connections;
export const stored = (number: number) => db.select().from(githubItems).where(eq(githubItems.number, number)).get();
export const turn = async (enabled: boolean, where = space) => ok(await anna.patch(`/api/workspaces/${where}/features/product_management`, { enabled }));

/** All that is due now, until nothing more is. */
export async function settle() {
  await app.eventDelivery.idle();
  await app.linkProviders.idle();
}
/** The next round, so long after now. */
export async function after(ms = 3 * MINUTE) {
  vi.setSystemTime(Date.now() + ms);
  await app.spaceFeatures.timers.tick();
  await settle();
}
export async function connect(more = {}) {
  const { connections } = ok<{ connections: GitHubConnection[] }>(await post(more));
  await settle();
  return connections.find(({ repository }) => repository === ((more as { repository?: string }).repository ?? "acme/website"))!.id;
}
export const details = async (id: string) => (await listed()).find((one) => one.id === id)!.details!;
/** What open pages of Anna are told about web links. */
export async function tab() {
  const got: { type: string; pageId: string }[] = [];
  app.liveEvents.connect(await anna.id(), {
    write: (chunk: string) => void got.push(JSON.parse(chunk.replace(/^data: /, ""))),
    end() {},
  } as unknown as ServerResponse);
  const take = () => {
    app.liveEvents.flush();
    return got
      .splice(0)
      .filter(({ type }) => type === "web-links")
      .map(({ pageId }) => pageId);
  };
  take();
  return take;
}
export async function notices(by: Client): Promise<string[]> {
  await settle();
  await app.notices.tick(Date.now() + NOTICE_WAIT + 1000);
  await settle();
  const { groups } = ok(await by.get("/api/notices?list=open"));
  return groups.flatMap((group: any) => group.notices.map((notice: any) => notice.text));
}

export function useGitHubSpace() {
  vi.setConfig({ testTimeout: 60_000, hookTimeout: 30_000 });
  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2027-01-10T10:00:00Z") });
    fake = await startFakeGitHub();
    website = fake.repository("acme/website");
    fake.tokens.set(TOKEN, { repositories: [website.id], pulls: true, issues: true, ends: "2027-04-01 10:00:00 UTC" });
    dir = makeTestTempDir("nibloft-github-");
    db = openDb(path.join(dir, "nibloft.db"));
    logged.length = 0;
    const logger = { level: "trace", stream: { write: (line: string) => void logged.push(line) } };
    app = await makeApp(undefined, { GITHUB_API_URL: fake.url }, { logger }, db);
    anna = await setupAdmin(app);
    ok(await anna.patch("/api/auth/me", { locale: "en" }));
    [ada, vera, gus, bob] = [await person("Ada"), await person("Vera"), await person("Gus"), await person("Bob")];
    space = ok(await anna.post("/api/workspaces", { name: "Web" })).workspace.id;
    items = ok(await anna.post("/api/databases", { workspaceId: space, title: "Items" })).database.id;
    ok(await anna.put(`/api/workspaces/${space}/members`, { userId: await ada.id(), role: "editor" }));
    ok(await anna.put(`/api/workspaces/${space}/members`, { userId: await vera.id(), role: "viewer" }));
    ok(await anna.patch("/api/admin/plugins/product_management", { enabled: true }));
    await turn(true);
    await settle();
  });
  afterEach(async () => {
    expect(fake.writes).toEqual([]);
    await app.close();
    await fake.close();
    db.$client.close();
    removeTestTempDirSync(dir);
    vi.useRealTimers();
  });
}
