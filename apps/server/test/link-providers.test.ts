import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import type { ServerResponse } from "node:http";
import { t, type FailingLinkProvider, type WebLink } from "@nibloft/shared";
import { eq } from "drizzle-orm";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { externalLinks, teams, workspaceOwnership } from "../src/db/schema.js";
import { DeliveryError } from "../src/event-delivery.js";
import { SlowDown, type LinkNews, type LinkProvider, type LinkReference } from "../src/link-providers.js";
import { patchPolicy } from "../src/policy.js";
import { Client, inviteUser, makeApp, setupAdmin } from "./helpers.js";
import { MANIFEST, makeProbeApp, type Calls } from "./space-feature-fixture.js";

/** Web links that a provider knows (link-providers.ts). The providers here make up what they say. */

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

/** Pages that the server read itself. */
const web = vi.hoisted(() => ({ asked: [] as string[], answer: async (_url: string) => "<title>The page</title>" }));
vi.mock("../src/net.js", async (original) => ({
  ...(await original<typeof import("../src/net.js")>()),
  outboundRequest: async (to: URL | string) => {
    web.asked.push(String(to));
    const body = Buffer.from(await web.answer(String(to)));
    return { ok: true, status: 200, url: new URL(to), headers: { "content-type": "text/html" }, body };
  },
}));

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

interface Forge extends LinkProvider {
  /** Each request: the space, and the references it was asked about. */
  asked: { space: string; references: string[] }[];
  says: (links: readonly LinkReference[], signal: AbortSignal) => unknown;
  known: (url: URL) => LinkReference | null;
}
/** Knows pull requests under `https://<name>.example/owner/repository/pull/41`, and on hosts that end so. */
function forge(name: string, more: Partial<LinkProvider> = {}): Forge {
  const made: Forge = {
    id: name,
    name: () => name.toUpperCase(),
    privateTitles: true,
    kinds: { pull: (reference) => `PR #${reference.split("#")[1]}`, issue: (reference) => `Issue #${reference.split("#")[1]}` },
    states: {
      open: { label: () => t("links.notDone"), tone: "green" },
      merged: { label: () => "merged", tone: "purple" },
    },
    asked: [],
    says: (links) => links.map(({ reference }) => ({ reference, state: "open", title: `Title of ${reference}` })),
    known: (url) => {
      const [, path, n] = /^\/([^/]+\/[^/]+)\/pull\/(\d+)/.exec(url.pathname) ?? [];
      return path && url.hostname.endsWith(`${name}.example`) ? { reference: `${path.toLowerCase()}#${n}`, kind: "pull" } : null;
    },
    recognise: (url) => made.known(url),
    refresh: async (links, { space, signal }) => {
      made.asked.push({ space: space.workspaceId, references: links.map(({ reference }) => reference) });
      return (await made.says(links, signal)) as LinkNews[];
    },
    ...more,
  };
  return made;
}

let app: FastifyInstance;
let boris: Client;
let anna: Client;
/** Two spaces of Anna, each with a database; the feature is on in A only. */
let a: string;
let b: string;
let inA: string;
let inB: string;
/** Always on, and of the feature. */
let free: Forge;
let owned: Forge;
let calls: Calls;
const warned: unknown[] = [];

const ok = <T = any>(res: LightMyRequestResponse): T => {
  expect(res.statusCode, res.body).toBe(200);
  return res.json();
};
const row = async (database = inA) => ok(await anna.post(`/api/databases/${database}/rows`, { title: "Item" })).row.id as string;
const at = (page: string, id = "") => `/api/pages/${page}/web-links${id && `/${id}`}`;
const send = (page: string, url: string, by = anna) => by.post(at(page), { url });
const add = async (page: string, url: string, by = anna) => ok<{ link: WebLink }>(await send(page, url, by)).link;
const links = async (page: string, by = anna) => ok<{ links: WebLink[] }>(await by.get(at(page))).links;
/** Title and state of each, as people see them. */
const shown = async (page: string, by = anna) => (await links(page, by)).map(({ title, state }) => [title, state?.label ?? null]);
const stored = (page: string) => app.db.select().from(externalLinks).where(eq(externalLinks.pageId, page)).all();
const references = (provider: Forge) => provider.asked.flatMap((one) => one.references);
const round = () => app.linkProviders.idle();
/** Later, and a round then. */
const after = async (ms: number) => {
  vi.setSystemTime(Date.now() + ms);
  await round();
};
const turn = async (space: string, enabled: boolean) => ok(await anna.patch(`/api/workspaces/${space}/features/probe`, { enabled }));
const failing = async () => ok<{ linkProviders: FailingLinkProvider[] }>(await boris.get("/api/admin/event-deliveries")).linkProviders;
const change = (provider: string, reference: string, state: string, spaces: readonly string[] | "everywhere", more: Partial<LinkNews> = {}, asOf?: Date) =>
  app.linkProviders.linksChanged(app.db, provider, { reference, state, ...more }, spaces, asOf);
/** Links that were there before, added by a member: straight into the table. */
const put = (page: string, urls: string[], more: Partial<typeof externalLinks.$inferInsert> = {}) =>
  app.db.transaction((tx) => {
    for (const url of urls)
      tx.insert(externalLinks)
        .values({ id: randomUUID(), pageId: page, url, address: url, byMember: true, ...more })
        .run();
  });
