import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { Client, inviteUser, makeApp, setupAdmin } from "./helpers.js";
import { startFakeOidc, type FakeOidc } from "./oidc-fake.js";

/**
 * The router decodes the address before matching it ("/api/%77orkspaces" reaches "/api/workspaces"): every check that
 * depends on where a request goes must look at the route it matched, not at the address as sent.
 */

let app: FastifyInstance;
let boris: Client;
let alice: Client;
let aliceId: string;

beforeEach(async () => {
  app = await makeApp();
  boris = await setupAdmin(app);
  alice = await inviteUser(app, boris, { name: "Alice", email: "alice@example.com", password: "alice-password" });
  aliceId = await alice.id();
});
afterEach(() => app.close());

/** A client that authenticates with a personal token instead of the session cookie. */
class TokenClient extends Client {
  constructor(
    app: FastifyInstance,
    private token: string,
  ) {
    super(app);
  }
  request(method: string, url: string, body?: unknown, headers: Record<string, string> = {}) {
    return super.request(method, url, body, { authorization: `Bearer ${this.token}`, ...headers });
  }
}

const describeRes = (res: { raw: { req: { method?: string; url?: string } }; statusCode: number; body: string }) =>
  `${res.raw.req.method} ${res.raw.req.url} → ${res.statusCode} ${res.body.slice(0, 120)}`;

describe("guests", () => {
  async function guest() {
    const ws = await boris.personalWorkspace();
    const page = await boris.createPage(ws, "Projet client");
    const { url } = (await boris.post(`/api/pages/${page}/guests`, { email: "gina@dehors.fr", role: "editor" })).json();
    const gina = new Client(app);
    const accepted = await gina.post(`/api/invitations/${url.split("/invite/")[1]}/accept`, {
      name: "Gina",
      email: "gina@dehors.fr",
      password: "gina-password",
    });
    expect(accepted.statusCode, accepted.body).toBe(200);
    return { gina, page };
  }

  it("are refused what only members may do, however the address is spelled", async () => {
    const { gina, page } = await guest();
    const refused = [
      gina.post("/api/%77orkspaces", { name: "À moi" }),
      gina.post("/api/w%6Frkspaces", { name: "À moi" }),
      gina.post("/api/w%6frkspaces", { name: "À moi" }),
      gina.post("/api/workspace%73", { name: "À moi" }),
      gina.post("/%61pi/workspaces", { name: "À moi" }),
      gina.get("/api/users/%6cookup?email=alice@example.com"),
      gina.get("/api/users/%6Cookup?email=alice@example.com"),
      gina.get("/api/%67roups"),
      gina.get("/api/gr%6Fups"),
      gina.get("/api/%74okens"),
      gina.post("/api/%74okens", { name: "script", workspaceIds: [], readOnly: true }),
      gina.get("/api/%68ome"),
      gina.put(`/api/pages/${page}/%73hares`, { userId: aliceId, role: "viewer" }),
      gina.put(`/api/pages/${page}/public%2Dlink`, { includeSubpages: true }),
      gina.post(`/api/pages/${page}/%67uests`, { email: "ami@dehors.fr" }),
      gina.post("/api/%69mport/files", {}),
    ];
    for (const res of await Promise.all(refused)) {
      expect(res.statusCode, describeRes(res)).toBe(403);
      expect(res.json().error).toBe("guest_forbidden");
    }
    // Spellings the router doesn't decode match no route at all.
    for (const res of await Promise.all([
      gina.post("/api/%2577orkspaces", { name: "À moi" }),
      gina.post("/api%2Fworkspaces", { name: "À moi" }),
      gina.post("/api%2fworkspaces", { name: "À moi" }),
      gina.get("/api/users%2Flookup?email=alice@example.com"),
    ]))
      expect(res.statusCode, describeRes(res)).toBe(404);
    expect((await gina.get("/api/workspaces")).json().workspaces).toEqual([]);
  });
});

