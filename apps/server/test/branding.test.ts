import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { mobileDiscoverySchema, relativePeriodBounds, setAppName, setWeekStart, SIGN_IN_MESSAGE_MAX, tIn, weekStartDay } from "@nibloft/shared";
import { Client, inviteUser, makeApp, setupAdmin } from "./helpers.js";
import { logoExtension } from "../src/branding.js";

let app: FastifyInstance;
let boris: Client;
let alice: Client;
let webDir: string;
let mails: { subject: string; text: string; html: string }[];

const PNG = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");
const SVG = Buffer.from(
  '<?xml version="1.0"?>\n<!-- logo -->\n<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect width="10" height="10"/></svg>',
);
const SMTP = {
  provider: "smtp",
  from: "Acme <acme@example.com>",
  smtp: { host: "smtp.example.com", port: 587, security: "starttls", user: "acme", password: "s3cret" },
};

const upload = (c: Client, data: Buffer, filename = "logo.png") => {
  const boundary = "----nibloft";
  const body = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: image/png\r\n\r\n`),
    data,
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);
  return c.request("POST", "/api/admin/branding/logo", body, { "content-type": `multipart/form-data; boundary=${boundary}` });
};

beforeEach(async () => {
  mails = [];
  webDir = fs.mkdtempSync(path.join(os.tmpdir(), "nibloft-web-"));
  fs.writeFileSync(
    path.join(webDir, "index.html"),
    `<!doctype html><html><head><link rel="icon" type="image/svg+xml" href="/favicon.svg" /><link rel="apple-touch-icon" href="/apple-touch-icon.png" /><meta name="apple-mobile-web-app-title" content="Nibloft" /><title>Nibloft</title></head><body></body></html>`,
  );
  fs.writeFileSync(
    path.join(webDir, "manifest.webmanifest"),
    JSON.stringify({
      name: "Nibloft",
      short_name: "Nibloft",
      icons: [{ src: "/icon-192.png" }],
      shortcuts: [{ name: "Capture", icons: [{ src: "/icon-192.png" }] }],
    }),
  );
  fs.writeFileSync(path.join(webDir, "favicon.svg"), SVG);
  fs.mkdirSync(path.join(webDir, "assets"));
  fs.writeFileSync(path.join(webDir, "assets", "index-abc.js"), "export {}");
  fs.writeFileSync(path.join(webDir, "LICENSE.txt"), "Nibloft licence");
  fs.writeFileSync(path.join(webDir, "THIRD-PARTY-NOTICES.txt"), "Licence notices for Nibloft’s dependencies");
  app = await makeApp(undefined, { WEB_DIR: webDir }, { mailSender: async (m) => void mails.push(m) });
  boris = await setupAdmin(app);
  alice = await inviteUser(app, boris, { name: "Alice", email: "alice@example.com", password: "alice-password" });
});

afterEach(() => {
  setAppName(null);
  setWeekStart(null);
});

describe("branding", () => {
  it("serves licence notices as plain text to signed-out visitors", async () => {
    const visitor = new Client(app);
    for (const [file, text] of [
      ["LICENSE.txt", "Nibloft licence"],
      ["THIRD-PARTY-NOTICES.txt", "Licence notices for Nibloft’s dependencies"],
    ]) {
      const response = await visitor.get(`/${file}`);
      expect(response.statusCode).toBe(200);
      expect(response.headers["content-type"]).toMatch(/^text\/plain/);
      expect(response.body).toBe(text);
    }
  });

  it("answers a built file that no longer exists with not found, not with the app's page", async () => {
    const visitor = new Client(app);
    expect((await visitor.get("/assets/index-abc.js")).statusCode).toBe(200);
    for (const missing of ["/assets/GraphPage-old.js", "/assets/old.css", "/assets/"]) {
      const response = await visitor.get(missing);
      expect(response.statusCode, missing).toBe(404);
      expect(response.headers["content-type"], missing).not.toMatch(/html/);
    }
    // Routes of the app still get the page.
    const route = await visitor.get("/page/some-page");
    expect(route.statusCode).toBe(200);
    expect(route.headers["content-type"]).toMatch(/^text\/html/);
  });

  it("is Nibloft until administrators change it", async () => {
    expect((await new Client(app).get("/api/branding")).json().branding).toEqual({
      name: "Nibloft",
      customName: false,
      logoUrl: null,
      weekStart: "monday",
      peertubeOrigins: ["https://framatube.org"],
    });
    const page = await new Client(app).get("/login");
    expect(page.body).toContain("<title>Nibloft</title>");
    expect(page.body).toContain('href="/favicon.svg"');
    expect((await new Client(app).get("/favicon.svg")).statusCode).toBe(200);
    expect((await new Client(app).get("/api/branding/logo")).statusCode).toBe(404);
  });

  it("says in the page what is off with its module, and nothing while all is on", async () => {
    const page = async () => (await new Client(app).get("/graph")).body;
    expect(await page()).not.toContain("nibloft-modules-off");
    await boris.patch("/api/admin/plugins/core_graph", { enabled: false });
    expect(await page()).toContain('<meta name="nibloft-modules-off" content="core_graph /api/pages/graph /graph" />');
  });

  it("gives the app a custom name, in the page, the manifest and the texts", async () => {
    expect((await alice.put("/api/admin/settings", { appName: "Acme" })).statusCode).toBe(403);
    expect((await boris.put("/api/admin/settings", { appName: "x".repeat(41) })).statusCode).toBe(400);
    const res = await boris.put("/api/admin/settings", { appName: "  Acme <Wiki>  " });
    expect(res.json().settings.appName).toBe("Acme <Wiki>");
    expect((await new Client(app).get("/api/branding")).json().branding).toMatchObject({
      name: "Acme <Wiki>",
      customName: true,
      logoUrl: null,
      weekStart: "monday",
    });

    for (const url of ["/", "/index.html", "/page/abc"]) {
      const page = await new Client(app).get(url);
      expect(page.statusCode, url).toBe(200);
      expect(page.headers["content-type"]).toContain("text/html");
      expect(page.body).toContain("<title>Acme &lt;Wiki&gt;</title>");
      expect(page.body).toContain('content="Acme &lt;Wiki&gt;"');
      expect(page.body).toContain('<meta name="nibloft-branding"');
    }
    const manifest = (await new Client(app).get("/manifest.webmanifest")).json();
    expect(manifest).toMatchObject({ name: "Acme <Wiki>", short_name: "Acme <Wiki>", icons: [{ src: "/icon-192.png" }] });

    // Texts say the new name, except those about the software itself; values put in them are left alone.
    expect(tIn("fr", "setup.title")).toBe("Bienvenue sur Acme <Wiki>");
    expect(tIn("fr", "update.available", { version: "9.0.0" })).toBe("Nibloft 9.0.0 est disponible");
    expect(tIn("fr", "mail.inviteSubject", { name: "Nibloft" })).toBe("Nibloft vous invite sur Acme <Wiki>");

    // Back to empty: Nibloft again.
    await boris.put("/api/admin/settings", { appName: "" });
    expect(tIn("fr", "setup.title")).toBe("Bienvenue sur Nibloft");
    expect((await new Client(app).get("/")).body).toContain("<title>Nibloft</title>");
  });

  it("publishes optional sign-in branding and revalidates discovery without changing the instance identity", async () => {
    const visitor = new Client(app);
    const settingsPath = "/api/admin/settings";
    const discoveryPath = "/api/mobile/discovery";
    const defaults = await visitor.get(discoveryPath);
    const original = defaults.json();
    const message = 'Welcome <Studio> "$&" — café';

    expect((await visitor.put(settingsPath, { signInMessage: message })).statusCode).toBe(401);
    expect((await alice.put(settingsPath, { accentColor: "#2458a6" })).statusCode).toBe(403);
    for (const body of [
      { accentColor: "#123" },
      { accentColor: "#12345678" },
      { accentColor: "red; background: url(https://example.test/)" },
      { signInMessage: 123 },
      { signInMessage: "hello\nworld" },
      { signInMessage: "hello\u202eworld" },
      { signInMessage: "a".repeat(SIGN_IN_MESSAGE_MAX + 1) },
    ]) {
      expect((await boris.put(settingsPath, body)).statusCode, JSON.stringify(body)).toBe(400);
    }
    const revalidate = (etag: string) => visitor.request("GET", discoveryPath, undefined, { "if-none-match": etag });
    expect((await revalidate(defaults.headers.etag!)).statusCode).toBe(304);
    const saved = await boris.put(settingsPath, { accentColor: "#2458A6", signInMessage: `  ${message}  ` });
    expect(saved.statusCode).toBe(200);
    const fields = { accentColor: "#2458a6", signInMessage: message };
    expect(saved.json().settings).toMatchObject(fields);
    expect((await boris.put(settingsPath, { appName: "Studio" })).json().settings).toMatchObject(fields);
    const publicResponse = await visitor.get("/api/branding");
    expect(publicResponse.headers["cache-control"]).toBe("no-store");
    expect(publicResponse.json().branding).toMatchObject(fields);
    const page = await visitor.get("/login");
    expect(page.body).toContain(String.raw`Welcome &lt;Studio&gt; \&quot;$&amp;\&quot; — café`);
    expect(page.body).not.toContain("Welcome <Studio>");
    const branded = await revalidate(defaults.headers.etag!);
    expect(branded.statusCode).toBe(200);
    const discovery = mobileDiscoverySchema.parse(branded.json());
    expect(discovery.branding).toEqual({ name: "Studio", logoUrl: null, ...fields });
    expect(discovery).toMatchObject({
      issuer: original.issuer,
      instanceId: original.instanceId,
      contractVersion: original.contractVersion,
      minContractVersion: original.minContractVersion,
    });
    expect((await revalidate(branded.headers.etag!)).statusCode).toBe(304);
    expect(
      mobileDiscoverySchema.parse({
        ...discovery,
        branding: { ...discovery.branding, accentColor: "invalid" },
      }).branding,
    ).toMatchObject({ accentColor: undefined, signInMessage: message });

    expect((await boris.put(settingsPath, { accentColor: null, signInMessage: "   " })).json().settings).toMatchObject({
      accentColor: null,
      signInMessage: null,
    });
    const reset = await revalidate(branded.headers.etag!);
    expect(reset.statusCode).toBe(200);
    expect(reset.json().branding).toEqual({ name: "Studio", logoUrl: null });
    expect((await visitor.get("/api/branding")).json().branding).not.toHaveProperty("accentColor");
    expect((await visitor.get("/login")).body).not.toContain("signInMessage");
  });

  it("starts weeks on the day administrators choose, for everyone and for the server's date filters", async () => {
    expect((await alice.put("/api/admin/settings", { weekStart: "sunday" })).statusCode).toBe(403);
    expect((await boris.put("/api/admin/settings", { weekStart: "tuesday" })).statusCode).toBe(400);
    expect(weekStartDay()).toBe(1);
    const res = await boris.put("/api/admin/settings", { weekStart: "sunday" });
    expect(res.json().settings.weekStart).toBe("sunday");
    expect((await new Client(app).get("/api/branding")).json().branding.weekStart).toBe("sunday");
    expect((await new Client(app).get("/")).body).toContain("&quot;weekStart&quot;:&quot;sunday&quot;");
    expect(weekStartDay()).toBe(0);
    // "This week", on Wednesday 2 December 2026: from Sunday the 29th to Saturday the 5th.
    expect(relativePeriodBounds("this:week", new Date(2026, 11, 2))).toEqual(["2026-11-29", "2026-12-05"]);
    await boris.put("/api/admin/settings", { weekStart: "monday" });
    expect(relativePeriodBounds("this:week", new Date(2026, 11, 2))).toEqual(["2026-11-30", "2026-12-06"]);
  });

  it("only lets administrators publish exact HTTPS origins for PeerTube players", async () => {
    const anon = new Client(app);
    const update = (peertubeOrigins: string[]) => boris.put("/api/admin/settings", { peertubeOrigins });
    expect((await alice.put("/api/admin/settings", { peertubeOrigins: [] })).statusCode).toBe(403);
    for (const invalid of ["http://videos.example.org", "https://*.example.org", "https://videos.example.org/w/abcdefgh", "https://name@videos.example.org"]) {
      expect((await update([invalid])).statusCode).toBe(400);
    }
    const origins = ["https://videos.example.org:8443"];
    expect((await update(["https://Videos.Example.org:8443/"])).json().settings.peertubeOrigins).toEqual(origins);
    expect((await anon.get("/api/branding")).json().branding.peertubeOrigins).toEqual(origins);
    expect((await anon.get("/p/example")).body).toContain("&quot;peertubeOrigins&quot;:[&quot;https://videos.example.org:8443&quot;]");
    await boris.put("/api/admin/settings", { webhookPrivateNetworks: true });
    expect((await anon.get("/api/branding")).json().branding.peertubeOrigins).toEqual(origins);
    expect((await update([])).json().settings.peertubeOrigins).toEqual([]);
    expect((await anon.get("/api/branding")).json().branding.peertubeOrigins).toEqual([]);
  });

  it("takes a logo, shown to everyone, signed in or not, and in the page's icons", async () => {
    expect((await upload(alice, PNG)).statusCode).toBe(403);
    expect((await upload(boris, Buffer.from("not an image"))).statusCode).toBe(400);
    expect((await upload(boris, Buffer.alloc(1024 * 1024 + 1, 0x89))).statusCode).toBe(413);

    const res = await upload(boris, PNG);
    expect(res.statusCode, res.body).toBe(200);
    const url: string = res.json().branding.logoUrl;
    expect(url).toMatch(/^\/api\/branding\/logo\?v=[a-f0-9]+$/);
    const logo = await new Client(app).get(url);
    expect(logo.headers["content-type"]).toBe("image/png");
    expect(logo.headers["cache-control"]).toContain("immutable");
    expect(logo.rawPayload.equals(PNG)).toBe(true);

    const page = (await new Client(app).get("/login")).body;
    expect(page).toContain(`<link rel="icon" type="image/png" href="${url}" />`);
    expect(page).toContain(`<link rel="apple-touch-icon" href="${url}"`);
    const manifest = (await new Client(app).get("/manifest.webmanifest")).json();
    expect(manifest.icons).toEqual([{ src: url, sizes: "any", type: "image/png" }]);
    expect(manifest.shortcuts[0].icons).toEqual([{ src: url, sizes: "any", type: "image/png" }]);

    // A new logo replaces the file of the old one.
    const svg = await upload(boris, SVG, "logo.svg");
    const svgUrl: string = svg.json().branding.logoUrl;
    expect(svgUrl).not.toBe(url);
    const served = await new Client(app).get(svgUrl);
    expect(served.headers["content-type"]).toBe("image/svg+xml");
    expect(served.headers["content-security-policy"]).toContain("sandbox");
    const rendered = await new Client(app).get(svgUrl + "&format=png");
    expect(rendered.statusCode, rendered.body).toBe(200);
    expect(rendered.headers["content-type"]).toBe("image/png");
    expect(rendered.headers["cache-control"]).toContain("immutable");
    expect(logoExtension(rendered.rawPayload)).toBe(".png");
    expect(fs.readdirSync(path.join(app.config.dataDir, "branding"))).toHaveLength(1);

    // Settings saved from another form keep the logo.
    await boris.put("/api/admin/settings", { appName: "Acme", logo: null });
    expect((await new Client(app).get("/api/branding")).json().branding.logoUrl).toBe(svgUrl);

    const removed = await boris.delete("/api/admin/branding/logo");
    expect(removed.json().branding.logoUrl).toBeNull();
    expect(fs.readdirSync(path.join(app.config.dataDir, "branding"))).toHaveLength(0);
    expect((await new Client(app).get("/login")).body).toContain('href="/favicon.svg"');

    const changes = (await boris.get("/api/admin/audit")).json().events.filter((e: { action: string }) => e.action === "settings.changed");
    expect(changes.length).toBeGreaterThanOrEqual(3);
  });

  it("serves a bounded PNG thumbnail of a large SVG logo", async () => {
    const source = Buffer.from(
      '<svg xmlns="http://www.w3.org/2000/svg" width="2400" height="2400" viewBox="0 0 2400 2400"><rect width="2400" height="2400"/></svg>',
    );
    const res = await upload(boris, source, "large-logo.svg");
    expect(res.statusCode, res.body).toBe(200);
    const url: string = res.json().branding.logoUrl;
    const client = new Client(app);
    expect((await client.get(url)).rawPayload).toEqual(source);
    const raster = await client.get(url + "&format=png");
    expect(raster.statusCode, raster.body).toBe(200);
    expect(raster.headers["content-type"]).toBe("image/png");
    expect(logoExtension(raster.rawPayload)).toBe(".png");
    expect(raster.rawPayload.readUInt32BE(16)).toBe(160);
    expect(raster.rawPayload.readUInt32BE(20)).toBe(160);
  });

  it("puts the name and the logo at the top of e-mails", async () => {
    await boris.put("/api/admin/mail", SMTP);
    await boris.put("/api/admin/settings", { appName: "Acme" });
    const url: string = (await upload(boris, PNG)).json().branding.logoUrl;
    await boris.post("/api/admin/mail/test", {});
    expect(mails[0]!.subject).toBe("Acme : e-mail de test");
    expect(mails[0]!.html).toContain(`<img src="http://localhost:3000${url}"`);
    expect(mails[0]!.html).toContain(">Acme</span>");
    // SVG logos are left out: many mail apps don't show them.
    await upload(boris, SVG, "logo.svg");
    await boris.post("/api/admin/mail/test", {});
    expect(mails[1]!.html).not.toContain("<img");
  });

  it("tells logo formats from their content", () => {
    expect(logoExtension(PNG)).toBe(".png");
    expect(logoExtension(SVG)).toBe(".svg");
    expect(logoExtension(Buffer.from("﻿<svg>"))).toBe(".svg");
    expect(logoExtension(Buffer.from("<html><svg></svg></html>"))).toBeNull();
    expect(logoExtension(Buffer.from("<svgx>"))).toBeNull();
  });
});
