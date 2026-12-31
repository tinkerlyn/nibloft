import { expect, it, vi } from "vitest";
import fixtures from "../../../../packages/mobile-push-contract/test/fixtures/messages.json";
import { ConnectionClient } from "../../src/connection/client";
import type { Catalog, CredentialVault } from "../../src/connection/credentials";
import type { WireTransport } from "../../src/connection/http";
import type { ServerProfile } from "../../src/connection/types";
import { readPushConfig, supportsPush } from "../../src/notifications/config";
import { compatibleRelay, relayTransport } from "../../src/notifications/relay";
import type { PushRequest } from "../../src/notifications/protocol";

vi.mock("expo-constants", () => ({ default: {} }));

const { messages } = fixtures;
const relayOrigin = "https://relay.example.test";
const build = { relayOrigin, topic: messages.start.target.topic, environment: messages.start.target.environment };
const json = (status: number, body: unknown) => ({ status, body: JSON.stringify(body), headers: {} });

it.each(["http://relay.example.test", "https://relay.example.test/", "https://relay.example.test:443", "https://name@relay.example.test"])(
  "rejects a noncanonical HTTPS origin in build configuration and on every relay request (%s)",
  async (invalidOrigin) => {
    expect(readPushConfig({ ...build, relayOrigin: invalidOrigin })).toBeUndefined();
    const wire = vi.fn<WireTransport>();
    await expect(relayTransport(invalidOrigin, wire)("GET", "/v1/nonce")).rejects.toThrow("Invalid push relay configuration");
    expect(wire).not.toHaveBeenCalled();
  },
);

it("uses the relay named by a compatible build and server descriptor", () => {
  const config = readPushConfig(build);
  expect(config).toMatchObject({ relayOrigin });
  const push = { registration: true, relayOrigin, contractVersion: 1 };
  const profile = (changes: Partial<typeof push>) => ({ descriptor: { operations: { push: { ...push, ...changes } } } }) as ServerProfile;
  expect(supportsPush(profile({}), config)).toBe(true);
  expect(supportsPush(profile({}), undefined)).toBe(false);
  expect(supportsPush(profile({ registration: false }), config)).toBe(false);
  expect(supportsPush(profile({ relayOrigin: "https://different.example" }), config)).toBe(false);
  expect(supportsPush(profile({ contractVersion: 2 }), config)).toBe(false);
});

it("limits relay paths and negotiates the advertised contract only on HTTP 200", async () => {
  const wire = vi.fn<WireTransport>();
  await expect(relayTransport(relayOrigin, wire)("POST", "/v1/enrollment/proof?debug")).rejects.toThrow("Invalid push relay configuration");
  expect(wire).not.toHaveBeenCalled();
  const relay = vi.fn<PushRequest>();
  relay
    .mockResolvedValueOnce(json(200, { minContractVersion: 1, contractVersion: 1 }))
    .mockResolvedValueOnce(json(503, { minContractVersion: 1, contractVersion: 1 }))
    .mockResolvedValueOnce(json(200, { minContractVersion: 3, contractVersion: 3 }));
  expect(await compatibleRelay(relay)).toBe(true);
  expect(await compatibleRelay(relay)).toBe(false);
  expect(await compatibleRelay(relay)).toBe(false);
});

async function session() {
  const issuer = "https://notes.example.test";
  const identity = { issuer, instanceId: messages.intent.instanceId, userId: "owner" };
  const profile = {
    ...identity,
    contractVersion: 4,
    descriptor: {
      ...identity,
      contractVersion: 4,
      minContractVersion: 4,
      version: "test",
      sourceCodeUrl: "https://example.test/source",
      oauthMetadataUrl: issuer + "/.well-known/oauth-authorization-server",
      oauthClient: { clientId: "nibloft-ipad", redirectUris: ["nibloft://oauth/callback"] },
      branding: { name: "Notes", logoUrl: null },
      operations: { sessions: { signIn: true, refresh: true, revoke: true } },
      pageTypes: { supported: ["document"], creatable: ["document"] },
    },
  } as ServerProfile;
  let catalog: Catalog = { accounts: [{ identity, status: "active" }], profiles: [{ profile, retired: false }] };
  let credentials = { accessToken: "before", refreshToken: "refresh-before", tokenUrl: issuer + "/api/oauth/token" };
  const vault: CredentialVault = {
    loadCatalog: async () => catalog,
    saveCatalog: async (value) => {
      catalog = value;
    },
    read: async () => credentials,
    write: async (_key, value) => {
      credentials = value;
    },
    remove: async () => undefined,
    loadRevocations: async () => [],
    saveRevocations: async () => undefined,
  };
  const wire = vi.fn<WireTransport>(async ({ url, headers }) => {
    if (url.endsWith("/api/mobile/discovery")) return json(200, profile.descriptor);
    if (url.endsWith("/api/oauth/token")) return json(200, { access_token: "after", refresh_token: "refresh-after", token_type: "Bearer", expires_in: 60 });
    if (url.includes("/push/")) return headers.authorization === "Bearer before" ? json(401, { error: "access_token_expired" }) : json(200, { events: [] });
    throw new Error("Unexpected route");
  });
  const client = new ConnectionClient({
    vault,
    transport: wire,
    crypto: { randomToken: () => "0".repeat(43), pkceChallenge: async () => "" },
    clock: () => ({ elapsedMs: 1000, wallMs: 1000, bootId: "boot" }),
  });
  return { push: (await client.pinAccount(identity)).requestPush, wire };
}

it("blocks non-push paths and only sends a valid signature on commit", async () => {
  const { push, wire } = await session();
  const before = wire.mock.calls.length;
  const signature = "a".repeat(86);
  await expect(push("POST", "/pending/../resolve", "{}")).rejects.toMatchObject({ code: "invalid_request" });
  await expect(push("POST", "/resolve", "{}", signature)).rejects.toMatchObject({ code: "invalid_request" });
  await expect(push("POST", "/registration/commit", "{}", "bad")).rejects.toMatchObject({ code: "invalid_request" });
  expect(wire.mock.calls).toHaveLength(before);
  await expect(push("POST", "/registration/commit", "{}", signature)).resolves.toMatchObject({ status: 200 });
  expect(wire.mock.calls.at(-1)?.[0].headers["nibloft-push-signature"]).toBe(signature);
});

it("handles an authenticated push 401 by refreshing before repeating the pinned request", async () => {
  const { push, wire } = await session();
  await expect(push("POST", "/pending", "{}")).resolves.toMatchObject({ status: 200 });
  expect(wire.mock.calls.filter(([{ url }]) => url.endsWith("/api/oauth/token"))).toHaveLength(1);
  expect(wire.mock.calls.filter(([{ url }]) => url.endsWith("/push/pending?v=2")).map(([{ headers }]) => headers.authorization)).toEqual([
    "Bearer before",
    "Bearer after",
  ]);
});

it("treats a terminal push 401 as a revoked session instead of returning it as push wire data", async () => {
  const { push, wire } = await session();
  const usual = wire.getMockImplementation()!;
  wire.mockImplementation(async (request) => (request.url.endsWith("/push/pending?v=2") ? json(401, { error: "session_revoked" }) : usual(request)));
  await expect(push("POST", "/pending", "{}")).rejects.toMatchObject({ code: "session_revoked" });
  await expect(push("POST", "/resolve", "{}")).rejects.toBeInstanceOf(Error);
});
