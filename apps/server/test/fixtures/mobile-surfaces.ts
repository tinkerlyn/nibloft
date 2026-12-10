import { readFileSync } from "node:fs";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { expect } from "vitest";
import { Client } from "../helpers.js";
import { bearer, signInDevice } from "../mobile-session-helpers.js";

export const mobileSurfaces = "/api/mobile/v1/surfaces";
export const incarnation = "1234567890abcdef".repeat(2);
export const accountHeader = "x-nibloft-account-id";

export const surfaceInventory = [
  ...readFileSync(new URL("../../src/mobile/surfaces/README.md", import.meta.url), "utf8").matchAll(
    /^\| `(GET|HEAD|POST) ([^`]+)` \| (Yes|No) \| (.+?) \| (.+?) \| (.+?) \|$/gm,
  ),
].map(([, method, url, admitted, right, browser, reason]) => ({
  method: method!,
  url: url!,
  key: method + " " + url,
  admitted: admitted === "Yes",
  right: right!,
  browser: browser === "Same route" ? url! : browser!.replaceAll("`", ""),
  reason: reason!,
}));
export const newSurfaceRoutes = surfaceInventory.filter(({ url }) => url.startsWith(mobileSurfaces + "/"));

export function json(response: LightMyRequestResponse, status = 200) {
  expect(response.statusCode, response.body).toBe(status);
  return response.json();
}

export async function surfaceDevice(app: FastifyInstance, browser: Client) {
  const anon = new Client(app);
  const { access_token } = await signInDevice(anon, browser);
  return { ...bearer(access_token), [accountHeader]: await browser.id() };
}

export function createHeaders(key: string) {
  return { "idempotency-key": key, "x-nibloft-sync-incarnation": incarnation };
}
