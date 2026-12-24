import fs from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";
import type { FastifyPluginAsync, FastifyRequest } from "fastify";
import { eq } from "drizzle-orm";
import sharp from "sharp";
import { LOGO_MAX_BYTES, t } from "@nibloft/shared";
import { HttpError, notFound, requireAdmin } from "../http.js";
import { getInstanceSettings, saveInstanceSettings } from "../settings.js";
import { brandingDir, getBranding, LOGO_MIME, logoExtension } from "../branding.js";
import { recheckMobileAccess } from "../mobile/access.js";
import { audit, settingsTarget } from "../audit.js";
import { instanceSettings } from "../db/schema.js";
import { changeLocalImage } from "../image-storage.js";

const logoThumbnailSize = 160;
const logoPixelLimit = 4_000_000;
const svgDefaultDensity = 72;

async function renderSvgLogo(source: Buffer): Promise<Buffer | null> {
  if (source.length > LOGO_MAX_BYTES) return null;
  try {
    // Read the intrinsic dimensions without rasterising. Set the density before Sharp applies its pixel limit.
    const { format, width, height } = await sharp(source).metadata();
    if (format !== "svg" || !width || !height) return null;
    const density = Math.max(1, Math.min(svgDefaultDensity, Math.floor((svgDefaultDensity * logoThumbnailSize) / Math.max(width, height))));
    const png = await sharp(source, { density, limitInputPixels: logoPixelLimit })
      .resize(logoThumbnailSize, logoThumbnailSize, { fit: "inside" })
      .png()
      .toBuffer();
    return png.length <= LOGO_MAX_BYTES ? png : null;
  } catch {
    return null;
  }
}

/** The instance's name and logo: read by every page (signed in or not), changed by administrators. */
export const brandingRoutes: FastifyPluginAsync = async (app) => {
  const { db } = app;
  const dataDir = app.config.dataDir;
  let raster: { logo: string; png: Promise<Buffer | null> } | undefined;

  function updateLogo(req: FastifyRequest, upload: { file: string; data: Buffer } | null) {
    return changeLocalImage(
      db,
      dataDir,
      "branding",
      upload && { ...upload, accountId: null },
      (tx) => {
        if (req.mobilePrincipal) recheckMobileAccess(tx, req);
        const settings = getInstanceSettings(tx);
        const bytes = tx.select({ bytes: instanceSettings.logoBytes }).from(instanceSettings).where(eq(instanceSettings.id, "default")).get()?.bytes ?? null;
        return {
          previous: settings.logo ? { file: settings.logo, bytes } : undefined,
          publish: () => {
            if (!upload && !settings.logo) return false;
            saveInstanceSettings(tx, { ...settings, logo: upload?.file ?? null });
            tx.update(instanceSettings)
              .set({ logoBytes: upload?.data.length ?? null })
              .where(eq(instanceSettings.id, "default"))
              .run();
            return true;
          },
        };
      },
      (err) => req.log.warn({ err }, "Could not remove a superseded or unpublished logo"),
    );
  }

  app.get("/branding", async (_req, reply) => {
    return reply.header("cache-control", "no-store").send({ branding: getBranding(db) });
  });

  // Public, like the page that shows it: the sign-in page has the logo too.
  app.get("/branding/logo", async (req, reply) => {
    const { logo } = getInstanceSettings(db);
    if (!logo) throw notFound();
    const file = path.join(brandingDir(dataDir), logo);
    if (!fs.existsSync(file)) throw notFound();
    const query = req.query as Record<string, unknown>;
    const versioned = typeof query.v === "string";
    const extension = path.extname(file);
    // UIKit needs a raster image. Keep the public SVG response available to browsers.
    if (query.format === "png" && extension === ".svg") {
      if (raster?.logo !== logo) {
        const png = fs.promises
          .readFile(file)
          .then(renderSvgLogo)
          .catch(() => null);
        raster = { logo, png };
      }
      const png = await raster.png;
      if (!png) throw notFound();
      reply.header("Cache-Control", versioned ? "public, max-age=31536000, immutable" : "no-cache");
      return reply.header("X-Content-Type-Options", "nosniff").type("image/png").send(png);
    }
    return (
      reply
        .header("Content-Type", LOGO_MIME[path.extname(logo)] ?? "application/octet-stream")
        .header("X-Content-Type-Options", "nosniff")
        // An SVG opened on its own runs nothing: no scripts, no outside requests.
        .header("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; img-src data:; sandbox")
        // Its address changes with each new logo.
        .header("Cache-Control", versioned ? "public, max-age=31536000, immutable" : "no-cache")
        .send(fs.createReadStream(file))
    );
  });

  app.post("/admin/branding/logo", async (req) => {
    requireAdmin(req);
    const file = await req.file();
    if (!file) throw new HttpError(400, "no_file", t("error.noFile"));
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of file.file) {
      size += chunk.length;
      if (size > LOGO_MAX_BYTES) throw new HttpError(413, "too_large", t("error.logoTooLarge"));
      chunks.push(chunk);
    }
    const data = Buffer.concat(chunks);
    // The type comes from the file content, not from what the browser claims.
    const ext = logoExtension(data);
    if (!ext) throw new HttpError(400, "bad_image", t("error.logoFormat"));
    const png = ext === ".svg" ? await renderSvgLogo(data) : undefined;
    if (png === null) throw new HttpError(400, "bad_image", t("error.logoFormat"));
    const name = `logo-${randomBytes(8).toString("hex")}${ext}`;
    updateLogo(req, { file: name, data });
    raster = png ? { logo: name, png: Promise.resolve(png) } : undefined;
    audit(db, req, { action: "settings.changed", target: settingsTarget("server"), details: { keys: ["logo"] } });
    return { branding: getBranding(db) };
  });

  app.delete("/admin/branding/logo", async (req) => {
    requireAdmin(req);
    if (updateLogo(req, null)) {
      raster = undefined;
      audit(db, req, { action: "settings.changed", target: settingsTarget("server"), details: { keys: ["logo"] } });
    }
    return { branding: getBranding(db) };
  });
};