describe("personal API tokens", () => {
  it("stay within what tokens may do, however the address is spelled", async () => {
    const personal = await boris.personalWorkspace();
    const team = (await boris.post("/api/workspaces", { name: "Équipe" })).json().workspace.id as string;
    const shared = await alice.createPage(await alice.personalWorkspace(), "Partagée avec Boris");
    await alice.put(`/api/pages/${shared}/shares`, { userId: await boris.id(), role: "viewer" });
    const created = await boris.post("/api/tokens", { name: "Script", workspaceIds: [personal], readOnly: false, expiresInDays: null });
    expect(created.statusCode, created.body).toBe(200);
    const client = new TokenClient(app, created.json().token);
    const page = await boris.createPage(personal, "Notes");

    // "shared" lists pages from every space: kept from tokens, also when spelled otherwise.
    for (const url of ["/api/pages/shared", "/api/pages/%73hared", "/api/pages/%73h%61red", "/api/pages/%73h%61r%65%64", "/%61pi/pages/shared"]) {
      const res = await client.get(url);
      expect(res.statusCode, describeRes(res)).toBe(403);
      expect(res.json().error).toBe("token_not_allowed");
    }
    for (const [method, url] of [
      ["GET", "/api/%74okens"],
      ["POST", "/api/%74okens"],
      ["GET", "/api/admin/%75sers"],
      ["GET", "/api/%61dmin/users"],
      ["GET", `/api/pages/${page}/%73hares`],
      ["PUT", `/api/pages/${page}/public-lin%6B`],
      ["PUT", `/api/pages/${page}/public-lin%6b`],
      ["DELETE", `/api/pages/${page}/%70ermanent`],
      ["PATCH", "/api/auth/%6De"],
      ["GET", "/api/%72eminders"],
    ]) {
      const res = await client.request(method!, url!, method === "GET" ? undefined : {});
      expect(res.statusCode, describeRes(res)).toBe(403);
      expect(res.json().error).toBe("token_not_allowed");
    }
    // Not decoded by the router: no route, no answer.
    for (const url of ["/api/pages%2Fshared", "/api/pages/%2573hared"]) {
      const res = await client.get(url);
      expect(res.statusCode, describeRes(res)).toBe(404);
    }
    // What tokens may do still works when spelled otherwise, within the token's spaces.
    expect((await client.get(`/api/pages/${page}`)).statusCode).toBe(200);
    expect((await client.get(`/api/%70ages/${page}`)).statusCode).toBe(200);
    expect((await client.get(`/api/%70ages/${shared}`)).statusCode).toBe(404);
    expect((await client.get(`/api/workspaces/${team}/pages`)).statusCode).toBe(404);
  });

  it("read only when they are read-only, however the address is spelled", async () => {
    const personal = await boris.personalWorkspace();
    const page = await boris.createPage(personal, "Notes");
    const created = await boris.post("/api/tokens", { name: "Lecture", workspaceIds: [personal], readOnly: true, expiresInDays: null });
    expect(created.statusCode, created.body).toBe(200);
    const client = new TokenClient(app, created.json().token);
    const res = await client.patch(`/api/%70ages/${page}`, { title: "Changé" });
    expect(res.statusCode, describeRes(res)).toBe(403);
    expect(res.json().error).toBe("token_read_only");
  });
});

describe("cross-site requests", () => {
  it("are refused, however the address is spelled", async () => {
    const evil = { origin: "https://evil.example.com" };
    for (const url of ["/api/workspaces", "/%61pi/workspaces", "/api/%77orkspaces", "/api/w%6Frkspaces", "/api/w%6frkspaces"]) {
      const res = await boris.post(url, { name: "Piégé" }, evil);
      expect(res.statusCode, describeRes(res)).toBe(403);
      expect(res.json().error).toBe("bad_origin");
    }
    const page = await boris.createPage(await boris.personalWorkspace(), "Notes");
    const res = await boris.request("PUT", `/%61pi/pages/${page}/%73hares`, { userId: aliceId, role: "full" }, evil);
    expect(res.statusCode, describeRes(res)).toBe(403);
    expect((await alice.get(`/api/pages/${page}`)).statusCode).toBe(404);
    expect((await boris.get("/api/workspaces")).json().workspaces.map((w: { name: string }) => w.name)).not.toContain("Piégé");
    // The app's own origin, and the endpoints apps call from anywhere, still work.
    expect((await boris.post("/%61pi/workspaces", { name: "Équipe" }, { origin: "http://localhost:3000" })).statusCode).toBe(200);
    expect((await boris.post("/api/oauth/%74oken", {}, evil)).json().error).not.toBe("bad_origin");
  });
});

describe("framing", () => {
  it("never lets another site frame the page where apps are allowed, however the address is spelled", async () => {
    for (const url of ["/oauth/authorize", "/%6Fauth/authorize", "/%6fauth/authorize", "/oauth%2Fauthorize?x=1"]) {
      const res = await app.inject({ method: "GET", url });
      expect(String(res.headers["content-security-policy"]), url).toContain("frame-ancestors 'none'");
      expect(res.headers["x-frame-options"], url).toBe("DENY");
    }
    // Public pages may be framed only as the browser app recognises them: spelled plainly.
    expect((await app.inject({ method: "GET", url: "/p/some-token" })).headers["x-frame-options"]).toBeUndefined();
    expect((await app.inject({ method: "GET", url: "/%70/some-token" })).headers["x-frame-options"]).toBe("SAMEORIGIN");
  });
});

