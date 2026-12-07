import { createHmac, timingSafeEqual } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { secretKey } from "../secrets.js";
import { newToken } from "./tokens.js";

const DEVICE_COOKIE = "nibloft_login_device";
const DEVICE_TTL_MS = 90 * 24 * 60 * 60_000;

function sign(app: FastifyInstance, userId: string, value: string): string {
  return createHmac("sha256", secretKey(app.config.appSecret, "login-device")).update(`${userId}\n${value}`).digest("base64url");
}

/** A remembered device only bypasses the shared attempt limit for the account that signed in. */
export function loginDevice(app: FastifyInstance, req: FastifyRequest, userId: string): string | undefined {
  const cookie = req.cookies[DEVICE_COOKIE];
  if (!cookie) return;
  const parts = /^([\w-]{43})\.(\d{13})\.([\w-]{43})$/.exec(cookie);
  if (!parts) return;
  const [, nonce, until, signature] = parts;
  if (Number(until) <= Date.now()) return;
  const expected = sign(app, userId, `${nonce}.${until}`);
  if (timingSafeEqual(Buffer.from(expected), Buffer.from(signature!))) return nonce;
}

/** Remember a device only after completing password sign-in, including a second factor when required. */
export function rememberLoginDevice(app: FastifyInstance, req: FastifyRequest, reply: FastifyReply, userId: string): void {
  const nonce = loginDevice(app, req, userId) ?? newToken();
  const until = Date.now() + DEVICE_TTL_MS;
  const value = `${nonce}.${until}`;
  reply.setCookie(DEVICE_COOKIE, `${value}.${sign(app, userId, value)}`, {
    path: "/api/auth/login",
    httpOnly: true,
    sameSite: "lax",
    secure: app.config.appUrl.startsWith("https://"),
    expires: new Date(until),
  });
}
