import { afterEach, expect, it } from "vitest";
import { kit } from "./kit.js";

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});
async function make() {
  const k = await kit();
  cleanup.push(() => k.close());
  return k;
}

it("A1 honors Retry-After on 503 and expires work whose deadline comes first", async () => {
  const k = await make();
  const { delivery, store } = k.build();
  let n = 0;
  k.fake.script(() => (++n <= 2 ? { kind: "reply", status: 503, reason: "ServiceUnavailable", retryAfter: "60" } : { kind: "reply", status: 200 }));
  for (const ttl of [30, 120]) {
    const { body, proof } = k.sign(k.capability(), { expiresAt: k.seconds() + ttl });
    expect(delivery.submitSend(body, proof).status).toBe("accepted");
  }
  await k.drive(delivery, () => store.db.prepare("SELECT COUNT(*) AS count FROM delivery WHERE lastStatus = 503").get()?.count === 2);
  k.advance(59_999);
  await k.spin(delivery);
  expect(k.fake.requests).toHaveLength(2);
  expect(k.count("expired")).toBe(1);
  k.advance(1);
  await k.drive(delivery, () => k.count("delivered") === 1);
  expect(k.fake.requests[2].at - k.fake.requests[1].at).toBe(60_000);
});

it("A2 a route-wide BadTopic blocks both lanes and permits only one probe at a time", async () => {
  const k = await make();
  const { delivery } = k.build();
  k.fake.script(() => ({ kind: "reply", status: 400, reason: "BadTopic" }));
  for (let n = 0; n < 5; n++) {
    const { body, proof } = k.sign(k.capability());
    delivery.submitSend(body, proof);
  }
  await k.drive(delivery, () => delivery.health().routes[0].blocked === "BadTopic");
  expect(delivery.health().healthy).toBe(false);
  await k.spin(delivery);
  expect(k.fake.requests).toHaveLength(1);
  k.advance(60_000);
  k.fake.script(() => ({ kind: "reply", status: 200, delayMs: 80 }));
  await k.drive(delivery, () => k.fake.requests.length === 2);
  await k.spin(delivery, 15);
  expect(k.fake.requests).toHaveLength(2);
  expect(delivery.health().healthy).toBe(false);
  await k.drive(delivery, () => k.count("delivered") === 5);
  expect(delivery.health().healthy).toBe(true);
});

it.each([200, 403])("refreshes an expired provider token exactly once, then handles status %s", async (status) => {
  const k = await make();
  const { delivery } = k.build();
  const request = k.sign(k.capability());
  k.fake.script(() =>
    k.fake.requests.length === 1 || status === 403 ? { kind: "reply", status: 403, reason: "ExpiredProviderToken" } : { kind: "reply", status: 200 },
  );
  delivery.submitSend(request.body, request.proof);
  await k.drive(delivery, () => k.count("retried") === 1);
  k.advance(1000);
  await k.drive(delivery, () => k.count(status === 200 ? "delivered" : "route_blocked") === 1);
  k.advance(10_000);
  await k.spin(delivery);
  expect(k.fake.requests).toHaveLength(2);
  expect(k.fake.requests[0].headers.authorization).not.toBe(k.fake.requests[1].headers.authorization);
  expect(delivery.health().healthy).toBe(status === 200);
  if (status === 403) {
    expect(delivery.health().routes[0].blocked).toBe("ExpiredProviderToken");
    k.advance(50_000);
    k.fake.script(() => ({ kind: "reply", status: 200 }));
    await k.drive(delivery, () => k.count("delivered") === 1);
    expect(delivery.health().healthy).toBe(true);
    expect(k.fake.requests[2].headers.authorization).not.toBe(k.fake.requests[1].headers.authorization);
  }
});

it("reuses a persisted JWT after restart and falls back to the prior JWT when APNs throttles a refresh", async () => {
  const k = await make();
  const first = k.build();
  const cap = k.capability();
  const send = (delivery: typeof first.delivery) => {
    const { body, proof } = k.sign(cap);
    expect(delivery.submitSend(body, proof).status).toBe("accepted");
  };
  send(first.delivery);
  await k.drive(first.delivery, () => k.count("delivered") === 1);
  const original = k.fake.requests[0].headers.authorization;
  await first.delivery.stop();
  k.advance(10 * 60_000);
  const second = k.build();
  send(second.delivery);
  await k.drive(second.delivery, () => k.count("delivered") === 2);
  expect(k.fake.requests[1].headers.authorization).toBe(original);

  k.advance(35 * 60_000);
  k.fake.script(() =>
    k.fake.requests.length === 3 ? { kind: "reply", status: 429, reason: "TooManyProviderTokenUpdates", retryAfter: "5" } : { kind: "reply", status: 200 },
  );
  send(second.delivery);
  await k.drive(second.delivery, () => k.count("throttled") === 1);
  expect(k.fake.requests[2].headers.authorization).not.toBe(original);
  k.advance(4999);
  await k.spin(second.delivery);
  expect(k.fake.requests).toHaveLength(3);
  k.advance(1);
  await k.drive(second.delivery, () => k.count("delivered") === 3);
  expect(k.fake.requests[3].headers.authorization).toBe(original);
  expect(second.delivery.health().healthy).toBe(true);
});

it("admits a single trial when all queued work expired before a blocked route's probe", async () => {
  const k = await make();
  const { delivery } = k.build();
  k.fake.script(() => ({ kind: "reply", status: 400, reason: "BadTopic" }));
  const short = k.sign(k.capability(), { expiresAt: k.seconds() + 10 });
  delivery.submitSend(short.body, short.proof);
  await k.drive(delivery, () => !delivery.health().healthy);
  k.advance(60_000);
  const trial = k.sign(k.capability());
  const other = k.sign(k.capability());
  expect(delivery.submitSend(trial.body, trial.proof).status).toBe("accepted");
  expect(delivery.submitSend(other.body, other.proof).status).toBe("rate_limited");
  k.fake.script(() => ({ kind: "reply", status: 200 }));
  await k.drive(delivery, () => k.count("delivered") === 1);
  expect(delivery.submitSend(other.body, other.proof).status).toBe("accepted");
  expect(k.count("expired")).toBe(1);
});
