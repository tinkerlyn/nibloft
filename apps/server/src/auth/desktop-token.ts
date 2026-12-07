import { timingSafeEqual } from "node:crypto";
import { notFound } from "../http.js";

export function requireDesktopToken(given: string | string[] | undefined, token: string): void {
  if (typeof given !== "string") throw notFound();
  const actual = Buffer.from(given);
  const expected = Buffer.from(token);
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) throw notFound();
}
