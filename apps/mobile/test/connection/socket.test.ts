import { randomBytes } from "node:crypto";
import { expect, it, vi } from "vitest";
import { ConnectionClient, type SocketOptions } from "../../src/connection/client";
import type { Credentials } from "../../src/connection/credentials";
import type { WireRequest, WireResponse } from "../../src/connection/http";
import type { SocketEvents } from "../../src/connection/socket";

/** Sockets an account opens: where to, with which token, and that they end with the account's session. */

const issuer = "https://notes.example.test";
const reply = (status: number, data: unknown): WireResponse => ({ status, body: JSON.stringify(data), headers: {} });

async function setup() {
  let now = 0;
  let rotations = 0;
  const server = async ({ url, body }: WireRequest): Promise<WireResponse> => {
    switch (url.slice(issuer.length)) {
      case "/api/mobile/discovery":
        return reply(200, {
          issuer,
          instanceId: "a".repeat(32),
          contractVersion: 1,
          minContractVersion: 1,
          version: "t",
          sourceCodeUrl: "https://example.test/s",
          oauthMetadataUrl: `${issuer}/.well-known/oauth-authorization-server`,
          oauthClient: { clientId: "nibloft-ipad", redirectUris: ["nibloft://oauth/callback"] },
          branding: { name: "N", logoUrl: null },
          operations: { sessions: { signIn: true, refresh: true, revoke: true } },
          pageTypes: { supported: ["document"], creatable: ["document"] },
        });
      case "/.well-known/oauth-authorization-server":
        return reply(200, {
          issuer,
          authorization_endpoint: `${issuer}/oauth/authorize`,
          token_endpoint: `${issuer}/api/oauth/token`,
          revocation_endpoint: `${issuer}/api/oauth/revoke`,
        });
      case "/api/oauth/token": {
        if (new URLSearchParams(body).get("grant_type") === "refresh_token") rotations++;
        return reply(200, { access_token: `access_${rotations}`, refresh_token: `refresh_${rotations}`, token_type: "Bearer", expires_in: 720 });
      }
      case "/api/oauth/revoke":
        return reply(200, {});
      case "/api/mobile/v1/sessions/current":
        return reply(200, { user: { id: "u" }, session: { id: "s" } });
    }
    throw new Error(`unrouted ${url}`);
  };
  const values = new Map<string, Credentials>();
  let catalog = { profiles: [], accounts: [] } as Awaited<ReturnType<ConstructorParameters<typeof ConnectionClient>[0]["vault"]["loadCatalog"]>>;
  const sockets: { url: string; events: SocketEvents; sent: string[]; close: ReturnType<typeof vi.fn> }[] = [];
  const client = new ConnectionClient({
    vault: {
      loadCatalog: async () => structuredClone(catalog),
      saveCatalog: async (value) => void (catalog = structuredClone(value)),
      loadRevocations: async () => [],
      saveRevocations: async () => {},
      read: async (key) => structuredClone(values.get(key) ?? null),
      write: async (key, value) => void values.set(key, structuredClone(value)),
      remove: async (key) => void values.delete(key),
    },
    transport: server,
    socketTransport: (url, events) => {
      const socket = { url, events, sent: [] as string[], close: vi.fn() };
      sockets.push(socket);
      return { send: (bytes) => void socket.sent.push(new TextDecoder().decode(bytes)), close: socket.close };
    },
    crypto: { randomToken: () => randomBytes(32).toString("base64url"), pkceChallenge: async (value) => value },
    clock: () => ({ elapsedMs: now, wallMs: now, bootId: "boot" }),
    delay: async () => {},
  });
  const profile = await client.connectServer(issuer);
  const { handle, authorizeUrl } = await client.beginAuthorization(profile);
  const state = new URL(authorizeUrl).searchParams.get("state");
  const identity = await client.completeAuthorization(handle, `nibloft://oauth/callback?code=abc&state=${state}&iss=${encodeURIComponent(issuer)}`);
  const options = (more: Partial<SocketOptions> = {}) => ({
    hello: vi.fn(async (token: string) => new TextEncoder().encode(`hello ${token}`)),
    message: vi.fn(),
    closed: vi.fn(),
    ...more,
  });
  return { client, identity, sockets, options, pass: (ms: number) => void (now += ms), rotations: () => rotations };
}

