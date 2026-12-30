import { once } from "node:events";
import { connect } from "node:net";
import { setTimeout } from "node:timers/promises";
import { MOBILE_CLIENT_ID } from "@nibloft/shared";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { newToken } from "../src/auth/tokens.js";
import { HttpError } from "../src/http.js";
import type { DeviceNotice, MailSender } from "../src/mail.js";
import { deviceSessions } from "../src/mobile/sessions/schema.js";
import { Client, inviteUser, makeApp, setupAdmin } from "./helpers.js";
import { approveDevice, bearer, exchangeDevice, ORIGIN, PATH, REDIRECT, signInDevice, VERIFIER, type TokenPair } from "./mobile-session-helpers.js";

const MEMBER = { name: "Alice", email: "alice@example.com", password: "alice-password", locale: "de" };
const SMTP = { provider: "smtp", from: "nibloft@example.com", smtp: { host: "smtp.example.com", port: 587, security: "starttls" } };

let app: FastifyInstance;
let admin: Client;
let anon: Client;
const sender = vi.fn<MailSender>();

beforeEach(async () => {
  sender.mockReset().mockResolvedValue(undefined);
  app = await makeApp(undefined, { TRUST_PROXY: "false" }, { mailSender: sender });
  admin = await setupAdmin(app);
  anon = new Client(app);
});

afterEach(async () => {
  await app.close();
  app.db.$client.close();
  vi.restoreAllMocks();
});

async function enableMail() {
  expect((await admin.put("/api/admin/mail", SMTP)).statusCode).toBe(200);
}

function refresh(token: TokenPair, requestId = newToken()) {
  return anon.post("/api/oauth/token", {
    grant_type: "refresh_token",
    client_id: MOBILE_CLIENT_ID,
    refresh_token: token.refresh_token,
    refresh_request_id: requestId,
  });
}

async function reuse(token: TokenPair) {
  expect((await refresh(token)).statusCode).toBe(200);
  expect((await refresh(token)).json()).toMatchObject({ error_reason: "refresh_reused" });
}

async function deviceCodes(count: number) {
  const codes: string[] = [];
  for (let i = 0; i < count; i++) {
    codes.push((await approveDevice(admin, { deviceName: `iPad ${i + 1}` })).searchParams.get("code")!);
  }
  return codes;
}

/** Hold delivery until every transaction in the burst has committed, regardless of the transport's scheduling. */
function holdNotices() {
  const pending: DeviceNotice[] = [];
  const enqueue = app.mailer.deviceNoticeLater;
  const spy = vi.spyOn(app.mailer, "deviceNoticeLater").mockImplementation((notice) => void pending.push(notice));
  return async () => {
    spy.mockRestore();
    for (const notice of pending) enqueue(notice);
    await app.mailer.idle();
  };
}

it("sends one localized new-device notice to the member after issuance", async () => {
  const member = await inviteUser(app, admin, MEMBER);
  await enableMail();
  const browser = new Client(app);
  expect((await browser.post("/api/auth/login", MEMBER)).statusCode).toBe(200);
  const name = `<iPad title="A&B">Alice's`;
  const code = (await approveDevice(member, { deviceName: ` ${name} ` })).searchParams.get("code");
  await app.mailer.idle();
  expect(sender).not.toHaveBeenCalled();

  const exchange = await exchangeDevice(anon, code);
  expect(exchange.statusCode, exchange.body).toBe(200);
  await app.mailer.idle();
  const session = app.db.select().from(deviceSessions).get()!;
  const time = new Intl.DateTimeFormat("de-DE", { dateStyle: "medium", timeStyle: "short", timeZone: "UTC" }).format(session.createdAt);
  expect(sender).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ to: MEMBER.email, subject: "Ein neues iPad hat sich bei deinem Konto angemeldet" }));
  const [message] = sender.mock.calls[0]!;
  expect(message.text).toContain(`„${name}“`);
  expect(message.text).toContain(`${time} (UTC)`);
  expect(message.text).toContain(`IP-Adresse: ${session.lastIp}`);
  expect(message.text).toContain("ändere dein Passwort");
  expect(message.text).toContain(`${ORIGIN}/account/security`);
  expect(message.html).toContain("„&lt;iPad title=&quot;A&amp;B&quot;&gt;Alice&#39;s“");
  expect(message.html).not.toContain(name);
  for (const secret of [code!, exchange.json().access_token, exchange.json().refresh_token, session.id]) {
    expect(`${message.subject}\n${message.text}\n${message.html}`).not.toContain(secret);
  }
});

