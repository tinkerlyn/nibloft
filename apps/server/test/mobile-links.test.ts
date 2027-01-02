import { randomUUID } from "node:crypto";
import { mobileCommandResultsSchema, type MobileDeviceCommand, type MobileLinkCommand, type PageLinks, type WebLinks } from "@nibloft/shared";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { timeOrderedId } from "../src/audit.js";
import { LINK_PREVIEWS_PER_MINUTE } from "../src/link-preview.js";
import { Client, inviteUser, makeApp, setupAdmin } from "./helpers.js";
import { bearer, signInDevice } from "./mobile-session-helpers.js";

/** The section "Links" of a page from a device: read by the browser's routes, changed by commands (mobile/commands/links.ts). */

const web = vi.hoisted(() => ({ asked: [] as string[] }));
vi.mock("../src/net.js", async (original) => ({
  ...(await original<typeof import("../src/net.js")>()),
  outboundRequest: async (to: URL | string) => {
    const url = String(to);
    web.asked.push(url);
    return { ok: true, status: 200, url: new URL(url), headers: { "content-type": "text/html" }, body: Buffer.from("<title>Read from the site</title>") };
  },
}));

type Auth = Record<string, string>;
type Made<T extends MobileLinkCommand["type"]> = Extract<MobileLinkCommand, { type: T }>;

let app: FastifyInstance;
let boris: Client;
let alice: Client;
let cara: Client;
let eve: Client;
let anon: Client;
let aliceAuth: Auth;
let generation: string;
let team: string;
/** In the team: Alice edits them, Cara reads them. */
let plan: string;
let open: string;
/** In Boris's own space. */
let hidden: string;

const ok = <T = any>(res: LightMyRequestResponse): T => {
  expect(res.statusCode, res.body).toBe(200);
  return res.json();
};
const device = async (client: Client) => bearer((await signInDevice(anon, client)).access_token);
const get = (path: string, auth: Auth) => anon.request("GET", path, undefined, auth);
const webLinksAt = (page: string) => `/api/pages/${page}/web-links`;
const pageLinksAt = (page: string) => `/api/pages/${page}/page-links`;
const webLinks = async (page: string, auth = aliceAuth) => ok<WebLinks>(await get(webLinksAt(page), auth));
const pageLinks = async (page: string, auth = aliceAuth) => ok<PageLinks>(await get(pageLinksAt(page), auth));
const linked = async (page: string, auth = aliceAuth) => {
  const { links, linkedFrom } = await pageLinks(page, auth);
  return { links: links.map(({ id }) => id), linkedFrom: linkedFrom.map(({ id }) => id) };
};

function command<T extends MobileLinkCommand["type"]>(type: T, payload: Made<T>["payload"], dependsOn: string[] = []) {
  return { id: timeOrderedId(), type, payload, base: {}, dependsOn } as unknown as Made<T>;
}
const send = async (auth: Auth, ...commands: MobileDeviceCommand[]) =>
  mobileCommandResultsSchema.parse(ok(await anon.post("/api/mobile/v1/commands", { incarnation: generation, commands }, auth))).outcomes;
const outcome = async (queued: MobileDeviceCommand, auth = aliceAuth) => (await send(auth, queued))[0]!;
const applied = async (queued: MobileDeviceCommand, auth = aliceAuth) => expect(await outcome(queued, auth)).toMatchObject({ outcome: "applied" });
const refused = async (queued: MobileDeviceCommand, reason: string, auth = aliceAuth) => {
  const result = await outcome(queued, auth);
  expect(result).toMatchObject({ outcome: "refused", reason });
  return (result as { message: string }).message;
};
const addWeb = (page: string, url: string, linkId: string = randomUUID()) => command("webLink.add", { id: page, linkId, url });
const fresh = (path = "/") => `https://${randomUUID()}.example${path}`;

beforeEach(async () => {
  web.asked = [];
  app = await makeApp(undefined, { RATE_LIMIT: "false" });
  boris = await setupAdmin(app);
  anon = new Client(app);
  const person = (name: string) => inviteUser(app, boris, { name, email: `${name.toLowerCase()}@example.test`, password: `${name}-passphrase`, locale: "en" });
  [alice, cara, eve] = [await person("Alice"), await person("Cara"), await person("Eve")];
  team = ok(await boris.post("/api/workspaces", { name: "Team" })).workspace.id;
  ok(await boris.put(`/api/workspaces/${team}/members`, { userId: await alice.id(), role: "editor" }));
  ok(await boris.put(`/api/workspaces/${team}/members`, { userId: await cara.id(), role: "viewer" }));
  plan = await boris.createPage(team, "Plan");
  open = await boris.createPage(team, "Opening hours");
  hidden = await boris.createPage(await boris.personalWorkspace(), "Takeover of Acme");
  aliceAuth = await device(alice);
  generation = ok(await get("/api/mobile/v1/catalog/snapshot?sidebarVersion=2", aliceAuth)).watermark.incarnation;
});
afterEach(async () => {
  await app.close();
});

