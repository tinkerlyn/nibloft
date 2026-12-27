import sharp from "sharp";
import { beforeEach, describe, expect, it, onTestFinished } from "vitest";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { eq } from "drizzle-orm";
import { Client, makeApp, setupAdmin } from "./helpers.js";
import { fakeS3Env, startFakeS3 } from "./s3-fake.js";
import { publicLinks } from "../src/db/schema.js";

let app: FastifyInstance;
let boris: Client;
let anon: Client;

beforeEach(async () => {
  app = await makeApp();
  boris = await setupAdmin(app);
  anon = new Client(app);
});

/** The unlock cookie a response sets, ready for a `cookie` header, with the path it is limited to. */
function unlockCookie(res: LightMyRequestResponse) {
  const c = res.cookies.find((x) => x.name === "nibloft_unlock");
  return c ? { header: `nibloft_unlock=${c.value}`, path: c.path, httpOnly: c.httpOnly } : null;
}

const withCookie = (url: string, cookie: string) => app.inject({ method: "GET", url, headers: { cookie } });

async function publishedPage() {
  const ws = await boris.personalWorkspace();
  const page = await boris.createPage(ws, "Recette");
  const sub = await boris.createPage(ws, "Variante", page);
  const link = (await boris.put(`/api/pages/${page}/public-link`, { includeSubpages: true })).json().link;
  return { page, sub, link };
}

describe("public link with a password", () => {
  it("asks for the password everywhere until it is typed, then remembers it for this link only", async () => {
    const { page, sub, link } = await publishedPage();
    expect(link).toMatchObject({ hasPassword: false, expiresAt: null, expired: false });

    const set = await boris.put(`/api/pages/${page}/public-link`, { password: "sésame-1234" });
    expect(set.json().link).toMatchObject({ token: link.token, hasPassword: true, includeSubpages: true });
    expect(set.body).not.toContain("sésame");

    const locked = await anon.get(`/api/public/${link.token}`);
    expect(locked.statusCode).toBe(401);
    expect(locked.json().error).toBe("password_required");
    expect(locked.body).not.toContain("Recette");
    expect(locked.headers["cache-control"]).toBe("no-store");
    for (const url of [`/api/public/${link.token}/pages/${page}`, `/api/public/${link.token}/pages/${sub}`]) {
      expect((await anon.get(url)).statusCode).toBe(401);
    }

    const wrong = await anon.post(`/api/public/${link.token}/unlock`, { password: "pas-ça" });
    expect(wrong.statusCode).toBe(403);
    expect(wrong.json().error).toBe("bad_password");
    expect(unlockCookie(wrong)).toBeNull();

    const right = await anon.post(`/api/public/${link.token}/unlock`, { password: "sésame-1234" });
    expect(right.statusCode).toBe(200);
    const cookie = unlockCookie(right)!;
    expect(cookie.path).toBe(`/api/public/${link.token}`);
    expect(cookie.httpOnly).toBe(true);

    const open = await withCookie(`/api/public/${link.token}`, cookie.header);
    expect(open.statusCode).toBe(200);
    expect(open.json().root.title).toBe("Recette");
    expect((await withCookie(`/api/public/${link.token}/pages/${sub}`, cookie.header)).statusCode).toBe(200);

    // The cookie of one link opens no other link.
    const ws = await boris.personalWorkspace();
    const other = await boris.createPage(ws, "Autre");
    const otherLink = (await boris.put(`/api/pages/${other}/public-link`, { password: "sésame-1234" })).json().link;
    expect((await withCookie(`/api/public/${otherLink.token}`, cookie.header)).statusCode).toBe(401);

    // A forged or tampered cookie opens nothing.
    const [until, sig] = cookie.header.split("=")[1]!.split(".");
    expect((await withCookie(`/api/public/${link.token}`, `nibloft_unlock=${Number(until) + 1000}.${sig}`)).statusCode).toBe(401);
    expect((await withCookie(`/api/public/${link.token}`, "nibloft_unlock=99999999999999.abc")).statusCode).toBe(401);
  });

  it("changing the password asks visitors again; removing it opens the link to all", async () => {
    const { page, link } = await publishedPage();
    await boris.put(`/api/pages/${page}/public-link`, { password: "premier-mot" });
    const cookie = unlockCookie(await anon.post(`/api/public/${link.token}/unlock`, { password: "premier-mot" }))!;
    expect((await withCookie(`/api/public/${link.token}`, cookie.header)).statusCode).toBe(200);

    await boris.put(`/api/pages/${page}/public-link`, { password: "second-mot" });
    expect((await withCookie(`/api/public/${link.token}`, cookie.header)).statusCode).toBe(401);
    // Changing something else keeps the password.
    expect((await boris.put(`/api/pages/${page}/public-link`, { includeSubpages: false })).json().link.hasPassword).toBe(true);

    await boris.put(`/api/pages/${page}/public-link`, { password: null });
    expect((await anon.get(`/api/public/${link.token}`)).statusCode).toBe(200);
  });

  it("files of a protected page need the password too", async () => {
    const { page, link } = await publishedPage();
    await boris.put(`/api/pages/${page}/public-link`, { password: "fichiers" });
    // Whether the file exists or not, nothing is said before the password.
    const res = await anon.get(`/api/public/${link.token}/attachments/00000000-0000-0000-0000-000000000000`);
    expect(res.statusCode).toBe(401);
  });

  it("limits unlock attempts across addresses while an unlocked visitor can still read", async () => {
    const { page, link } = await publishedPage();
    await boris.put(`/api/pages/${page}/public-link`, { password: "le-bon-mot" });
    const url = `/api/public/${link.token}`;
    const cookie = unlockCookie(await anon.post(`${url}/unlock`, { password: "le-bon-mot" }))!;
    for (let i = 0; i < 9; i++) expect((await anon.post(`${url}/unlock`, { password: "mauvais-mot" })).statusCode).toBe(403);
    const fresh = await app.inject({
      method: "POST",
      url: `${url}/unlock`,
      payload: { password: "le-bon-mot" },
      remoteAddress: "198.51.100.9",
    });
    expect(fresh.statusCode).toBe(429);
    expect((await withCookie(url, cookie.header)).statusCode).toBe(200);
  });

  it("refuses passwords that are too short, and only people with full access change them", async () => {
    const { page } = await publishedPage();
    expect((await boris.put(`/api/pages/${page}/public-link`, { password: "abc" })).statusCode).toBe(400);
    expect((await anon.put(`/api/pages/${page}/public-link`, { password: "abcdef" })).statusCode).toBe(401);
  });
});

