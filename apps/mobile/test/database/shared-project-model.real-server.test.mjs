// Shares given and taken, items that move in and out, and edits without a connection, in a random order. Whenever the iPad has
// been connected, it has what the browser is sent, and nothing of what the person can't open.
import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { mayChangeRow } from "../../src/database/model/rights";
import { queueDiscussion } from "../../src/discussion/model";
import { everything, sharedProject } from "./shared-project-server.mjs";
import { ok } from "./presentation-server.mjs";

vi.mock("expo-crypto", () => ({ getRandomValues: (bytes) => globalThis.crypto.getRandomValues(bytes) }));
// More of them: SHARED_PROJECT_SEEDS=10-40.
const [from, to = from] = (process.env.SHARED_PROJECT_SEEDS ?? "1-4").split("-").map(Number);
const seeds = Array.from({ length: to - from + 1 }, (_, i) => from + i);

function random(seed) {
  let state = seed * 0x9e3779b9;
  const next = () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
  return { chance: (share) => next() < share, pick: (list) => list[Math.floor(next() * list.length)] };
}

async function run(seed) {
  const { chance, pick } = random(seed);
  const f = await sharedProject();
  const { page, column, client, ids } = f;
  const account = seed % 3 === 0 ? "T" : "E";
  const items = { databaseId: page.items };
  const browser = client[account];
  // Each has words of its own, in its title, its text and a comment: what the iPad has of it is found by them.
  const all = [];
  const add = async (project) => {
    const word = `w${seed}x${all.length}w`;
    const { row } = ok(await client.O.post(`/api/databases/${page.items}/rows`, { title: `Title ${word}`, values: { ...(project && { [column.project]: [project] }), [column.estimate]: all.length } }));
    await f.write(row.id, `Text ${word}`);
    ok(await client.O.post(`/api/pages/${row.id}/comments`, { body: `Said ${word}` }));
    all.push({ id: row.id, word });
  };
  for (const project of [page.a, page.a, page.b, page.b, page.empty, null]) await add(project);
  const device = await f.ipad(account);
  await device.open(items);
  const log = [];
  let offline = false;
  const shares = new Map([[page.a, "editor"], ...(account === "E" ? [[page.empty, "editor"]] : [])]);

  const seen = async () => (await browser.get(`/api/databases/${page.items}`)).json().database ?? {};
  async function compare() {
    const answer = await seen();
    const window = await device.window(items).catch(() => undefined);
    const unsent = await device.replica.read("SELECT command FROM sync_outbox WHERE state <> 'applied'");
    const touched = new Set(unsent.map(({ command }) => JSON.parse(command).payload).flatMap(({ id, pageId }) => [id, pageId]));
    const told = (rows) => rows.filter((row) => !touched.has(row.id)).map((row) => [row.id, row.title, row.role ?? "viewer", row.values[column.estimate] ?? null, row.values[column.project] ?? null]).sort();
    expect(told(window?.rows.map(({ row }) => row) ?? []), log.join("\n")).toEqual(told(answer.rows ?? []));
    const readable = new Set((answer.rows ?? []).map(({ id }) => id));
    const held = [...(await everything(device))];
    for (const { id, word } of all) {
      if (readable.has(id)) continue;
      expect(held.filter(([, rows]) => rows.some((row) => row.includes(word))).map(([place]) => place), `${word}\n${log.join("\n")}`).toEqual([]);
    }
    const { shown } = await device.unsent();
    for (const { word } of all.filter(({ id }) => !readable.has(id))) expect(JSON.stringify(shown), log.join("\n")).not.toContain(word);
  }

  for (let step = 0; step < 14; step++) {
    const project = pick([page.a, page.b, page.empty]);
    const one = pick(all);
    const window = await device.window(items).catch(() => undefined);
    const mine = window?.rows.map(({ row }) => row).filter((row) => mayChangeRow(window.info.schema, row)) ?? [];
    const acts = {
      async share() {
        const role = pick(["viewer", "commenter", "editor"]);
        if (shares.has(project)) f.unshare(account, project);
        f.share(account, project, role);
        shares.set(project, role);
        return role;
      },
      unshare: () => (f.unshare(account, project), shares.delete(project), all.length && ""),
      move: async () => (await f.move(one.id, pick([page.a, page.b, page.empty, null])), one.word),
      add: () => add(project),
      change: async () => (await client.O.request("PATCH", `/api/databases/${page.items}/rows/${one.id}`, { values: { [column.estimate]: 100 + step } }), one.word),
      async edit() {
        if (!mine.length) return "nothing";
        await device.model.setCells(items, pick(mine).id, { [column.estimate]: 200 + step });
      },
      async create() {
        const [target] = window?.info.projects ?? [];
        if (!target) return "nowhere";
        await device.model.createRow(items, { id: randomUUID(), values: { [column.project]: [target.id] }, title: `Made ${step}` });
      },
      async type() {
        if (!mine.length) return "nothing";
        await device.type(pick(mine).id, `Typed ${step}`);
      },
      async say() {
        const row = mine.length && pick(mine);
        if (!row) return "nothing";
        await device.engine.refreshDiscussion(row.id).catch(() => undefined);
        await queueDiscussion(device.engine, row.id, "", "Me", { type: "comment.create", body: `Comment ${step}` }, ids[account]).catch(() => undefined);
      },
      async keep() {
        const row = mine.length && pick(mine);
        if (!row || offline) return "nothing";
        await device.queue.pin({ kind: "page", id: row.id }, true);
      },
    };
    const act = pick(["share", "unshare", "move", "move", "add", "change", "edit", "edit", "create", "type", "say", "keep"]);
    log.push(`${step} ${offline ? "offline " : ""}${act} ${(await acts[act]()) ?? ""}`);
    if (chance(0.3)) device.setOffline((offline = !offline));
    if (!offline && chance(0.6)) {
      await device.connected([items]);
      log.push("connected");
      await compare();
    }
  }
  device.setOffline(false);
  await device.connected([items]);
  log.push("connected");
  await compare();
  // No project is shared any more.
  for (const id of [page.a, page.b, page.empty]) f.unshare(account, id);
  await device.connected([items]);
  log.push("no project shared");
  await compare();
}

it.each(seeds)("has what the browser is sent, and nothing else (%i)", { timeout: 90_000 }, run);