describe("live editing sessions are checked again", () => {
  let revalidate: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    revalidate = vi.spyOn(app.collab, "revalidateAll");
  });

  /** Whether the request dropped the live editing sessions. */
  async function drops(res: Promise<{ statusCode: number; body: string; raw: { req: { method?: string; url?: string } } }>) {
    revalidate.mockClear();
    const done = await res;
    expect(done.statusCode, describeRes(done)).toBeLessThan(300);
    // onResponse runs once the answer is sent.
    await new Promise((r) => setImmediate(r));
    return revalidate.mock.calls.length > 0;
  }

  async function makeGroup(name: string, members: string[]) {
    const id = (await boris.post("/api/admin/groups", { name })).json().group.id as string;
    for (const userId of members) await boris.put(`/api/admin/groups/${id}/members`, { userId });
    return id;
  }

  it("when a share is taken back, however the address is spelled", async () => {
    const page = await boris.createPage(await boris.personalWorkspace(), "Notes");
    for (const url of [
      `/api/pages/${page}/shares/${aliceId}`,
      `/api/pages/${page}/%73hares/${aliceId}`,
      `/api/p%61g%65s/${page}/sh%61res/${aliceId}`,
      `/%61pi/pages/${page}/shares/${aliceId}`,
    ]) {
      await boris.put(`/api/pages/${page}/shares`, { userId: aliceId, role: "editor" });
      expect(await drops(boris.delete(url)), url).toBe(true);
    }
    expect(await drops(boris.request("PUT", `/api/pages/${page}/%73hares`, { userId: aliceId, role: "viewer" }))).toBe(true);
    // A title change takes no access away.
    expect(await drops(boris.patch(`/api/pages/${page}`, { title: "Notes 2" }))).toBe(false);
    // Renaming a space doesn't either, nor do the trash and moves, which only close the pages they touch.
    const ws = (await boris.post("/api/workspaces", { name: "Équipe" })).json().workspace.id as string;
    expect(await drops(boris.patch(`/api/workspaces/${ws}`, { name: "Équipe 2" }))).toBe(false);
    expect(await drops(boris.delete(`/api/%70ages/${page}`))).toBe(false);
  });

  it("when access through a group is taken away", async () => {
    const ws = (await boris.post("/api/workspaces", { name: "Marketing" })).json().workspace.id as string;
    const page = await boris.createPage(ws, "Plan média");
    const group = await makeGroup("Marketing", [aliceId]);

    await boris.put(`/api/workspaces/${ws}/groups`, { groupId: group, role: "editor" });
    expect(await drops(boris.put(`/api/workspaces/${ws}/groups`, { groupId: group, role: "viewer" }))).toBe(true);
    expect(await drops(boris.delete(`/api/workspaces/${ws}/%67roups/${group}`))).toBe(true);
    await boris.put(`/api/pages/${page}/group-shares`, { groupId: group, role: "editor" });
    expect(await drops(boris.put(`/api/pages/${page}/group-shares`, { groupId: group, role: "viewer" }))).toBe(true);
    expect(await drops(boris.delete(`/api/pages/${page}/group-shares/${group}`))).toBe(true);
    expect(await drops(boris.delete(`/api/admin/groups/${group}/members/${aliceId}`))).toBe(true);
    expect(await drops(boris.delete(`/api/admin/%67roups/${group}`))).toBe(true);
  });

  it("when an account is disabled or demoted, a space member removed, guests turned off", async () => {
    const ws = (await boris.post("/api/workspaces", { name: "Équipe" })).json().workspace.id as string;
    await boris.put(`/api/workspaces/${ws}/members`, { userId: aliceId, role: "editor" });
    expect(await drops(boris.put(`/api/workspaces/${ws}/members`, { userId: aliceId, role: "viewer" }))).toBe(true);
    expect(await drops(boris.delete(`/api/workspaces/${ws}/%6Dembers/${aliceId}`))).toBe(true);
    expect(await drops(boris.patch(`/api/admin/%75sers/${aliceId}`, { disabled: true }))).toBe(true);
    const settings = (await boris.get("/api/admin/settings")).json().settings;
    expect(await drops(boris.put("/api/admin/%73ettings", { ...settings, allowGuests: false }))).toBe(true);
  });

  describe("through SCIM", () => {
    let idp: FakeOidc;
    let token: string;
    const scim = (method: string, url: string, body?: unknown) =>
      app.inject({
        method: method as "GET",
        url: `/api/scim/v2${url}`,
        headers: { authorization: `Bearer ${token}`, ...(body ? { "content-type": "application/scim+json" } : {}) },
        payload: body ? JSON.stringify(body) : undefined,
      });
    const PATCH = "urn:ietf:params:scim:api:messages:2.0:PatchOp";

    beforeEach(async () => {
      idp = await startFakeOidc();
      await boris.put("/api/admin/sso", { label: "Microsoft", issuer: idp.issuer, clientId: idp.clientId, clientSecret: idp.clientSecret });
      token = (await boris.post("/api/admin/sso/scim-token", {})).json().token;
    });
    afterEach(() => idp.close());

    it("when a group's members change, the group is deleted, or an account is removed", async () => {
      const created = await scim("POST", "/Groups", {
        schemas: ["urn:ietf:params:scim:schemas:core:2.0:Group"],
        displayName: "Ventes",
        members: [{ value: aliceId }],
      });
      expect(created.statusCode, created.body).toBe(201);
      const id = created.json().id;
      expect(await drops(scim("PATCH", `/Groups/${id}`, { schemas: [PATCH], Operations: [{ op: "Remove", path: `members[value eq "${aliceId}"]` }] }))).toBe(
        true,
      );
      expect(await drops(scim("PUT", `/%47roups/${id}`, { displayName: "Ventes", members: [] }))).toBe(true);
      expect(await drops(scim("DELETE", `/Groups/${id}`))).toBe(true);
      expect(await drops(scim("DELETE", `/Users/${aliceId}`))).toBe(true);
    });
  });
});