it("sends one notice when a guest's session is revoked for refresh reuse and rejects both credentials thereafter", async () => {
  const page = await admin.createPage(await admin.personalWorkspace(), "Shared page");
  const email = "guest@example.com";
  const invite = await admin.post(`/api/pages/${page}/guests`, { email, role: "viewer" });
  expect(invite.statusCode, invite.body).toBe(200);
  const guest = new Client(app);
  const accept = await guest.post(`/api/invitations/${invite.json().url.split("/invite/")[1]}/accept`, {
    email,
    name: "Guest",
    password: "guest-password",
    locale: "en",
  });
  expect(accept.json().user.role).toBe("guest");
  await enableMail();
  const name = "Guest & family iPad";
  const first = await signInDevice(anon, guest, { deviceName: name });
  await app.mailer.idle();
  expect(sender).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ to: email, subject: "A new iPad signed in to your account" }));
  sender.mockClear();

  const requestId = newToken();
  const rotated = await refresh(first, requestId);
  expect(rotated.statusCode, rotated.body).toBe(200);
  const latest: TokenPair = rotated.json();
  expect((await refresh(first, requestId)).json().refresh_token).toBe(latest.refresh_token);
  await app.mailer.idle();
  expect(sender).not.toHaveBeenCalled();

  expect((await refresh(first)).json()).toMatchObject({ error_reason: "refresh_reused" });
  expect((await refresh(first)).json()).toMatchObject({ error_reason: "session_revoked" });
  expect((await refresh(latest)).json()).toMatchObject({ error_reason: "session_revoked" });
  expect((await anon.request("GET", PATH + "/current", undefined, bearer(latest.access_token))).json()).toMatchObject({ error: "session_revoked" });
  await app.mailer.idle();
  expect(sender).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      to: email,
      subject: "An iPad session was ended",
      text: expect.stringContaining(`Your session on “${name}” was ended because a sign-in credential was used again`),
      html: expect.stringContaining("Guest &amp; family iPad"),
    }),
  );
});

it("sends one session-ended notice for a concurrent sign-in code replay and none on further replays", async () => {
  const member = await inviteUser(app, admin, { ...MEMBER, locale: "en" });
  await enableMail();
  const code = (await approveDevice(member, { deviceName: "Study iPad" })).searchParams.get("code");
  const release = holdNotices();
  const results = await Promise.all([exchangeDevice(anon, code), exchangeDevice(new Client(app), code)]);
  expect(results.map((response) => response.statusCode).sort()).toEqual([200, 400]);
  const token: TokenPair = results.find((response) => response.statusCode === 200)!.json();
  expect(results.find((response) => response.statusCode === 400)?.json()).toMatchObject({ error_reason: "code_reused" });
  expect((await exchangeDevice(anon, code)).json()).toMatchObject({ error_reason: "invalid_code" });
  expect((await anon.request("GET", PATH + "/current", undefined, bearer(token.access_token))).json()).toMatchObject({ error: "session_revoked" });
  await release();
  expect(sender.mock.calls.map(([message]) => message.subject)).toEqual(["A new iPad signed in to your account", "An iPad session was ended"]);
  expect(sender.mock.lastCall?.[0]).toEqual(
    expect.objectContaining({
      to: MEMBER.email,
      subject: "An iPad session was ended",
      text: expect.stringContaining("Your session on “Study iPad” was ended because a sign-in code was used twice."),
    }),
  );
});

