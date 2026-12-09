import fs from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import sharp from "sharp";
import { Client, makeApp, setupAdmin } from "./helpers.js";
import { cleanImageCache, imageCacheDir, imageWidth } from "../src/image-variants.js";

let app: FastifyInstance;
let boris: Client;

beforeEach(async () => {
  app = await makeApp();
  boris = await setupAdmin(app);
});

const postUpload = (pageId: string, data: Buffer, filename: string, type: string, query = "") => {
  const boundary = "----nibloft";
  const body = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: ${type}\r\n\r\n`),
    data,
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);
  return boris.request("POST", `/api/pages/${pageId}/attachments${query}`, body, { "content-type": `multipart/form-data; boundary=${boundary}` });
};

const upload = async (pageId: string, data: Buffer, filename: string, type: string) => {
  const res = await postUpload(pageId, data, filename, type);
  expect(res.statusCode).toBe(200);
  return res.json().attachment as { id: string; url: string; size: number };
};

describe("link card image uploads", () => {
  it("converts a WebP even when the browser sends a generic content type", async () => {
    const page = await boris.createPage(await boris.personalWorkspace(), "Links");
    const webp = await sharp({ create: { width: 64, height: 32, channels: 4, background: "#12345680" } }).webp().toBuffer();
    const res = await postUpload(page, webp, "thumbnail.webp", "application/octet-stream", "?kind=card-image");
    expect(res.statusCode).toBe(200);
    const { attachment } = res.json();
    expect(attachment).toMatchObject({ filename: "thumbnail.png", mimeType: "image/png" });
    const image = await boris.get(attachment.url);
    expect(image.statusCode).toBe(200);
    expect(image.headers["content-type"]).toBe("image/png");
    expect(await sharp(image.rawPayload).metadata()).toMatchObject({ format: "png", width: 64, height: 32, hasAlpha: true });

    const original = await upload(page, webp, "original.webp", "image/webp");
    expect((await boris.get(original.url)).rawPayload).toEqual(webp);
  });

  it("keeps animated WebP playable with the correct content type", async () => {
    const page = await boris.createPage(await boris.personalWorkspace(), "Animation");
    const pixels = Buffer.from([255, 0, 0, 255, 0, 255, 0, 255]);
    const webp = await sharp(pixels, { raw: { width: 1, height: 2, channels: 4, pageHeight: 1 } }).webp({ delay: [100, 100] }).toBuffer();
    expect(await sharp(webp).metadata()).toMatchObject({ pages: 2 });
    const res = await postUpload(page, webp, "animation.webp", "application/octet-stream", "?kind=card-image");
    expect(res.statusCode).toBe(200);
    const image = await boris.get(res.json().attachment.url);
    expect(image.headers["content-type"]).toBe("image/webp");
    expect(image.rawPayload).toEqual(webp);
  });

  it("rejects unreadable files without leaving an attachment", async () => {
    const page = await boris.createPage(await boris.personalWorkspace(), "Broken image");
    const res = await postUpload(page, Buffer.from("RIFF1234WEBP"), "broken.webp", "image/webp", "?kind=card-image");
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ error: "bad_image", message: expect.any(String) });
    expect(fs.readdirSync(path.join(app.config.dataDir, "uploads"))).toEqual([]);
  });
});

/** A photo-like JPEG: noise compresses badly, as photos do. */
const photo = (width: number, height: number) =>
  sharp({ create: { width, height, channels: 3, background: "#888", noise: { type: "gaussian", mean: 128, sigma: 40 } } })
    .jpeg({ quality: 95 })
    .toBuffer();

describe("smaller copies of images", () => {
  it("rounds a width up to one of the sizes it makes", () => {
    expect(imageWidth("640")).toBe(640);
    expect(imageWidth("500")).toBe(640);
    expect(imageWidth("1")).toBe(320);
    expect(imageWidth("99999")).toBe(1920);
    for (const bad of [undefined, "", "0", "-5", "abc", "1e3", "640px"]) expect(imageWidth(bad)).toBeNull();
  });

  it("sends a large photo resized and compressed, and the original when asked without a width", async () => {
    const page = await boris.createPage(await boris.personalWorkspace(), "Trip");
    const original = await photo(2400, 1600);
    const file = await upload(page, original, "beach.jpg", "image/jpeg");

    const small = await boris.get(`${file.url}?w=600`);
    expect(small.statusCode).toBe(200);
    expect(small.headers["content-type"]).toBe("image/webp");
    expect(small.headers["content-disposition"]).toContain("beach.webp");
    const meta = await sharp(small.rawPayload).metadata();
    expect(meta).toMatchObject({ format: "webp", width: 640, height: 427 });
    expect(small.rawPayload.length).toBeLessThan(original.length / 5);
    // Made once, then kept.
    expect(fs.existsSync(path.join(imageCacheDir(app.config.dataDir), `${file.id}-640.webp`))).toBe(true);
    expect((await boris.get(`${file.url}?w=640`)).rawPayload.equals(small.rawPayload)).toBe(true);

    const full = await boris.get(file.url);
    expect(full.headers["content-type"]).toBe("image/jpeg");
    expect(full.rawPayload.equals(original)).toBe(true);
    // A download is always the original, width or not.
    expect((await boris.get(`${file.url}?w=640&download`)).rawPayload.equals(original)).toBe(true);
  });

  it("never makes an image larger, and keeps a small, light one as it is", async () => {
    const page = await boris.createPage(await boris.personalWorkspace(), "Icons");
    const narrow = await upload(page, await photo(500, 300), "narrow.jpg", "image/jpeg");
    expect(await sharp((await boris.get(`${narrow.url}?w=1920`)).rawPayload).metadata()).toMatchObject({ format: "webp", width: 500 });

    // Already compressed harder than the copy would be.
    const light = await sharp({ create: { width: 200, height: 200, channels: 3, background: "#888", noise: { type: "gaussian", mean: 128, sigma: 40 } } })
      .jpeg({ quality: 20 })
      .toBuffer();
    const thumb = await upload(page, light, "thumb.jpg", "image/jpeg");
    const res = await boris.get(`${thumb.url}?w=320`);
    expect(res.headers["content-type"]).toBe("image/jpeg");
    expect(res.rawPayload.equals(light)).toBe(true);
  });

  it("sends GIFs, damaged images and other files as they are", async () => {
    const page = await boris.createPage(await boris.personalWorkspace(), "Files");
    const gif = await sharp({ create: { width: 1000, height: 1000, channels: 3, background: "#0f0" } })
      .gif()
      .toBuffer();
    const g = await upload(page, gif, "spin.gif", "image/gif");
    expect((await boris.get(`${g.url}?w=320`)).headers["content-type"]).toBe("image/gif");

    const broken = await upload(page, Buffer.from("not really a jpeg, but it says so".repeat(100)), "broken.jpg", "image/jpeg");
    const res = await boris.get(`${broken.url}?w=320`);
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toBe("image/jpeg");
    // Remembered, not tried at each request.
    expect(fs.existsSync(path.join(imageCacheDir(app.config.dataDir), `${broken.id}-320.orig`))).toBe(true);

    const pdf = await upload(page, Buffer.from("%PDF-1.4"), "doc.pdf", "application/pdf");
    expect((await boris.get(`${pdf.url}?w=320`)).headers["content-type"]).toBe("application/pdf");
  });

  it("serves smaller copies through public links too", async () => {
    const page = await boris.createPage(await boris.personalWorkspace(), "Shared");
    const file = await upload(page, await photo(1600, 900), "view.jpg", "image/jpeg");
    await boris.patch(`/api/pages/${page}`, { cover: file.url });
    const link = (await boris.put(`/api/pages/${page}/public-link`, {})).json().link;
    const visitor = new Client(app);
    const res = await visitor.get(`/api/public/${link.token}/attachments/${file.id}?w=320`);
    expect(res.statusCode).toBe(200);
    expect(await sharp(res.rawPayload).metadata()).toMatchObject({ format: "webp", width: 320 });
    // Still only for files the link shows.
    const other = await boris.createPage(await boris.personalWorkspace(), "Private");
    const hidden = await upload(other, await photo(400, 400), "private.jpg", "image/jpeg");
    expect((await visitor.get(`/api/public/${link.token}/attachments/${hidden.id}?w=320`)).statusCode).toBe(404);
  });

  it("drops the copies of attachments that are gone", async () => {
    const page = await boris.createPage(await boris.personalWorkspace(), "Trip");
    const kept = await upload(page, await photo(1000, 800), "a.jpg", "image/jpeg");
    const gone = await upload(page, await photo(1000, 800), "b.jpg", "image/jpeg");
    await boris.get(`${kept.url}?w=320`);
    await boris.get(`${gone.url}?w=320`);
    const dir = imageCacheDir(app.config.dataDir);
    expect(await cleanImageCache(app.config.dataDir, new Set([kept.id]))).toBe(1);
    expect(fs.readdirSync(dir)).toEqual([`${kept.id}-320.webp`]);
  });
});
