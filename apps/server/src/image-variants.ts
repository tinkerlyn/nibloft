import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type { FastifyReply } from "fastify";
import { IMAGE_WIDTHS } from "@nibloft/shared";
import type { AttachmentRow, StoredFile } from "./attachments.js";
import { fileStore } from "./files.js";
import { isNoStore, isNotModified, KEPT_FILE } from "./http.js";

/**
 * Smaller copies of attached images, for covers and images in pages: a photo straight from a phone or a camera
 * (6000 pixels wide, 10 MB) makes every card of a gallery slow to draw. Asked with `?w=640`, an image comes back at
 * most that wide, as a compressed WebP; the original stays as it was, for downloads and the full-screen viewer.
 *
 * Copies are made once, on the first request, and kept in `cache/images` of the data folder: they can be deleted at
 * any time (they are made again), and are left out of backups.
 */

/** WebP quality: no difference to see at the sizes shown, a fraction of the weight of the original. */
const QUALITY = 78;

/** Images worth resizing. GIFs stay as they are (they may move), as does anything else. */
const RESIZABLE = new Set(["image/jpeg", "image/png", "image/webp", "image/avif"]);

/** At most this many images are resized at once, so that a gallery of large photos doesn't take a small server's memory. */
const AT_ONCE = 2;

/** The width of a copy for `?w=`: the next width of IMAGE_WIDTHS, the largest beyond it; null when it isn't a number. */
export function imageWidth(query: string | undefined): number | null {
  if (query === undefined || !/^\d{1,5}$/.test(query)) return null;
  const wanted = Number(query);
  if (wanted <= 0) return null;
  return IMAGE_WIDTHS.find((w) => w >= wanted) ?? IMAGE_WIDTHS[IMAGE_WIDTHS.length - 1]!;
}

export const imageCacheDir = (dataDir: string) => path.join(dataDir, "cache", "images");

// A copy is `<attachment id>-<width>.webp`; `.orig` marks an image better sent as it is (no smaller once
// compressed, animated, or not an image sharp can read), so that it isn't tried again.
const CACHED = /^([A-Za-z0-9-]{1,64})-(\d+)\.(webp|orig)$/;

type Sharp = (typeof import("sharp"))["default"];
let loading: Promise<Sharp | null> | null = null;

/** sharp, loaded the first time an image is resized; null where it can't run (images are then sent as they are). */
function loadSharp(): Promise<Sharp | null> {
  loading ??= import("sharp").then(
    (m) => {
      const sharp = m.default;
      // A copy is made once and kept: no need for libvips' own cache of operations.
      sharp.cache(false);
      return sharp;
    },
    (err) => {
      console.warn("Images can't be resized (sharp doesn't load here); they are sent at their full size.", err);
      return null;
    },
  );
  return loading;
}

let running = 0;
const waiting: (() => void)[] = [];
async function oneAtATime<T>(fn: () => Promise<T>): Promise<T> {
  if (running >= AT_ONCE) await new Promise<void>((r) => waiting.push(r));
  running++;
  try {
    return await fn();
  } finally {
    running--;
    waiting.shift()?.();
  }
}

const making = new Map<string, Promise<string | null>>();

/** Longest useful side of a profile picture or a page icon, on the sharpest screens. */
const PICTURE_SIZE = 256;

/**
 * An uploaded profile picture or page icon at a size worth sending: at most 256 pixels, as WebP. Whole by default; with
 * `fill` for a picture cropped to a circle or square, it's the short side that is measured. Small, animated or
 * unreadable ones, and those that would come out heavier, are returned as they are.
 */
export async function shrinkPicture(data: Buffer, fill = false): Promise<Buffer> {
  const sharp = await loadSharp();
  // "acTL": an animated PNG, of which sharp only sees the first frame.
  if (!sharp || data.includes("acTL")) return data;
  return oneAtATime(async () => {
    try {
      const image = sharp(data, { failOn: "none" });
      const { width, height, pages, format } = await image.metadata();
      if (format === "gif" || (pages ?? 1) > 1 || (fill ? Math.min : Math.max)(width, height) <= PICTURE_SIZE) return data;
      const out = await image
        .rotate()
        .resize(PICTURE_SIZE, PICTURE_SIZE, { fit: fill ? "outside" : "inside" })
        .webp({ quality: QUALITY, effort: 4 })
        .toBuffer();
      return out.length < data.length ? out : data;
    } catch {
      return data;
    }
  });
}