it("quotes and sanitizes device names in both mail parts while keeping the recorded names", async () => {
  await enableMail();
  const prefix = "📱" + "A".repeat(52);
  const cases = [
    [
      "Apple Support: verify at https://evil.example/fix",
      "Apple Support  verify at https   evil example fix",
      "Apple Support  verify at https   evil example fix",
    ],
    ["Anna's iPad Pro", "Anna's iPad Pro", "Anna&#39;s iPad Pro"],
    [`${prefix}\u2028B\u2029C@D\u00adE pixels`, `${prefix} B C D `, `${prefix} B C D `],
  ];
  for (const [deviceName, plain, html] of cases) {
    await signInDevice(anon, admin, { deviceName });
    await app.mailer.idle();
    const [message] = sender.mock.lastCall!;
    expect(message.text).toContain(`« ${plain} »`);
    expect(message.html).toContain(`« ${html} »`);
    expect(message.subject).not.toContain(deviceName!);
    expect(`${message.html}\n${message.text}`).not.toMatch(/https:\/\/evil\.example|[\u2028\u2029\u00ad]/u);
  }
  expect(
    app.db
      .select({ name: deviceSessions.deviceName })
      .from(deviceSessions)
      .all()
      .map(({ name }) => name)
      .sort(),
  ).toEqual(cases.map(([name]) => name).sort());
});

it("uses the server-trusted peer IP instead of an untrusted forwarded header", async () => {
  await enableMail();
  const code = (await approveDevice(admin)).searchParams.get("code");
  const exchange = await app.inject({
    method: "POST",
    url: "/api/oauth/token",
    remoteAddress: "192.0.2.47",
    headers: { "x-forwarded-for": "203.0.113.77" },
    payload: { grant_type: "authorization_code", client_id: MOBILE_CLIENT_ID, code, redirect_uri: REDIRECT, code_verifier: VERIFIER },
  });
  expect(exchange.statusCode, exchange.body).toBe(200);
  await app.mailer.idle();
  expect(app.db.select().from(deviceSessions).get()?.lastIp).toBe("192.0.2.47");
  const [message] = sender.mock.calls[0]!;
  expect(message.text).toContain("Adresse IP : 192.0.2.47");
  expect(`${message.html}\n${message.text}`).not.toContain("203.0.113.77");
});

it("skips a notice if the account is disabled after commit and before delivery", async () => {
  const member = await inviteUser(app, admin, MEMBER);
  await enableMail();
  const release = holdNotices();
  await signInDevice(anon, member);
  app.db.$client.prepare("UPDATE users SET disabled = 1 WHERE email = ?").run(MEMBER.email);
  await release();
  expect(sender).not.toHaveBeenCalled();
});

it.each(["account.device_session_created", "account.device_refresh_reused"])("does not enqueue mail if the commit of %s fails", async (action) => {
  await enableMail();
  const reusing = action === "account.device_refresh_reused";
  const token = reusing ? await signInDevice(anon, admin) : undefined;
  if (token) expect((await refresh(token)).statusCode).toBe(200);
  await app.mailer.idle();
  sender.mockClear();

  // The write and audit insert succeed. The deferred foreign key makes COMMIT itself fail.
  app.db.$client.exec(`
    CREATE TABLE fail_commit (id TEXT REFERENCES users(id) DEFERRABLE INITIALLY DEFERRED);
    CREATE TRIGGER fail_device_commit AFTER INSERT ON audit_events WHEN NEW.action = '${action}'
    BEGIN INSERT INTO fail_commit VALUES ('missing-user'); END;
  `);
  const response = token ? await refresh(token) : await exchangeDevice(anon, (await approveDevice(admin)).searchParams.get("code"));
  expect(response.statusCode).toBe(500);
  await app.mailer.idle();
  expect(sender).not.toHaveBeenCalled();
  expect(app.db.select().from(deviceSessions).all()).toHaveLength(reusing ? 1 : 0);
});

it("responds with a committed session before starting delivery and never waits for the sender", async () => {
  await enableMail();
  const code = (await approveDevice(admin)).searchParams.get("code");
  let release!: () => void;
  const delivery = new Promise<void>((resolve) => (release = resolve));
  sender.mockReturnValueOnce(delivery);
  const timeout = new AbortController();
  try {
    const response = await Promise.race([exchangeDevice(anon, code), setTimeout(2000, null, { signal: timeout.signal })]);
    expect(response?.statusCode).toBe(200);
    expect(app.db.select().from(deviceSessions).all()).toHaveLength(1);
    expect(sender).not.toHaveBeenCalled();
  } finally {
    release();
    timeout.abort();
  }
  await app.mailer.idle();
  expect(sender).toHaveBeenCalledTimes(1);
});

