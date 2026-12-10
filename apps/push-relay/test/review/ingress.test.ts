import { generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { writeFileSync } from "node:fs";
import { connect as netConnect, type AddressInfo, type Socket } from "node:net";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it } from "vitest";
import { pushSigningBytes, sendResponseSchema, type SendRequest } from "@nibloft/mobile-push-contract";
import { createRelay, loadConfig } from "../../src/index.js";
import { createRelayHttpServer } from "../../src/http.js";
import { kit } from "./kit.js";

const cleanup: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});
async function make() {
  const k = await kit();
  cleanup.push(() => k.close());
  return k;
}
async function listen(server: ReturnType<typeof createRelayHttpServer>, host = "127.0.0.1") {
  await new Promise<void>((resolve) => server.listen(0, host, resolve));
  cleanup.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  return (server.address() as AddressInfo).port;
}

it("H1 bounds partial headers per remote address and times them out without blocking other clients", { timeout: 20_000 }, async () => {
  const k = await make();
  const { delivery } = k.build();
  const server = createRelayHttpServer(delivery, undefined, { maxConnectionsPerAddress: 4, headersTimeoutMs: 500, requestTimeoutMs: 1000 });
  const port = await listen(server, "::");
  const sockets: Socket[] = [];
  cleanup.push(() => sockets.forEach((s) => s.destroy()));
  for (let n = 0; n < 128; n++) {
    const socket = netConnect(port, "127.0.0.1");
    socket.on("error", () => {});
    socket.resume();
    await new Promise<void>((resolve) => socket.once("connect", resolve));
    socket.write("POST /v1/send HTTP/1.1\r\nHost: x\r\n");
    sockets.push(socket);
  }
  const health = await fetch(`http://[::1]:${port}/health`);
  expect(health.status).toBe(200);
  expect(sockets.filter((socket) => !socket.destroyed).length).toBeLessThanOrEqual(4);
  await new Promise((resolve) => setTimeout(resolve, 1000));
  expect(sockets.every((socket) => socket.destroyed)).toBe(true);
  expect((await fetch(`http://127.0.0.1:${port}/health`)).status).toBe(200);
});

it("H2 validates fresh unauthenticated keys without beginning a write transaction", async () => {
  const k = await make();
  const { delivery, store } = k.build();
  const body: SendRequest = {
    capabilityId: randomBytes(24).toString("base64url"),
    idempotencyKey: randomBytes(16).toString("base64url"),
    kind: "mention",
    expiresAt: k.seconds() + 60,
  };
  const exec = store.db.exec.bind(store.db);
  const transactions: string[] = [];
  store.db.exec = (sql) => {
    if (sql.startsWith("BEGIN")) transactions.push(sql);
    return exec(sql);
  };
  for (let n = 0; n < 16; n++) {
    const pair = generateKeyPairSync("ed25519");
    const instanceHandle = pair.publicKey.export({ type: "spki", format: "der" }).subarray(-32).toString("base64url");
    const signature = sign(null, pushSigningBytes({ action: "send", body: { ...body, instanceHandle } }), generateKeyPairSync("ed25519").privateKey).toString(
      "base64url",
    );
    expect(delivery.submitSend(body, { instanceHandle, signature }).status).toBe("capability_unknown");
  }
  expect(transactions).toEqual([]);
  const valid = k.sign(k.capability());
  expect(delivery.submitSend(valid.body, valid.proof).status).toBe("accepted");
  expect(transactions).toEqual(["BEGIN IMMEDIATE"]);
});

it("H3 database contention returns contract-valid backpressure", async () => {
  const k = await make();
  const { delivery } = k.build();
  const port = await listen(createRelayHttpServer(delivery));
  const { body, proof } = k.sign(k.capability());
  const other = new DatabaseSync(k.path);
  other.exec("BEGIN IMMEDIATE");
  try {
    const result = await fetch(`http://127.0.0.1:${port}/v1/send`, {
      method: "POST",
      headers: { "nibloft-push-instance": proof.instanceHandle, "nibloft-push-signature": proof.signature },
      body: JSON.stringify(body),
    });
    expect(result.status).toBe(429);
    expect(result.headers.get("retry-after")).toBe("1");
    expect(sendResponseSchema.parse(await result.json())).toMatchObject({ status: "rate_limited", retryAfterSeconds: 1 });
  } finally {
    other.exec("COMMIT");
    other.close();
  }
});

it("H4 public liveness omits route health and an explicit operator listener can expose it", async () => {
  const k = await make();
  const { delivery } = k.build();
  const publicPort = await listen(createRelayHttpServer(delivery));
  const adminPort = await listen(createRelayHttpServer(delivery, undefined, { exposeRouteHealth: true }));
  const { body, proof } = k.sign(k.capability());
  delivery.submitSend(body, proof);
  expect(await fetch(`http://127.0.0.1:${publicPort}/health`).then((r) => r.json())).toEqual({ healthy: true });
  const health = await fetch(`http://127.0.0.1:${adminPort}/health`).then((r) => r.json());
  expect(health.routes[0].alert.counts.accepted).toBe(1);
});

it("an admission-only relay starts without the APNs key file", async () => {
  const k = await make();
  const file = join(k.dir, "config.json");
  const revocationsPath = join(k.dir, "revoked-instances.json");
  writeFileSync(revocationsPath, "[]");
  writeFileSync(
    file,
    JSON.stringify({
      databasePath: k.path,
      port: 12345,
      revocationsPath,
      collapseKey: k.collapseKey.toString("base64url"),
      budgetKey: k.budgetKey.toString("base64url"),
      routes: [{ topic: "dev.nibloft.ipad", environment: "sandbox", teamId: "TEAM123456", keyId: "KEY1234567", keyPath: join(k.dir, "missing.p8") }],
    }),
  );
  const config = loadConfig(file);
  k.advance(Date.now() - k.now());
  const { delivery, store } = createRelay(config, () => k.enrollment, { role: "admission" });
  cleanup.push(async () => {
    await delivery.stop();
    store.close();
  });
  const { body, proof } = k.sign(k.capability());
  expect(delivery.submitSend(body, proof).status).toBe("accepted");
  delivery.tick();
  expect(store.sizes("alert").pending).toBe(1);
});