describe("reading on a device", () => {
  it("is advertised", async () => {
    expect(ok(await get("/api/mobile/discovery", {})).operations.commands.links).toBe(true);
  });

  it("gives what the browser gives, and nothing of what this person can't read, not even that it is there", async () => {
    ok(await boris.post(pageLinksAt(plan), { pageId: open }));
    const before = [(await get(webLinksAt(plan), aliceAuth)).body, (await get(pageLinksAt(plan), aliceAuth)).body];

    ok(await boris.post(pageLinksAt(plan), { pageId: hidden }));
    // The other way round as well: a page she can't read has this one.
    const secret = await boris.createPage(await boris.personalWorkspace(), "Buyers of Acme");
    ok(await boris.post(pageLinksAt(secret), { pageId: plan }));

    expect([(await get(webLinksAt(plan), aliceAuth)).body, (await get(pageLinksAt(plan), aliceAuth)).body]).toEqual(before);
    expect(await linked(plan)).toEqual({ links: [open], linkedFrom: [] });
    expect(await linked(open)).toEqual({ links: [], linkedFrom: [plan] });
    // Boris sees both ends of all.
    expect(await linked(plan, await device(boris))).toEqual({ links: [open, hidden], linkedFrom: [secret] });
  });

  it("lets a viewer read, and gives someone without access nothing", async () => {
    ok(await boris.post(webLinksAt(plan), { url: fresh() }));
    const viewer = await device(cara);
    expect(await webLinks(plan, viewer)).toMatchObject({ canEdit: false, links: [{ url: expect.any(String) }] });
    expect(await pageLinks(plan, viewer)).toMatchObject({ canEdit: false });
    const stranger = await device(eve);
    for (const path of [webLinksAt(plan), pageLinksAt(plan)]) expect((await get(path, stranger)).statusCode).toBe(404);
  });

  it("takes changes by commands alone", async () => {
    expect((await anon.post(webLinksAt(plan), { url: fresh() }, aliceAuth)).statusCode).toBe(403);
    expect((await anon.post(pageLinksAt(plan), { pageId: open }, aliceAuth)).statusCode).toBe(403);
    expect((await anon.request("DELETE", `${pageLinksAt(plan)}/${open}`, undefined, aliceAuth)).statusCode).toBe(403);
  });
});

describe("web link commands", () => {
  it("adds with the device's id, without a name and password, and reads the title afterwards", async () => {
    const linkId = randomUUID();
    const url = fresh("/notes");
    const add = addWeb(plan, url.replace("https://", "https://user:secret@"), linkId);
    const result = await outcome(add);
    expect(result).toMatchObject({ outcome: "applied", target: { id: plan, fields: {} } });
    await vi.waitFor(async () => expect((await webLinks(plan)).links).toEqual([{ id: linkId, url, title: "Read from the site" }]));
    expect(web.asked).toEqual([url]);

    // The same command again, and the same address by another one: still one link, under its first id, and not read again.
    expect(await outcome(add)).toEqual(result);
    await applied(addWeb(plan, url));
    expect((await webLinks(plan)).links.map(({ id }) => id)).toEqual([linkId]);
    expect(web.asked).toEqual([url]);
  });

  it("renames and removes, and counts a link that is gone as removed", async () => {
    const linkId = randomUUID();
    await applied(addWeb(plan, fresh(), linkId));
    await applied(command("webLink.rename", { id: plan, linkId, title: "Ours" }));
    expect((await webLinks(plan)).links).toMatchObject([{ id: linkId, title: "Ours" }]);
    await applied(command("webLink.remove", { id: plan, linkId }));
    await applied(command("webLink.remove", { id: plan, linkId }));
    expect((await webLinks(plan)).links).toEqual([]);
    await refused(command("webLink.rename", { id: plan, linkId, title: "Late" }), "no_permission");
  });

  it("keeps a link that comes beyond the limit on pages read, without reading its page", async () => {
    const pages = Array.from({ length: LINK_PREVIEWS_PER_MINUTE }, () => addWeb(plan, fresh()));
    await send(aliceAuth, ...pages.slice(0, 30));
    await send(aliceAuth, ...pages.slice(30));
    web.asked = [];
    const linkId = randomUUID();
    await applied(addWeb(plan, fresh(), linkId));
    expect((await webLinks(plan)).links.find(({ id }) => id === linkId)).toMatchObject({ title: null });
    expect(web.asked).toEqual([]);
  });

  it("does not take the id of another link", async () => {
    const linkId = randomUUID();
    await applied(addWeb(open, fresh(), linkId));
    await refused(addWeb(plan, fresh(), linkId), "id_reused");
    expect((await webLinks(plan)).links).toEqual([]);
  });

  it("reads no title of a page of this server itself", async () => {
    const own = `${app.config.appUrl}/p/${open}`;
    const other = fresh();
    await applied(addWeb(plan, own));
    await applied(addWeb(plan, other));
    await vi.waitFor(() => expect(web.asked).toContain(other));
    expect(web.asked).toEqual([other]);
  });

  it("asks the provider that knows an address at once, instead of reading its page", async () => {
    vi.spyOn(app.linkProviders, "recognise").mockReturnValue({ provider: "github", reference: "a/b#1", kind: "pull_request" });
    const added = vi.spyOn(app.linkProviders, "added");
    await applied(addWeb(plan, fresh()));
    await vi.waitFor(() => expect(added).toHaveBeenCalledWith("github"));
    expect(web.asked).toEqual([]);
  });

  it("takes no command with base fields", async () => {
    const sent = { ...addWeb(plan, fresh()), base: { title: { commandId: timeOrderedId() } } } as unknown as MobileDeviceCommand;
    expect((await outcome(sent)).outcome).toBe("refused");
    expect((await webLinks(plan)).links).toEqual([]);
  });

  it("refuses an address that is none", async () => {
    await refused(addWeb(plan, "ftp://example.com/file"), "validation");
    await refused(addWeb(plan, "nonsense"), "validation");
  });

  it("goes with the page made in the same batch", async () => {
    const id = randomUUID();
    const create = { id: timeOrderedId(), type: "page.create", payload: { id, workspaceId: team, title: "Made offline" }, base: {}, dependsOn: [] };
    const outcomes = await send(
      aliceAuth,
      create as unknown as MobileDeviceCommand,
      command("webLink.add", { id, linkId: randomUUID(), url: fresh() }, [create.id]),
      command("pageLink.add", { id, targetId: open }, [create.id]),
    );
    expect(outcomes.map(({ outcome }) => outcome)).toEqual(["applied", "applied", "applied"]);
    expect(await linked(id)).toEqual({ links: [open], linkedFrom: [] });
  });
});