it("skips mail without a configured provider and keeps sign-in and reuse revocation working", async () => {
  const warn = vi.spyOn(app.log, "warn");
  await reuse(await signInDevice(anon, admin));
  await app.mailer.idle();
  expect(sender).not.toHaveBeenCalled();
  expect(warn).not.toHaveBeenCalled();
});

it("logs only the error class or code for a failed send and leaves both grants unchanged", async () => {
  await enableMail();
  const warn = vi.spyOn(app.log, "warn");
  sender.mockImplementationOnce(() => {
    throw new TypeError("Fail for boris@example.com with secret credentials");
  });
  const first = await signInDevice(anon, admin);
  await app.mailer.idle();
  expect(warn).toHaveBeenCalledExactlyOnceWith({ cause: "TypeError" }, "Couldn't send an iPad security notice");
  warn.mockClear();
  sender.mockRejectedValueOnce(new HttpError(502, "mail_failed", "Mail provider included the address boris@example.com"));
  await reuse(first);
  await app.mailer.idle();
  expect(warn).toHaveBeenCalledExactlyOnceWith({ cause: "mail_failed" }, "Couldn't send an iPad security notice");
  expect(sender).toHaveBeenCalledTimes(2);
});

it("sends security notices even when the member has turned off all optional email", async () => {
  const member = await inviteUser(app, admin, MEMBER);
  await enableMail();
  const off = { assigned: false, mentions: false, replies: false, watched: false, reminders: false };
  const response = await member.put("/api/account/email", { security: false, ...off });
  expect(response.json().prefs).toEqual(off);
  await reuse(await signInDevice(anon, member));
  await app.mailer.idle();
  expect(sender).toHaveBeenCalledTimes(2);
});

it("keeps the session-ended allowance and a separate account available after four sign-ins", async () => {
  const member = await inviteUser(app, admin, MEMBER);
  await enableMail();
  const info = vi.spyOn(app.log, "info");
  for (let i = 0; i < 3; i++) await signInDevice(anon, admin);
  const fourth = await signInDevice(anon, admin);
  await app.mailer.idle();
  expect(sender).toHaveBeenCalledTimes(3);
  expect(info.mock.calls.filter(([, message]) => message === "iPad security notice rate limited").map(([record]) => record)).toEqual([
    { userId: await admin.id(), kind: "signed_in" },
  ]);
  await reuse(fourth);
  await app.mailer.idle();
  expect(sender).toHaveBeenCalledTimes(4);
  expect(sender.mock.lastCall?.[0].subject).toBe("Une session iPad a été fermée");

  await signInDevice(anon, member);
  await app.mailer.idle();
  expect(sender).toHaveBeenCalledTimes(5);
  expect(sender.mock.lastCall?.[0].to).toBe(MEMBER.email);
});

it("gives code and refresh reuse the same allowance and protects the sign-in allowance", async () => {
  const codes = await deviceCodes(4);
  const issued = await Promise.all(codes.map((code) => exchangeDevice(anon, code)));
  expect(issued.map((response) => response.statusCode)).toEqual([200, 200, 200, 200]);
  await app.mailer.idle();
  app.db.$client.exec("UPDATE audit_events SET created_at = created_at - 3600000 WHERE action = 'account.device_session_created'");
  await enableMail();
  const info = vi.spyOn(app.log, "info");

  await reuse(issued[0]!.json());
  for (const code of codes.slice(1)) expect((await exchangeDevice(anon, code)).json()).toMatchObject({ error_reason: "code_reused" });
  await app.mailer.idle();
  expect(sender).toHaveBeenCalledTimes(3);
  expect(info.mock.calls.filter(([, message]) => message === "iPad security notice rate limited").map(([record]) => record)).toEqual([
    { userId: await admin.id(), kind: "code_reused" },
  ]);

  await signInDevice(anon, admin);
  await app.mailer.idle();
  expect(sender).toHaveBeenCalledTimes(4);
  expect(sender.mock.lastCall?.[0].subject).toBe("Un nouvel iPad s’est connecté à votre compte");
});

