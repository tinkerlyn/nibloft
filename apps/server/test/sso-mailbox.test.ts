import { eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { hashToken } from "../src/auth/tokens.js";
import { auditEvents, emailChanges, ssoIdentities, teamInvitations, teams, users } from "../src/db/schema.js";
import { ADMIN, Client, inviteUser, makeApp, setupAdmin } from "./helpers.js";
import { bearer, signInDevice } from "./mobile-session-helpers.js";
import { pauseAfter } from "./mobile-sharing-fixtures.js";
import { startFakeOidc, type FakeOidc } from "./oidc-fake.js";

const PATH = "/api/auth/sso/mailbox";
const CALLBACK = "/api/auth/sso/callback";
const INBOX = "/api/auth/team-invitations";
const PROFILE = "/account/profile?confirmMailbox=1";
const SMTP = { provider: "smtp", from: "n@example.test", smtp: { host: "smtp.example.test", port: 587, security: "starttls", user: "" } };
const email = "jen@example.test";
const jenAtProvider = { sub: "sub-jen", email, email_verified: true };
type Who = Parameters<FakeOidc["authorize"]>[1];

let app: FastifyInstance;
let provider: FakeOidc;
let admin: Client;
let jen: Client;
let mails: { to: string; text: string }[];
let mailFails: boolean;
let logs: string[];

const now = () => Math.floor(Date.now() / 1000);
const settings = () => ({
  label: "Example Provider",
  issuer: provider.issuer,
  clientId: provider.clientId,
  clientSecret: provider.clientSecret,
  signup: "anyone",
});
const lastToken = () => mails.at(-1)?.text.match(/\/confirm-email#([\w-]+)/)?.[1] ?? "";
const confirm = (token: string, client = jen, headers?: Record<string, string>) => client.post("/api/auth/confirm-email", { token }, headers);
const proven = async (client = jen) => (await client.get(INBOX)).json().mailboxVerified;
const status = async (client = jen) => (await client.get(PATH)).json();
const account = async (client = jen) => (await client.get("/api/auth/me")).json().user;

/** Signs in through the provider in a new browser. */
async function signIn(who: Who) {
  const start = await app.inject("/api/auth/sso/start");
  const state = start.cookies.find(({ name }) => name === "nibloft_sso")!.value;
  const back = await app.inject({ url: `${CALLBACK}?${provider.authorize(start.headers.location!, who)}`, headers: { cookie: `nibloft_sso=${state}` } });
  const client = new Client(app);
  client.cookie = `nibloft_session=${back.cookies.find(({ name }) => name === "nibloft_session")!.value}`;
  return client;
}

const begin = async (client = jen) => client.post(`${PATH}/start`, { revision: (await status(client)).provider.revision });

/** Asks for a link and signs in again at the provider. Returns the provider's answer, not followed yet. */
async function authorize(client = jen, who: Who = {}) {
  const started = await begin(client);
  expect(started.statusCode, started.body).toBe(200);
  return provider.authorize(started.json().url, { ...jenAtProvider, auth_time: now(), ...who });
}

const follow = async (grant: string, client = jen) => (await client.get(`${CALLBACK}?${grant}`)).headers.location;

async function requestLink(client = jen) {
  const sent = mails.length;
  expect(await follow(await authorize(client), client)).toBe(PROFILE);
  expect(mails).toHaveLength(sent + 1);
  return lastToken();
}

beforeEach(async () => {
  provider = await startFakeOidc();
  mails = [];
  logs = [];
  mailFails = false;
  app = await makeApp(
    undefined,
    {},
    {
      logger: { level: "trace", stream: { write: (line: string) => void logs.push(line) } },
      mailSender: async (mail) => {
        // As a provider that repeats the message in its error.
        if (mailFails) throw new Error(`Rejected: ${mail.text}`);
        mails.push(mail);
      },
    },
  );
  admin = await setupAdmin(app);
  expect((await admin.put("/api/admin/mail", SMTP)).statusCode).toBe(200);
  expect((await admin.put("/api/admin/sso", settings())).statusCode).toBe(200);
  jen = await signIn(jenAtProvider);
});

afterEach(async () => {
  vi.restoreAllMocks();
  await app.close();
  await provider.close();
});

it("lets someone without a password prove their mailbox and join the team that invited them", async () => {
  app.db.insert(teams).values({ id: "team", name: "Team" }).run();
  app.db.insert(teamInvitations).values({ id: "offer", teamId: "team", email, role: "member" }).run();
  expect(await proven()).toBe(false);
  expect(await status()).toMatchObject({ provider: { label: "Example Provider" }, email, verified: false, mailEnabled: true, linkSent: false });

  const started = await begin();
  expect(started.headers["cache-control"]).toBe("no-store");
  expect(new URL(started.json().url).searchParams.get("max_age")).toBe("0");
  // The provider now says another address. The link still goes to the account's own, and only there.
  const grant = provider.authorize(started.json().url, { sub: "sub-jen", email: "elsewhere@example.test", email_verified: true, auth_time: now() });
  expect(mails).toHaveLength(0);
  const returned = await jen.get(`${CALLBACK}?${grant}`);
  expect(returned.headers).toMatchObject({ location: PROFILE, "cache-control": "no-store", "referrer-policy": "no-referrer" });
  expect(returned.cookies).toEqual([]);
  expect(mails.map(({ to }) => to)).toEqual([email]);
  expect(await status()).toMatchObject({ verified: false, linkSent: true });
  expect(await proven()).toBe(false);

  const token = lastToken();
  const [stored] = app.db.select().from(emailChanges).all();
  expect(stored).toMatchObject({ email, tokenHash: hashToken(token), confirmOnly: true });
  // Opening the link, as a mail scanner does, confirms nothing: only the page's button sends the token.
  for (const method of ["GET", "HEAD"]) await jen.request(method, "/confirm-email");
  expect((await jen.get(`/api/auth/confirm-email?token=${token}`)).statusCode).toBe(404);
  expect(await proven()).toBe(false);

  expect((await confirm(token)).json()).toEqual({ ok: true });
  expect(await account()).toMatchObject({ email, emailVerified: true });
  const [offer] = (await jen.get(INBOX)).json().invitations;
  expect((await jen.post(`${INBOX}/accept`, { invitationId: "offer", consent: true }, { "if-match": offer.etag })).statusCode).toBe(201);
  expect(await status()).toMatchObject({ verified: true, linkSent: false });
  expect((await begin()).json().error).toBe("mailbox_verified");
  const events = app.db.select().from(auditEvents).all();
  expect(events.filter(({ action }) => action === "account.email_confirmed")).toMatchObject([{ details: { email } }]);
  expect(events.filter(({ action }) => action === "account.email_changed")).toEqual([]);
});

it("accepts each provider answer and each link once, also when used twice at the same time", async () => {
  const grant = await authorize();
  const answers = await Promise.all([follow(grant), follow(grant)]);
  expect(answers.sort()).toEqual([PROFILE, `${PROFILE}&mailbox=failed`]);
  expect(mails).toHaveLength(1);
  expect(await follow(grant)).toBe(`${PROFILE}&mailbox=failed`);
  expect(mails).toHaveLength(1);

  const token = lastToken();
  const used = await Promise.all([confirm(token), confirm(token)]);
  expect(used.map(({ statusCode }) => statusCode).sort()).toEqual([200, 404]);
  expect((await confirm(token)).json().error).toBe("invalid_link");
  expect(await proven()).toBe(true);
});

it("ends the request after five minutes and the link after an hour", async () => {
  const start = Date.now();
  const grant = await authorize();
  const clock = vi.spyOn(Date, "now").mockReturnValue(start + 5 * 60_000 + 1000);
  expect(await follow(grant)).toBe(`${PROFILE}&mailbox=failed`);
  expect(mails).toHaveLength(0);
  clock.mockRestore();

  const token = await requestLink();
  const expiresAt = app.db.select().from(emailChanges).get()!.expiresAt.getTime();
  expect(expiresAt - start).toBeGreaterThanOrEqual(3600_000);
  expect(expiresAt - Date.now()).toBeLessThanOrEqual(3600_000);
  app.db
    .update(emailChanges)
    .set({ expiresAt: new Date(Date.now() - 1) })
    .run();
  expect(await status()).toMatchObject({ linkSent: false });
  expect((await confirm(token)).json().error).toBe("invalid_link");
  expect(await proven()).toBe(false);
});

it("replaces the link when a newer one is sent, whichever way it was asked for", async () => {
  const first = await requestLink();
  const second = await requestLink();
  expect((await confirm(first)).statusCode).toBe(404);

  // With a known password, the usual confirmation replaces it too, and may again change the address.
  const passwordHash = app.db.select().from(users).where(eq(users.email, ADMIN.email)).get()!.passwordHash;
  app.db.update(users).set({ passwordHash }).where(eq(users.email, email)).run();
  expect((await jen.patch("/api/auth/me", { email: "new@example.test", currentPassword: ADMIN.password })).json().emailConfirmationPending).toBe(true);
  const change = lastToken();
  expect(await status()).toMatchObject({ linkSent: false });
  expect((await confirm(second)).statusCode).toBe(404);
  const third = await requestLink();
  expect((await confirm(change)).statusCode).toBe(404);
  expect((await confirm(third)).statusCode).toBe(200);
  expect((await account()).email).toBe(email);
});

it("refuses the link to another account, a signed-out browser, an API token and a device", async () => {
  const token = await requestLink();
  const other = await signIn({ sub: "sub-other", email: "other@example.test", email_verified: true });
  const anonymous = new Client(app);
  const device = bearer((await signInDevice(anonymous, jen)).access_token);
  const personal = await jen.post("/api/tokens", { name: "Script", workspaceIds: [await jen.personalWorkspace()], readOnly: false, expiresInDays: null });
  expect((await confirm(token, other)).json().error).toBe("invalid_link");
  expect((await confirm(token, anonymous)).statusCode).toBe(401);
  for (const headers of [device, bearer(personal.json().token)]) {
    expect((await confirm(token, anonymous, headers)).statusCode).toBe(403);
    expect((await anonymous.request("GET", PATH, undefined, headers)).statusCode).toBe(403);
    expect((await anonymous.post(`${PATH}/start`, { revision: "any" }, headers)).statusCode).toBe(403);
  }
  expect((await anonymous.get(PATH)).statusCode).toBe(401);
  expect((await anonymous.post(`${PATH}/start`, { revision: "any" })).statusCode).toBe(401);
  expect([await proven(), await proven(other)]).toEqual([false, false]);
  // Another browser of the same account may use it: people read their mail elsewhere.
  expect((await confirm(token, await signIn(jenAtProvider))).statusCode).toBe(200);
  expect(await proven()).toBe(true);
});

it("ends the request and the link when the address changes, even if it changes back", async () => {
  const id = await jen.id();
  const move = async (address: string) => expect((await admin.patch(`/api/admin/users/${id}`, { email: address })).statusCode).toBe(200);
  const grant = await authorize();
  await move("moved@example.test");
  expect(await follow(grant)).toBe(`${PROFILE}&mailbox=failed`);
  expect(mails).toHaveLength(0);
  await move(email);

  const token = await requestLink();
  await move("moved@example.test");
  await move(email);
  expect((await confirm(token)).statusCode).toBe(404);

  // Any change of the row ends it, and a link that outlived one could still not bring the old address back.
  const again = await requestLink();
  const [row] = app.db.select().from(emailChanges).all();
  app.db.update(users).set({ email: "direct@example.test" }).where(eq(users.id, id)).run();
  expect(app.db.select().from(emailChanges).all()).toEqual([]);
  app.db.insert(emailChanges).values(row!).run();
  expect((await confirm(again)).statusCode).toBe(404);
  expect((await account()).email).toBe("direct@example.test");
  expect(await proven()).toBe(false);
});

it("ends the link when the account is disabled, also after it is enabled again, or deleted", async () => {
  const id = await jen.id();
  const token = await requestLink();
  const grant = await authorize();
  expect((await admin.patch(`/api/admin/users/${id}`, { disabled: true })).statusCode).toBe(200);
  expect((await confirm(token)).statusCode).toBe(401);
  expect(await follow(grant)).toBe(`${PROFILE}&mailbox=failed`);
  expect((await admin.patch(`/api/admin/users/${id}`, { disabled: false })).statusCode).toBe(200);
  jen = await signIn(jenAtProvider);
  expect((await confirm(token)).json().error).toBe("invalid_link");

  const last = await requestLink();
  app.db.delete(users).where(eq(users.id, id)).run();
  expect(app.db.select().from(emailChanges).all()).toEqual([]);
  expect((await confirm(last)).statusCode).toBe(401);
});

it("needs a sign-in at the provider made for this request, as the identity this account has", async () => {
  for (const auth_time of [undefined, now() - 5, now() + 3600]) {
    expect(await follow(await authorize(jen, { auth_time }))).toBe(`${PROFILE}&mailbox=failed`);
  }
  // Someone else at the provider, also with the same verified address, whether or not they have an account here.
  await signIn({ sub: "sub-other", email: "other@example.test", email_verified: true });
  for (const sub of ["sub-other", "sub-nobody"]) expect(await follow(await authorize(jen, { sub }))).toBe(`${PROFILE}&mailbox=other_identity`);

  // An ordinary sign-in, however recent, sends nothing and proves nothing.
  expect(await proven(await signIn({ ...jenAtProvider, auth_time: now() }))).toBe(false);
  // An older request of this browser ended when it started another one, and settings saved meanwhile end any.
  const old = await authorize();
  const latest = await authorize();
  expect(await follow(old)).toBe(`${PROFILE}&mailbox=failed`);
  expect((await admin.put("/api/admin/sso", { ...settings(), label: "Renamed" })).statusCode).toBe(200);
  expect(await follow(latest)).toBe(`${PROFILE}&mailbox=failed`);
  // So does another identity bound to the account.
  const grant = await authorize();
  app.db
    .update(ssoIdentities)
    .set({ subject: "replaced" })
    .where(eq(ssoIdentities.userId, await jen.id()))
    .run();
  expect(await follow(grant)).toBe(`${PROFILE}&mailbox=failed`);
  expect(mails).toHaveLength(0);
  expect(app.db.select().from(emailChanges).all()).toEqual([]);
});

it("keeps the provider's answer to the browser session that asked", async () => {
  const grant = await authorize();
  const elsewhere = await signIn(jenAtProvider);
  const other = await signIn({ sub: "sub-other", email: "other@example.test", email_verified: true });
  for (const client of [elsewhere, other, new Client(app)]) {
    const returned = await client.get(`${CALLBACK}?${grant}`);
    expect(returned.headers.location).toBe(`${PROFILE}&mailbox=failed`);
    // Planting someone's answer in another browser signs nobody in there.
    expect(returned.cookies).toEqual([]);
  }
  expect(mails).toHaveLength(0);

  // Answers of one flow don't work in another: neither as a sign-in, nor from a sign-in.
  const login = await app.inject("/api/auth/sso/start");
  const cookie = `nibloft_sso=${login.cookies.find(({ name }) => name === "nibloft_sso")!.value}`;
  const crossed = await app.inject({ url: `${CALLBACK}?${grant}`, headers: { cookie } });
  expect([crossed.headers.location, crossed.cookies]).toEqual([`${PROFILE}&mailbox=failed`, []]);
  const loginGrant = provider.authorize(login.headers.location!, { ...jenAtProvider, auth_time: now() });
  expect(await follow(loginGrant.replace("state=", "state=mailbox."))).toBe(`${PROFILE}&mailbox=failed`);
  expect(mails).toHaveLength(0);

  // Another site can't start one, and the browser that asked can still finish.
  const revision = (await status()).provider.revision;
  expect((await jen.post(`${PATH}/start`, { revision }, { origin: "https://evil.example.test" })).json().error).toBe("bad_origin");
  expect(await follow(grant)).toBe(PROFILE);
  expect(mails).toHaveLength(1);
});

it("sends nothing when the session ends while the provider answers", async () => {
  const grant = await authorize();
  const { finish } = app.sso;
  const gate = pauseAfter((args: Parameters<typeof finish>) => finish(...args));
  vi.spyOn(app.sso, "finish").mockImplementation((...args) => gate.run(args));
  const returning = follow(grant);
  await gate.started;
  expect((await jen.post("/api/auth/logout")).statusCode).toBe(200);
  gate.resume();
  expect(await returning).toBe(`${PROFILE}&mailbox=failed`);
  expect(mails).toHaveLength(0);
});

it("says when the server can't send e-mail, and offers nothing without an SSO identity", async () => {
  expect((await admin.delete("/api/admin/mail")).statusCode).toBe(200);
  expect(await status()).toMatchObject({ mailEnabled: false, verified: false });
  const off = await begin();
  expect([off.statusCode, off.json()]).toEqual([400, { error: "mail_off", message: "E-mail is not set up on this server." }]);
  expect((await admin.put("/api/admin/mail", SMTP)).statusCode).toBe(200);

  // An account with a password and no identity keeps its own way.
  const { revision } = (await status()).provider;
  const alice = await inviteUser(app, admin, { name: "Alice", email: "alice@example.test", password: "alice-password", locale: "en" });
  expect(await status(alice)).toBeNull();
  expect((await alice.post(`${PATH}/start`, { revision })).json().error).toBe("sso_not_linked");
  expect((await alice.patch("/api/auth/me", { email: "alice@example.test", currentPassword: "alice-password" })).json().emailConfirmationPending).toBe(true);
  expect((await confirm(lastToken(), alice)).statusCode).toBe(200);
  expect(await proven(alice)).toBe(true);

  expect((await jen.post(`${PATH}/start`, { revision: "old" })).json().error).toBe("sso_changed");
  expect((await jen.post(`${PATH}/start`, { revision, email: "x@example.test" })).statusCode).toBe(400);
  expect((await admin.delete("/api/admin/sso")).statusCode).toBe(200);
  expect(await status()).toBeNull();
  expect((await jen.post(`${PATH}/start`, { revision })).json().error).toBe("sso_off");
});

it("reports a message that couldn't be sent, and keeps tokens out of the logs, addresses and activity log", async () => {
  mailFails = true;
  expect(await follow(await authorize())).toBe(`${PROFILE}&mailbox=mail_failed`);
  expect(app.db.select().from(emailChanges).all()).toEqual([]);
  expect(logs.join("")).toContain("Couldn't send an e-mail address confirmation");
  expect(logs.join("")).not.toContain("confirm-email");
  mailFails = false;

  const token = await requestLink();
  expect(token).toHaveLength(43);
  expect((await confirm(token)).statusCode).toBe(200);
  expect(logs.join("")).not.toContain(token);
  expect(JSON.stringify(app.db.select().from(auditEvents).all())).not.toContain(token);
});

it("limits the requests of an account, whatever its address and browser", async () => {
  const revision = (await status()).provider.revision;
  const start = (index: number) =>
    app.inject({
      method: "POST",
      url: `${PATH}/start`,
      headers: { cookie: jen.cookie },
      payload: { revision },
      remoteAddress: `192.0.2.${index}`,
    });
  for (let index = 1; index <= 10; index++) expect((await start(index)).statusCode).toBe(200);
  const refused = await start(11);
  expect([refused.statusCode, refused.json().error]).toEqual([429, "too_many_requests"]);
});
