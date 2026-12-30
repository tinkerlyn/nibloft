import { beforeEach, describe, expect, it, vi } from "vitest";
import { tIn } from "@nibloft/shared";
import type { FastifyInstance } from "fastify";
import nodemailer from "nodemailer";
import { Client, inviteUser, makeApp, setupAdmin } from "./helpers.js";

let app: FastifyInstance;
let boris: Client;
let alice: Client;
let mails: { from: string; to: string; subject: string; text: string; html: string }[];

const SMTP = { provider: "smtp", from: "Nibloft <nibloft@example.com>", smtp: { host: "smtp.example.com", port: 587, security: "starttls", user: "nibloft", password: "s3cret" } };

beforeEach(async () => {
  mails = [];
  app = await makeApp(undefined, {}, { mailSender: async (m) => void mails.push(m) });
  boris = await setupAdmin(app);
  alice = await inviteUser(app, boris, { name: "Alice", email: "alice@example.com", password: "alice-password", locale: "en" });
});

describe("e-mail", () => {
  it("is set by administrators, never shows its secret, and sends a test", async () => {
    expect((await alice.get("/api/admin/mail")).statusCode).toBe(403);
    expect((await boris.get("/api/admin/mail")).json().settings).toBeNull();
    expect((await boris.post("/api/admin/mail/test", {})).statusCode).toBe(400);

    const saved = (await boris.put("/api/admin/mail", SMTP)).json().settings;
    expect(saved).toEqual({ provider: "smtp", from: SMTP.from, smtp: { host: "smtp.example.com", port: 587, security: "starttls", user: "nibloft" }, hasSecret: true });
    expect(JSON.stringify(app.db.$client.prepare("SELECT * FROM mail_settings").all())).not.toContain("s3cret");
    // Saved again without the password: it is kept.
    expect((await boris.put("/api/admin/mail", { ...SMTP, smtp: { ...SMTP.smtp, password: undefined } })).json().settings.hasSecret).toBe(true);
    // Resend needs its key.
    expect((await boris.put("/api/admin/mail", { provider: "resend", from: SMTP.from })).statusCode).toBe(400);

    const test = await boris.post("/api/admin/mail/test", {});
    expect(test.json()).toMatchObject({ ok: true, to: "boris@example.com" });
    expect(mails[0]).toMatchObject({ from: SMTP.from, to: "boris@example.com", subject: "Nibloft : e-mail de test" });
    expect(mails[0]!.html).toContain("http://localhost:3000");
    expect((await app.inject({ method: "GET", url: "/api/setup" })).json().mail).toBe(true);
  });

  const stored = () => app.db.$client.prepare("SELECT config, secret, updated_at FROM mail_settings").get();
  const { password, ...account } = SMTP.smtp;
  const save = (smtp: object, from = SMTP.from) => boris.put("/api/admin/mail", { provider: "smtp", from, smtp });

  it.each([
    ["host", { host: "other.example.com" }],
    ["port", { port: 2525 }],
    ["port, left out", { port: undefined }],
    ["connection security", { security: "none" }],
    ["user", { user: "someone-else" }],
  ])("doesn't carry the saved password over to another %s", async (_what, change) => {
    const original = { ...SMTP.smtp, port: 465, security: "tls" };
    expect((await save(original)).statusCode).toBe(200);
    const before = stored();
    const changed = { ...account, port: 465, security: "tls", ...change };
    for (const smtp of [changed, { ...changed, password: "" }]) {
      const refused = await save(smtp, "Other <other@example.com>");
      expect([refused.statusCode, refused.json().error]).toEqual([400, "invalid_input"]);
      expect(refused.json().message).toBe(tIn("fr", "mail.passwordAgain"));
      expect(stored()).toEqual(before);
    }
    const saved = (await save({ ...changed, password: "fresh" })).json().settings;
    expect(saved).toMatchObject({ hasSecret: true, smtp: { ...changed, port: changed.port ?? 587 } });
    expect(stored()).not.toMatchObject({ secret: (before as { secret: string }).secret });
  });

  it("keeps the saved password for the same connection, and none for a server without sign-in or after another provider", async () => {
    await save(SMTP.smtp);
    const { secret } = stored() as { secret: string };
    // The sender alone, a host with spaces around it, and defaults spelled out or left out are the same connection.
    for (const smtp of [account, { ...account, host: " smtp.example.com " }, { host: account.host, user: account.user }]) {
      expect((await save(smtp, "New sender <new@example.com>")).json().settings).toMatchObject({ from: "New sender <new@example.com>", hasSecret: true });
      expect(stored()).toMatchObject({ secret });
    }

    // A relay without sign-in needs no password, wherever it is, and drops the saved one for good.
    const relay = { host: "relay.example.com", port: 25, security: "none" };
    expect((await save(relay)).json().settings).toMatchObject({ smtp: { ...relay, user: "" }, hasSecret: false });
    expect((await save({ ...relay, port: 2525 })).json().settings.hasSecret).toBe(false);
    expect((await save(account)).json().settings.hasSecret).toBe(false);

    // Resend keeps its key for any sender; coming back to SMTP brings neither the key nor the old password.
    await save(SMTP.smtp);
    expect((await boris.put("/api/admin/mail", { provider: "resend", from: SMTP.from, resendKey: "re_synthetic" })).json().settings.hasSecret).toBe(true);
    expect((await boris.put("/api/admin/mail", { provider: "resend", from: "new@example.com" })).json().settings.hasSecret).toBe(true);
    expect((await save(account)).json().settings.hasSecret).toBe(false);
  });

  it("goes on sending with the old settings after a refused or failed save, and only then with the new password", async () => {
    const sendMail = vi.fn(async () => ({}));
    const transport = vi.spyOn(nodemailer, "createTransport").mockReturnValue({ sendMail, close() {} } as never);
    const real = await makeApp();
    try {
      const admin = await setupAdmin(real);
      const put = (smtp: object) => admin.put("/api/admin/mail", { ...SMTP, smtp });
      const sentWith = async () => {
        expect((await admin.post("/api/admin/mail/test", {})).statusCode).toBe(200);
        return transport.mock.lastCall![0];
      };
      const original = { host: account.host, auth: { user: account.user, pass: password } };
      expect((await put(SMTP.smtp)).statusCode).toBe(200);
      expect(await sentWith()).toMatchObject(original);

      expect((await put({ ...account, host: "other.example.com" })).statusCode).toBe(400);
      expect(await sentWith()).toMatchObject(original);

      const next = { ...account, host: "other.example.com", password: "fresh" };
      real.db.$client.exec("CREATE TRIGGER refuse_mail BEFORE UPDATE ON mail_settings BEGIN SELECT RAISE(ABORT, 'synthetic failure'); END");
      expect((await put(next)).statusCode).toBe(500);
      expect(await sentWith()).toMatchObject(original);

      real.db.$client.exec("DROP TRIGGER refuse_mail");
      expect((await put(next)).statusCode).toBe(200);
      expect(await sentWith()).toMatchObject({ host: "other.example.com", auth: { user: account.user, pass: "fresh" } });
      expect(sendMail).toHaveBeenCalledTimes(4);
    } finally {
      transport.mockRestore();
      await real.close();
      real.db.$client.close();
    }
  });

  it("e-mails mentions and replies, unless turned off", async () => {
    await boris.put("/api/admin/mail", SMTP);
    const aliceId = await alice.id();
    const ws = await boris.personalWorkspace();
    const page = await boris.createPage(ws, "Budget");
    await boris.put(`/api/pages/${page}/shares`, { userId: aliceId, role: "commenter" });
    await boris.post(`/api/pages/${page}/comments`, { body: `<@${aliceId}> can you check?` });
    await app.mailer.idle();
    expect(mails).toHaveLength(1);
    expect(mails[0]).toMatchObject({ to: "alice@example.com", subject: "Boris mentioned you in Budget" });
    expect(mails[0]!.text).toContain(`http://localhost:3000/page/${page}?comment=`);

    expect((await alice.get("/api/account/email")).json()).toEqual({ enabled: true, prefs: { assigned: true, mentions: true, replies: true, watched: false, reminders: true } });
    expect((await alice.put("/api/account/email", { mentions: false })).json().prefs).toMatchObject({ reminders: true, mentions: false, replies: true });
    await boris.post(`/api/pages/${page}/comments`, { body: `<@${aliceId}> again` });
    await app.mailer.idle();
    expect(mails).toHaveLength(1);
  });

  it("sends invitations to the address given", async () => {
    const res = (await boris.post("/api/admin/invitations", { role: "member", email: "carol@example.com" })).json();
    expect(res.emailed).toBe(false);
    await boris.put("/api/admin/mail", SMTP);
    const sent = (await boris.post("/api/admin/invitations", { role: "member", email: "carol@example.com" })).json();
    expect(sent.emailed).toBe(true);
    expect(mails[0]).toMatchObject({ to: "carol@example.com", subject: "Boris vous invite sur Nibloft" });
    const token = /\/invite\/([\w-]+)/.exec(mails[0]!.text)![1]!;
    expect(sent.url).not.toContain(token);
    expect((await new Client(app).get(`/api/invitations/${token}`)).json().email).toBe("carol@example.com");
  });

  it("resets a forgotten password with a link that works once", async () => {
    await boris.put("/api/admin/mail", SMTP);
    const anon = new Client(app);
    expect((await anon.post("/api/auth/forgot", { email: "nobody@example.com" })).json()).toEqual({ ok: true });
    expect(mails).toHaveLength(0);
    await anon.post("/api/auth/forgot", { email: "alice@example.com" });
    expect(mails[0]).toMatchObject({ to: "alice@example.com", subject: "Reset your Nibloft password" });
    const token = /\/reset\/([\w-]+)/.exec(mails[0]!.text)![1]!;
    expect((await anon.get(`/api/auth/reset/${token}`)).json()).toEqual({ email: "alice@example.com" });
    expect((await anon.post("/api/auth/reset", { token, password: "short" })).statusCode).toBe(400);
    expect((await anon.post("/api/auth/reset", { token, password: "a-brand-new-password" })).statusCode).toBe(200);
    // Alice was signed out, and the link is spent.
    expect((await alice.get("/api/auth/me")).statusCode).toBe(401);
    expect((await anon.post("/api/auth/reset", { token, password: "another-password" })).statusCode).toBe(404);
    expect((await anon.post("/api/auth/login", { email: "alice@example.com", password: "a-brand-new-password" })).statusCode).toBe(200);
  });
});
