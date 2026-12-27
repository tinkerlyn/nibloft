import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { minuteLimiter } from "../src/rate-limit.js";
import { makeApp, setupAdmin, type Client } from "./helpers.js";

// The app reads this setting at import time.
vi.hoisted(() => vi.stubEnv("API_RATE_LIMIT", "5"));
afterAll(() => {
  vi.unstubAllEnvs();
});

describe("a sliding minute", () => {
  it("refuses past the limit, until the first one is a minute old", () => {
    const allow = minuteLimiter(2);
    expect([allow("a", 0), allow("a", 30_000), allow("a", 59_999)]).toEqual([true, true, false]);
    // What was refused didn't count.
    expect([allow("a", 60_000), allow("a", 60_001), allow("a", 90_000)]).toEqual([true, false, true]);
  });

  it("counts each key, and each limiter, on its own", () => {
    const allow = minuteLimiter(1);
    expect([allow("a", 0), allow("a", 0), allow("b", 0), minuteLimiter(1)("a", 0)]).toEqual([true, false, true, true]);
  });

  it("refuses everything with no budget, or one that isn't a number", () => {
    expect([minuteLimiter(0)("a"), minuteLimiter(NaN)("a")]).toEqual([false, false]);
  });

  it("forgets keys that went quiet, never one still being counted", () => {
    const deleted = vi.spyOn(Map.prototype, "delete");
    try {
      const allow = minuteLimiter(1);
      for (let i = 0; i < 1000; i++) allow(`old-${i}`, 0);
      allow("recent", 30_000);
      expect(deleted).not.toHaveBeenCalled();
      allow("new", 60_000);
      expect(deleted).toHaveBeenCalledTimes(1000);
      expect(allow("recent", 60_000)).toBe(false);
    } finally {
      deleted.mockRestore();
    }
  });
});

describe("the limit of a personal token", () => {
  let app: Awaited<ReturnType<typeof makeApp>>;
  let admin: Client;
  const token = async () =>
    (await admin.post("/api/tokens", { name: "Script", workspaceIds: [await admin.personalWorkspace()], readOnly: true, expiresInDays: null })).json()
      .token as string;
  const read = (secret: string) => app.inject({ url: "/api/workspaces", headers: { authorization: `Bearer ${secret}` } });
  beforeEach(async () => {
    app = await makeApp();
    admin = await setupAdmin(app);
    return () => app.close();
  });

  it("is the token's own, whatever address it calls from", async () => {
    const [first, second] = [await token(), await token()];
    for (let i = 0; i < 5; i++) expect((await read(first)).statusCode).toBe(200);
    const refused = await app.inject({ url: "/api/workspaces", headers: { authorization: `Bearer ${first}` }, remoteAddress: "198.51.100.9" });
    expect(refused.statusCode).toBe(429);
    expect(refused.json()).toMatchObject({ error: "too_many_requests" });
    expect((await read(second)).statusCode).toBe(200);
    expect((await admin.get("/api/workspaces")).statusCode).toBe(200);
  });
});

it("a setting that isn't a number means no limit for tokens", async () => {
  vi.stubEnv("API_RATE_LIMIT", "none");
  vi.resetModules();
  const fresh = await import("./helpers.js");
  const app = await fresh.makeApp();
  const admin = await fresh.setupAdmin(app);
  const secret = (
    await admin.post("/api/tokens", { name: "Script", workspaceIds: [await admin.personalWorkspace()], readOnly: true, expiresInDays: null })
  ).json().token as string;
  for (let i = 0; i < 8; i++) expect((await app.inject({ url: "/api/workspaces", headers: { authorization: `Bearer ${secret}` } })).statusCode).toBe(200);
  await app.close();
});
