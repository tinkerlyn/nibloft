import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it } from "vitest";
import { kit } from "./kit.js";

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});
async function make(options?: Parameters<typeof kit>[0]) {
  const k = await kit(options);
  cleanup.push(() => k.close());
  return k;
}

it("R1 crash right after admission: the accepted alert survives and is delivered once", async () => {
  const k = await make();
  const a = k.build();
  const cap = k.capability();
  const { body, proof } = k.sign(cap);
  expect(a.delivery.submitSend(body, proof).status).toBe("accepted");
  const crashed = k.crashCopy("after-admit.sqlite");
  const b = k.build(crashed);
  await k.drive(b.delivery, () => k.count("delivered") === 1);
  expect(k.fake.requests).toHaveLength(1);
});

it("R2 crash while a stream is at APNs: restart resubmits with the same apns-id and collapse-id after the claim lease", async () => {
  const k = await make();
  const a = k.build();
  const cap = k.capability();
  const { body, proof } = k.sign(cap);
  a.delivery.submitSend(body, proof);
  k.fake.script(() => ({ kind: "hang" }));
  await k.drive(a.delivery, () => k.fake.requests.length === 1);
  const claimed = a.store.db.prepare("SELECT claim, readyAt, ambiguous FROM delivery").get() as { claim: string; readyAt: number; ambiguous: number };
  expect(claimed.claim).not.toBeNull();
  const crashed = k.crashCopy("in-flight.sqlite");
  k.fake.script(() => ({ kind: "reply", status: 200 }));
  const b = k.build(crashed);
  await k.spin(b.delivery);
  expect(k.fake.requests).toHaveLength(1); // still inside the claim lease
  k.advance(claimed.readyAt - k.now());
  await k.drive(b.delivery, () => k.count("ambiguous_retry") === 1);
  k.advance(500);
  await k.drive(b.delivery, () => k.count("delivered") === 1);
  expect(k.fake.requests).toHaveLength(2);
  const [first, second] = k.fake.requests;
  expect(second.headers["apns-id"]).toBe(first.headers["apns-id"]);
  expect(second.headers["apns-collapse-id"]).toBe(first.headers["apns-collapse-id"]);
  expect(second.body).toBe(first.body);
  expect(k.count("ambiguous_retry")).toBe(1);
});

it("R3 repeated crashes while in flight stop after two ambiguous retries (three submissions)", async () => {
  const k = await make();
  let file = k.path;
  let current = k.build();
  const cap = k.capability();
  const { body, proof } = k.sign(cap);
  current.delivery.submitSend(body, proof);
  k.fake.script(() => ({ kind: "hang" }));
  for (let crash = 1; crash <= 3; crash++) {
    await k.drive(current.delivery, () => k.fake.requests.length === crash, 3000, 50);
    const lease = current.store.db.prepare("SELECT readyAt FROM delivery WHERE pending = 1").get()!;
    file = k.crashCopy(`crash-${crash}.sqlite`, file);
    current = k.build(file);
    k.advance(Math.max(0, Number(lease.readyAt) - k.now()) + 1);
  }
  await k.drive(current.delivery, () => current.store.sizes("alert").pending === 0 || k.fake.requests.length > 3, 3000, 50);
  expect(k.fake.requests).toHaveLength(3);
  expect(new Set(k.fake.requests.map((r) => r.headers["apns-id"])).size).toBe(1);
  expect(current.store.sizes("alert").pending).toBe(0);
  expect(k.count("dropped")).toBe(1);
});

