import { afterEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { makeApp } from "./helpers.js";

let app: FastifyInstance;
afterEach(async () => {
  await app.close();
});

describe("source code link (AGPL section 13)", () => {
  it("is given to everyone, signed in or not", async () => {
    app = await makeApp();
    const health = (await app.inject({ method: "GET", url: "/api/health" })).json();
    expect(health).toMatchObject({ ok: true, sourceCodeUrl: "https://github.com/tinkerlyn/nibloft" });
  });

  it("follows SOURCE_CODE_URL", async () => {
    app = await makeApp(undefined, { SOURCE_CODE_URL: "https://git.example.com/me/nibloft" });
    const health = (await app.inject({ method: "GET", url: "/api/health" })).json();
    expect(health.sourceCodeUrl).toBe("https://git.example.com/me/nibloft");
  });
});
