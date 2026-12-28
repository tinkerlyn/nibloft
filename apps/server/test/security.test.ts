import { afterEach, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { ADMIN, Client, inviteUser, makeApp, setupAdmin } from "./helpers.js";

// Longer limits: this file is known to stop at the usual ones when several test suites run on the machine at once.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

let app: FastifyInstance;
afterEach(async () => {
  vi.restoreAllMocks();
  await app.close();
});

describe("security headers", () => {
  it("are sent with every answer, with a content policy for the interface", async () => {
    app = await makeApp(undefined, { APP_URL: "https://notes.example.com" });
    const api = await app.inject({ method: "GET", url: "/api/health" });
    expect(api.headers).toMatchObject({
      "x-content-type-options": "nosniff",
      "x-frame-options": "SAMEORIGIN",
      "referrer-policy": "same-origin",
      "strict-transport-security": "max-age=15552000",
    });
    expect(api.headers["content-security-policy"]).toBeUndefined();

    const page = await app.inject({ method: "GET", url: "/page/abc" });
    const csp = String(page.headers["content-security-policy"]).split("; ");
    expect(csp).toEqual(
      expect.arrayContaining([
        "script-src 'self'",
        "connect-src 'self' wss://notes.example.com https://api.open-meteo.com https://geocoding-api.open-meteo.com",
        "img-src 'self' data: blob: https:",
        "frame-src 'self' https:",
        "worker-src 'self' blob:",
        "object-src 'none'",
        "base-uri 'self'",
        "form-action 'self'",
        "frame-ancestors 'self'",
      ]),
    );
    // The page where apps are allowed is never framed; public pages and forms may be.
    expect(String((await app.inject({ method: "GET", url: "/oauth/authorize" })).headers["content-security-policy"])).toContain("frame-ancestors 'none'");
    const pub = await app.inject({ method: "GET", url: "/p/some-token" });
    expect(pub.headers["x-frame-options"]).toBeUndefined();
    expect(String(pub.headers["content-security-policy"])).not.toContain("frame-ancestors");
  });

  it("allows collaboration and HTTP images and embeds on a plain-HTTP installation", async () => {
    app = await makeApp(undefined, { APP_URL: "http://notes.example.com:3000" });
    const page = await app.inject({ method: "GET", url: "/page/abc", headers: { host: "other.example.com" } });
    const csp = String(page.headers["content-security-policy"]).split("; ");
    expect(csp).toEqual(
      expect.arrayContaining([
        "connect-src 'self' ws://notes.example.com:3000 https://api.open-meteo.com https://geocoding-api.open-meteo.com",
        "img-src 'self' data: blob: https: http:",
        "frame-src 'self' https: http:",
      ]),
    );
  });

  it("leave HTTPS and the content policy out when asked", async () => {
    app = await makeApp(undefined, { CONTENT_SECURITY_POLICY: "off" });
    const page = await app.inject({ method: "GET", url: "/page/abc" });
    expect(page.headers["strict-transport-security"]).toBeUndefined();
    expect(page.headers["content-security-policy"]).toBe("frame-ancestors 'self'");
    const pub = await app.inject({ method: "GET", url: "/p/some-token" });
    expect(pub.headers["content-security-policy"]).toBeUndefined();
  });
});

describe("reverse proxies", () => {
  const cases: { name: string; env: Record<string, string>; remoteAddress: string; ip: string }[] = [
    { name: "trusts a local proxy by default", env: {}, remoteAddress: "172.18.0.2", ip: "203.0.113.9" },
    { name: "ignores a public proxy by default", env: {}, remoteAddress: "198.51.100.7", ip: "198.51.100.7" },
    { name: "ignores a local proxy with trust off", env: { TRUST_PROXY: "false" }, remoteAddress: "172.18.0.2", ip: "172.18.0.2" },
    { name: "trusts a public proxy with trust on", env: { TRUST_PROXY: "true" }, remoteAddress: "198.51.100.7", ip: "203.0.113.9" },
    {
      name: "trusts a proxy on the configured subnet",
      env: { TRUST_PROXY: "198.51.100.0/24" },
      remoteAddress: "198.51.100.7",
      ip: "203.0.113.9",
    },
  ];
  it.each(cases)("$name", async ({ env, remoteAddress, ip }) => {
    app = await makeApp(undefined, env);
    app.get("/api/test-ip", async (req) => ({ ip: req.ip }));
    const res = await app.inject({ method: "GET", url: "/api/test-ip", remoteAddress, headers: { "x-forwarded-for": "203.0.113.9" } });
    expect(res.json().ip).toBe(ip);
  });
});

describe("sign-in", () => {
  const deviceCookie = "nibloft_login_device";
  const login = (n: number, password: string, device?: string, email = ADMIN.email) =>
    app.inject({
      method: "POST",
      url: "/api/auth/login",
      payload: { email, password },
      remoteAddress: "127.0.0.1",
      headers: { "x-forwarded-for": `198.51.100.${n}`, ...(device ? { cookie: `${deviceCookie}=${device}` } : {}) },
    });

  it("caps concurrent attempts across addresses and lets only the matching remembered device bypass the cap", async () => {
    app = await makeApp(undefined, { APP_URL: "https://notes.example.com" });
    const admin = await setupAdmin(app);
    const alice = { name: "Alice", email: "alice@example.com", password: "alice-password" };
    await inviteUser(app, admin, alice);
    const aliceLogin = await login(101, alice.password, undefined, alice.email);
    const aliceDevice = aliceLogin.cookies.find((c) => c.name === deviceCookie)!.value;
    const first = await login(100, ADMIN.password);
    const remembered = first.cookies.find((c) => c.name === deviceCookie)!;
    expect(remembered).toMatchObject({ httpOnly: true, secure: true, sameSite: "Lax", path: "/api/auth/login" });
    expect(remembered.expires!.getTime()).toBeGreaterThan(Date.now() + 30 * 24 * 60 * 60_000);

    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    const responses = await Promise.all(Array.from({ length: 24 }, (_, i) => login(i + 1, "wrong-password")));
    expect(responses.map((res) => res.statusCode).sort()).toEqual([...Array(20).fill(401), ...Array(4).fill(429)]);

    const [nonce, expiration] = remembered.value.split(".");
    const forged = `${nonce}.${expiration}.${"x".repeat(43)}`;
    expect((await login(105, ADMIN.password, forged)).statusCode).toBe(429);
    expect((await login(106, ADMIN.password, aliceDevice)).statusCode).toBe(429);
    const recognized = await login(107, ADMIN.password, remembered.value);
    expect(recognized.statusCode).toBe(200);
    expect(recognized.json().user.email).toBe(ADMIN.email);
    expect(recognized.cookies.find((c) => c.name === deviceCookie)?.value.split(".")[0]).toBe(nonce);
    expect((await login(108, ADMIN.password)).statusCode).toBe(429);
    expect((await login(108, alice.password, undefined, alice.email)).statusCode).toBe(200);

    clock.mockReturnValue(now + 15 * 60_000 + 1);
    expect((await login(109, ADMIN.password)).statusCode).toBe(200);
  });

  it("gives a remembered device its own failure budget across addresses", async () => {
    app = await makeApp();
    await setupAdmin(app);
    const first = await login(100, ADMIN.password);
    const device = first.cookies.find((c) => c.name === deviceCookie)!.value;
    for (let i = 1; i <= 10; i++) expect((await login(i, "wrong-password", device)).statusCode).toBe(401);
    expect((await login(11, ADMIN.password, device)).statusCode).toBe(429);

    // The device's ten failures leave the shared budget available.
    for (let i = 21; i <= 31; i++) expect((await login(i, "wrong-password")).statusCode).toBe(401);
    expect((await login(32, ADMIN.password)).statusCode).toBe(200);
  });

  it("limits one address across many emails using the trusted client IP", async () => {
    app = await makeApp(undefined, { TRUST_PROXY: "false" });
    const login = (n: number) =>
      app.inject({
        method: "POST",
        url: "/api/auth/login",
        payload: { email: `account-${n}@example.com`, password: "wrong-password" },
        remoteAddress: "198.51.100.7",
        headers: { "x-forwarded-for": `203.0.113.${n + 1}` },
      });
    for (let i = 0; i < 10; i++) expect((await login(i)).statusCode).toBe(401);
    expect((await login(10)).statusCode).toBe(429);
  });
});

describe("user directory", () => {
  it("lists the people one works with, and finds others by a verified address", async () => {
    app = await makeApp();
    const boris = await setupAdmin(app);
    const alice = await inviteUser(app, boris, { name: "Alice", email: "alice@example.com", password: "alice-password" });
    const bob = await inviteUser(app, boris, { name: "Bob", email: "bob@example.com", password: "bob-password!" });
    const carol = await inviteUser(app, boris, { name: "Carol", email: "carol@example.com", password: "carol-password" });
    expect((await boris.patch(`/api/admin/users/${await bob.id()}`, { email: "bob@example.com" })).statusCode).toBe(200);
    const names = async (c: Client) => (await c.get("/api/users")).json().users.map((u: { name: string }) => u.name);

    // Administrators see everyone; a member alone sees only themselves.
    expect(await names(boris)).toEqual(["Alice", "Bob", "Boris", "Carol"]);
    expect(await names(alice)).toEqual(["Alice"]);
    expect(JSON.stringify((await alice.get("/api/users")).json())).not.toContain("bob@example.com");

    // Someone else is found by their exact address only.
    expect((await alice.get("/api/users/lookup?email=bob")).statusCode).toBe(404);
    expect((await alice.get("/api/users/lookup?email=nobody@example.com")).statusCode).toBe(404);
    const found = (await alice.get("/api/users/lookup?email=Bob@Example.com")).json().user;
    expect(found).toMatchObject({ name: "Bob", email: "bob@example.com" });
    expect((await new Client(app).get("/api/users/lookup?email=bob@example.com")).statusCode).toBe(401);

    // A shared space: its members see each other.
    const team = (await alice.post("/api/workspaces", { name: "Équipe" })).json().workspace.id;
    expect((await alice.put(`/api/workspaces/${team}/members`, { userId: found.id, role: "editor" })).statusCode).toBe(200);
    expect(await names(alice)).toEqual(["Alice", "Bob"]);
    expect(await names(bob)).toEqual(["Alice", "Bob"]);
    expect(await names(carol)).toEqual(["Carol"]);

    // A page shared with Carol: she sees who shared it, not the others of the space, and they see her.
    const page = await alice.createPage(team, "Projet");
    expect((await alice.put(`/api/pages/${page}/shares`, { userId: await carol.id(), role: "viewer" })).statusCode).toBe(200);
    expect(await names(carol)).toEqual(["Alice", "Carol"]);
    expect(await names(bob)).toEqual(["Alice", "Bob", "Carol"]);
  });
});