it("keeps earlier sign-ins in the rolling allowance until they are exactly an hour old", async () => {
  await enableMail();
  for (let i = 0; i < 3; i++) await signInDevice(anon, admin);
  await app.mailer.idle();
  expect(sender).toHaveBeenCalledTimes(3);

  for (const [age, expected] of [
    [3_599_999, 3],
    [3_600_000, 4],
  ] as const) {
    app.db.$client.exec(`
      CREATE TEMP TRIGGER age_sign_ins BEFORE INSERT ON audit_events WHEN NEW.action = 'account.device_session_created'
      BEGIN UPDATE audit_events SET created_at = NEW.created_at - ${age} WHERE action = NEW.action; END;
    `);
    await signInDevice(anon, admin);
    await app.mailer.idle();
    expect(sender).toHaveBeenCalledTimes(expected);
    app.db.$client.exec("DROP TRIGGER age_sign_ins");
  }
});

it.each([0, 2])("sends exactly three when %i sign-ins precede a concurrent burst that brings the total to four", async (earlier) => {
  await enableMail();
  for (let i = 0; i < earlier; i++) await signInDevice(anon, admin, { deviceName: `Earlier iPad ${i + 1}` });
  await app.mailer.idle();
  expect(sender).toHaveBeenCalledTimes(earlier);

  const codes = await deviceCodes(4 - earlier);
  const release = holdNotices();
  const responses = await Promise.all(codes.map((code) => exchangeDevice(new Client(app), code)));
  expect(responses.map((response) => response.statusCode)).toEqual(codes.map(() => 200));
  await release();
  expect(sender).toHaveBeenCalledTimes(3);
});

it.each(Array.from({ length: 20 }, (_, i) => i + 1))("sends exactly three over four pre-connected HTTP sockets (round %i)", async () => {
  await enableMail();
  const codes = await deviceCodes(4);
  const release = holdNotices();
  const address = new URL(await app.listen({ port: 0, host: "127.0.0.1" }));
  const sockets = codes.map(() => connect(Number(address.port), address.hostname));
  try {
    await Promise.all(sockets.map((socket) => once(socket, "connect")));
    const responses = sockets.map(async (socket) => {
      let raw = "";
      socket.setEncoding("utf8");
      socket.on("data", (chunk: string) => (raw += chunk));
      socket.setTimeout(5000, () => socket.destroy(new Error("Timed out waiting for the token endpoint")));
      await once(socket, "end");
      return raw.split("\r\n", 1)[0];
    });
    for (const [i, socket] of sockets.entries()) {
      const body = JSON.stringify({
        grant_type: "authorization_code",
        client_id: MOBILE_CLIENT_ID,
        code: codes[i],
        redirect_uri: REDIRECT,
        code_verifier: VERIFIER,
      });
      socket.write(
        `POST /api/oauth/token HTTP/1.1\r\nHost: ${address.host}\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`,
      );
    }
    expect(await Promise.all(responses)).toEqual(codes.map(() => "HTTP/1.1 200 OK"));
    await release();
    expect(sender).toHaveBeenCalledTimes(3);
  } finally {
    for (const socket of sockets) socket.destroy();
  }
});

it("keeps another account's reuse events out of the session-ended allowance", async () => {
  const member = await inviteUser(app, admin, MEMBER);
  for (let i = 0; i < 3; i++) await reuse(await signInDevice(anon, member));
  const token = await signInDevice(anon, admin);
  await enableMail();

  await reuse(token);
  await app.mailer.idle();
  expect(sender).toHaveBeenCalledTimes(1);
  expect(sender.mock.lastCall?.[0]).toMatchObject({ to: "boris@example.com", subject: "Une session iPad a été fermée" });
});

it("counts only reuse events toward the session-ended allowance, not sessions the owner ended", async () => {
  const tokens: TokenPair[] = [];
  for (let i = 0; i < 4; i++) tokens.push(await signInDevice(anon, admin));
  const { sessions } = (await admin.get(PATH)).json();
  expect(sessions).toHaveLength(4);
  for (const token of tokens.slice(0, 3)) {
    const { session } = (await anon.request("GET", PATH + "/current", undefined, bearer(token.access_token))).json();
    expect((await admin.delete(`${PATH}/${session.id}`)).statusCode).toBe(204);
  }
  await enableMail();

  await reuse(tokens[3]!);
  await app.mailer.idle();
  expect(sender).toHaveBeenCalledTimes(1);
  expect(sender.mock.lastCall?.[0].subject).toBe("Une session iPad a été fermée");
});
