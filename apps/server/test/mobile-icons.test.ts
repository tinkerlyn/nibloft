import { createHash } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { mobileCustomIconLimit, mobileCustomIconList } from "@nibloft/shared";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { customIcons } from "../src/db/schema.js";
import { iconsDir } from "../src/routes/icons.js";
import { Client, inviteUser, makeApp, setupAdmin } from "./helpers.js";
import { bearer, ORIGIN, PATH, signInDevice } from "./mobile-session-helpers.js";

const LIST = "/api/mobile/v1/icons";
const IMAGE = "/api/mobile/v1/icons/image";
const PNG = Buffer.from("89504e470d0a1a0a0000000d4948445200000001", "hex");
const GIF = Buffer.from("474946383961010001000000002c", "hex");

let app: FastifyInstance;
let admin: Client;
let member: Client;
let anon: Client;

function upload(c: Client, data: Buffer, filename: string) {
  const boundary = "----nibloft";
  const body = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: application/octet-stream\r\n\r\n`),
    data,
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);
  return c.request("POST", "/api/icons", body, { "content-type": `multipart/form-data; boundary=${boundary}` });
}

async function uploaded(c: Client, data: Buffer, filename: string): Promise<string> {
  const res = await upload(c, data, filename);
  expect(res.statusCode, res.body).toBe(200);
  return res.json().icon.id;
}

async function inviteGuest(page: string) {
  const guest = new Client(app);
  const email = "guest@example.com";
  const invitation = await admin.post(`/api/pages/${page}/guests`, { email, role: "viewer" });
  expect(invitation.statusCode, invitation.body).toBe(200);
  const token = invitation.json().url.split("/invite/")[1];
  const response = await guest.post(`/api/invitations/${token}/accept`, { email, password: "guest-password", name: "Guest" });
  expect(response.statusCode, response.body).toBe(200);
  return guest;
}

const device = async (browser: Client) => (await signInDevice(anon, browser)).access_token;
const list = (token: string) => anon.request("GET", LIST, undefined, bearer(token));
const image = (token: string, id: string, method = "GET") => anon.request(method, `${IMAGE}?id=${encodeURIComponent(id)}`, undefined, bearer(token));
const sha = (data: Buffer) => createHash("sha256").update(data).digest("hex");

beforeEach(async () => {
  app = await makeApp();
  admin = await setupAdmin(app);
  member = await inviteUser(app, admin, { name: "Member", email: "member@example.com", password: "member-password" });
  anon = new Client(app);
});

afterEach(async () => {
  vi.restoreAllMocks();
  await app.close();
});

/** Runs `during` while the server reads the icon file named `file`, then lets the read finish. */
function duringRead(file: string, during: () => Promise<void>) {
  const read = fsp.readFile;
  return vi.spyOn(fsp, "readFile").mockImplementation((async (target: Parameters<typeof read>[0], options?: Parameters<typeof read>[1]) => {
    if (String(target).endsWith(file)) await during();
    return read(target, options);
  }) as typeof read);
}

async function revoke(token: string) {
  const session = (await anon.request("GET", PATH + "/current", undefined, bearer(token))).json().session.id as string;
  expect((await member.request("DELETE", `${PATH}/${session}`, undefined, { origin: ORIGIN })).statusCode).toBe(204);
}

describe("device custom icon library", () => {
  it("lists the browser's library, newest first, with what a device needs to cache each image", async () => {
    const rocket = await uploaded(member, PNG, "rocket.png");
    await new Promise((resolve) => setTimeout(resolve, 5));
    const star = await uploaded(admin, GIF, "star.gif");
    const token = await device(member);
    const res = await list(token);
    expect(res.statusCode, res.body).toBe(200);
    expect(res.headers["cache-control"]).toBe("no-store");
    const body = mobileCustomIconList.parse(res.json());
    expect(body.icons).toEqual([
      { id: star, name: "star", mediaType: "image/gif", size: GIF.length, sha256: sha(GIF) },
      { id: rocket, name: "rocket", mediaType: "image/png", size: PNG.length, sha256: sha(PNG) },
    ]);
    const browser = (await member.get("/api/icons")).json().icons.map((icon: { id: string }) => icon.id);
    expect(body.icons.map((icon) => icon.id)).toEqual(browser);
  });

  it("serves an icon's bytes with its digest, answers HEAD without a body, and refuses bad or unknown ids", async () => {
    const id = await uploaded(member, PNG, "rocket.png");
    const token = await device(member);
    const res = await image(token, id);
    expect(res.statusCode, res.body).toBe(200);
    expect(res.rawPayload.equals(PNG)).toBe(true);
    expect(res.headers).toMatchObject({
      "content-type": "image/png",
      "x-content-type-options": "nosniff",
      etag: `"sha256-${sha(PNG)}"`,
      "cache-control": "no-store",
    });
    const head = await image(token, id, "HEAD");
    expect(head.statusCode).toBe(200);
    expect(head.rawPayload.length).toBe(0);
    expect(head.headers.etag).toBe(res.headers.etag);
    expect(Number(head.headers["content-length"])).toBe(PNG.length);

    expect((await image(token, "00000000-0000-4000-8000-000000000000")).statusCode).toBe(404);
    const malformed = await image(token, "../icons");
    expect(malformed.statusCode).toBe(400);
    expect(malformed.json().error).toBe("invalid_input");
    expect((await anon.request("GET", IMAGE, undefined, bearer(token))).statusCode).toBe(400);
    expect((await anon.request("GET", `${IMAGE}?id=${id}&extra=1`, undefined, bearer(token))).statusCode).toBe(400);
  });

  it("drops deleted icons, and marks an icon whose file cannot be read as unavailable instead of dropping it", async () => {
    const kept = await uploaded(member, PNG, "kept.png");
    const deleted = await uploaded(member, PNG, "deleted.png");
    const lost = await uploaded(member, GIF, "lost.gif");
    const token = await device(member);
    expect((await list(token)).json().icons).toHaveLength(3);
    expect((await member.delete(`/api/icons/${deleted}`)).statusCode).toBe(200);
    fs.rmSync(path.join(iconsDir(app.config.dataDir), `${lost}.gif`));
    const body = mobileCustomIconList.parse((await list(token)).json());
    expect(body).toEqual({ icons: [{ id: lost, name: "lost", unavailable: true }, expect.objectContaining({ id: kept })], truncated: false });
    expect((await image(token, deleted)).statusCode).toBe(404);
    expect((await image(token, lost)).statusCode).toBe(404);
  });

  it("hashes a cold cache a few files at a time and lists a failed read as unavailable until a later list reads it", async () => {
    const ids: string[] = [];
    for (let i = 0; i < 10; i++) ids.push(await uploaded(member, Buffer.concat([PNG, Buffer.from([i])]), `icon-${i}.png`));
    const token = await device(member);
    const read = fsp.readFile;
    let reading = 0;
    let most = 0;
    const spy = vi.spyOn(fsp, "readFile").mockImplementation((async (target: Parameters<typeof read>[0], options?: Parameters<typeof read>[1]) => {
      reading++;
      most = Math.max(most, reading);
      try {
        await new Promise((resolve) => setTimeout(resolve, 5));
        if (String(target).endsWith(`${ids[3]}.png`)) throw Object.assign(new Error("EIO"), { code: "EIO" });
        return await read(target, options);
      } finally {
        reading--;
      }
    }) as typeof read);
    const first = mobileCustomIconList.parse((await list(token)).json());
    expect(most).toBeGreaterThan(1);
    expect(most).toBeLessThanOrEqual(4);
    expect(first.icons).toHaveLength(10);
    expect(first.icons.find((icon) => icon.id === ids[3])).toEqual({ id: ids[3], name: "icon-3", unavailable: true });
    expect(first.icons.filter((icon) => "unavailable" in icon)).toHaveLength(1);
    spy.mockRestore();
    const second = mobileCustomIconList.parse((await list(token)).json());
    expect(second.icons.find((icon) => icon.id === ids[3])).toMatchObject({ id: ids[3], mediaType: "image/png" });
  });

  it(`lists the newest ${mobileCustomIconLimit} icons and says when the library holds more`, async () => {
    const start = Date.UTC(2026, 0, 1);
    const rows = Array.from({ length: mobileCustomIconLimit + 1 }, (_, i) => ({
      id: `icon-${String(i).padStart(4, "0")}`,
      name: `Icon ${i}`,
      file: `icon-${i}.png`,
      createdAt: new Date(start + i * 1000),
    }));
    app.db.insert(customIcons).values(rows).run();
    const token = await device(member);
    const body = mobileCustomIconList.parse((await list(token)).json());
    expect(body.truncated).toBe(true);
    expect(body.icons).toHaveLength(mobileCustomIconLimit);
    expect(body.icons[0]!.id).toBe(rows.at(-1)!.id);
    expect(body.icons.some((icon) => icon.id === rows[0]!.id)).toBe(false);
    app.db.delete(customIcons).where(eq(customIcons.id, rows[0]!.id)).run();
    expect(mobileCustomIconList.parse((await list(token)).json()).truncated).toBe(false);
  });

  it("limits image downloads well under the session's allowance, so a device that used them up still syncs", async () => {
    const id = await uploaded(member, PNG, "rocket.png");
    const token = await device(member);
    for (let i = 0; i < 120; i++) expect((await image(token, id)).statusCode).toBe(200);
    const refused = await image(token, id);
    expect(refused.statusCode).toBe(429);
    expect(refused.json().error).toBe("too_many_requests");
    // Other device requests of the same session still go through.
    expect((await anon.request("GET", PATH + "/current", undefined, bearer(token))).statusCode).toBe(200);
    expect((await list(token)).statusCode).toBe(200);
    expect((await anon.request("GET", "/api/mobile/v1/catalog/snapshot?limit=10", undefined, bearer(token))).statusCode).toBe(200);
  });

  it("checks access again after reading files, so a device revoked meanwhile gets nothing", async () => {
    const id = await uploaded(member, PNG, "rocket.png");
    const forList = await device(member);
    duringRead(`${id}.png`, () => revoke(forList));
    const listed = await list(forList);
    expect(listed.statusCode).toBe(401);
    expect(listed.json().error).toBe("session_revoked");
    expect(listed.body).not.toContain(id);
    vi.restoreAllMocks();

    const forImage = await device(member);
    duringRead(`${id}.png`, () => revoke(forImage));
    const served = await image(forImage, id);
    expect(served.statusCode).toBe(401);
    expect(served.json().error).toBe("session_revoked");
  });

  it("does not serve or list an icon deleted while its file was read", async () => {
    const id = await uploaded(member, PNG, "rocket.png");
    const token = await device(member);
    const remove = async () => {
      app.db.delete(customIcons).where(eq(customIcons.id, id)).run();
    };
    duringRead(`${id}.png`, remove);
    expect((await image(token, id)).statusCode).toBe(404);
    vi.restoreAllMocks();

    const again = await uploaded(member, PNG, "again.png");
    duringRead(`${again}.png`, async () => {
      app.db.delete(customIcons).where(eq(customIcons.id, again)).run();
    });
    const body = mobileCustomIconList.parse((await list(token)).json());
    expect(body.icons).toEqual([]);
  });

  it("gives administrators, members and guests the same library as their browser", async () => {
    const id = await uploaded(admin, PNG, "rocket.png");
    const page = await admin.createPage(await admin.personalWorkspace(), "Shared with a guest");
    const guest = await inviteGuest(page);
    for (const browser of [admin, member, guest]) {
      const token = await device(browser);
      const web = await browser.get("/api/icons");
      const res = await list(token);
      expect(res.statusCode).toBe(web.statusCode);
      expect(res.json().icons.map((icon: { id: string }) => icon.id)).toEqual(web.json().icons.map((icon: { id: string }) => icon.id));
      const bytes = await image(token, id);
      expect(bytes.statusCode).toBe((await browser.get(`/api/icons/${id}/image`)).statusCode);
      expect(bytes.rawPayload.equals(PNG)).toBe(true);
    }
  });

  it("refuses requests without a device session, from revoked devices, disabled accounts and guests once guests are off", async () => {
    const id = await uploaded(admin, PNG, "rocket.png");
    expect((await anon.get(LIST)).statusCode).toBe(401);
    expect((await anon.get(`${IMAGE}?id=${id}`)).statusCode).toBe(401);
    // A browser cookie or an API token is not a device credential.
    expect((await member.get(LIST)).statusCode).toBe(401);
    const made = await admin.post("/api/tokens", { name: "Script", workspaceIds: [await admin.personalWorkspace()], readOnly: true, expiresInDays: null });
    expect(made.statusCode, made.body).toBe(200);
    const api = await anon.request("GET", LIST, undefined, bearer(made.json().token));
    expect(api.statusCode).toBe(401);
    expect(api.body).not.toContain(id);

    const revoked = await signInDevice(anon, member);
    const session = (await anon.request("GET", PATH + "/current", undefined, bearer(revoked.access_token))).json().session.id as string;
    expect((await member.request("DELETE", `${PATH}/${session}`, undefined, { origin: ORIGIN })).statusCode).toBe(204);
    for (const res of [await list(revoked.access_token), await image(revoked.access_token, id)]) {
      expect(res.statusCode).toBe(401);
      expect(res.json().error).toBe("session_revoked");
    }

    const disabled = await device(member);
    expect((await list(disabled)).statusCode).toBe(200);
    const memberId = await member.id();
    expect((await admin.patch(`/api/admin/users/${memberId}`, { disabled: true })).statusCode).toBe(200);
    for (const res of [await list(disabled), await image(disabled, id)]) {
      expect(res.statusCode).toBe(401);
      expect(res.json().error).toBe("session_revoked");
    }

    const page = await admin.createPage(await admin.personalWorkspace(), "Shared with a guest");
    const guest = await inviteGuest(page);
    const guestToken = await device(guest);
    expect((await list(guestToken)).statusCode).toBe(200);
    expect((await admin.put("/api/admin/settings", { allowGuests: false })).statusCode).toBe(200);
    expect((await list(guestToken)).json().error).toBe("session_revoked");
    expect((await image(guestToken, id)).json().error).toBe("session_revoked");
  });
});