describe("page link commands", () => {
  it("adds once whichever way round, and removes what is there or not", async () => {
    const add = command("pageLink.add", { id: plan, targetId: open });
    await applied(add);
    await applied(add);
    await applied(command("pageLink.add", { id: open, targetId: plan }));
    expect(await linked(plan)).toEqual({ links: [open], linkedFrom: [] });
    await applied(command("pageLink.remove", { id: plan, targetId: open }));
    await applied(command("pageLink.remove", { id: plan, targetId: open }));
    expect(await linked(plan)).toEqual({ links: [], linkedFrom: [] });
  });

  it("answers a hidden page as one that isn't there, adding and removing", async () => {
    const missing = randomUUID();
    const said = await refused(command("pageLink.add", { id: plan, targetId: hidden }), "no_permission");
    expect(await refused(command("pageLink.add", { id: plan, targetId: missing }), "no_permission")).toBe(said);
    ok(await boris.post(pageLinksAt(plan), { pageId: hidden }));
    expect(await refused(command("pageLink.remove", { id: plan, targetId: hidden }), "no_permission")).toBe(
      await refused(command("pageLink.remove", { id: plan, targetId: missing }), "no_permission"),
    );
    expect(await linked(plan, await device(boris))).toMatchObject({ links: [hidden] });
  });

  it("says why a page can't be linked", async () => {
    await refused(command("pageLink.add", { id: plan, targetId: plan }), "validation");
  });
});

describe("rights when a command arrives", () => {
  const all = (page: string, linkId: string = randomUUID()) => [
    addWeb(page, fresh()),
    command("webLink.rename", { id: page, linkId, title: "Changed" }),
    command("webLink.remove", { id: page, linkId }),
    command("pageLink.add", { id: page, targetId: open }),
    command("pageLink.remove", { id: page, targetId: open }),
  ];
  /** What Boris has there, which nothing below may change. */
  async function linkedBefore(page: string) {
    const url = fresh();
    const linkId = ok(await boris.post(webLinksAt(page), { url })).link.id as string;
    const other = await boris.createPage(team, "Other");
    ok(await boris.post(pageLinksAt(page), { pageId: other }));
    const boris_ = await device(boris);
    const read = async () => [(await webLinks(page, boris_)).links.map(({ id }) => id), await linked(page, boris_)];
    const before = await read();
    return { linkId, read, before };
  }
  async function noneGoThrough(page: string, reason: string, auth = aliceAuth) {
    const { linkId, read, before } = await linkedBefore(page);
    return { check: async () => {
      for (const queued of all(page, linkId)) await refused(queued, reason, auth);
      expect(await read()).toEqual(before);
    } };
  }

  it("a viewer changes nothing", async () => {
    await (await noneGoThrough(plan, "no_permission", await device(cara))).check();
  });

  it("access taken away since the command was made", async () => {
    const { check } = await noneGoThrough(plan, "no_permission");
    ok(await boris.delete(`/api/workspaces/${team}/members/${await alice.id()}`));
    await check();
  });

  it("a page locked since", async () => {
    const { check } = await noneGoThrough(plan, "locked");
    ok(await boris.patch(`/api/pages/${plan}`, { locked: true }));
    await check();
  });

  it("a page moved to the trash since", async () => {
    const { linkId } = await linkedBefore(plan);
    ok(await boris.delete(`/api/pages/${plan}`));
    for (const queued of all(plan, linkId)) await refused(queued, "target_trashed");
  });
});