describe("public link with an end date", () => {
  it("stops working after the date, and works again once extended", async () => {
    const { page, sub, link } = await publishedPage();
    const soon = new Date(Date.now() + 60_000).toISOString();
    const set = (await boris.put(`/api/pages/${page}/public-link`, { expiresAt: soon })).json().link;
    expect(set).toMatchObject({ expiresAt: soon, expired: false });
    expect((await anon.get(`/api/public/${link.token}`)).statusCode).toBe(200);

    // The date passes.
    app.db
      .update(publicLinks)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(eq(publicLinks.pageId, page))
      .run();
    const gone = await anon.get(`/api/public/${link.token}`);
    expect(gone.statusCode).toBe(410);
    expect(gone.json().error).toBe("link_expired");
    expect((await anon.get(`/api/public/${link.token}/pages/${sub}`)).statusCode).toBe(410);
    expect((await boris.get(`/api/pages/${page}/public-link`)).json().link.expired).toBe(true);

    // Extended: the same address works again.
    const later = new Date(Date.now() + 7 * 86_400_000).toISOString();
    expect((await boris.put(`/api/pages/${page}/public-link`, { expiresAt: later })).json().link).toMatchObject({ token: link.token, expired: false });
    expect((await anon.get(`/api/public/${link.token}`)).statusCode).toBe(200);

    await boris.put(`/api/pages/${page}/public-link`, { expiresAt: null });
    expect((await boris.get(`/api/pages/${page}/public-link`)).json().link.expiresAt).toBeNull();
  });

  it("an expired link asks for no password, and the password is not remembered past the end", async () => {
    const { page, link } = await publishedPage();
    const end = Date.now() + 5 * 60_000;
    await boris.put(`/api/pages/${page}/public-link`, { password: "jusqua-ce-soir", expiresAt: new Date(end).toISOString() });
    const res = await anon.post(`/api/public/${link.token}/unlock`, { password: "jusqua-ce-soir" });
    const until = Number(unlockCookie(res)!.header.split("=")[1]!.split(".")[0]);
    expect(until).toBeLessThanOrEqual(end);

    app.db
      .update(publicLinks)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(eq(publicLinks.pageId, page))
      .run();
    expect((await anon.post(`/api/public/${link.token}/unlock`, { password: "jusqua-ce-soir" })).statusCode).toBe(410);
    expect((await anon.get(`/api/public/${link.token}`)).json().error).toBe("link_expired");
  });

  it("refuses a date that isn't one", async () => {
    const { page } = await publishedPage();
    expect((await boris.put(`/api/pages/${page}/public-link`, { expiresAt: "demain" })).statusCode).toBe(400);
  });
});

