import { expect } from "vitest";
import { MOBILE_CLIENT_ID } from "@nibloft/shared";
import { s256 } from "../src/oauth.js";
import type { Client } from "./helpers.js";

export const PATH = "/api/mobile/v1/sessions";
export const REDIRECT = "https://nibloft.com/ipad/callback";
export const ORIGIN = "http://localhost:3000";
export const VERIFIER = "~a.".repeat(15);

export const approval = {
  clientId: MOBILE_CLIENT_ID,
  redirectUri: REDIRECT,
  responseType: "code",
  codeChallengeMethod: "S256",
  codeChallenge: s256(VERIFIER),
  state: "app-state+test",
  deviceName: "<iPad> of Alice",
  platform: "iPadOS",
  appVersion: "1.0",
  decision: "allow",
};

export type TokenPair = { access_token: string; refresh_token: string; token_type: string; expires_in: number };
export const bearer = (access: string) => ({ authorization: `Bearer ${access}` });

export async function approveDevice(browser: Client, data: Partial<typeof approval> = {}, origin = ORIGIN) {
  const res = await browser.post(PATH + "/authorize", { ...approval, ...data }, { origin });
  expect(res.statusCode, res.body).toBe(200);
  expect(res.headers["cache-control"]).toBe("no-store");
  return new URL(res.json().redirectUrl);
}

export function exchangeDevice(anon: Client, code: string | null, extra: Record<string, unknown> = {}) {
  const body = { grant_type: "authorization_code", client_id: MOBILE_CLIENT_ID, code, redirect_uri: REDIRECT, code_verifier: VERIFIER, ...extra };
  return anon.post("/api/oauth/token", body);
}

export async function signInDevice(anon: Client, browser: Client, data: Partial<typeof approval> = {}, origin = ORIGIN): Promise<TokenPair> {
  const callback = await approveDevice(browser, data, origin);
  const response = await exchangeDevice(anon, callback.searchParams.get("code"), { redirect_uri: data.redirectUri ?? REDIRECT });
  expect(response.statusCode, response.body).toBe(200);
  expect(response.headers["cache-control"]).toBe("no-store");
  return response.json();
}
