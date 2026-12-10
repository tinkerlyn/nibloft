import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { eq } from "drizzle-orm";
import * as passwords from "../src/auth/password.js";
import { invitations, pagePermissions, users } from "../src/db/schema.js";
import { Client, inviteUser, makeApp, setupAdmin } from "./helpers.js";
import { pauseAfter } from "./mobile-sharing-fixtures.js";
import { startFakeOidc, type FakeOidc } from "./oidc-fake.js";

let app: FastifyInstance;
let idp: FakeOidc;
let boris: Client;
let alice: Client;
let mails: { to: string }[];

const settings = (extra: Record<string, unknown> = {}) => ({
  label: "Microsoft",
  issuer: idp.issuer,
  clientId: idp.clientId,
  clientSecret: idp.clientSecret,
  ...extra,
});

/** Goes through the whole sign-in: Nibloft, the provider, back. Returns where Nibloft sends the browser, and the session. */
async function ssoLogin(who: Parameters<FakeOidc["authorize"]>[1], query = "") {
  const start = await app.inject({
    method: "GET",
    url: `/api/auth/sso/start${query}`,
  });
  expect(start.statusCode).toBe(302);
  const state = start.cookies.find((c) => c.name === "nibloft_sso")!;
  const back = idp.authorize(start.headers.location as string, who);
  const res = await app.inject({
    method: "GET",
    url: `/api/auth/sso/callback?${back}`,
    headers: { cookie: `nibloft_sso=${state.value}` },
  });
  expect(res.statusCode).toBe(302);
  const session = res.cookies.find((c) => c.name === "nibloft_session");
  const client = new Client(app);
  if (session) client.cookie = `nibloft_session=${session.value}`;
  return { location: res.headers.location as string, session, client, res };
}

beforeEach(async () => {
  idp = await startFakeOidc();
  mails = [];
  app = await makeApp(
    undefined,
    {},
    { mailSender: async (m) => void mails.push(m) },
  );
  boris = await setupAdmin(app);
  alice = await inviteUser(app, boris, {
    name: "Alice",
    email: "alice@example.com",
    password: "alice-password",
    locale: "en",
  });
  expect((await boris.patch(`/api/admin/users/${await alice.id()}`, { email: "alice@example.com" })).statusCode).toBe(200);
});
afterEach(async () => {
  vi.restoreAllMocks();
  await app.close();
  await idp.close();
});

