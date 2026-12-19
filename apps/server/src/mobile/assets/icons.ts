import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { desc, eq } from "drizzle-orm";
import { mobileCustomIconImageQuery, t, type MobileCustomIcon } from "@nibloft/shared";
import { customIcons } from "../../db/schema.js";
import { HttpError, notFound, parseBody } from "../../http.js";
import { IMAGE_MIME } from "../../images.js";
import { iconsDir } from "../../routes/icons.js";
import { recheckMobileAccess, type MobileRouteScope } from "../access.js";

type Identity = Omit<MobileCustomIcon, "id" | "name">;

function scope(method: "GET" | "HEAD", route: string): MobileRouteScope {
  return { credentials: "device", kind: "account", target: "self", minimum: "viewer", methods: [method], guests: { method, route } };
}

const rateLimit = (max: number) => ({
  max,
  timeWindow: "1 minute",
  hook: "preHandler" as const,
  keyGenerator: (req: FastifyRequest) => req.mobilePrincipal!.sessionId,
  errorResponseBuilder: () => new HttpError(429, "too_many_requests", t("error.tooManyRequests")),
});

/**
 * The server's custom page icons, read by devices: the same library, visibility and order as the browser's icon picker
 * (every signed-in person, guests included, sees every icon). Uploading and deleting stay in the browser.
 */
export function registerDeviceIcons(app: FastifyInstance) {
  const { db, config } = app;
  const dir = iconsDir(config.dataDir);
  // An icon's file never changes under its id; the size and time guard against a file replaced by hand.
  const digests = new Map<string, { size: number; mtime: number; sha256: string }>();

  const rows = () => db.select().from(customIcons).orderBy(desc(customIcons.createdAt)).all();
  const fileOf = (name: string) => path.join(dir, path.basename(name));

  async function identify(id: string, file: string, bytes?: Buffer): Promise<Identity | null> {
    const mediaType = IMAGE_MIME[path.extname(file)] as Identity["mediaType"] | undefined;
    if (!mediaType) return null;
    const stat = await fs.stat(file).catch(() => null);
    if (!stat?.isFile()) return null;
    const known = digests.get(id);
    if (!bytes && known && known.size === stat.size && known.mtime === stat.mtimeMs) return { mediaType, size: known.size, sha256: known.sha256 };
    const data = bytes ?? (await fs.readFile(file).catch(() => null));
    if (!data) return null;
    const sha256 = createHash("sha256").update(data).digest("hex");
    digests.set(id, { size: data.length, mtime: stat.mtimeMs, sha256 });
    return { mediaType, size: data.length, sha256 };
  }

  app.get("/v1/icons", { exposeHeadRoute: false, config: { rateLimit: rateLimit(30), mobileScopes: [scope("GET", "/api/icons")] } }, async (req) => {
    const listed = rows();
    const identities = await Promise.all(listed.map((icon) => identify(icon.id, fileOf(icon.file))));
    recheckMobileAccess(db, req);
    const present = new Set(rows().map((icon) => icon.id));
    const icons: MobileCustomIcon[] = [];
    listed.forEach((icon, i) => {
      const identity = identities[i];
      // A row whose file is gone shows nothing in the browser either.
      if (identity && present.has(icon.id)) icons.push({ id: icon.id, name: icon.name, ...identity });
    });
    for (const id of digests.keys()) if (!present.has(id)) digests.delete(id);
    return { icons };
  });

  app.route({
    method: ["GET", "HEAD"],
    url: "/v1/icons/image",
    exposeHeadRoute: false,
    config: {
      rateLimit: rateLimit(300),
      mobileScopes: [scope("GET", "/api/icons/:id/image"), scope("HEAD", "/api/icons/:id/image")],
    },
    handler: async (req, reply) => {
      const { id } = parseBody(mobileCustomIconImageQuery, req.query);
      const find = () => db.select().from(customIcons).where(eq(customIcons.id, id)).get();
      const icon = find();
      if (!icon) throw notFound();
      const file = fileOf(icon.file);
      const bytes = await fs.readFile(file).catch(() => null);
      const identity = bytes && (await identify(icon.id, file, bytes));
      recheckMobileAccess(db, req);
      if (!bytes || !identity || !find()) throw notFound();
      reply
        .header("content-type", identity.mediaType)
        .header("content-length", identity.size)
        .header("x-content-type-options", "nosniff")
        .header("etag", `"sha256-${identity.sha256}"`);
      return req.method === "HEAD" ? reply.send() : reply.send(bytes);
    },
  });
}
