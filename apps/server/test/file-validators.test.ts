import fs from "node:fs";
import path from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import type { FastifyInstance } from "fastify";
import sharp from "sharp";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ADMIN, Client, inviteUser, makeApp, setupAdmin } from "./helpers.js";

let app: FastifyInstance;
let boris: Client;

beforeEach(async () => {
  app = await makeApp();
  boris = await setupAdmin(app);
});
afterEach(() => app.close());

const send = (client: Client, route: string, data: Buffer, filename = "photo.png", type = "image/png") => {
  const boundary = "----nibloft";
  const body = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: ${type}\r\n\r\n`),
    data,
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);
  return client.request("POST", route, body, { "content-type": `multipart/form-data; boundary=${boundary}` });
};
const ask = (client: Client, url: string, headers: Record<string, string> = {}) => client.request("GET", url, undefined, headers);
const noise = { type: "gaussian", mean: 128, sigma: 40 } as const;
const photo = (width: number, height: number) =>
  sharp({ create: { width, height, channels: 3, background: "white", noise } })
    .png()
    .toBuffer();

/** A page with a photo, its public link, and the addresses it is shown at. */
async function publishedPhoto() {
  const page = await boris.createPage(await boris.personalWorkspace(), "Photos");
  const png = await photo(900, 600);
  const own = (await send(boris, `/api/pages/${page}/attachments`, png)).json().attachment.url as string;
  const { token } = (await boris.put(`/api/pages/${page}/public-link`, {})).json().link;
  return { page, png, token, own, small: `${own}?w=320`, shared: own.replace("/api/", `/api/public/${token}/`) };
}

describe("attached files the browser already has", () => {
  it("are answered with an empty 304, and in full when the copy is another one", async () => {
    const { png, own, small, shared } = await publishedPhoto();
    const tags = new Set<string>();
    for (const [client, url] of [
      [boris, own],
      [boris, small],
      [new Client(app), shared],
      [new Client(app), `${shared}?w=320`],
    ] as const) {
      const full = await ask(client, url);
      expect(full.statusCode, url).toBe(200);
      expect(full.headers["cache-control"], url).toBe("private, no-cache");
      const tag = String(full.headers.etag);
      expect(tag, url).toMatch(/^"[\w-]+"$/);
      tags.add(tag);
      if (!url.includes("?w=")) expect(full.rawPayload.equals(png)).toBe(true);

      for (const condition of [tag, `"other", W/${tag}`, "*"]) {
        const same = await ask(client, url, { "if-none-match": condition });
        expect(same.statusCode, url).toBe(304);
        expect(same.rawPayload).toHaveLength(0);
        expect(same.headers["content-length"]).toBeUndefined();
        // The browser replaces the headers of its copy with these: the protections must be among them.
        for (const name of ["etag", "cache-control", "content-type", "content-disposition", "content-security-policy", "x-content-type-options"])
          expect(same.headers[name], name).toBe(full.headers[name]);
      }
      const other = await ask(client, url, { "if-none-match": '"other"' });
      expect(other.statusCode).toBe(200);
      expect(other.rawPayload.equals(full.rawPayload)).toBe(true);
    }
    // The file and its smaller copy are two answers.
    expect(tags.size).toBe(2);
  });

  it("send a part only of the version the browser started with", async () => {
    const { png, own } = await publishedPhoto();
    const tag = String((await ask(boris, own)).headers.etag);
    for (const condition of [undefined, tag]) {
      const part = await ask(boris, own, { range: "bytes=10-19", ...(condition && { "if-range": condition }) });
      expect(part.statusCode).toBe(206);
      expect(part.headers).toMatchObject({ etag: tag, "content-range": `bytes 10-19/${png.length}`, "content-length": "10" });
      expect(part.rawPayload.equals(png.subarray(10, 20))).toBe(true);
    }
    for (const condition of ['"other"', `W/${tag}`, "Sat, 26 Dec 2026 10:00:00 GMT"]) {
      const whole = await ask(boris, own, { range: "bytes=10-19", "if-range": condition });
      expect(whole.statusCode, condition).toBe(200);
      expect(whole.rawPayload.equals(png)).toBe(true);
    }
    expect((await ask(boris, own, { range: "bytes=10-19", "if-none-match": tag })).statusCode).toBe(304);
  });

  it("are refused, not confirmed, to someone who lost access", async () => {
    const { page, own, small } = await publishedPhoto();
    const alice = await inviteUser(app, boris, { name: "Alice", email: "alice@example.com", password: "alice-password" });
    const shares = `/api/pages/${page}/shares`;
    expect((await boris.put(shares, { userId: await alice.id(), role: "viewer" })).statusCode).toBe(200);
    const seen: { url: string; tag: string }[] = [];
    for (const url of [own, small]) seen.push({ url, tag: String((await ask(alice, url)).headers.etag) });
    for (const { url, tag } of seen) expect((await ask(alice, url, { "if-none-match": tag })).statusCode).toBe(304);

    expect((await boris.delete(`${shares}/${await alice.id()}`)).statusCode).toBe(200);
    for (const { url, tag } of seen) {
      for (const condition of [tag, "*"]) {
        const refused = await ask(alice, url, { "if-none-match": condition });
        expect(refused.statusCode, url).toBe((await ask(alice, url)).statusCode);
        expect([403, 404]).toContain(refused.statusCode);
        expect(refused.headers.etag).toBeUndefined();
      }
      expect((await ask(new Client(app), url, { "if-none-match": tag })).statusCode).toBe(401);
    }
  });

  it("are refused by a public link that got a password, ended, or was taken down", async () => {
    const { page, token, shared } = await publishedPhoto();
    const anon = new Client(app);
    const seen: { url: string; tag: string }[] = [];
    for (const url of [shared, `${shared}?w=320`]) seen.push({ url, tag: String((await ask(anon, url)).headers.etag) });
    const answers = async (headers = {}) => {
      const list = [];
      for (const { url, tag } of seen) list.push(await ask(anon, url, { "if-none-match": tag, ...headers }));
      return list;
    };
    expect((await answers()).map((r) => r.statusCode)).toEqual([304, 304]);

    await boris.put(`/api/pages/${page}/public-link`, { password: "a-long-password" });
    expect((await answers()).map((r) => r.statusCode)).toEqual([401, 401]);
    // With the password typed, the file comes whole and is not kept, as before.
    const unlocked = await anon.post(`/api/public/${token}/unlock`, { password: "a-long-password" });
    const cookie = String(unlocked.headers["set-cookie"]).split(";")[0]!;
    for (const res of await answers({ cookie })) {
      expect(res.statusCode).toBe(200);
      expect(res.headers).toMatchObject({ "cache-control": "private, no-store" });
      expect(res.headers.etag).toBeUndefined();
    }

    await boris.put(`/api/pages/${page}/public-link`, { password: null, expiresAt: new Date(Date.now() + 300).toISOString() });
    expect((await answers()).map((r) => r.statusCode)).toEqual([200, 200]);
    await wait(350);
    expect((await answers()).map((r) => r.statusCode)).toEqual([410, 410]);

    await boris.delete(`/api/pages/${page}/public-link`);
    expect((await answers()).map((r) => r.statusCode)).toEqual([404, 404]);
  });
});

it("has the browser drop the files it kept when someone signs in or out", async () => {
  const credentials = { email: ADMIN.email, password: ADMIN.password };
  for (const [route, body] of [
    ["/api/auth/logout", {}],
    ["/api/auth/login", credentials],
    ["/api/auth/logout-everywhere", {}],
  ] as const) {
    const res = await boris.post(route, body);
    expect(res.statusCode, route).toBe(200);
    expect(res.headers["clear-site-data"], route).toBe('"cache"');
  }
  await boris.post("/api/auth/login", credentials);
  expect((await boris.get("/api/auth/me")).headers["clear-site-data"]).toBeUndefined();
});

describe("plugin files the browser already has", () => {
  const url = "/api/plugins/timer/client.js";

  it("are answered with a 304 until the file changes, and refused once the plugin is off", async () => {
    const full = await ask(boris, url, { "accept-encoding": "br" });
    const tag = String(full.headers.etag);
    expect(tag).toMatch(/^W\/"[\d.-]+"$/);
    expect(full.headers).toMatchObject({ "cache-control": "private, no-cache", "content-encoding": "br" });
    const same = await ask(boris, url, { "if-none-match": tag, "accept-encoding": "br" });
    expect(same.statusCode).toBe(304);
    expect(same.headers.vary).toBe("accept-encoding");
    expect((await ask(boris, url, { "if-none-match": 'W/"other"' })).body).toContain("export");

    expect((await boris.patch("/api/admin/plugins/timer", { enabled: false })).statusCode).toBe(200);
    expect((await ask(boris, url, { "if-none-match": tag })).statusCode).toBe(404);
  });

  it("are sent again after an update that keeps the file's size and date", async () => {
    let dir = "";
    const date = new Date("2026-01-01T00:00:00Z");
    const write = (version: number) => {
      for (const name of ["client.js", "assets/lib.js"]) {
        const file = path.join(dir, name);
        fs.writeFileSync(`${file}.new`, `export const version = ${version};`);
        fs.utimesSync(`${file}.new`, date, date);
        fs.renameSync(`${file}.new`, file);
      }
    };
    await app.close();
    app = await makeApp((dataDir) => {
      dir = path.join(dataDir, "plugins", "demo");
      fs.mkdirSync(path.join(dir, "assets"), { recursive: true });
      fs.writeFileSync(path.join(dir, "manifest.json"), JSON.stringify({ id: "demo", name: "Demo", version: "1.0.0", client: "client.js" }));
      write(1);
    });
    boris = await setupAdmin(app);
    expect((await boris.patch("/api/admin/plugins/demo", { enabled: true })).statusCode).toBe(200);
    const anon = new Client(app);
    const urls = ["/api/plugins/demo/client.js", "/api/plugins/demo/assets/lib.js"];
    const tags = [];
    for (const each of urls) tags.push(String((await ask(anon, each)).headers.etag));
    await wait(20);
    write(2);
    for (const [i, each] of urls.entries()) {
      const res = await ask(anon, each, { "if-none-match": tags[i]! });
      expect(res.statusCode, each).toBe(200);
      expect(res.body).toBe("export const version = 2;");
    }
  });
});

describe("profile pictures and page icons", () => {
  const uploadAvatar = async (data: Buffer) => {
    const res = await send(boris, "/api/auth/me/avatar", data);
    expect(res.statusCode, res.body).toBe(200);
    return ask(boris, res.json().user.avatarUrl);
  };
  const uploadIcon = async (data: Buffer) => {
    const res = await send(boris, "/api/icons", data);
    expect(res.statusCode, res.body).toBe(200);
    return ask(boris, res.json().icon.url);
  };

  it("are made as small as they are shown: the short side of a picture, the long side of an icon", async () => {
    const large = await photo(900, 600);
    const avatar = await uploadAvatar(large);
    expect(avatar.headers["content-type"]).toBe("image/webp");
    expect(await sharp(avatar.rawPayload).metadata()).toMatchObject({ width: 384, height: 256 });
    expect(avatar.rawPayload.length).toBeLessThan(large.length / 10);
    const icon = await uploadIcon(await photo(600, 400));
    expect(await sharp(icon.rawPayload).metadata()).toMatchObject({ format: "webp", width: 256, height: 171 });
  });

  it("keep their transparency and the way up a camera held them", async () => {
    const clear = await sharp({ create: { width: 400, height: 400, channels: 4, background: { r: 255, g: 0, b: 0, alpha: 0 } } })
      .png({ compressionLevel: 0 })
      .toBuffer();
    const icon = (await uploadIcon(clear)).rawPayload;
    expect(await sharp(icon).metadata()).toMatchObject({ format: "webp", width: 256, hasAlpha: true });
    expect((await sharp(icon).raw().toBuffer())[3]).toBe(0);
    const turned = await sharp({ create: { width: 900, height: 600, channels: 3, background: "white", noise } })
      .jpeg()
      .withMetadata({ orientation: 6 })
      .toBuffer();
    expect(await sharp((await uploadAvatar(turned)).rawPayload).metadata()).toMatchObject({ width: 256, height: 384 });
  });

  it("stay as they are when small, animated or unreadable", async () => {
    const frames = Buffer.alloc(300 * 600 * 4, 200).fill(20, 0, 300 * 300 * 4);
    const raw = { raw: { width: 300, height: 600, channels: 4, pageHeight: 300 } } as const;
    const small = await photo(64, 64);
    const animated = [
      await sharp(frames, raw)
        .webp({ delay: [100, 100] })
        .toBuffer(),
      await sharp(frames, raw)
        .gif({ delay: [100, 100] })
        .toBuffer(),
    ];
    const broken = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");
    for (const data of [small, ...animated, broken]) {
      expect((await uploadAvatar(data)).rawPayload.equals(data)).toBe(true);
      expect((await uploadIcon(data)).rawPayload.equals(data)).toBe(true);
    }
  });

  it("are not sent again to a browser that has them, and only to people signed in", async () => {
    await uploadAvatar(await photo(64, 64));
    const avatar = (await boris.get("/api/auth/me")).json().user.avatarUrl as string;
    const icon = (await send(boris, "/api/icons", await photo(64, 64))).json().icon.url as string;
    for (const url of [avatar, icon]) {
      const full = await ask(boris, url);
      const same = await ask(boris, url, { "if-none-match": String(full.headers.etag) });
      expect(same.statusCode, url).toBe(304);
      expect(same.headers["cache-control"]).toBe(full.headers["cache-control"]);
      if (url === avatar) expect((await ask(new Client(app), url, { "if-none-match": String(full.headers.etag) })).statusCode).toBe(401);
    }
    await boris.delete("/api/auth/me/avatar");
    expect((await ask(boris, avatar, { "if-none-match": "*" })).statusCode).toBe(404);
  });
});