/** What the open page of somebody is told about web links. */
async function tab(who: Client) {
  const got: { type: string; pageId: string }[] = [];
  app.liveEvents.connect(await who.id(), {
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

beforeEach(() => begin());
async function begin(more: Record<string, Forge> = {}) {
  vi.useFakeTimers({ toFake: ["Date"], now: new Date("2027-01-10T10:00:00Z") });
  web.asked = [];
  web.answer = async () => "<title>The page</title>";
  free = forge("free");
  owned = forge("owned");
  calls = { routes: [], rounds: [], delivered: [], linkProviders: [owned] };
  app = await makeProbeApp(calls, [MANIFEST], [], [free, ...Object.values(more)]);
  warned.length = 0;
  app.log.warn = ((one: unknown) => void warned.push(one)) as typeof app.log.warn;
  boris = await setupAdmin(app);
  anna = await inviteUser(app, boris, { name: "Anna", email: "anna@example.com", password: "anna-password", locale: "en" });
  const space = async (name: string) => ok(await anna.post("/api/workspaces", { name })).workspace.id as string;
  const database = async (workspaceId: string) => ok(await anna.post("/api/databases", { workspaceId, title: "Items" })).database.id as string;
  [a, b] = [await space("A"), await space("B")];
  [inA, inB] = [await database(a), await database(b)];
  ok(await boris.patch("/api/admin/plugins/probe", { enabled: true }));
  await turn(a, true);
  await round();
}
afterEach(async () => {
  await app.close();
  vi.useRealTimers();
});

describe("a link that a provider knows", () => {
  it("is asked about by its reference once, soon after it was added, and the answer shows in open pages", async () => {
    const item = await row();
    const told = await tab(anna);
    let give = (_: unknown) => {};
    free.says = () => new Promise((resolve) => (give = resolve));
    const link = await add(item, "https://free.example/O/R/pull/41/files");
    expect(link).toEqual({ id: link.id, url: "https://free.example/O/R/pull/41/files", title: null });
    expect(stored(item)).toMatchObject([{ provider: "free", reference: "o/r#41", kind: "pull", state: null, checkedAt: null }]);
    await vi.waitFor(() => expect(free.asked).toEqual([{ space: a, references: ["o/r#41"] }]));
    expect(told()).toEqual([item]);
    // Nobody waits for it: the page opens meanwhile.
    expect(await shown(item)).toEqual([[null, null]]);
    give([{ reference: "o/r#41", state: "merged", title: "Fix the login", data: { draft: false } }]);
    await vi.waitFor(async () => expect(await shown(item)).toEqual([["Fix the login", "PR #41 · merged"]]));
    expect(told()).toEqual([item]);
    const [known] = await links(item);
    expect(known!.state).toEqual({
      provider: "free",
      kind: "pull",
      state: "merged",
      label: "PR #41 · merged",
      tone: "purple",
      at: expect.stringMatching(/^2027-01-10T10:00:/),
    });
    expect(ok(await anna.get(`/api/databases/${inA}/rows/${item}`)).webLinks).toEqual([known]);
    expect(stored(item)[0]!.data).toEqual({ draft: false });
    await round();
    // Once, and instead of the page, which would say "Sign in".
    expect([free.asked.length, web.asked]).toEqual([1, []]);
  });

  it("gets a new state in a later round, which open pages are told of, and nothing else", async () => {
    const item = await row();
    await add(item, "https://free.example/o/r/pull/41");
    await round();
    const told = await tab(anna);
    await after(14 * MINUTE);
    expect(free.asked).toHaveLength(1);
    await after(MINUTE);
    expect([free.asked.length, told()]).toEqual([2, []]);
    free.says = () => [{ reference: "o/r#41", state: "merged" }];
    await after(15 * MINUTE);
    // A title left out stays.
    expect([told(), await shown(item)]).toEqual([[item], [["Title of o/r#41", "PR #41 · merged"]]]);
    change("free", "o/r#41", "merged", "everywhere", { kind: "issue" });
    expect(told()).toEqual([item]);
    // The same after a long silence: the page says no longer that it is old.
    await after(DAY + MINUTE);
    expect(told()).toEqual([item]);
  });

  it("can be renamed, and keeps its state", async () => {
    const item = await row();
    const { id } = await add(item, "https://free.example/o/r/pull/41");
    await round();
    expect(ok(await anna.patch(at(item, id), { title: "Ours" })).link).toMatchObject({ title: "Ours", state: { label: "PR #41 · Not done" } });
    expect(ok(await anna.patch(at(item, id), { title: "" })).link.title).toBe("Title of o/r#41");
  });

  it("is refused a second time in any spelling, on the same page only", async () => {
    const [item, other] = [await row(), await row()];
    await add(item, "https://free.example/O/R/pull/41");
    for (const url of ["https://free.example/o/r/pull/41/files", "https://www.free.example/o/R/pull/41#note", "https://free.example/O/R/pull/41"]) {
      const again = await send(item, url);
      expect([again.statusCode, again.json().error], url).toEqual([409, "link_exists"]);
    }
    await add(item, "https://free.example/o/r/pull/42");
    await add(other, "https://free.example/o/r/pull/41/files");
    // Plain links keep their rule.
    await add(other, "https://plain.example/A");
    await add(other, "https://plain.example/a");
  });

  it("is looked at once while it is added, however many links the page has", async () => {
    const item = await row();
    put(item, pulls("plain.example", 50));
    const looked = vi.spyOn(free, "known");
    await add(item, "https://free.example/o/r/pull/41");
    expect(looked).toHaveBeenCalledTimes(1);
  });

  it("has a short name, whatever the provider makes of it", async () => {
    const item = await row();
    (free.kinds as Record<string, () => string>).long = () => "x".repeat(500);
    put(item, ["https://free.example/long"], { provider: "free", reference: "x", kind: "long", state: "open", checkedAt: new Date() });
    expect((await shown(item))[0]![1]).toBe("x".repeat(80));
  });

  it("stays with the provider that knew it first, and is plain where a version of that no longer has its state", async () => {
    const item = await row();
    const { known } = free;
    free.known = () => null;
    await add(item, "https://free.owned.example/o/r/pull/41");
    await round();
    free.known = known;
    owned.known = free.known = () => ({ reference: "mine", kind: "pull" });
    app.linkProviders.again("free", a);
    await round();
    expect(stored(item)).toMatchObject([{ provider: "owned", reference: "o/r#41" }]);
    for (const gone of [{ state: "gone" }, { state: "open", kind: "constructor" }]) {
      app.db.update(externalLinks).set(gone).where(eq(externalLinks.pageId, item)).run();
      expect(await shown(item)).toEqual([["Title of o/r#41", null]]);
    }
  });

  it("speaks the reader's language", async () => {
    const item = await row();
    ok(await anna.put(`/api/workspaces/${a}/members`, { userId: await boris.id(), role: "viewer" }));
    await add(item, "https://free.example/o/r/pull/41");
    await round();
    expect([(await shown(item))[0]![1], (await shown(item, boris))[0]![1]]).toEqual(["PR #41 · Not done", "PR #41 · Pas terminé"]);
  });

  it("is seen by who may read the item, and by nobody else", async () => {
    const item = await row();
    await add(item, "https://free.example/o/r/pull/41");
    await round();
    const person = (name: string) => inviteUser(app, boris, { name, email: `${name}@example.com`, password: `${name}-password` });
    const [guest, stranger] = [await person("guest"), await person("stranger")];
    ok(await anna.put(`/api/pages/${item}/shares`, { userId: await guest.id(), role: "viewer" }));
    const [hears, hearsNot] = [await tab(guest), await tab(stranger)];
    change("free", "o/r#41", "merged", "everywhere");
    expect([hears(), hearsNot()]).toEqual([[item], []]);
    expect(await shown(item, guest)).toEqual([["Title of o/r#41", "PR #41 · merged"]]);
    expect((await stranger.get(at(item))).statusCode).toBe(404);
  });
});

it("gives links from before their reference and state, and changes nothing else of them", async () => {
  const item = await row();
  // Without the provider: a page moved here, a backup, a version before it.
  put(item, ["https://free.example/O/R/pull/41", "https://free.example/o/r/pull/41/files", "https://plain.example/a"], { title: "Old", name: "Ours" });
  const before = stored(item);
  expect(await shown(item)).toEqual(Array(3).fill(["Ours", null]));
  // It looks through them once an hour.
  await after(60 * MINUTE);
  expect(free.asked).toEqual([{ space: a, references: ["o/r#41"] }]);
  expect(await shown(item)).toEqual([
    ["Ours", "PR #41 · Not done"],
    ["Ours", "PR #41 · Not done"],
    ["Ours", null],
  ]);
  expect(stored(item).map(({ id, url, address, name, createdAt }) => ({ id, url, address, name, createdAt }))).toEqual(
    before.map(({ id, url, address, name, createdAt }) => ({ id, url, address, name, createdAt })),
  );
  expect(stored(item)[2]).toEqual(before[2]);
});

it("doesn't put the title of the page over that of a provider that knows the link by now", async () => {
  const item = await row();
  let give = (_: string) => {};
  web.answer = () => new Promise((resolve) => (give = resolve));
  const { known } = free;
  free.known = () => null;
  const { id } = await add(item, `https://${randomUUID()}.free.example/o/r/pull/41`);
  await vi.waitFor(() => expect(web.asked).toHaveLength(1));
  free.known = known;
  app.linkProviders.again("free", a);
  await round();
  give("<title>Sign in</title>");
  await new Promise((done) => setTimeout(done, 50));
  expect((await links(item)).map((link) => [link.id, link.title])).toEqual([[id, "Title of o/r#41"]]);
});

const pulls = (host: string, count: number) => Array.from({ length: count }, (_, i) => `https://${host}/o/r/pull/${i + 1}`);

describe("rounds", () => {
  it("ask about the links that waited longest first, a few at once, each thing once", async () => {
    const [item, other] = [await row(), await row()];
    for (const [i, url] of pulls("free.example", 60).entries())
      put(item, [url], { provider: "free", reference: `o/r#${i + 1}`, kind: "pull", refreshAt: new Date(1000 - i) });
    put(other, pulls("free.example", 1), { provider: "free", reference: "o/r#1", kind: "pull", refreshAt: new Date(5) });
    await round();
    expect(free.asked.map((one) => one.references.length)).toEqual([25, 25, 10]);
    expect(references(free).slice(0, 3)).toEqual(["o/r#1", "o/r#60", "o/r#59"]);
    expect(await shown(other)).toEqual([["Title of o/r#1", "PR #1 · Not done"]]);
  });

  it("keep to a hundred links a minute of a host, and three hundred of a provider", async () => {
    const item = await row();
    const on = (host: string) =>
      pulls(host, 130).map((url) => put(item, [url], { provider: "free", reference: `${host}${url}`, kind: "pull", refreshAt: new Date(0) }));
    on("one.free.example");
    await round();
    expect(references(free)).toHaveLength(100);
    for (const host of ["two", "three", "four"]) on(`${host}.free.example`);
    await round();
    expect(references(free)).toHaveLength(300);
    for (const host of ["two", "three", "four"]) expect(references(free).filter((reference) => reference.startsWith(host)).length).toBeLessThanOrEqual(100);
    await after(MINUTE);
    expect(references(free)).toHaveLength(520);
    // One thing that many items link to counts once.
    const urls = pulls("five.free.example", 130);
    for (const url of urls) put(item, [url], { provider: "free", reference: "the same", kind: "pull", refreshAt: new Date(0) });
    put(item, ["https://five.free.example/"], { provider: "free", reference: "the last", kind: "pull", refreshAt: new Date(0) });
    await after(MINUTE);
    expect(references(free).slice(520)).toEqual(["the same", "the last"]);
  });

  it("come to a link that has waited for an hour, however many are added", async () => {
    const [item, busy] = [await row(), await row()];
    put(item, pulls("free.example", 1), { provider: "free", reference: "old", kind: "pull", refreshAt: new Date(Date.now() - 61 * MINUTE) });
    put(item, ["https://free.example/o/r/pull/2"], { provider: "free", reference: "less", kind: "pull", refreshAt: new Date(Date.now() - 59 * MINUTE) });
    await add(busy, "https://free.example/o/r/pull/500");
    await round();
    expect(references(free)).toEqual(["old", "o/r#500", "less"]);
  });

  it("come to a link once a minute at most, whatever the provider wishes", async () => {
    const item = await row();
    free.every = 1;
    await add(item, "https://free.example/o/r/pull/41");
    await round();
    await after(MINUTE - 1);
    expect(free.asked).toHaveLength(1);
    await after(1);
    expect(free.asked).toHaveLength(2);
  });

  it("have nothing of the request that added a link", async () => {
    const item = await row();
    const scope = new AsyncLocalStorage<string>();
    const seen: unknown[] = [];
    const { says } = free;
    free.says = (asked, signal) => (seen.push(scope.getStore()), says(asked, signal));
    await scope.run("the limits of a token", async () => {
      put(item, ["https://free.example/o/r/pull/41"], { provider: "free", reference: "o/r#41", kind: "pull", refreshAt: new Date(0) });
      app.linkProviders.added("free");
      await vi.waitFor(() => expect(seen).toHaveLength(1));
    });
    expect(seen).toEqual([undefined]);
  });

  it("have four requests open at most", async () => {
    const item = await row();
    for (const host of ["a", "b", "c", "d", "e"])
      put(item, pulls(`${host}.free.example`, 1), { provider: "free", reference: host, kind: "pull", refreshAt: new Date(0) });
    const waiting: (() => void)[] = [];
    free.says = (asked) => new Promise((resolve) => waiting.push(() => resolve(asked.map(({ reference }) => ({ reference, state: "open" })))));
    const done = round();
    await vi.waitFor(() => expect(references(free)).toEqual(["a", "b", "c", "d"]));
    waiting.shift()!();
    await vi.waitFor(() => expect(references(free)).toEqual(["a", "b", "c", "d", "e"]));
    for (const answer of waiting) answer();
    await done;
  });

  it("leave out what is in the trash", async () => {
    const item = await row();
    await add(item, "https://free.example/o/r/pull/41");
    ok(await anna.delete(`/api/pages/${item}`));
    await after(DAY);
    expect(free.asked).toEqual([]);
    ok(await anna.post(`/api/pages/${item}/restore`, {}));
    await round();
    expect(free.asked).toHaveLength(1);
  });

  it("don't exist without a provider", async () => {
    const plain = await makeApp(undefined, {}, { spaceFeatures: [] });
    const every = vi.spyOn(globalThis, "setInterval");
    plain.linkProviders.start();
    expect(every).not.toHaveBeenCalled();
    await plain.close();
  });
});

describe("a provider that fails", () => {
  const PULL = "https://free.example/o/r/pull/41";
  /** Ends each wait for an answer after a moment. */
  const impatient = () => {
    const { setTimeout: real } = globalThis;
    return vi
      .spyOn(globalThis, "setTimeout")
      .mockImplementation(((run: () => void, ms?: number, ...rest: []) => real(run, ms === 30_000 ? 20 : ms, ...rest)) as typeof setTimeout);
  };

  it.each<[string, (signal: AbortSignal) => unknown, string]>([
    ["throws", () => Promise.reject(new TypeError("no route to https://secret.example")), "TypeError"],
    ["says why", () => Promise.reject(new DeliveryError("The token expired.")), "The token expired."],
    ["never answers", () => new Promise(() => {}), "timeout"],
    ["gives no list", () => ({ reference: "o/r#41", state: "open" }), "bad_answer"],
    ["gives nonsense", () => [null, 7, {}, { reference: "o/r#41", state: "on fire" }, { reference: "other", state: "open" }], "bad_answer"],
  ])("that %s: nothing waits for it, its links keep their state with its date, and administrators see it", async (_, says, error) => {
    const item = await row();
    await add(item, PULL);
    await round();
    const date = (await links(item))[0]!.state!.at;
    const other = await row();
    await add(other, "https://owned.example/o/r/pull/1");
    await after(15 * MINUTE);
    const timers = impatient();
    free.says = (_links, signal) => says(signal);
    try {
      [free.asked, owned.asked] = [[], []];
      await after(15 * MINUTE);
      expect([free.asked.length, owned.asked.length]).toEqual([1, 1]);
      await add(item, "https://owned.example/o/r/pull/2");
      await add(item, "https://free.example/o/r/pull/43");
      await round();
      const [first, second, third] = await links(item);
      expect(first!.state).toMatchObject({ label: "PR #41 · Not done", at: expect.any(String) });
      expect(Date.parse(first!.state!.at) - Date.parse(date)).toBe(15 * MINUTE);
      expect([second!.state?.label, third!.state]).toEqual(["PR #2 · Not done", undefined]);
      expect(await failing()).toEqual([
        { id: "free", name: "FREE", since: "2027-01-10T10:30:00.000Z", nextAt: "2027-01-10T10:31:00.000Z", attempts: 1, error },
      ]);
      expect((await anna.get("/api/admin/event-deliveries")).statusCode).toBe(403);
    } finally {
      timers.mockRestore();
    }
  });

  it("is asked again after growing pauses, and is as before once it answers", async () => {
    const item = await row();
    await add(item, PULL);
    const answers = free.says;
    free.says = () => Promise.reject(new Error("down"));
    await round();
    const gaps: number[] = [];
    for (let waited = 0, count = free.asked.length; gaps.length < 8;) {
      waited++;
      await after(MINUTE);
      if (free.asked.length > count) {
        gaps.push(waited);
        [waited, count] = [0, free.asked.length];
      }
    }
    expect(gaps).toEqual([1, 5, 15, 30, 60, 120, 360, 360]);
    expect((await failing())[0]!.attempts).toBe(9);
    free.says = answers;
    await after(360 * MINUTE);
    expect([await shown(item), await failing()]).toEqual([[["Title of o/r#41", "PR #41 · Not done"]], []]);
  });

  it("loses only the link that it chokes on", async () => {
    const item = await row();
    for (const [i, url] of pulls("free.example", 30).entries())
      put(item, [url], { provider: "free", reference: `o/r#${i + 1}`, kind: "pull", refreshAt: new Date(0) });
    const { says } = free;
    free.says = (asked, signal) => (asked.some(({ reference }) => reference === "o/r#1") ? Promise.reject(new Error("bug")) : says(asked, signal));
    await round();
    for (let i = 0; i < 2; i++) await after(MINUTE);
    expect((await shown(item)).filter(([, state]) => !state)).toHaveLength(1);
  });

  it("is asked in full requests again once those that failed had their turn, also where something is always due", async () => {
    const item = await row();
    for (const [i, url] of pulls("free.example", 300).entries())
      put(item, [url], { provider: "free", reference: `o/r#${i + 1}`, kind: "pull", refreshAt: new Date(i < 25 ? 0 : 1) });
    const { says } = free;
    free.says = () => Promise.reject(new Error("once"));
    await round();
    free.says = says;
    await after(MINUTE);
    expect(free.asked.slice(1).map((one) => one.references.length)).toContain(25);
    await after(MINUTE);
    await after(MINUTE);
    await after(MINUTE);
    expect((await shown(item)).filter(([, state]) => !state)).toEqual([]);
    // Those 25, and the one that showed that it answers again.
    expect(free.asked.filter((one) => one.references.length === 1)).toHaveLength(26);
  });

  it("isn't left alone for what the connection before said", async () => {
    const item = await row();
    await add(item, PULL);
    let fail = (_: Error) => {};
    free.says = () => new Promise((_, reject) => (fail = reject));
    const before = round();
    await vi.waitFor(() => expect(free.asked).toHaveLength(1));
    free.says = () => [{ reference: "o/r#41", state: "merged" }];
    app.linkProviders.again("free", a);
    await vi.waitFor(async () => expect((await shown(item))[0]![1]).toBe("PR #41 · merged"));
    fail(new SlowDown(DAY / 1000));
    await before;
    const asked = free.asked.length;
    await after(15 * MINUTE);
    expect([free.asked.length - asked, await failing()]).toEqual([1, []]);
  });

  it("is asked and heard again after the clock of the server was years ahead", async () => {
    const item = await row();
    const ahead = new Date(Date.now() + 1000 * DAY);
    const before = { provider: "free", kind: "pull", state: "open", checkedAt: ahead, refreshAt: ahead };
    put(item, [PULL], { ...before, reference: "o/r#41" });
    put(item, ["https://free.example/o/r/pull/42"], { ...before, reference: "o/r#42" });
    expect(change("free", "o/r#42", "merged", "everywhere")).toBe(1);
    free.says = (asked) => asked.map(({ reference }) => ({ reference, state: "merged" }));
    await after(60 * MINUTE);
    expect(references(free)).toContain("o/r#41");
    expect((await shown(item)).map(([, state]) => state)).toEqual(["PR #41 · merged", "PR #42 · merged"]);
  });

  it("looks through links again after the clock went back while the server ran", async () => {
    const item = await row();
    const now = Date.now();
    await after(1000 * DAY);
    vi.setSystemTime(now);
    put(item, [PULL]);
    await after(60 * MINUTE);
    expect(references(free)).toEqual(["o/r#41"]);
  });

  it("holds up no other host and no other space", async () => {
    const [here, there] = [await row(), await row(inB)];
    for (const host of ["down.free.example", "up.free.example"])
      put(here, [`https://${host}/o/r/pull/1`], { provider: "free", reference: host, kind: "pull", refreshAt: new Date(0) });
    put(there, ["https://down.free.example/o/r/pull/2"], { provider: "free", reference: "b", kind: "pull", refreshAt: new Date(0) });
    const { says } = free;
    free.says = (asked, signal) => (asked[0]!.reference === "down.free.example" ? Promise.reject(new Error("down")) : says(asked, signal));
    await round();
    expect([await shown(here), await shown(there)]).toEqual([
      [
        [null, null],
        ["Title of up.free.example", "PR #undefined · Not done"],
      ],
      [["Title of b", "PR #undefined · Not done"]],
    ]);
  });

  it("holds up none of its other connections in the space, and asks for each by itself", async () => {
    await app.close();
    const split = forge("split", { apart: (reference) => reference.split("#")[0]! });
    split.says = (found) => {
      if (found[0]!.reference.startsWith("o/bad")) throw new SlowDown(3600);
      return found.map(({ reference }) => ({ reference, state: "open", title: reference }));
    };
    await begin({ split });
    const item = await row();
    for (const url of ["o/bad/pull/1", "o/good/pull/1", "o/bad/pull/2", "o/good/pull/2"]) await add(item, `https://split.example/${url}`);
    await round();
    expect(split.asked.every(({ references: asked }) => new Set(asked.map((one) => one.split("#")[0])).size === 1)).toBe(true);
    expect((await shown(item)).map(([title]) => title)).toEqual([null, "o/good#1", null, "o/good#2"]);
    split.asked.length = 0;
    await after(16 * MINUTE);
    expect(references(split).sort()).toEqual(["o/good#1", "o/good#2"]);
  });

  it("is left alone as long as it asks, and a day at most", async () => {
    const item = await row();
    await add(item, PULL);
    free.says = () => Promise.reject(new SlowDown(3 * 60 * 60));
    await round();
    await after(179 * MINUTE);
    expect(free.asked).toHaveLength(1);
    expect(await failing()).toMatchObject([{ error: "slow_down", nextAt: "2027-01-10T13:00:00.000Z" }]);
    free.says = () => Promise.reject(new SlowDown(1e9));
    await after(MINUTE);
    expect(free.asked).toHaveLength(2);
    await after(DAY);
    expect(free.asked).toHaveLength(3);
  });

  it("is forgotten as failing when nothing is left to ask it", async () => {
    const item = await row();
    const { id } = await add(item, PULL);
    free.says = () => Promise.reject(new Error("down"));
    await round();
    expect(await failing()).toHaveLength(1);
    ok(await anna.delete(at(item, id)));
    await after(MINUTE);
    expect(await failing()).toEqual([]);
  });

  it("costs nobody their link when it can't say whether it knows an address, nor their page when it can't name a state", async () => {
    const item = await row();
    for (const known of [
      () => {
        throw new Error("bug");
      },
      () => ({ reference: "", kind: "pull" }),
      () => ({ reference: "x".repeat(301), kind: "pull" }),
      () => ({ reference: "x", kind: "constructor" }),
      () => 7 as never,
    ]) {
      free.known = known;
      await add(item, `https://${randomUUID()}.example/`);
    }
    expect(stored(item).map(({ provider }) => provider)).toEqual(Array(5).fill(null));
    (free.kinds as Record<string, () => string>).broken = () => {
      throw new Error("bug");
    };
    put(item, [PULL], { provider: "free", reference: "x", kind: "broken", state: "open", checkedAt: new Date() });
    expect((await shown(item)).at(-1)).toEqual([null, null]);
  });
});

it("takes what a provider says for the text of a stranger", async () => {
  const item = await row();
  for (let n = 1; n <= 6; n++) await add(item, `https://free.example/o/r/pull/${n}`);
  const news = (n: number, more: object) => ({ reference: `o/r#${n}`, state: "open", ...more });
  free.says = () => [
    news(1, { title: `A\u0000B\u202Egnp.exe <b>${"x".repeat(400)}`, kind: "issue" }),
    news(2, { title: "\u200b\u202e" }),
    news(3, { state: "constructor" }),
    news(4, { title: { toString: () => "x" } }),
    news(5, { data: { big: "x".repeat(4000) } }),
    news(6, { kind: "toString" }),
    news(99, { title: "Nobody asked" }),
  ];
  await round();
  const [first, ...others] = await shown(item);
  expect(first).toEqual([`A Bgnp.exe <b>${"x".repeat(285)}`, "Issue #1 · Not done"]);
  expect(others).toEqual([[null, "PR #2 · Not done"], ...Array(4).fill([null, null])]);
  expect(warned).toContainEqual({ provider: "free", refused: 5 });
  // Two that made sense: it isn't down.
  expect(await failing()).toEqual([]);
  // Asked about by copies: what it does to them stays there.
  free.says = (asked) => {
    for (const link of asked as LinkReference[]) link.reference = "o/r#1";
    return [news(1, { title: null })];
  };
  free.asked = [];
  await after(15 * MINUTE);
  expect(free.asked).toHaveLength(1);
  expect((await shown(item))[0]).toEqual([null, "Issue #1 · Not done"]);
});

describe("a provider of a feature", () => {
  const PULL = "https://owned.example/o/r/pull/41";
  let here: string;
  let there: string;
  beforeEach(async () => {
    [here, there] = [await row(), await row(inB)];
  });

  it("knows links where the feature is on, and is never asked about others", async () => {
    await add(here, PULL);
    await add(there, PULL);
    put(there, ["https://owned.example/o/r/pull/42"], {
      provider: "owned",
      reference: "o/r#42",
      kind: "pull",
      state: "open",
      checkedAt: new Date(),
      refreshAt: new Date(0),
    });
    await after(2 * 60 * MINUTE);
    expect(new Set(owned.asked.map(({ space }) => space))).toEqual(new Set([a]));
    expect(await shown(here)).toEqual([["Title of o/r#41", "PR #41 · Not done"]]);
    // A plain link, whose title comes from the page; one from when it was on is plain, too.
    expect(await shown(there)).toEqual([
      ["The page", null],
      [null, null],
    ]);
    expect(change("owned", "o/r#42", "merged", [b])).toBe(0);
    expect(change("owned", "o/r#42", "merged", "everywhere")).toBe(0);
    expect(stored(there).map(({ state }) => state)).toEqual([null, "open"]);
  });

  const switches: [string, (on: boolean) => Promise<unknown>][] = [
    ["by the owner", (on) => turn(a, on)],
    ["by an administrator", async (on) => ok(await boris.patch("/api/admin/plugins/probe", { enabled: on }))],
    [
      "by the policy of the team",
      async (on) => {
        app.db.insert(teams).values({ id: "team", name: "Team" }).onConflictDoNothing().run();
        app.db
          .insert(workspaceOwnership)
          .values({ workspaceId: a, teamId: "team" })
          .onConflictDoUpdate({ target: workspaceOwnership.workspaceId, set: { teamId: "team" } })
          .run();
        patchPolicy(app.db, { kind: "team", id: "team" }, on ? 1 : 0, { features: { plugins: on } });
      },
    ],
  ];
  it.each(switches)("says and does nothing more while it is off %s, and is back with the next round", async (_, set) => {
    await add(here, PULL);
    await round();
    await set(false);
    owned.asked = [];
    owned.says = () => [{ reference: "o/r#41", state: "merged" }];
    // Its title may be private, so it isn't shown to whoever gets the item meanwhile.
    expect(await shown(here)).toEqual([[null, null]]);
    await after(DAY);
    expect([owned.asked, change("owned", "o/r#41", "merged", [a]), change("owned", "o/r#41", "merged", "everywhere")]).toEqual([[], 0, 0]);
    expect(stored(here)[0]!.state).toBe("open");
    await set(true);
    await round();
    expect([owned.asked.length, await shown(here)]).toEqual([1, [["Title of o/r#41", "PR #41 · merged"]]]);
  });

  it("leaves what it said behind when the page moves to another space", async () => {
    await turn(b, true);
    const page = ok(await anna.post("/api/pages", { workspaceId: a, title: "Plan" })).page.id as string;
    await add(page, PULL);
    const { id } = await add(page, "https://owned.example/o/r/pull/42");
    ok(await anna.patch(at(page, id), { title: "Ours" }));
    await round();
    // The connection of B knows neither.
    owned.known = () => null;
    ok(await anna.post(`/api/pages/${page}/move`, { workspaceId: b, parentId: null }));
    owned.asked = [];
    await after(2 * 60 * MINUTE);
    expect([await shown(page), owned.asked, change("owned", "o/r#41", "merged", [a])]).toEqual([
      [
        [null, null],
        ["Ours", null],
      ],
      [],
      0,
    ]);
  });

  describe("with titles that may be private", () => {
    const LATER = 2 * 60 * MINUTE;
    let guest: Client;
    beforeEach(async () => {
      guest = await inviteUser(app, boris, { name: "Guest", email: "guest@example.com", password: "guest-password", locale: "en" });
      ok(await anna.put(`/api/pages/${here}/shares`, { userId: await guest.id(), role: "editor" }));
    });

    it("isn't asked about the link of somebody who has only this item, then or later", async () => {
      const given = await add(here, PULL, guest);
      await add(here, "https://owned.example/o/r/pull/42");
      await round();
      // Who may read the item reads what a member added.
      const both = [
        ["The page", null],
        ["Title of o/r#42", "PR #42 · Not done"],
      ];
      expect(await shown(here, guest)).toEqual(both);
      await after(LATER);
      app.linkProviders.again("owned", a);
      await round();
      await turn(a, false);
      await round();
      await turn(a, true);
      await round();
      expect(change("owned", "o/r#41", "merged", [a], { title: "Secret" })).toBe(0);
      expect([new Set(references(owned)), await shown(here, guest)]).toEqual([new Set(["o/r#42"]), both]);
      // Nor does a name given by a member, or being one by now, change that.
      ok(await anna.patch(at(here, given.id), { title: "Ours" }));
      ok(await anna.put(`/api/workspaces/${a}/members`, { userId: await guest.id(), role: "viewer" }));
      await after(LATER);
      expect(references(owned)).not.toContain("o/r#41");
      expect(stored(here).find(({ id }) => id === given.id)).toMatchObject({ byMember: false, provider: null });
    });

    it("tells members from guests by the space: a whole database isn't enough, a group is", async () => {
      ok(await anna.put(`/api/pages/${inA}/shares`, { userId: await guest.id(), role: "full" }));
      await add(here, PULL, guest);
      await round();
      expect(owned.asked).toEqual([]);
      const group = ok(await boris.post("/api/admin/groups", { name: "Team" })).group.id as string;
      ok(await boris.put(`/api/admin/groups/${group}/members`, { userId: await guest.id() }));
      ok(await anna.put(`/api/workspaces/${a}/groups`, { groupId: group, role: "viewer" }));
      await add(here, "https://owned.example/o/r/pull/42", guest);
      await round();
      expect(references(owned)).toEqual(["o/r#42"]);
    });

    it("is asked still about a member's link that a guest gave a name", async () => {
      const { id } = await add(here, PULL);
      ok(await guest.patch(at(here, id), { title: "Theirs" }));
      await round();
      expect([stored(here)[0]!.byMember, await shown(here)]).toEqual([true, [["Theirs", "PR #41 · Not done"]]]);
    });

    it("is asked once a member adds the link again, whatever role that has", async () => {
      const { id } = await add(here, PULL, guest);
      // The same thing by another address is no second one: nobody knows what the first is.
      await add(here, `${PULL}/files`);
      ok(await anna.delete(at(here, id)));
      await round();
      expect(await shown(here)).toEqual([["Title of o/r#41", "PR #41 · Not done"]]);
      ok(await anna.put(`/api/workspaces/${a}/members`, { userId: await guest.id(), role: "viewer" }));
      await add(here, "https://owned.example/o/r/pull/43", guest);
      await round();
      expect((await shown(here))[1]).toEqual(["Title of o/r#43", "PR #43 · Not done"]);
    });

    it("isn't asked about it after a move to another space either", async () => {
      await turn(b, true);
      const page = ok(await anna.post("/api/pages", { workspaceId: a, title: "Plan" })).page.id as string;
      ok(await anna.put(`/api/pages/${page}/shares`, { userId: await guest.id(), role: "editor" }));
      await add(page, PULL, guest);
      await add(page, "https://owned.example/o/r/pull/42");
      ok(await anna.post(`/api/pages/${page}/move`, { workspaceId: b, parentId: null }));
      await after(LATER);
      expect(owned.asked.filter(({ space }) => space === b)).toEqual([]);
      expect((await shown(page)).map(([, state]) => state)).toEqual([null, null]);
    });

    it("isn't asked about links that come with a page from a space where a stranger is a member", async () => {
      const theirs = ok(await guest.post("/api/workspaces", { name: "Theirs" })).workspace.id as string;
      ok(await guest.put(`/api/workspaces/${theirs}/members`, { userId: await anna.id(), role: "editor" }));
      const page = ok(await guest.post("/api/pages", { workspaceId: theirs, title: "Plan" })).page.id as string;
      ok(await guest.put(`/api/pages/${page}/shares`, { userId: await guest.id(), role: "editor" }));
      await add(page, PULL, guest);
      await vi.waitFor(async () => expect(await shown(page)).toEqual([["The page", null]]));
      // Anna may edit both, and takes the page along without having seen what links it has.
      ok(await anna.post(`/api/pages/${page}/move`, { workspaceId: a, parentId: null }));
      await after(LATER);
      app.linkProviders.again("owned", a);
      await round();
      expect([owned.asked, await shown(page, guest)]).toEqual([[], [["The page", null]]]);
      // A member of the new space adds it again.
      ok(await anna.delete(at(page, stored(page)[0]!.id)));
      await add(page, PULL);
      await round();
      expect(await shown(page)).toEqual([["Title of o/r#41", "PR #41 · Not done"]]);
    });

    it("is asked about everybody's links if its titles are public", async () => {
      owned.privateTitles = false;
      await add(here, PULL, guest);
      put(here, ["https://owned.example/o/r/pull/42"], { byMember: false });
      await round();
      expect(references(owned)).toEqual(["o/r#41"]);
      await after(LATER);
      expect((await shown(here)).map(([, state]) => state)).toEqual(["PR #41 · Not done", "PR #42 · Not done"]);
    });
  });

  describe("whose connection is gone", () => {
    const release = (of?: (reference: string) => boolean) => app.linkProviders.release(app.db, "owned", a, of);

    it("leaves plain links behind, with the names that people gave, and says nothing more of them", async () => {
      await turn(b, true);
      await add(here, PULL);
      const { id } = await add(here, "https://owned.example/o/r/pull/42");
      ok(await anna.patch(at(here, id), { title: "Ours" }));
      await add(here, "https://free.example/o/r/pull/41");
      await add(there, PULL);
      await round();
      const told = await tab(anna);
      owned.known = () => null;
      expect(release()).toBe(2);
      expect(told()).toEqual([here]);
      owned.asked = [];
      await after(2 * 60 * MINUTE);
      expect([await shown(here), new Set(owned.asked.map(({ space }) => space)), change("owned", "o/r#41", "merged", [a])]).toEqual([
        [
          [null, null],
          ["Ours", null],
          ["Title of o/r#41", "PR #41 · Not done"],
        ],
        new Set([b]),
        0,
      ]);
      // Other spaces have their own.
      expect(await shown(there)).toEqual([["Title of o/r#41", "PR #41 · Not done"]]);
      expect(stored(here).find(({ url }) => url === PULL)).toMatchObject({
        provider: null,
        reference: null,
        kind: null,
        state: null,
        data: null,
        checkedAt: null,
        refreshAt: null,
      });
      expect(() => app.linkProviders.release(app.db, "gone", a)).toThrow();
    });

    it("keeps those of its other connections", async () => {
      await add(here, PULL);
      await add(here, "https://owned.example/o/other/pull/1");
      await round();
      expect(release((reference) => reference.startsWith("o/r#"))).toBe(1);
      expect(await shown(here)).toEqual([
        [null, null],
        ["Title of o/other#1", "PR #1 · Not done"],
      ]);
      expect(release(() => false)).toBe(0);
    });

    it("isn't heard any more, nor waited for, also by the connection that comes after it", async () => {
      await add(here, PULL);
      let give = (_: unknown) => {};
      owned.says = () => new Promise((resolve) => (give = resolve));
      const before = round();
      await vi.waitFor(() => expect(owned.asked).toHaveLength(1));
      release();
      owned.says = () => [];
      app.linkProviders.again("owned", a);
      await vi.waitFor(() => expect(owned.asked).toHaveLength(2));
      give([{ reference: "o/r#41", state: "open", title: "Secret of the one before" }]);
      await before;
      expect(await shown(here)).toEqual([[null, null]]);
      owned.says = () => Promise.reject(new SlowDown(DAY / 1000));
      await after(15 * MINUTE);
      expect(await failing()).toHaveLength(1);
      release();
      expect(await failing()).toEqual([]);
    });
  });

  it("is asked at once when it comes back, however long it was to wait", async () => {
    await add(here, PULL);
    const { says } = owned;
    owned.says = () => Promise.reject(new SlowDown(DAY / 1000));
    await round();
    await turn(a, false);
    await round();
    expect(await failing()).toEqual([]);
    await turn(a, true);
    owned.says = says;
    // Added while it was off.
    put(here, ["https://owned.example/o/r/pull/42"]);
    await round();
    expect((await shown(here)).map(([, state]) => state)).toEqual(["PR #41 · Not done", "PR #42 · Not done"]);
    // The same for a connection that was repaired.
    owned.says = () => Promise.reject(new SlowDown(DAY / 1000));
    await after(15 * MINUTE);
    owned.says = () => [{ reference: "o/r#41", state: "merged" }];
    app.linkProviders.again("owned", a);
    await round();
    expect((await shown(here))[0]![1]).toBe("PR #41 · merged");
  });

  it("changes nothing when it was switched off while it was thinking", async () => {
    await add(here, PULL);
    let give = (_: unknown) => {};
    owned.says = () => new Promise((resolve) => (give = resolve));
    const done = round();
    await vi.waitFor(() => expect(owned.asked).toHaveLength(1));
    await turn(a, false);
    give([{ reference: "o/r#41", state: "merged", title: "Late" }]);
    await done;
    expect(stored(here)).toMatchObject([{ state: null, title: null }]);
  });

  it("answers each space for itself, also about the same thing", async () => {
    await turn(b, true);
    await add(here, PULL);
    await add(there, PULL);
    // Only the connection of A can read it.
    const { refresh } = owned;
    owned.refresh = async (links, ask) => (
      await refresh(links, ask),
      ask.space.workspaceId === a ? [{ reference: "o/r#41", state: "open", title: "Secret" }] : []
    );
    await round();
    expect(new Set(owned.asked.map(({ space }) => space))).toEqual(new Set([a, b]));
    expect([await shown(here), await shown(there)]).toEqual([[["Secret", "PR #41 · Not done"]], [[null, null]]]);
  });

  it("says beforehand that its titles may be private", async () => {
    const features = async (space: string) => ok(await anna.get(`/api/workspaces/${space}/features`)).features;
    expect(await features(a)).toMatchObject([{ id: "probe", privateLinkTitles: true }]);
    const open = await makeProbeApp({ ...calls, linkProviders: [forge("open", { privateTitles: false })] });
    const admin = await setupAdmin(open);
    ok(await admin.patch("/api/admin/plugins/probe", { enabled: true }));
    expect(open.spaceFeatures.list(open.db, await admin.personalWorkspace())[0]).not.toHaveProperty("privateLinkTitles");
    await open.close();
  });
});

describe("a change that a provider tells of", () => {
  it("reaches every link to it in the spaces named, and no other", async () => {
    const [one, two, far] = [await row(), await row(), await row(inB)];
    for (const page of [one, two, far]) await add(page, "https://free.example/o/r/pull/41/files");
    await add(one, "https://free.example/o/r/pull/42");
    await add(one, "https://owned.example/o/r/pull/41");
    await round();
    const told = await tab(anna);
    // Space B may not learn from the connection of A.
    expect(change("free", "o/r#41", "merged", [a], { title: "Secret" })).toBe(2);
    expect(told().sort()).toEqual([one, two].sort());
    expect(await shown(one)).toEqual([
      ["Secret", "PR #41 · merged"],
      ["Title of o/r#42", "PR #42 · Not done"],
      ["Title of o/r#41", "PR #41 · Not done"],
    ]);
    expect(await shown(far)).toEqual([["Title of o/r#41", "PR #41 · Not done"]]);
    expect(change("free", "o/r#41", "merged", "everywhere")).toBe(3);
    expect([change("free", "o/r#41", "on fire", "everywhere"), change("free", "o/r#404", "open", "everywhere")]).toEqual([0, 0]);
    expect(() => change("gone", "o/r#41", "open", "everywhere")).toThrow();
  });

  it("isn't undone by an answer that was under way", async () => {
    const item = await row();
    await add(item, "https://free.example/o/r/pull/41");
    let give = (_: unknown) => {};
    free.says = () => new Promise((resolve) => (give = resolve));
    const done = round();
    await vi.waitFor(() => expect(free.asked).toHaveLength(1));
    vi.setSystemTime(Date.now() + 1000);
    change("free", "o/r#41", "merged", "everywhere", { title: "New" });
    give([{ reference: "o/r#41", state: "open", title: "Old" }]);
    await done;
    expect(await shown(item)).toEqual([["New", "PR #41 · merged"]]);
  });

  it("isn't undone by an older one that arrives late", async () => {
    const item = await row();
    await add(item, "https://free.example/o/r/pull/41");
    await round();
    const now = Date.now();
    const tell = (state: string, seconds: number) => change("free", "o/r#41", state, [a], {}, new Date(now + seconds * 1000));
    const state = async () => (await links(item))[0]!.state!;
    vi.setSystemTime(now + 60_000);
    // From before the provider last answered.
    expect(tell("merged", -1)).toBe(0);
    // Each by when it was so, not by when it came.
    expect([tell("merged", 20), (await state()).at]).toEqual([1, new Date(now + 20_000).toISOString()]);
    expect([tell("open", 10), (await state()).state]).toEqual([0, "merged"]);
    expect([tell("open", 30), (await state()).state]).toEqual([1, "open"]);
    // A clock that is ahead there: as of now, so that it shuts nobody out.
    expect([tell("merged", 9999), (await state()).at]).toEqual([1, new Date(now + 60_000).toISOString()]);
    vi.setSystemTime(now + 61_000);
    expect([tell("open", 61), (await state()).state]).toEqual([1, "open"]);
    // No time at all, of a link that nothing is known of yet.
    await add(item, "https://free.example/o/r/pull/42");
    expect([change("free", "o/r#42", "merged", [a], {}, new Date(NaN)), stored(item)[1]!.state]).toEqual([0, null]);
  });

  it("has the provider asked again where it seems older than what is known", async () => {
    const [item, far] = [await row(), await row(inB)];
    for (const page of [item, far]) await add(page, "https://free.example/o/r/pull/41");
    await round();
    free.asked = [];
    free.says = () => [{ reference: "o/r#41", state: "merged" }];
    // True, but by a clock that is a little behind.
    expect(change("free", "o/r#41", "merged", [a], {}, new Date(Date.now() - 1))).toBe(0);
    await round();
    expect([free.asked, (await shown(item))[0]![1]]).toEqual([[{ space: a, references: ["o/r#41"] }], "PR #41 · merged"]);
    // One that is believed asks nothing.
    change("free", "o/r#41", "open", [a]);
    await round();
    expect(free.asked).toHaveLength(1);
  });

  it("counts from when it was asked for, in an answer, and is soon asked about if it is old", async () => {
    const item = await row();
    await add(item, "https://free.example/o/r/pull/41");
    const now = Date.now();
    let give = (_: unknown) => {};
    free.says = () => new Promise((resolve) => (give = resolve));
    const done = round();
    await vi.waitFor(() => expect(free.asked).toHaveLength(1));
    vi.setSystemTime(now + 10_000);
    give([{ reference: "o/r#41", state: "open" }]);
    await done;
    // Merged while it was thinking, which it may not have seen.
    expect(change("free", "o/r#41", "merged", [a], {}, new Date(now + 5000))).toBe(1);
    const other = await row();
    await add(other, "https://free.example/o/r/pull/42");
    change("free", "o/r#42", "open", [a], {}, new Date(now - 60 * MINUTE));
    free.says = (asked) => asked.map(({ reference }) => ({ reference, state: "merged" }));
    await round();
    expect((await shown(other))[0]![1]).toBe("PR #42 · merged");
  });

  it("is found in a few milliseconds among 10,000 links", async () => {
    const item = await row();
    const urls = Array.from({ length: 10_000 }, (_, i) => `https://free.example/o/r/pull/${i}`);
    app.db.$client.transaction(() => {
      const insert = app.db.$client.prepare(
        "INSERT INTO external_links (id, page_id, url, address, provider, reference, kind, refresh_at) VALUES (?, ?, ?, ?, 'free', ?, 'pull', ?)",
      );
      for (const [i, url] of urls.entries()) insert.run(randomUUID(), item, url, url, `o/r#${i}`, Date.now() + DAY);
    })();
    const prepared = vi.spyOn(app.db.$client, "prepare");
    for (let i = 0; i < 20; i++) expect(change("free", `o/r#${i * 400}`, "merged", [a])).toBe(1);
    const [update] = prepared.mock.calls.flat().filter((text) => /^update "external_links"/i.test(text)) as [string];
    prepared.mockRestore();
    // Asked of the plan, as a busy machine is no measure (0.1 ms on a quiet one): one search by its reference, no look at every link.
    const plan = app.db.$client.prepare(`EXPLAIN QUERY PLAN ${update}`).all(Array(update.split("?").length - 1).fill("[]")) as { detail: string }[];
    expect(plan[0]!.detail).toContain("external_links_reference (provider=? AND reference=?)");
  });
});

it("counts previews and web links of one person together", async () => {
  const item = await row();
  const url = "https://plain.example/";
  for (let i = 0; i < 30; i++) expect((await anna.get(`/api/link-preview?url=${url}`)).statusCode).toBe(200);
  await add(item, url);
  for (let i = 1; i < 30; i++) expect((await send(item, url)).statusCode).toBe(409);
  expect([(await send(item, url)).statusCode, (await anna.get(`/api/link-preview?url=${url}`)).statusCode]).toEqual([429, 429]);
  expect((await boris.get(`/api/link-preview?url=${url}`)).statusCode).toBe(200);
});
