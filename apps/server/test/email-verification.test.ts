import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { ADMIN, Client, inviteUser, makeApp, setupAdmin } from "./helpers.js";

const SMTP = {
  provider: "smtp",
  from: "nibloft@example.com",
  smtp: { host: "smtp.example.com", port: 587, security: "starttls", user: "" },
};

let app: FastifyInstance;
let admin: Client;
let mails: { to: string; subject: string; text: string }[];
let mailFails: boolean;

const lastToken = (path: RegExp) => mails.at(-1)?.text.match(path)?.[1];
const confirmToken = () => lastToken(/\/confirm-email#([\w-]+)/);
const inviteToken = () => lastToken(/\/invite\/([\w-]+)/);
const confirmation = (token: string | undefined, client = admin) => client.post("/api/auth/confirm-email", { token });

beforeEach(async () => {
  mails = [];
  mailFails = false;
  app = await makeApp(
    undefined,
    {},
    {
      mailSender: async (mail) => {
        if (mailFails) throw new Error("Mail rejected");
        mails.push(mail);
      },
    },
  );
  admin = await setupAdmin(app);
});

afterEach(async () => {
  await app.close();
});

describe("email verification", () => {
  it("requires the password, keeps the old address active and accepts the confirmation once", async () => {
    await admin.put("/api/admin/mail", SMTP);
    const next = "new@example.com";
    expect((await admin.patch("/api/auth/me", { email: next })).statusCode).toBe(400);
    expect((await admin.patch("/api/auth/me", { email: next, currentPassword: "wrong-pass" })).statusCode).toBe(400);
    expect(mails).toHaveLength(0);

    await new Client(app).post("/api/auth/forgot", { email: ADMIN.email });
    const reset = lastToken(/\/reset\/([\w-]+)/);
    expect(reset).toBeDefined();
    const requested = await admin.patch("/api/auth/me", { email: next, currentPassword: ADMIN.password });
    expect(requested.json()).toMatchObject({ emailConfirmationPending: true, user: { email: ADMIN.email, emailVerified: true } });
    expect(mails.at(-1)).toMatchObject({ to: next, subject: "Confirmez votre adresse e-mail Nibloft" });
    const token = confirmToken();
    expect(token).toBeDefined();
    expect(requested.body).not.toContain(token);
    expect((await new Client(app).post("/api/auth/login", { email: ADMIN.email, password: ADMIN.password })).statusCode).toBe(200);
    expect((await new Client(app).post("/api/auth/login", { email: next, password: ADMIN.password })).statusCode).toBe(401);
    expect((await confirmation(token, new Client(app))).statusCode).toBe(401);
    const other = await inviteUser(app, admin, { name: "Jen", email: "jen@example.com", password: "jen-password" });
    expect((await confirmation(token, other)).statusCode).toBe(404);

    const confirmed = await confirmation(token);
    expect(confirmed.statusCode, confirmed.body).toBe(200);
    expect(confirmed.cookies).toHaveLength(0);
    expect((await confirmation(token)).statusCode).toBe(404);
    expect((await admin.get("/api/auth/me")).json().user).toMatchObject({ email: next, emailVerified: true });
    expect((await new Client(app).get(`/api/auth/reset/${reset}`)).statusCode).toBe(404);
    expect((await new Client(app).post("/api/auth/login", { email: next, password: ADMIN.password })).statusCode).toBe(200);
  });

  it("expires or replaces requests and checks availability again at confirmation", async () => {
    await admin.put("/api/admin/mail", SMTP);
    const request = (email: string) => admin.patch("/api/auth/me", { email, currentPassword: ADMIN.password });
    expect((await request("one@example.com")).statusCode).toBe(200);
    const replaced = confirmToken();
    expect((await request("two@example.com")).statusCode).toBe(200);
    const expired = confirmToken();
    expect((await confirmation(replaced)).statusCode).toBe(404);
    app.db.$client.prepare("UPDATE email_changes SET expires_at = 0").run();
    expect((await confirmation(expired)).statusCode).toBe(404);

    expect((await request("three@example.com")).statusCode).toBe(200);
    const pending = confirmToken();
    await inviteUser(app, admin, { name: "Jen", email: "three@example.com", password: "jen-password" });
    expect((await confirmation(pending)).statusCode).toBe(409);
    expect((await admin.get("/api/auth/me")).json().user.email).toBe(ADMIN.email);
  });

  it("keeps the active email when delivery fails or the password changes before confirmation", async () => {
    await admin.put("/api/admin/mail", SMTP);
    const request = () => admin.patch("/api/auth/me", { email: "new@example.com", currentPassword: ADMIN.password });
    mailFails = true;
    expect((await request()).statusCode).toBe(500);
    expect((await admin.get("/api/auth/me")).json().user.email).toBe(ADMIN.email);
    mailFails = false;
    expect((await request()).statusCode).toBe(200);
    const token = confirmToken();
    expect((await admin.patch("/api/auth/me", { newPassword: "a-new-password", currentPassword: ADMIN.password })).statusCode).toBe(200);
    expect((await confirmation(token)).statusCode).toBe(404);
    expect((await admin.get("/api/auth/me")).json().user.email).toBe(ADMIN.email);
  });

  it("keeps a no-mail change unverified until the user confirms the address or an administrator assigns it", async () => {
    const member = await inviteUser(app, admin, { name: "Jen", email: "jen@example.com", password: "jen-password" });
    const id = await member.id();
    const lookup = (email: string) => admin.get(`/api/users/lookup?email=${encodeURIComponent(email)}`);
    const email = "new@example.com";
    expect((await member.patch("/api/auth/me", { email, currentPassword: "jen-password" })).json().user).toMatchObject({ email, emailVerified: false });
    expect((await lookup(email)).statusCode).toBe(404);
    expect((await member.patch(`/api/admin/users/${id}`, { email })).statusCode).toBe(403);
    expect((await admin.patch(`/api/admin/users/${await admin.id()}`, { email: "admin@example.com" })).statusCode).toBe(400);
    expect((await admin.patch(`/api/admin/users/${id}`, { email: ADMIN.email })).statusCode).toBe(409);
    expect((await admin.patch(`/api/admin/users/${id}`, { email })).json().user).toMatchObject({ email, emailVerified: true });
    expect((await lookup(email)).json().user.id).toBe(id);

    await admin.put("/api/admin/mail", SMTP);
    expect((await member.patch("/api/auth/me", { email: "pending@example.com", currentPassword: "jen-password" })).statusCode).toBe(200);
    const pending = confirmToken();
    expect((await admin.patch(`/api/admin/users/${id}`, { email: "assigned@example.com" })).statusCode).toBe(200);
    expect((await confirmation(pending, member)).statusCode).toBe(404);
  });

  it("can confirm the existing address of an account created from a copyable invitation", async () => {
    const email = "jen@example.com";
    const member = await inviteUser(app, admin, { name: "Jen", email, password: "jen-password" });
    expect((await member.get("/api/auth/me")).json().user).toMatchObject({ email, emailVerified: false });
    await admin.put("/api/admin/mail", SMTP);
    expect((await member.patch("/api/auth/me", { email, currentPassword: "jen-password" })).json().emailConfirmationPending).toBe(true);
    expect((await confirmation(confirmToken(), member)).statusCode).toBe(200);
    expect((await member.get("/api/auth/me")).json().user).toMatchObject({ email, emailVerified: true });
  });

  it("verifies the address only when the invitee presents the mailed token for it", async () => {
    await admin.put("/api/admin/mail", SMTP);
    const email = "jen@example.com";
    const res = await admin.post("/api/admin/invitations", { email });
    const mailed = inviteToken();
    const copyable = res.json().url.split("/invite/")[1] as string;
    expect(mailed).toBeDefined();
    expect(copyable).not.toBe(mailed);
    const recipient = new Client(app);
    const accept = (token: string | undefined, address: string) =>
      recipient.post(`/api/invitations/${token}/accept`, { name: "Jen", email: address, password: "jen-password" });
    expect((await accept(mailed, "wrong@example.com")).json().error).toBe("email_mismatch");
    expect((await accept(mailed, email)).json().user).toMatchObject({ email, emailVerified: true });
    expect((await recipient.get("/api/auth/team-invitations")).json()).toEqual({ mailboxVerified: true, invitations: [] });
    expect((await accept(copyable, email)).statusCode).toBe(404);
  });

  it("can independently confirm a current address with a legacy verification flag", async () => {
    await admin.put("/api/admin/mail", SMTP);
    const inbox = () => admin.get("/api/auth/team-invitations");
    expect((await inbox()).json().mailboxVerified).toBe(false);
    expect((await admin.patch("/api/auth/me", { email: ADMIN.email, name: "New name" })).statusCode).toBe(200);
    expect(mails).toHaveLength(0);
    const request = await admin.patch("/api/auth/me", { email: ADMIN.email, currentPassword: ADMIN.password });
    expect(request.json().emailConfirmationPending).toBe(true);
    expect((await confirmation(confirmToken())).statusCode).toBe(200);
    expect((await inbox()).json().mailboxVerified).toBe(true);
  });
});
