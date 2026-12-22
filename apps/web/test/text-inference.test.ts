import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import { buildApp } from "../../server/src/app";
import { loadConfig } from "../../server/src/config";
import { openDb } from "../../server/src/db/index";
import { teamMembers, teams, workspaceOwnership } from "../../server/src/db/schema";
import { revokeTeamAccess } from "../../server/src/machine/team-access";
import { inviteUser, setupAdmin } from "../../server/test/helpers";
import { inferenceClient, inputAllowed } from "../src/text-inference/client";
import { createInferenceController } from "../src/text-inference/controller";

const input = "  Fixture text 🏷\n<em>plain text</em>  ";
const answer = "<img src=x onerror=alert(1)> fixture answer";
const usage = { inputTokens: 10, cachedInputTokens: 4, outputTokens: 3 };
const customerRate = { id: "fixture-v1", perMillion: { input: 1, cachedInput: 0, output: 4 } };
const ownKey = { id: "own-model", mode: "own-key", contextTokens: 256, outputTokens: 32, availability: "available" };
const hosted = { ...ownKey, id: "hosted-model", mode: "hosted", customerRate };
const missingKey = { ...ownKey, id: "missing-model", availability: "missing" };
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

async function fixture({ configured = true, team = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "nibloft-inference-web-"));
  const db = openDb(":memory:");
  const providerCalls: { op: string; body: Record<string, string> }[] = [];
  let confirmStatus: "settled" | "ambiguous" | "canceled" = "settled";
  let refuse = false;
  let loseReply = false;
  let current = true;
  let statusReady = true;
  let now = Date.now();
  let afterResponse: ((op: string) => void | Promise<void>) | undefined;

  const starting = buildApp({
    db,
    config: loadConfig({
      APP_SECRET: "fixture-app-secret-0123456789",
      APP_URL: "http://localhost:3000",
      DATA_DIR: dir,
      DEMO_PAGE: "false",
      UPDATE_CHECK: "false",
      ...(configured ? { AI_PROVIDER_ORIGIN: "https://provider.example.test", AI_PROVIDER_CREDENTIAL: "synthetic-credential" } : {}),
    }),
    aiClock: () => now,
    aiTransport: async (url, init) => {
      expect(url.origin).toBe("https://provider.example.test");
      const op = url.pathname;
      const body = JSON.parse(String(init.body));
      providerCalls.push({ op, body });
      if (op === "/v1/models") return Response.json({ models: [ownKey, hosted, missingKey] });
      if (op === "/v1/quotes") {
        return Response.json(
          {
            quoteId: randomUUID(),
            model: body.model,
            confirmation: "fixture confirmation",
            expiresAt: now + 30_000,
            inputTokenUpperBound: 64,
            outputTokenLimit: 16,
            maxCredits: 7,
            customerRate,
          },
          { status: 201 },
        );
      }
      if (op === "/v1/requests") {
        if (refuse) return Response.json({ error: "model-cap" }, { status: 422 });
        if (confirmStatus === "canceled") return Response.json({ quoteId: body.quoteId, status: confirmStatus, keyIssue: "removed", answer });
        return Response.json({ quoteId: body.quoteId, status: confirmStatus, usage, answer });
      }
      if (op === "/v1/status") return Response.json({ quoteId: body.quoteId, status: statusReady ? "settled" : "ambiguous", usage, answer });
      throw new Error("Unexpected provider operation");
    },
  });
  cleanups.push(async () => {
    try {
      await (await starting.catch(() => undefined))?.close();
    } finally {
      db.$client.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
  const app = await starting;
  const admin = await setupAdmin(app);
  const workspaceId = await admin.personalWorkspace();
  const resourceId = await admin.createPage(workspaceId, "Synthetic fixture");
  const email = "fixture-member@example.test";
  const member = team ? await inviteUser(app, admin, { name: "Fixture", email, password: "fixture-password" }) : admin;
  const memberId = await member.id();
  if (team) {
    db.insert(teams).values({ id: "fixture-team", name: "Fixture team" }).run();
    db.insert(teamMembers).values({ teamId: "fixture-team", userId: memberId, role: "member" }).run();
    db.insert(workspaceOwnership).values({ workspaceId, teamId: "fixture-team" }).run();
    expect((await admin.put(`/api/pages/${resourceId}/shares`, { userId: memberId, role: "viewer" })).statusCode).toBe(200);
  }
  const browserCalls: { op: string; body: Record<string, string>; status: number }[] = [];
  const send: typeof fetch = async (url, init) => {
    expect(init).toMatchObject({ method: "POST", cache: "no-store", credentials: "same-origin", redirect: "error" });
    expect(new Headers(init?.headers).get("authorization")).toBeNull();
    const op = String(url).split("/").at(-1)!;
    const body = JSON.parse(String(init?.body));
    const reply = await member.request("POST", String(url), body, { "content-type": "application/json" });
    browserCalls.push({ op, body, status: reply.statusCode });
    await afterResponse?.(op);
    if (op === "requests" && loseReply) throw new TypeError("Connection lost after dispatch");
    const headers = new Headers();
    for (const [name, value] of Object.entries(reply.headers)) if (typeof value === "string") headers.set(name, value);
    return new Response(reply.body, { status: reply.statusCode, headers });
  };
  const onAbsent = vi.fn();
  const client = inferenceClient(resourceId, send);
  const flow = createInferenceController({ client, current: () => current, onAbsent, now: () => now });
  async function compose(modelId = "hosted-model") {
    await flow.discover();
    flow.open("");
    const model = flow.getState().models.find((m) => m.id === modelId)!;
    flow.edit({ input, mode: model.mode, model });
  }
  return {
    flow,
    compose,
    client,
    onAbsent,
    resourceId,
    browserCalls,
    providerCalls,
    setConfirmStatus: (status: typeof confirmStatus) => {
      confirmStatus = status;
    },
    refuse: () => {
      refuse = true;
    },
    loseReply: () => {
      loseReply = true;
    },
    pendingStatus: () => {
      statusReady = false;
    },
    settleStatus: () => {
      statusReady = true;
    },
    advance: (ms: number) => {
      now += ms;
    },
    afterResponse: (callback: typeof afterResponse) => {
      afterResponse = callback;
    },
    switchSession: () => {
      current = false;
      flow.reset();
    },
    revoke: () => {
      db.transaction((tx) => {
        revokeTeamAccess(tx, "fixture-team", memberId, email);
        tx.delete(teamMembers).run();
      });
    },
    downgrade: () => admin.put(`/api/pages/${resourceId}/shares`, { userId: memberId, role: "commenter" }),
  };
}

it("discovers without text, requires a selected mode and model, and sends the exact reviewed text in two explicit requests", async () => {
  const f = await fixture();
  await f.flow.discover();
  expect(f.browserCalls).toEqual([{ op: "models", body: { resourceId: f.resourceId }, status: 200 }]);
  f.flow.open(input);
  await f.flow.quote();
  expect(f.providerCalls).toHaveLength(1);
  const model = f.flow.getState().models.find((m) => m.id === hosted.id)!;
  f.flow.edit({ mode: "own-key", model });
  await f.flow.quote();
  expect(f.providerCalls).toHaveLength(1);
  f.flow.edit({ mode: "hosted", model });
  await f.flow.quote();
  expect(f.flow.getState().dialog).toMatchObject({ step: "review", composition: { input, mode: "hosted" }, quote: { maxCredits: 7, customerRate } });
  expect(f.browserCalls[1]?.body).toEqual({ resourceId: f.resourceId, model: hosted.id, input });
  await f.flow.confirm();
  expect(f.browserCalls[2]?.body).toMatchObject({ resourceId: f.resourceId, input });
  expect(f.flow.getState().dialog).toEqual({ step: "done", receipt: { status: "settled", usage, answer } });
  f.flow.close();
  expect(f.flow.getState().dialog).toBeUndefined();
});

it.each(["202", "lost reply"])("recovers %s by checking the same quote only, including after reconnect", async (scenario) => {
  const f = await fixture();
  await f.compose();
  await f.flow.quote();
  f.setConfirmStatus("ambiguous");
  if (scenario === "lost reply") f.loseReply();
  await f.flow.confirm();
  const confirmation = f.browserCalls.at(-1)!;
  expect(confirmation.status).toBe(202);
  expect(f.flow.getState().dialog).toMatchObject({ step: "pending", quoteId: confirmation.body.quoteId });
  f.pendingStatus();
  await f.flow.checkStatus();
  expect(f.browserCalls.at(-1)).toEqual({ op: "status", body: { resourceId: f.resourceId, quoteId: confirmation.body.quoteId }, status: 202 });
  f.flow.setOnline(false);
  await f.flow.confirm();
  await f.flow.checkStatus();
  expect(f.browserCalls).toHaveLength(4);
  f.settleStatus();
  f.flow.setOnline(true);
  await vi.waitFor(() => expect(f.flow.getState().dialog).toEqual({ step: "done", receipt: { status: "settled", usage, answer: undefined } }));
  expect(f.browserCalls.map((call) => call.op)).toEqual(["models", "quotes", "requests", "status", "status"]);
  expect(f.browserCalls.at(-1)?.body).toEqual({ resourceId: f.resourceId, quoteId: confirmation.body.quoteId });
});

it("recovers usage alone when the initial settled response was lost", async () => {
  const f = await fixture();
  await f.compose();
  await f.flow.quote();
  f.loseReply();
  await f.flow.confirm();
  const confirmation = f.browserCalls.at(-1)!;
  expect(confirmation.status).toBe(200);
  expect(f.flow.getState().dialog).toMatchObject({ step: "pending", quoteId: confirmation.body.quoteId });
  await f.flow.checkStatus();
  expect(f.flow.getState().dialog).toEqual({ step: "done", receipt: { status: "settled", usage, answer: undefined } });
  expect(f.browserCalls.map((call) => call.op)).toEqual(["models", "quotes", "requests", "status"]);
  expect(f.providerCalls.map(({ op }) => op)).toEqual(["/v1/models", "/v1/quotes", "/v1/requests"]);
});

it("checks a possibly undelivered confirmation without dispatching from the quoted status", async () => {
  const f = await fixture();
  await f.compose();
  await f.flow.quote();
  const review = f.flow.getState().dialog;
  expect(review?.step).toBe("review");
  if (review?.step !== "review") throw new Error("Missing quote");
  expect(await f.client.status(review.quote.quoteId, new AbortController().signal)).toEqual({ status: "quoted" });
  expect(f.providerCalls.map(({ op }) => op)).toEqual(["/v1/models", "/v1/quotes"]);
});

it("requires a fresh quote for an expired quote and tracks provider refusal without switching modes", async () => {
  const f = await fixture();
  await f.compose(ownKey.id);
  await f.flow.quote();
  f.advance(30_001);
  await f.flow.confirm();
  expect(f.flow.getState().dialog).toMatchObject({ step: "compose", notice: "stale" });
  expect(f.providerCalls).toHaveLength(2);
  await f.flow.quote();
  f.setConfirmStatus("canceled");
  await f.flow.confirm();
  expect(f.flow.getState().dialog).toEqual({ step: "done", receipt: { status: "canceled", keyIssue: "removed" } });
  expect(f.providerCalls.map((call) => call.op)).toEqual(["/v1/models", "/v1/quotes", "/v1/quotes", "/v1/requests"]);
});

it("handles an explicit pre-inference provider refusal without status recovery", async () => {
  const f = await fixture();
  await f.compose();
  await f.flow.quote();
  f.refuse();
  await f.flow.confirm();
  expect(f.flow.getState().dialog).toMatchObject({ step: "compose", notice: "refused" });
  expect(f.browserCalls.at(-1)?.status).toBe(422);
  await f.flow.checkStatus();
  expect(f.browserCalls.map((call) => call.op)).toEqual(["models", "quotes", "requests"]);
});

it("fences an in-flight reply when the page or session changes", async () => {
  const f = await fixture();
  await f.compose();
  await f.flow.quote();
  f.afterResponse((op) => {
    if (op === "requests") f.switchSession();
  });
  await f.flow.confirm();
  expect(f.flow.getState()).toMatchObject({ models: [], open: false, dialog: undefined });
  await f.flow.checkStatus();
  expect(f.browserCalls.map((call) => call.op)).toEqual(["models", "quotes", "requests"]);
});

it("discards an in-flight answer after an access event and recovers only usage for the same quote", async () => {
  const f = await fixture({ team: true });
  await f.compose();
  await f.flow.quote();
  f.afterResponse(async (op) => {
    if (op !== "requests") return;
    expect((await f.downgrade()).statusCode).toBe(200);
    f.flow.accessChanged();
  });
  await f.flow.confirm();
  const confirmation = f.browserCalls.at(-1)!;
  expect(f.flow.getState()).toMatchObject({ models: [], dialog: { step: "pending", quoteId: confirmation.body.quoteId } });
  await f.flow.checkStatus();
  expect(f.flow.getState().dialog).toEqual({ step: "done", receipt: { status: "settled", usage, answer: undefined } });
  expect(f.browserCalls.at(-1)?.body).toEqual({ resourceId: f.resourceId, quoteId: confirmation.body.quoteId });
});

it("uses the status route when the server rejects an old quote after a still-readable team grant changes", async () => {
  const f = await fixture({ team: true });
  await f.compose();
  await f.flow.quote();
  expect((await f.downgrade()).statusCode).toBe(200);
  await f.flow.confirm();
  expect(f.browserCalls.at(-1)?.status).toBe(409);
  expect(f.flow.getState().dialog?.step).toBe("pending");
  await f.flow.checkStatus();
  expect(f.flow.getState().dialog).toMatchObject({ step: "pending", quoted: true });
  expect(f.providerCalls.map((call) => call.op)).toEqual(["/v1/models", "/v1/quotes"]);
  f.flow.startNew();
  expect(f.flow.getState().dialog).toEqual({ step: "compose", input: "" });
});

it("hides revoked team access and clears the pending quote without hiding the feature on other pages", async () => {
  const f = await fixture({ team: true });
  await f.compose();
  await f.flow.quote();
  f.setConfirmStatus("ambiguous");
  await f.flow.confirm();
  f.revoke();
  f.flow.accessChanged();
  await f.flow.checkStatus();
  expect(f.browserCalls.at(-1)?.status).toBe(404);
  expect(f.flow.getState()).toMatchObject({ models: [], dialog: { step: "blocked", notice: "access" } });
  f.flow.close();
  await f.flow.discover();
  expect(f.flow.getState().models).toEqual([]);
  expect(f.onAbsent).not.toHaveBeenCalled();
  expect(f.providerCalls.map((call) => call.op)).toEqual(["/v1/models", "/v1/quotes", "/v1/requests"]);
});

it("recognizes an old or default instance's absent route without quoting", async () => {
  const f = await fixture({ configured: false });
  await f.flow.discover();
  f.flow.open(input);
  expect(f.flow.getState()).toMatchObject({ models: [], open: false });
  expect(f.onAbsent).toHaveBeenCalledOnce();
  expect(f.browserCalls.map((call) => call.op)).toEqual(["models"]);
  expect(f.providerCalls).toHaveLength(0);
});

it("checks the UTF-8 input limit without modifying the text", () => {
  expect(inputAllowed("🙂".repeat(2048))).toBe(true);
  expect(inputAllowed("🙂".repeat(2048) + " ")).toBe(false);
  expect(inputAllowed("\ud800")).toBe(false);
  expect(inputAllowed(" \n\t ")).toBe(false);
  expect(inputAllowed(input)).toBe(true);
});
