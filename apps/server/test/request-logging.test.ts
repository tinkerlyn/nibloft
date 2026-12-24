import fs from "node:fs";
import path from "node:path";
import { Writable } from "node:stream";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, expect, it } from "vitest";
import { ADMIN, Client, makeApp, setupAdmin } from "./helpers.js";

let app: FastifyInstance;
let logs: string[];
let failedMail: { to: string; text: string } | undefined;

beforeEach(async () => {
  logs = [];
  failedMail = undefined;
  const stream = new Writable({
    write(chunk, _encoding, done) {
      logs.push(chunk.toString());
      done();
    },
  });
  const env = { WEB_DIR: "" };
  app = await makeApp(
    (dataDir) => {
      env.WEB_DIR = path.join(dataDir, "web");
      fs.mkdirSync(env.WEB_DIR);
      fs.writeFileSync(path.join(env.WEB_DIR, "index.html"), '<html><body><div id="root"></div></body></html>');
    },
    env,
    {
      logger: { level: "trace", stream },
      mailSender: async (mail) => {
        failedMail = mail;
        throw new Error(`Synthetic SMTP rejection for ${mail.to}: ${mail.text}`);
      },
    },
  );
});

afterEach(async () => {
  await app.close();
  app.db.$client.close();
});

it("keeps reset and invitation URLs out of request logs and still logs ordinary requests", async () => {
  const anon = new Client(app);
  const token = "fixture-one-time-url-value";
  expect((await anon.get(`/reset/${token}`)).statusCode).toBe(200);
  expect((await anon.get(`/RESET/${token}/?source=mail`)).statusCode).toBe(200);
  expect((await anon.get(`/api/auth/%72eset/${token}?source=mail`)).json().error).toBe("invalid_link");
  expect((await anon.get(`/api/auth/reset/${token}`)).statusCode).toBe(404);
  expect((await anon.get(`/invite/${token}`)).statusCode).toBe(200);
  expect((await anon.get(`/api/invitations/${token}`)).statusCode).toBe(404);
  expect(
    (await anon.post(`/api/invitations/${token}/accept`, { name: "Fixture", email: "fixture@example.test", password: "fixture-password" })).statusCode,
  ).toBe(404);

  const reset = await anon.post("/api/auth/reset", { token, password: "fixture-password" });
  expect(reset.json().error).toBe("invalid_link");
  const entries = logs.map((line) => JSON.parse(line));
  expect(entries.filter((entry) => entry.msg === "incoming request")).toEqual([
    expect.objectContaining({ req: expect.objectContaining({ method: "POST", url: "/api/auth/reset" }) }),
  ]);
  expect(entries.filter((entry) => entry.msg === "request completed")).toEqual([expect.objectContaining({ res: { statusCode: 404 } })]);
  expect(logs.join("")).not.toContain(token);
});

it("logs a generic reset delivery warning and gives the same answer for a missing account", async () => {
  const admin = await setupAdmin(app);
  const config = await admin.put("/api/admin/mail", {
    provider: "smtp",
    from: "nibloft@example.test",
    smtp: { host: "smtp.example.test", port: 587, security: "starttls", user: "" },
  });
  expect(config.statusCode).toBe(200);
  logs.length = 0;

  const anon = new Client(app);
  const missing = await anon.post("/api/auth/forgot", { email: "missing@example.test" });
  expect(missing.statusCode).toBe(200);
  expect(missing.json()).toEqual({ ok: true });
  expect(failedMail).toBeUndefined();
  const known = await anon.post("/api/auth/forgot", { email: ADMIN.email });
  expect(known.statusCode).toBe(missing.statusCode);
  expect(known.body).toBe(missing.body);
  expect(failedMail?.to).toBe(ADMIN.email);

  const token = /\/reset\/([\w-]+)/.exec(failedMail!.text)?.[1];
  expect(token).toBeDefined();
  const output = logs.join("");
  expect(output).toContain("Couldn't send a password reset e-mail");
  expect(output).not.toContain("Synthetic SMTP rejection");
  expect(output).not.toContain(ADMIN.email);
  expect(output).not.toContain(token!);
});

it("marks machine key issue and rotation responses no-store and keeps their keys out of logs", async () => {
  const admin = await setupAdmin(app);
  const created = await admin.post("/api/admin/machine-keys", { name: "Fixture", scope: { kind: "instance" }, actions: ["policy:read"] });
  expect(created.statusCode).toBe(200);
  const issued = created.json();
  const rotated = await admin.post(`/api/admin/machine-keys/${issued.key.id}/rotate`, { overlapMinutes: 0 });
  expect(rotated.statusCode).toBe(200);

  for (const response of [created, rotated]) {
    expect(response.headers["cache-control"]).toBe("no-store");
    const { secret } = response.json();
    expect(secret).toMatch(/^nmk_/);
    expect(logs.join("")).not.toContain(secret);
  }
});