it.each([200, 410])("R4 records a known %s after a prolonged SQLite lock without submitting again", { timeout: 20_000 }, async (status) => {
  const k = await make();
  const a = k.build();
  const cap = k.capability();
  const warm = k.sign(cap);
  a.delivery.submitSend(warm.body, warm.proof);
  await k.drive(a.delivery, () => k.count("delivered") === 1);
  k.fake.requests.length = 0;
  const { body, proof } = k.sign(cap, { kind: "mention" });
  a.delivery.submitSend(body, proof);
  const other = new DatabaseSync(k.path);
  k.fake.script(() => ({ kind: "reply", status, reason: status === 410 ? "Unregistered" : undefined, delayMs: 60 }));
  await k.drive(a.delivery, () => k.fake.requests.length === 1);
  other.exec("BEGIN IMMEDIATE");
  const started = Date.now();
  try {
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(Date.now() - started).toBeLessThan(1500);
    expect(a.delivery.health().healthy).toBe(false);
    const row = a.store.db.prepare("SELECT pending, claim, readyAt FROM delivery WHERE kind = 'mention'").get()!;
    k.advance(Number(row.readyAt) - k.now() + 1);
    await k.spin(a.delivery, 50);
    expect(a.store.sizes("alert").pending).toBe(1);
    await new Promise((resolve) => setTimeout(resolve, 2100));
  } finally {
    other.exec("COMMIT");
    other.close();
  }
  await k.drive(a.delivery, () => a.store.sizes("alert").pending === 0);
  expect(k.count(status === 200 ? "delivered" : "invalid_token")).toBe(status === 200 ? 2 : 1);
  expect(k.fake.requests).toHaveLength(1);
  expect(k.count("ambiguous_retry")).toBe(0);
});

it("R5 graceful stop waits for APNs and records success without a resend after restart", async () => {
  const k = await make();
  const a = k.build();
  const cap = k.capability();
  const { body, proof } = k.sign(cap);
  a.delivery.submitSend(body, proof);
  k.fake.script(() => ({ kind: "reply", status: 200, delayMs: 60 }));
  await k.drive(a.delivery, () => k.fake.requests.length === 1);
  await a.delivery.stop();
  expect(k.count("delivered")).toBe(1);
  expect(a.store.sizes("alert").pending).toBe(0);
  a.store.close();
  const b = k.build();
  k.advance(8_000);
  await k.spin(b.delivery);
  expect(k.fake.requests).toHaveLength(1);
  expect(k.count("ambiguous_retry")).toBe(0);
});

it("R6 a revoke committed by another process between claim and handoff stops the submission", async () => {
  const k = await make();
  const worker = k.build();
  const replica = k.build(); // an admission replica handling the revoke on its own connection
  const cap = k.capability();
  const { body, proof } = k.sign(cap);
  worker.delivery.submitSend(body, proof);
  const claim = worker.store.claim.bind(worker.store);
  let injected = false;
  worker.store.claim = (id, token, recoverAt) => {
    claim(id, token, recoverAt);
    if (injected) return;
    injected = true;
    worker.store.afterCommit(() =>
      replica.store.transaction(() => {
        k.enrollment.setCapability({ ...cap, state: "capability_revoked", target: undefined });
        // Leave the claimed row intact so this exercises the final capability read alone.
      }),
    );
  };
  await k.drive(worker.delivery, () => injected);
  await k.spin(worker.delivery);
  expect(k.fake.requests).toHaveLength(0);
});

it("eager cancellation releases capacity without waiting for a worker or capability read", async () => {
  const k = await make();
  const { delivery, store } = k.build(k.path, { limits: { pendingAlert: 1 } });
  const cap = k.capability();
  const first = k.sign(cap);
  expect(delivery.submitSend(first.body, first.proof).status).toBe("accepted");
  delivery.cancelCapability(cap);
  expect(store.sizes("alert")).toEqual({ pending: 0, records: 1 });
  const second = k.sign(k.capability());
  expect(delivery.submitSend(second.body, second.proof).status).toBe("accepted");
});

it.each(["claim", "resolve"] as const)("rechecks the wall deadline when it passes during %s", async (phase) => {
  const k = await make();
  const worker = k.build();
  const cap = k.capability();
  const { body, proof } = k.sign(cap, { expiresAt: k.seconds() + 1 });
  expect(worker.delivery.submitSend(body, proof).status).toBe("accepted");
  let injected = false;
  if (phase === "claim") {
    const claim = worker.store.claim.bind(worker.store);
    worker.store.claim = (...args) => {
      claim(...args);
      worker.store.afterCommit(() => {
        injected = true;
        k.advance(1000);
      });
    };
  } else {
    const read = k.enrollment.readCapability.bind(k.enrollment);
    k.enrollment.readCapability = (...args) => {
      injected = true;
      k.advance(1000);
      return read(...args);
    };
  }
  await k.spin(worker.delivery, 70);
  expect(injected).toBe(true);
  expect(k.fake.requests).toHaveLength(0);
  expect(k.count("expired")).toBe(1);
});