describe.each(["the data folder", "a bucket", "a bucket that browsers are sent to"])("files behind a public link, kept in %s", (store) => {
  const ASKED = "private, no-cache";
  const PASSWORD = "sésame-1234";

  async function publishedImage() {
    if (store !== "the data folder") {
      const s3 = await startFakeS3();
      onTestFinished(() => s3.close());
      app = await makeApp(undefined, fakeS3Env(s3, store === "a bucket" ? {} : { FILES_S3_REDIRECT: "true" }));
      boris = await setupAdmin(app);
      anon = new Client(app);
    }
    const { page, link } = await publishedPage();
    const noise = { type: "gaussian", mean: 128, sigma: 40 } as const;
    const png = await sharp({ create: { width: 900, height: 600, channels: 3, background: "white", noise } })
      .png()
      .toBuffer();
    const boundary = "----nibloft";
    const body = Buffer.concat([
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="photo.png"\r\nContent-Type: image/png\r\n\r\n`),
      png,
      Buffer.from(`\r\n--${boundary}--\r\n`),
    ]);
    const sent = await boris.request("POST", `/api/pages/${page}/attachments`, body, { "content-type": `multipart/form-data; boundary=${boundary}` });
    expect(sent.statusCode, sent.body).toBe(200);
    const id = sent.json().attachment.id as string;
    const own = `/api/attachments/${id}`;
    const shared = `/api/public/${link.token}/attachments/${id}`;
    return { page, link, png, own, shared };
  }

  /** What an answer with the file, a part of it and a smaller copy say about being kept. */
  async function kept(url: string, headers: Record<string, string> = {}) {
    const get = (address: string, more = {}) => app.inject({ method: "GET", url: address, headers: { ...headers, ...more } });
    const [whole, part, small] = [await get(url), await get(url, { range: "bytes=0-9" }), await get(`${url}?w=320`)];
    expect(small.statusCode).toBe(200);
    expect(small.headers["content-type"]).toBe("image/webp");
    return { answers: [whole, part, small].map((res) => res.statusCode), keep: [whole, part, small].map((res) => res.headers["cache-control"]), whole };
  }

  const redirected = store === "a bucket that browsers are sent to";
  const asBefore = redirected
    ? { answers: [302, 302, 200], keep: ["private, no-store", "private, no-store", ASKED] }
    : { answers: [200, 206, 200], keep: [ASKED, ASKED, ASKED] };
  const never = { answers: [200, 206, 200], keep: Array(3).fill("private, no-store") };

  it("are not kept by browsers when the link has a password", async () => {
    const { page, link, png, own, shared } = await publishedImage();
    await boris.put(`/api/pages/${page}/public-link`, { password: PASSWORD });
    for (const url of [shared, `${shared}?w=320`]) {
      const locked = await anon.get(url);
      expect(locked.statusCode).toBe(401);
      expect(locked.headers["cache-control"]).toBe("no-store");
    }
    const { header: cookie } = unlockCookie(await anon.post(`/api/public/${link.token}/unlock`, { password: PASSWORD }))!;
    const seen = await kept(shared, { cookie });
    expect(seen).toMatchObject(never);
    expect(seen.whole.rawPayload.equals(png)).toBe(true);
    // The same file, for someone signed in who opens the page itself.
    expect(await kept(own, { cookie: boris.cookie })).toMatchObject(asBefore);
  });

  it("are not kept by browsers when the link has an end date", async () => {
    const { page, png, shared } = await publishedImage();
    await boris.put(`/api/pages/${page}/public-link`, { expiresAt: new Date(Date.now() + 60_000).toISOString() });
    const seen = await kept(shared);
    expect(seen).toMatchObject(never);
    expect(seen.whole.rawPayload.equals(png)).toBe(true);
  });

  it("are kept, and asked about before each use, when the link has neither, or no longer has", async () => {
    const { page, shared } = await publishedImage();
    expect(await kept(shared)).toMatchObject(asBefore);
    await boris.put(`/api/pages/${page}/public-link`, { password: PASSWORD, expiresAt: new Date(Date.now() + 60_000).toISOString() });
    await boris.put(`/api/pages/${page}/public-link`, { password: null, expiresAt: null });
    expect(await kept(shared)).toMatchObject(asBefore);
  });
});