it("opens on the issuer's own origin and says the token in the first frame alone", async () => {
  const f = await setup();
  const account = await f.client.pinAccount(f.identity);
  const options = f.options();
  const socket = await account.openSocket("/collab?device=1", options);
  expect(f.sockets).toHaveLength(1);
  const [wire] = f.sockets;
  expect(wire!.url).toBe("wss://notes.example.test/collab?device=1");
  expect(wire!.sent).toEqual([]);
  wire!.events.open();
  expect(wire!.sent).toEqual(["hello access_0"]);
  wire!.events.message(Uint8Array.of(1));
  expect(options.message).toHaveBeenCalledWith(Uint8Array.of(1));
  socket.send(new TextEncoder().encode("more"));
  expect(wire!.sent).toEqual(["hello access_0", "more"]);
  wire!.events.closed({ code: 4000, reason: "revalidate" });
  expect(options.closed).toHaveBeenCalledWith({ code: 4000, reason: "revalidate" });

  for (const path of ["//evil.example/collab", "https://evil.example/collab", "wss://evil.example/collab"])
    await expect(account.openSocket(path, f.options()), path).rejects.toMatchObject({ code: expect.any(String) });
  expect(f.sockets).toHaveLength(1);
});

it("renews the token when it ran out, and once when the server refused it", async () => {
  const f = await setup();
  const account = await f.client.pinAccount(f.identity);
  const open = async (rejected?: string) => {
    const hello = vi.fn(async (_token: string) => new Uint8Array());
    await account.openSocket("/collab", f.options({ rejected, hello }));
    return hello.mock.lastCall![0];
  };
  expect(await open()).toBe("access_0");
  f.pass(721_000);
  expect(await open()).toBe("access_1");
  f.pass(60_000);
  // Refused, but this iPad has a newer one by now.
  expect(await open("access_0")).toBe("access_1");
  expect(await open("access_1")).toBe("access_2");
  expect(f.rotations()).toBe(2);
});

it("ends an account's sockets with its session, and opens none for a session that is over", async () => {
  const f = await setup();
  const account = await f.client.pinAccount(f.identity);
  const [first, second, given] = [f.options(), f.options(), f.options()];
  await account.openSocket("/collab", first);
  const closed = await account.openSocket("/collab", second);
  closed.close();
  expect(f.sockets[1]!.close).toHaveBeenCalledOnce();
  // One on its way as the person signs out.
  const hello = Promise.withResolvers<Uint8Array>();
  const late = account.openSocket("/collab", { ...given, hello: () => hello.promise });
  await f.client.signOut(f.identity);
  hello.resolve(new Uint8Array());
  await expect(late).rejects.toBeDefined();
  expect(f.sockets).toHaveLength(2);
  expect(f.sockets[0]!.close).toHaveBeenCalledOnce();
  expect(first.closed).toHaveBeenCalledExactlyOnceWith({ code: 0, reason: "signed_out" });
  expect(second.closed).not.toHaveBeenCalled();
  await expect(account.openSocket("/collab", f.options())).rejects.toBeDefined();
  expect(f.sockets).toHaveLength(2);
});

it("opens none once it is no longer wanted", async () => {
  const f = await setup();
  const account = await f.client.pinAccount(f.identity);
  const abort = new AbortController();
  const options = f.options({ signal: abort.signal, hello: async () => (abort.abort(), new Uint8Array()) });
  await expect(account.openSocket("/collab", options)).rejects.toMatchObject({ code: "cancelled" });
  expect(f.sockets).toHaveLength(0);
});
