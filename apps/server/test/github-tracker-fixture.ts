import { randomUUID } from "node:crypto";
import type { DatabaseData, DatabaseRow } from "@nibloft/shared";
import type { ActivityPage } from "@nibloft/shared/activity";
import type { GitHubProject, GitHubRule } from "@nibloft/shared/github";
import { beforeEach } from "vitest";
import { told } from "./activity-text.js";
import type { FakeItem } from "./github-fake.js";
import { anna, app, connect, fake, FEATURE, links, MINUTE, ok, settle, after, space, useGitHubSpace, website } from "./github-fixture.js";
import type { Client } from "./helpers.js";

/** For the tests of pull requests and the items they name (github-items.ts): the space of github-fixture.ts with a tracker "Web" in it. */

/** The databases of the tracker by their part, and its first project "Website", whose key is WEB. */
export let parts: Record<string, string>;
export let site: string;
/** The connection with acme/website. Its first look is over, and WEB isn't connected with it yet. */
export let repository: string;

export const database = async (id = parts.items!, by = anna) => ok<{ database: DatabaseData }>(await by.get(`/api/databases/${id}`)).database;
const column = (data: DatabaseData, name: string) => data.properties.find((property) => property.name === name)!;
export const optionId = (data: DatabaseData, name: string, of = "Status") => column(data, of).config.options!.find((option) => option.name === name)!.id;

export async function project(title: string, key: string) {
  const { id } = column(await database(parts.projects), "Key");
  return ok(await anna.post(`/api/databases/${parts.projects}/rows`, { title, values: { [id]: key } })).row.id as string;
}
/** A new item of a project: its id and its key. */
export async function item(title = "Fix the login", status: string | null = "To do", of = site) {
  const data = await database();
  const values = { [column(data, "Project").id]: [of], ...(status && { [column(data, "Status").id]: optionId(data, status) }) };
  const { id } = ok(await anna.post(`/api/databases/${parts.items}/rows`, { title, values })).row as DatabaseRow;
  return { id, key: await keyOf(id) };
}
const rowOf = async (id: string) => {
  const data = await database();
  return { data, row: data.rows.find((row) => row.id === id)! };
};
export async function keyOf(id: string) {
  const { data, row } = await rowOf(id);
  return row.keys![data.properties.find(({ type }) => type === "unique_id")!.id]!;
}
export async function statusOf(id: string) {
  const { data, row } = await rowOf(id);
  const status = column(data, "Status");
  return status.config.options!.find((option) => option.id === row.values[status.id])?.name ?? null;
}
export async function change(id: string, values: Record<string, unknown>, by = anna) {
  const data = await database();
  return by.patch(`/api/databases/${parts.items}/rows/${id}`, {
    values: Object.fromEntries(Object.entries(values).map(([name, value]) => [column(data, name).id, value])),
  });
}
export const setStatus = async (id: string, name: string, by?: Client) => ok(await change(id, { Status: optionId(await database(), name) }, by));
/** What people read in the activity of an item, the last first. */
export const activity = async (id: string, by = anna) => ok<ActivityPage>(await by.get(`/api/pages/${id}/activity`)).entries.map(told);

/** Connects a project with a repository. The rules by the names of the statuses. */
export async function connectProject({ of = site, to = repository, opened = null as string | null, merged = null as string | null } = {}) {
  const data = await database();
  const rule: GitHubRule = { opened: opened && optionId(data, opened), merged: merged && optionId(data, merged) };
  const res = await anna.put(`${FEATURE}/github/${to}/projects/${of}`, rule);
  await settle();
  return ok<{ connections: { id: string; details: { projects: GitHubProject[] } }[] }>(res).connections.find(({ id }) => id === to)!.details.projects;
}
/** The numbers of the pull requests that are linked with an item. */
export const pullsOf = async (id: string, by = anna) => (await links(id, by)).map(({ url }) => Number(url.split("/").at(-1))).sort((a, b) => a - b);

/** A pull request that somebody opens now; a minute later is the next round. */
export async function opens(number: number, more: Parameters<typeof fake.pull>[2] = {}, to = website): Promise<FakeItem> {
  const made = fake.pull(to, number, more);
  await after(MINUTE * 3);
  return made;
}
export async function merges(...pulls: FakeItem[]) {
  for (const one of pulls) fake.merge(one);
  await after();
}

export function useGitHubTracker() {
  useGitHubSpace();
  beforeEach(async () => {
    const begun = await anna.post(`${FEATURE}/spaces/${space}/setups`, {
      id: randomUUID(),
      kind: "new",
      answers: { name: "Web", project: { name: "Website", key: "WEB" } },
    });
    const { trackerId } = ok(begun).setup;
    const { trackers } = ok(await anna.get(`${FEATURE}/spaces/${space}/trackers`));
    const tracker = trackers.find(({ id }: { id: string }) => id === trackerId);
    parts = Object.fromEntries(tracker.parts.flatMap(({ part, database }: any) => (database ? [[part, database.id]] : [])));
    site = (await database(parts.projects)).rows.find(({ title }) => title === "Website")!.id;
    repository = await connect();
    await after();
    await app.notices.tick(Date.now());
  });
}
