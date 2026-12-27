import type { FastifyReply, FastifyRequest } from "fastify";
import type { ZodType } from "zod";
import { t, type MessageKey } from "@nibloft/shared";

export class HttpError extends Error {
  constructor(
    public statusCode: number,
    public code: string,
    message: string,
    /** More to send with the error, e.g. the current version of what a conflicting change was about. */
    public data?: Record<string, unknown>,
  ) {
    super(message);
  }
}

export const notFound = () => new HttpError(404, "not_found", t("error.notFound"));
export const forbidden = () => new HttpError(403, "forbidden", t("error.forbidden"));
export const unauthorized = () => new HttpError(401, "unauthorized", t("error.unauthorized"));

export function parseBody<T>(schema: ZodType<T>, body: unknown): T {
  const result = schema.safeParse(body);
  if (!result.success) {
    const first = result.error.issues[0];
    const field = first?.path.join(".");
    throw new HttpError(400, "invalid_input", field ? t("error.invalidField", { field, message: first.message }) : (first?.message ?? t("error.invalidInput")));
  }
  return result.data;
}

/** The file of an upload, read into memory: refused with `tooLarge` as soon as it passes `maxBytes`. */
export async function readUpload(req: FastifyRequest, maxBytes: number, tooLarge: MessageKey): Promise<{ data: Buffer; filename: string }> {
  const file = await req.file();
  if (!file) throw new HttpError(400, "no_file", t("error.noFile"));
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of file.file) {
    size += chunk.length;
    if (size > maxBytes) throw new HttpError(413, "too_large", t(tooLarge));
    chunks.push(chunk);
  }
  return { data: Buffer.concat(chunks), filename: file.filename };
}

/** What browsers may do with a file shown in a page: keep it for this person, and ask the server before each use. */
export const KEPT_FILE = "private, no-cache";

/** Whether the answer was already marked as not to be kept (a protected or managed public link). */
export const isNoStore = (reply: FastifyReply) => /\bno-store\b/.test(String(reply.getHeader("cache-control") ?? ""));

/**
 * Names the version of an answer, and says whether the browser asked with the copy it already has: the answer is then an
 * empty 304. Only call it once the request may have the full answer: a 304 shows the browser's copy.
 */
export function isNotModified(reply: FastifyReply, etag: string): boolean {
  reply.header("etag", etag);
  const condition = reply.request.headers["if-none-match"];
  const bare = (tag: string) => tag.replace(/^W\//, "");
  const same = condition?.trim() === "*" || !!condition?.match(/(?:W\/)?"[^"]*"/g)?.some((tag) => bare(tag) === bare(etag));
  if (same) reply.code(304);
  return same;
}

export function requireUser(req: FastifyRequest) {
  if (!req.user) throw unauthorized();
  return req.user;
}

export function requireAdmin(req: FastifyRequest) {
  const user = requireUser(req);
  if (user.role !== "admin") throw forbidden();
  return user;
}