describe("single sign-on", () => {
  it("is set by administrators, who never see the secret again", async () => {
    expect((await alice.get("/api/admin/sso")).statusCode).toBe(403);
    expect(
      (await app.inject({ method: "GET", url: "/api/setup" })).json().sso,
    ).toBeNull();
    expect(
      (await boris.put("/api/admin/sso", settings({ clientSecret: undefined })))
        .statusCode,
    ).toBe(400);
    const saved = (await boris.put("/api/admin/sso", settings())).json()
      .settings;
    expect(saved).toMatchObject({
      label: "Microsoft",
      issuer: idp.issuer,
      signup: "invited",
      trustProviderEmail: false,
      passwordLogin: true,
      sessionHours: 12,
      hasSecret: true,
    });
    expect(saved.redirectUri).toBe(
      "http://localhost:3000/api/auth/sso/callback",
    );
    expect(saved.scim).toEqual({
      url: "http://localhost:3000/api/scim/v2",
      enabled: false,
    });
    expect(
      JSON.stringify(
        app.db.$client.prepare("SELECT * FROM sso_settings").all(),
      ),
    ).not.toContain(idp.clientSecret);
    // Saved again without the secret: kept.
    expect(
      (
        await boris.put(
          "/api/admin/sso",
          settings({ clientSecret: undefined, label: "Contoso" }),
        )
      ).statusCode,
    ).toBe(200);
    expect(
      (await app.inject({ method: "GET", url: "/api/setup" })).json().sso,
    ).toEqual({ label: "Contoso", passwordLogin: true });
  });

  it("links an existing account by its address, then by the provider's id, with a short session", async () => {
    await boris.put("/api/admin/sso", settings());
    const first = await ssoLogin(
      {
        sub: "sub-alice",
        email: "Alice@Example.com",
        email_verified: true,
        name: "Alice Martin",
      },
      "?next=/page/abc",
    );
    expect(first.location).toBe("/page/abc");
    expect((await first.client.get("/api/auth/me")).json().user.email).toBe(
      "alice@example.com",
    );
    const hours = (first.session!.expires!.getTime() - Date.now()) / 3600_000;
    expect(hours).toBeGreaterThan(11.9);
    expect(hours).toBeLessThan(12.1);
    // The address changed at the provider: still the same account.
    const again = await ssoLogin({
      sub: "sub-alice",
      email: "alice.martin@example.com",
    });
    expect((await again.client.get("/api/auth/me")).json().user.id).toBe(
      await alice.id(),
    );
    // Only paths of this site.
    expect(
      (await ssoLogin({ sub: "sub-alice" }, "?next=//evil.example")).location,
    ).toBe("/");
    expect(
      (await ssoLogin({ sub: "sub-alice" }, `?next=${encodeURIComponent("/\\evil.example")}`)).location,
    ).toBe("/");
  });

  it("sets the landing page's signed-in hint for as long as its short session", async () => {
    await app.close();
    app = await makeApp(
      undefined,
      { APP_URL: "https://app.nibloft.com", SESSION_HINT_COOKIE_DOMAIN: "nibloft.com" },
      { mailSender: async (m) => void mails.push(m) },
    );
    boris = await setupAdmin(app);
    alice = await inviteUser(app, boris, { name: "Alice", email: "alice@example.com", password: "alice-password", locale: "en" });
    expect((await boris.patch(`/api/admin/users/${await alice.id()}`, { email: "alice@example.com" })).statusCode).toBe(200);
    await boris.put("/api/admin/sso", settings());
    const { session, res } = await ssoLogin({ sub: "sub-alice", email: "alice@example.com", email_verified: true });
    expect(session).toBeTruthy();
    expect(res.cookies.find((c) => c.name === "nibloft_signed_in")).toMatchObject({
      value: "1",
      domain: "nibloft.com",
      path: "/",
      secure: true,
      sameSite: "Lax",
      maxAge: 12 * 3600,
    });
  });

  it("doesn't trust an address the provider never checked, and can stop linking by address", async () => {
    await boris.put("/api/admin/sso", settings({ signup: "anyone" }));
    // Someone typed the administrator's address at the provider, which says it isn't verified.
    const thief = await ssoLogin({ sub: "sub-thief", email: "boris@example.com", email_verified: false });
    expect(thief.location).toBe("/login?sso_error=unverified_email");
    expect(thief.session).toBeUndefined();
    // Nor does such an address make a new account.
    expect((await ssoLogin({ sub: "sub-new", email: "new@example.com", email_verified: false })).location).toBe("/login?sso_error=unverified_email");
    // Verified: linked.
    expect((await ssoLogin({ sub: "sub-alice", email: "alice@example.com", email_verified: true })).location).toBe("/");

    // Linking off: existing accounts keep their password, new people still get an account.
    expect((await boris.put("/api/admin/sso", settings({ signup: "anyone", linkByEmail: false }))).json().settings.linkByEmail).toBe(false);
    expect((await ssoLogin({ sub: "sub-boris", email: "boris@example.com", email_verified: true })).location).toBe("/login?sso_error=not_linked");
    expect((await ssoLogin({ sub: "sub-carol", email: "carol@example.com", email_verified: true })).location).toBe("/");
    // Accounts already linked still sign in.
    expect((await ssoLogin({ sub: "sub-alice" })).location).toBe("/");
  });

  it("requires a verification claim unless an administrator trusts the provider's addresses", async () => {
    await boris.put("/api/admin/sso", settings());
    const who = { sub: "sub-alice", preferred_username: "alice@example.com" };
    expect((await ssoLogin(who)).location).toBe("/login?sso_error=unverified_email");
    expect((await ssoLogin({ ...who, email_verified: true })).location).toBe("/login?sso_error=unverified_email");

    await boris.put("/api/admin/sso", settings({ trustProviderEmail: true }));
    expect((await ssoLogin({ ...who, email: "alice@example.com", email_verified: false })).location).toBe("/login?sso_error=unverified_email");
    expect(await (await ssoLogin(who)).client.id()).toBe(await alice.id());
  });

  it("links only to a verified local address", async () => {
    const email = "jen@example.com";
    const jen = await inviteUser(app, boris, { name: "Jen", email, password: "jen-password" });
    await boris.put("/api/admin/sso", settings({ signup: "anyone" }));
    const who = { sub: "sub-jen", email, email_verified: true };
    const refused = await ssoLogin(who);
    expect(refused.location).toBe("/login?sso_error=not_linked");
    expect(refused.session).toBeUndefined();
    expect((await boris.patch(`/api/admin/users/${await jen.id()}`, { email })).statusCode).toBe(200);
    expect(await (await ssoLogin(who)).client.id()).toBe(await jen.id());
  });

  it("makes accounts only for invited people, or the domains allowed", async () => {
    await boris.put("/api/admin/sso", settings());
    expect(
      (await ssoLogin({ sub: "s-carol", email: "carol@example.com", email_verified: true })).location,
    ).toBe("/login?sso_error=no_account");
    expect((await ssoLogin({ sub: "s-x" })).location).toBe(
      "/login?sso_error=no_email",
    );

    // Invited by address.
    await boris.post("/api/admin/invitations", {
      role: "admin",
      email: "carol@example.com",
    });
    const carol = await ssoLogin({
      sub: "s-carol",
      email: "carol@example.com",
      email_verified: true,
      name: "Carol",
    });
    expect((await carol.client.get("/api/auth/me")).json().user).toMatchObject({
      name: "Carol",
      role: "admin",
    });

    // An open invitation link, followed to the provider.
    const link = (
      await boris.post("/api/admin/invitations", { role: "member" })
    )
      .json()
      .url.split("/invite/")[1];
    expect(
      (
        await app.inject({ method: "GET", url: `/api/invitations/${link}` })
      ).json().sso,
    ).toEqual({ label: "Microsoft", passwordLogin: true });
    const dan = await ssoLogin(
      { sub: "s-dan", email: "dan@other.org", email_verified: true },
      `?invite=${link}`,
    );
    expect((await dan.client.get("/api/auth/me")).json().user.email).toBe(
      "dan@other.org",
    );
    // Used up.
    expect(
      (
        await ssoLogin(
          { sub: "s-eve", email: "eve@other.org", email_verified: true },
          `?invite=${link}`,
        )
      ).location,
    ).toBe("/login?sso_error=no_account");

    await boris.put(
      "/api/admin/sso",
      settings({
        clientSecret: undefined,
        signup: "domains",
        domains: ["example.com"],
      }),
    );
    const erin = await ssoLogin({ sub: "s-erin", email: "erin@example.com", email_verified: true });
    expect((await erin.client.get("/api/auth/me")).json().user.name).toBe(
      "erin",
    );
    expect(
      (await ssoLogin({ sub: "s-eve", email: "eve@other.org", email_verified: true })).location,
    ).toBe("/login?sso_error=no_account");
  });

  it("lets a guest invited on a page sign in with the provider, and newcomers arrive as guests if chosen", async () => {
    await boris.put("/api/admin/sso", settings({ signup: "anyone", signupRole: "guest" }));
    const ws = (await boris.get("/api/workspaces")).json().workspaces[0].id;
    const page = await boris.createPage(ws, "Dossier partagé");
    const link = (await boris.post(`/api/pages/${page}/guests`, { email: "gina@dehors.fr", role: "commenter" })).json().url.split("/invite/")[1];
    const gina = await ssoLogin({ sub: "s-gina", email: "gina@dehors.fr", email_verified: true, name: "Gina" }, `?invite=${link}`);
    expect((await gina.client.get("/api/auth/me")).json().user.role).toBe("guest");
    expect((await gina.client.get(`/api/pages/${page}`)).json().page.role).toBe("commenter");
    expect((await gina.client.get("/api/workspaces")).json().workspaces).toEqual([]);

    const hugo = await ssoLogin({ sub: "s-hugo", email: "hugo@example.com", email_verified: true });
    expect((await hugo.client.get("/api/auth/me")).json().user.role).toBe("guest");
    expect((await hugo.client.get("/api/pages/shared")).json().pages).toEqual([]);

    // Guests turned off: they no longer sign in, and nobody arrives as one.
    const current = (await boris.get("/api/admin/settings")).json().settings;
    await boris.put("/api/admin/settings", { ...current, allowGuests: false });
    expect((await ssoLogin({ sub: "s-gina" })).location).toBe("/login?sso_error=disabled");
    expect((await ssoLogin({ sub: "s-ines", email: "ines@example.com", email_verified: true })).location).toBe("/login?sso_error=no_account");
  });

  it.each([
    { domain: "example.com", allowed: true },
    { domain: "outside.example", allowed: false },
  ])("applies the SSO domain policy for $domain after withdrawing a stale guest invitation", async ({ domain, allowed }) => {
    const saved = await boris.put("/api/admin/sso", settings({ signup: "domains", domains: ["example.com"], signupRole: "member" }));
    expect(saved.statusCode).toBe(200);
    const page = await boris.createPage(await boris.personalWorkspace(), "Invitation");
    const inviterId = await alice.id();
    expect((await boris.put(`/api/pages/${page}/shares`, { userId: inviterId, role: "full" })).statusCode).toBe(200);
    const email = `late@${domain}`;
    const issued = await alice.post(`/api/pages/${page}/guests`, { email, role: "editor" });
    expect(issued.statusCode).toBe(200);
    const { invitation, url } = issued.json();
    const link = url.split("/invite/")[1];
    expect((await boris.delete(`/api/pages/${page}/shares/${inviterId}`)).statusCode).toBe(200);
    const result = await ssoLogin({ sub: "late-guest", email, email_verified: true }, `?invite=${link}`);
    expect(result.location).toBe(allowed ? "/" : "/login?sso_error=no_account");
    expect(app.db.select().from(invitations).where(eq(invitations.id, invitation.id)).get()).toBeUndefined();
    expect(app.db.select().from(pagePermissions).where(eq(pagePermissions.pageId, page)).all()).toEqual([]);
    const created = app.db.select().from(users).where(eq(users.email, email)).get();
    if (allowed) {
      expect(result.session).toBeDefined();
      expect(created).toMatchObject({ role: "member", ssoSubject: "late-guest" });
      expect((await result.client.get("/api/auth/me")).json().user).toMatchObject({ email, role: "member" });
      expect((await result.client.get(`/api/pages/${page}`)).statusCode).toBe(404);
    } else {
      expect(result.session).toBeUndefined();
      expect(created).toBeUndefined();
    }
  });

  it("redeems a guest invitation only once when two SSO accepts finish hashing together", async () => {
    expect((await boris.put("/api/admin/sso", settings({ signup: "invited" }))).statusCode).toBe(200);
    const page = await boris.createPage(await boris.personalWorkspace(), "Invitation");
    const email = "concurrent-guest@example.com";
    const issued = await boris.post(`/api/pages/${page}/guests`, { email, role: "editor" });
    expect(issued.statusCode).toBe(200);
    const { invitation, url } = issued.json();
    const link = url.split("/invite/")[1];
    const stage = pauseAfter(passwords.hashPassword, 2);
    vi.spyOn(passwords, "hashPassword").mockImplementationOnce(stage.run).mockImplementationOnce(stage.run);
    const accept = () => ssoLogin({ sub: "concurrent-guest", email, email_verified: true }, `?invite=${link}`);
    const first = accept();
    const second = accept();
    const invited = () => app.db.select().from(invitations).where(eq(invitations.id, invitation.id)).get();
    const accounts = () => app.db.select().from(users).where(eq(users.email, email)).all();
    try {
      expect(await Promise.race([stage.started.then(() => "hashed"), first.then(() => "first returned"), second.then(() => "second returned")])).toBe(
        "hashed",
      );
      expect(invited()?.usedAt).toBeNull();
      expect(accounts()).toEqual([]);
    } finally {
      stage.resume();
    }
    const results = await Promise.all([first, second]);
    expect(results.map(({ location }) => location).sort()).toEqual(["/", "/login?sso_error=no_account"]);
    expect(results.filter(({ session }) => session)).toHaveLength(1);
    const enrolled = accounts();
    expect(enrolled).toMatchObject([{ role: "guest", ssoSubject: "concurrent-guest" }]);
    const [guest] = enrolled;
    expect(invited()).toMatchObject({ usedBy: guest!.id });
    expect(app.db.select().from(pagePermissions).where(eq(pagePermissions.pageId, page)).all()).toMatchObject([{ userId: guest!.id, role: "editor" }]);
  });

  it("refuses SSO redemption when an invitation expires after lookup", async () => {
    expect((await boris.put("/api/admin/sso", settings({ signup: "invited" }))).statusCode).toBe(200);
    const page = await boris.createPage(await boris.personalWorkspace(), "Invitation");
    const email = "expired-guest@example.com";
    const issued = await boris.post(`/api/pages/${page}/guests`, { email, role: "editor" });
    expect(issued.statusCode).toBe(200);
    const { invitation, url } = issued.json();
    const link = url.split("/invite/")[1];
    const stage = pauseAfter(passwords.hashPassword);
    vi.spyOn(passwords, "hashPassword").mockImplementationOnce(stage.run);
    const pending = ssoLogin({ sub: "expired-guest", email, email_verified: true }, `?invite=${link}`);
    await stage.started;
    try {
      app.db.update(invitations).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(invitations.id, invitation.id)).run();
    } finally {
      stage.resume();
    }
    const result = await pending;
    expect(result.location).toBe("/login?sso_error=no_account");
    expect(result.session).toBeUndefined();
    expect(app.db.select().from(invitations).where(eq(invitations.id, invitation.id)).get()).toMatchObject({ usedAt: null, usedBy: null });
    expect(app.db.select().from(users).where(eq(users.email, email)).get()).toBeUndefined();
    expect(app.db.select().from(pagePermissions).where(eq(pagePermissions.pageId, page)).all()).toEqual([]);
  });

  it("refuses disabled accounts, a wrong state and a cancelled sign-in", async () => {
    await boris.put("/api/admin/sso", settings());
    await boris.patch(`/api/admin/users/${await alice.id()}`, {
      disabled: true,
    });
    expect(
      (await ssoLogin({ sub: "sub-alice", email: "alice@example.com", email_verified: true }))
        .location,
    ).toBe("/login?sso_error=disabled");

    const start = await app.inject({
      method: "GET",
      url: "/api/auth/sso/start",
    });
    const state = start.cookies.find((c) => c.name === "nibloft_sso")!;
    const back = idp.authorize(start.headers.location as string, {
      sub: "x",
      email: "boris@example.com",
    });
    const forged = back.replace(/state=[^&]+/, "state=other");
    const res = await app.inject({
      method: "GET",
      url: `/api/auth/sso/callback?${forged}`,
      headers: { cookie: `nibloft_sso=${state.value}` },
    });
    expect(res.headers.location).toBe("/login?sso_error=expired");
    // Without the cookie (another browser).
    expect(
      (
        await app.inject({
          method: "GET",
          url: `/api/auth/sso/callback?${back}`,
        })
      ).headers.location,
    ).toBe("/login?sso_error=expired");
    expect(
      (
        await app.inject({
          method: "GET",
          url: `/api/auth/sso/callback?error=access_denied`,
        })
      ).headers.location,
    ).toBe("/login?sso_error=denied");
  });

  it("can turn passwords off, except for administrators", async () => {
    await boris.put("/api/admin/sso", settings({ passwordLogin: false }));
    const login = (email: string, password: string) =>
      new Client(app).post("/api/auth/login", { email, password });
    expect(
      (await login("alice@example.com", "alice-password")).statusCode,
    ).toBe(403);
    expect(
      (await login("boris@example.com", "motdepasse-admin")).statusCode,
    ).toBe(200);
    // "Forgot password" sends nothing to accounts that sign in with SSO.
    await boris.put("/api/admin/mail", {
      provider: "smtp",
      from: "n@example.com",
      smtp: {
        host: "smtp.example.com",
        port: 587,
        security: "starttls",
        user: "",
      },
    });
    await new Client(app).post("/api/auth/forgot", {
      email: "alice@example.com",
    });
    expect(mails).toHaveLength(0);
    await new Client(app).post("/api/auth/forgot", {
      email: "boris@example.com",
    });
    expect(mails.map((m) => m.to)).toEqual(["boris@example.com"]);
    const link = (
      await boris.post("/api/admin/invitations", { role: "member" })
    )
      .json()
      .url.split("/invite/")[1];
    const accept = await new Client(app).post(
      `/api/invitations/${link}/accept`,
      { name: "Zoe", email: "zoe@example.com", password: "zoe-password" },
    );
    expect(accept.statusCode).toBe(403);
  });
});