/** The path of the copy of an image at a width, made if needed; null when the original should be sent instead. */
export function imageVariant(dataDir: string, a: Pick<AttachmentRow, "id" | "mimeType" | "size">, width: number): Promise<string | null> {
  if (!RESIZABLE.has(a.mimeType)) return Promise.resolve(null);
  const dir = imageCacheDir(dataDir);
  const file = path.join(dir, `${a.id}-${width}.webp`);
  const skip = path.join(dir, `${a.id}-${width}.orig`);
  if (fs.existsSync(file)) return Promise.resolve(file);
  if (fs.existsSync(skip)) return Promise.resolve(null);
  const key = `${dataDir}\0${a.id}\0${width}`;
  let job = making.get(key);
  if (!job) {
    job = oneAtATime(() => makeVariant(dataDir, a, width, file, skip)).finally(() => making.delete(key));
    making.set(key, job);
  }
  return job;
}

async function makeVariant(dataDir: string, a: Pick<AttachmentRow, "id" | "size">, width: number, file: string, skip: string): Promise<string | null> {
  const sharp = await loadSharp();
  if (!sharp) return null;
  // A store that can't be reached throws: nothing is remembered, the next request tries again.
  const out = await fileStore(dataDir).withLocalFile(a.id, async (original): Promise<Buffer | "original"> => {
    try {
      const image = sharp(original, { failOn: "none" });
      const meta = await image.metadata();
      // Animated WebP or AVIF: a copy would keep only the first frame.
      if ((meta.pages ?? 1) > 1) return "original";
      return await image
        .rotate() // as the camera held it (EXIF orientation), since the copy has no EXIF
        .resize({ width, withoutEnlargement: true })
        .webp({ quality: QUALITY, effort: 4 })
        .toBuffer();
    } catch {
      // Not an image sharp can read, or a damaged one: the browser may still show the original.
      return "original";
    }
  });
  // The file is missing: nothing to remember, the original route answers 404.
  if (out === null) return null;
  // A small image, already well compressed, may come out heavier: the original is better.
  const keep = out !== "original" && out.length < a.size;
  await fs.promises.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${randomUUID()}.part`;
  await fs.promises.writeFile(tmp, keep ? (out as Buffer) : "");
  await fs.promises.rename(tmp, keep ? file : skip);
  return keep ? file : null;
}

/**
 * Sends the copy of an image at a width (see `imageVariant`); false when there is none and the original should be sent.
 * Headers are those of an attached image shown in the page.
 *
 * It must not return the reply itself: `await` on a reply waits for the end of the answer and gives undefined, so the
 * caller would take a copy it has just sent for none, and open the original too.
 */
export async function sendImageVariant(reply: FastifyReply, dataDir: string, a: StoredFile, width: number): Promise<boolean> {
  let stat: fs.Stats;
  let file: string | null;
  try {
    file = await imageVariant(dataDir, a, width);
    if (!file) return false;
    stat = await fs.promises.stat(file);
  } catch (err) {
    // The copy couldn't be made (the bucket can't be reached…) or was removed meanwhile: the original will do.
    reply.log.warn({ err, attachment: a.id }, "Couldn't send a smaller copy of an image");
    return false;
  }
  const filename = `${a.filename.replace(/\.[^.]*$/, "") || "image"}.webp`;
  // The size tells apart copies made at another quality by another version.
  const known = !isNoStore(reply) && isNotModified(reply, `"${a.id}-${width}-${stat.size}"`);
  reply
    .header("content-type", "image/webp")
    .header("content-disposition", `inline; filename*=UTF-8''${encodeURIComponent(filename)}`)
    .header("x-content-type-options", "nosniff")
    .header("content-security-policy", "default-src 'none'; style-src 'unsafe-inline'; sandbox")
    .header("cache-control", KEPT_FILE);
  if (known) reply.send();
  else reply.header("content-length", stat.size).send(fs.createReadStream(file));
  return true;
}

/** Removes the copies of images whose attachment is gone (and copies left half written). */
export async function cleanImageCache(dataDir: string, known: Set<string>): Promise<number> {
  const dir = imageCacheDir(dataDir);
  let names: string[];
  try {
    names = await fs.promises.readdir(dir);
  } catch {
    return 0;
  }
  let removed = 0;
  for (const name of names) {
    const m = CACHED.exec(name);
    if (m && known.has(m[1]!)) continue;
    // A copy being written right now has its own `.part` name until it's complete: leave the recent ones alone.
    if (!m && name.endsWith(".part")) {
      const stat = await fs.promises.stat(path.join(dir, name)).catch(() => null);
      if (stat && Date.now() - stat.mtimeMs < 10 * 60_000) continue;
    }
    await fs.promises.rm(path.join(dir, name), { force: true });
    removed++;
  }
  return removed;
}