describe("SCIM", () => {
  let token: string;
  const scim = (method: string, url: string, body?: unknown, auth = token) =>
    app.inject({
      method: method as "GET",
      url: `/api/scim/v2${url}`,
      headers: {
        authorization: `Bearer ${auth}`,
        ...(body ? { "content-type": "application/scim+json" } : {}),
      },
      payload: body ? JSON.stringify(body) : undefined,
    });

  beforeEach(async () => {
    await boris.put("/api/admin/sso", settings());
    token = (await boris.post("/api/admin/sso/scim-token", {})).json().token;
  });

  it("needs its token", async () => {
    expect((await scim("GET", "/Users", undefined, "nope")).statusCode).toBe(
      401,
    );
    expect(
      (await scim("GET", "/Users", undefined, "nt_personal")).json().schemas[0],
    ).toContain("Error");
    expect(
      (await boris.get("/api/admin/sso")).json().settings.scim.enabled,
    ).toBe(true);
    await boris.delete("/api/admin/sso/scim-token");
    expect((await scim("GET", "/Users")).statusCode).toBe(401);
  });

  it("finds, creates and updates accounts as Entra ID does", async () => {
    const found = (
      await scim(
        "GET",
        `/Users?filter=${encodeURIComponent('userName eq "ALICE@example.com"')}`,
      )
    ).json();
    expect(found).toMatchObject({
      totalResults: 1,
      Resources: [{ userName: "alice@example.com", active: true }],
    });
    expect(
      (
        await scim(
          "GET",
          `/Users?filter=${encodeURIComponent('userName eq "nobody@example.com"')}`,
        )
      ).json().totalResults,
    ).toBe(0);

    const created = await scim("POST", "/Users", {
      schemas: ["urn:ietf:params:scim:schemas:core:2.0:User"],
      externalId: "frank",
      userName: "frank@example.com",
      active: true,
      displayName: "Frank Ocean",
      emails: [{ primary: true, type: "work", value: "frank@example.com" }],
      name: { givenName: "Frank", familyName: "Ocean" },
    });
    expect(created.statusCode).toBe(201);
    expect(created.headers["content-type"]).toContain("application/scim+json");
    const id = created.json().id;
    expect(created.json()).toMatchObject({
      externalId: "frank",
      userName: "frank@example.com",
      displayName: "Frank Ocean",
      active: true,
    });
    expect(
      (await scim("POST", "/Users", { userName: "frank@example.com" }))
        .statusCode,
    ).toBe(409);
    expect(
      (
        await scim(
          "GET",
          `/Users?filter=${encodeURIComponent('externalId eq "frank"')}`,
        )
      ).json().Resources[0].id,
    ).toBe(id);

    // Entra's own style: op names capitalised, booleans as text.
    const patched = await scim("PATCH", `/Users/${id}`, {
      schemas: ["urn:ietf:params:scim:api:messages:2.0:PatchOp"],
      Operations: [
        { op: "Replace", path: "displayName", value: "Frank O." },
        {
          op: "Replace",
          path: 'emails[type eq "work"].value',
          value: "frank.ocean@example.com",
        },
      ],
    });
    expect(patched.json()).toMatchObject({
      displayName: "Frank O.",
      userName: "frank.ocean@example.com",
    });

    // Then signs in with SSO: the same account.
    const frank = await ssoLogin({
      sub: "s-frank",
      email: "frank.ocean@example.com",
      email_verified: true,
    });
    expect((await frank.client.get("/api/auth/me")).json().user.id).toBe(id);
  });

  it("excludes unverified addresses from provisioning matches", async () => {
    const email = "jen@example.com";
    const jen = await inviteUser(app, boris, { name: "Jen", email, password: "jen-password" });
    const lookup = (attr: string) => scim("GET", `/Users?filter=${encodeURIComponent(`${attr} eq "${email}"`)}`);
    expect((await lookup("userName")).json().totalResults).toBe(0);
    expect((await lookup("emails.value")).json().totalResults).toBe(0);
    expect((await scim("GET", "/Users")).json().Resources.map((user: { userName: string }) => user.userName)).not.toContain(email);
    expect((await scim("POST", "/Users", { userName: email })).statusCode).toBe(409);
    expect((await scim("GET", `/Users/${await jen.id()}`)).json().userName).toBe(email);
  });

  it("disables people who leave, and signs them out at once", async () => {
    const aliceId = await alice.id();
    expect((await alice.get("/api/auth/me")).statusCode).toBe(200);
    const res = await scim("PATCH", `/Users/${aliceId}`, {
      schemas: ["urn:ietf:params:scim:api:messages:2.0:PatchOp"],
      Operations: [{ op: "Replace", path: "active", value: "False" }],
    });
    expect(res.json().active).toBe(false);
    expect((await alice.get("/api/auth/me")).statusCode).toBe(401);
    expect(
      (
        await new Client(app).post("/api/auth/login", {
          email: "alice@example.com",
          password: "alice-password",
        })
      ).statusCode,
    ).toBe(403);

    // Back again (no path, value object).
    const back = await scim("PATCH", `/Users/${aliceId}`, {
      schemas: ["urn:ietf:params:scim:api:messages:2.0:PatchOp"],
      Operations: [{ op: "replace", value: { active: true } }],
    });
    expect(back.json().active).toBe(true);

    // Removed at the provider: disabled, not deleted.
    expect((await scim("DELETE", `/Users/${aliceId}`)).statusCode).toBe(204);
    expect((await scim("GET", `/Users/${aliceId}`)).json().active).toBe(false);

    // Never the last administrator.
    const borisId = await boris.id();
    const last = await scim("PATCH", `/Users/${borisId}`, {
      schemas: ["urn:ietf:params:scim:api:messages:2.0:PatchOp"],
      Operations: [{ op: "replace", path: "active", value: false }],
    });
    expect(last.statusCode).toBe(400);
    expect((await boris.get("/api/auth/me")).statusCode).toBe(200);
  });
});
