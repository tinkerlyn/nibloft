import { removeTestTempDir } from "../../../../scripts/test-temp.mjs";
// Device code against the real push relay (apps/push-relay, in-process HTTP and a fake APNs)
// and the real server (apps/server via makeApp).
import { createHash, generateKeyPairSync, randomBytes, randomUUID, sign } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { Client, inviteUser, makeApp, setupAdmin } from "../../../server/test/helpers.ts";
import { bearer, signInDevice } from "../../../server/test/mobile-session-helpers.ts";
import { NOTICE_WAIT } from "../../../server/src/notices.ts";
import { reminders } from "../../../server/src/db/schema.ts";
import { pushCrypto, relayTransport as serverRelayTransport } from "../../../server/src/mobile/push/relay.ts";
import { setupEnrolled, clientHeader } from "../../../push-relay/test/enrollment-support.ts";
import { asCommit, asProof, Enrollment } from "../../src/notifications/enrollment";
import { apnsEnrollmentPayloadSchema, pushAlertKindSchema, PUSH_SIGNATURE_HEADER } from "../../src/notifications/contract";
import { listPending, readRemoteAlert, resolveTap } from "../../src/notifications/delivery";
import { readRegistration } from "../../src/notifications/protocol";
import { compatibleRelay, relayTransport } from "../../src/notifications/relay";
import { revokeAtRelay } from "../../src/notifications/revoke";
import { deliveryLedger, pushStore } from "../../src/notifications/store";

import { ReplicaManager } from "../../src/storage/manager";
import { nodeFiles, nodeSql } from "../storage/node-driver";

const origin = "https://nibloft.example.test";
const relayOrigin = "https://relay.example.test";
const prefix = "/api/mobile/v1/push";
const route = { environment: "sandbox", topic: "dev.nibloft.ipad" };
const categories = ["comment_reply", "mention", "reminder_due", "assigned", "watched"];
/** As in the app's connection (`requestPush`). */
const asked = (path) => prefix + path + (/^\/(?:registration|pending|resolve)$/.test(path) ? "?v=2" : "");
const hashOf = (token) => createHash("sha256").update(token).digest("hex");

it("enrols, renews with a rotated token, delivers, resolves and revokes against the real relay and server", async () => {
  const h = await setupEnrolled();
  h.advance(Math.floor((Date.now() - h.now()) / 1000));
  const serverTransport = serverRelayTransport(h.relay.origin);
  const app = await makeApp(
    undefined,
    { APP_URL: origin, MOBILE_PUSH_RELAY_ORIGIN: relayOrigin },
    {
      mobilePushTransport: (path, request) => {
        return serverTransport(path, { ...request, headers: { ...request.headers, [clientHeader]: "198.51.100.20" } });
      },
    },
  );
  // Device wire: the PR's own relayTransport over a WireTransport that maps the pinned https origin to the local relay.
  const wire = async (request) => {
    const url = new URL(request.url);
    expect(url.origin).toBe(relayOrigin);
    const response = await fetch(h.relay.origin + url.pathname, {
      method: request.method,
      headers: { ...request.headers, [clientHeader]: "198.51.100.30" },
      body: request.body ?? undefined,
      redirect: "manual",
    });
    return { status: response.status, headers: Object.fromEntries(response.headers), body: await response.text() };
  };
  const deviceRelay = relayTransport(relayOrigin, wire);
  const dir = await mkdtemp(join(tmpdir(), "push-relay-"));
  const closes = [];
  try {
    expect(await compatibleRelay(deviceRelay)).toBe(true);
    const admin = await setupAdmin(app);
    const reader = await inviteUser(app, admin, { name: "Reader", email: "reader@example.test", password: "test-reader-password" });
    const anon = new Client(app);
    await app.mobilePush.drain();
    const discovery = (await anon.get("/api/mobile/discovery")).json();
    expect(discovery.operations.push.relayOrigin).toBe(relayOrigin);
    const manager = new ReplicaManager(nodeSql, nodeFiles(dir));
    const session = await signInDevice(anon, reader, {}, origin);
    const auth = bearer(session.access_token);
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const installationId = publicKey.export({ type: "spki", format: "der" }).subarray(-32).toString("base64url");
    const accountId = await reader.id();
    const replica = await manager.open({ canonicalOrigin: origin, instanceId: discovery.instanceId, accountId });
    closes.push(() => replica.close());
    const store = pushStore(replica);
    await store.write({ categories: [...categories], installationId });
    const server = async (method, path, body, signature) => {
      const result = await anon.request(method, asked(path), body, {
        ...auth,
        ...(body && { "content-type": "application/json" }),
        ...(signature && { [PUSH_SIGNATURE_HEADER]: signature }),
      });
      return { status: result.statusCode, headers: result.headers, body: result.body };
    };
    const crypto = {
      sign: async (encoded) => sign(null, Buffer.from(encoded, "base64url"), privateKey).toString("base64url"),
      hmac: async (secret, encoded) =>
        Buffer.from(pushCrypto.hmacSha256(Buffer.from(secret, "base64url"), Buffer.from(encoded, "base64url"))).toString("base64url"),
    };
    const enroll = new Enrollment({
      instanceId: discovery.instanceId,
      server: server,
      relay: deviceRelay,
      route,
      store,
      crypto,
      now: () => h.seconds(),
      bind: async () => {},
    });
    const registration = async () => readRegistration((await server("GET", "/registration")).body);

    // GET /registration as the runtime reads it before anything exists.
    expect(await registration()).toEqual({ status: "unregistered", available: true, categories: [], sends: pushAlertKindSchema.options });

    async function challengeFor(nonce) {
      const found = () =>
        h.fake.requests.find((item) => {
          if (item.headers["apns-push-type"] !== "background") return false;
          const body = JSON.parse(item.body);
          return body.installationId === installationId && body.nonce === nonce;
        });
      await h.until(() => Boolean(found()), 5000);
      return apnsEnrollmentPayloadSchema.parse(JSON.parse(found().body));
    }

    async function runEnrollment(token) {
      const hash = hashOf(token);
      await enroll.start(await store.read(), token, hash);
      for (let i = 0; i < 5 && !(await store.read()).attempt; i++) {
        const waiting = await store.read();
        if (waiting.retryAt) h.advance(waiting.retryAt - h.seconds());
        if (!waiting.intent) await enroll.prepare(waiting);
        await enroll.start(await store.read(), token, hash);
      }
      const started = await store.read();
      expect(started.attempt, JSON.stringify(started)).toMatchObject({ step: "start", accepted: true });
      const nonce = started.attempt.nonce;
      const challenge = await challengeFor(nonce);
      expect(await enroll.receiveChallenge(started, challenge, token, hash)).toBe(true);
      await enroll.proof(asProof(await store.read()));
      expect((await store.read()).attempt?.step, JSON.stringify(await store.read())).toBe("commit");
      await enroll.commit(asCommit(await store.read()));
      for (let i = 0; i < 10 && (await store.read()).status !== "active"; i++) {
        await app.mobilePush.drain();
        const state = await store.read();
        await enroll.commit(asCommit({ ...state, retryAt: undefined }));
      }
      const done = await store.read();
      expect(done.status, JSON.stringify(done)).toBe("active");
      return { done, challenge, started };
    }

    await enroll.prepare(await store.read());
    expect((await store.read()).intent?.installationId).toBe(installationId);
    expect(await registration()).toMatchObject({ status: "preparing", installationId, categories: [] });
    expect((await server("PATCH", "/registration", JSON.stringify({ installationId, categories }))).status).toBe(200);

    const tokenA = randomBytes(32).toString("base64url");
    const first = await runEnrollment(tokenA);
    const firstCapability = first.done.receipt.capabilityId;
    const firstState = await registration();
    expect(firstState).toMatchObject({ status: "active", installationId });
    expect(firstState?.receipt?.capabilityId).toBe(firstCapability);

    // Replay the signed start body from the first enrolment at the real relay.
    const replayStart = await deviceRelay(
      "POST",
      "/v1/enrollment/start",
      JSON.stringify({
        instanceHandle: first.started.intent.instanceHandle,
        installationId,
        nonce: first.challenge.nonce,
        target: { ...route, deviceToken: tokenA },
        replaces: null,
      }),
      "A".repeat(86),
    );
    expect(replayStart.status).toBeGreaterThanOrEqual(400);

    // Renewal with a rotated token: replaces must be the active capability.
    const tokenB = randomBytes(32).toString("base64url");
    await enroll.prepare(await store.read());
    const renewing = await store.read();
    expect(renewing.receipt?.capabilityId).toBe(firstCapability);
    const second = await runEnrollment(tokenB);
    expect(second.started.attempt).toMatchObject({ replaces: firstCapability });
    expect(second.done.receipt.capabilityId).not.toBe(firstCapability);
    expect((await registration())?.receipt?.capabilityId).toBe(second.done.receipt.capabilityId);

    // Deliver each event kind through the real relay and fake APNs.
    const pageId = await admin.createPage(await admin.personalWorkspace(), "Confidential page");
    expect((await admin.put(`/api/pages/${pageId}/shares`, { userId: accountId, role: "commenter" })).statusCode).toBe(200);
    const thread = (await reader.post(`/api/pages/${pageId}/comments`, { body: "Original comment" })).json().thread;
    expect((await admin.post(`/api/comments/threads/${thread.id}/replies`, { body: "A private reply" })).statusCode).toBe(200);
    expect((await admin.post(`/api/pages/${pageId}/comments`, { body: `A private mention <@${accountId}>` })).statusCode).toBe(200);
    app.db
      .insert(reminders)
      .values({
        id: randomUUID(),
        mentionId: randomUUID(),
        userId: accountId,
        pageId,
        remindAt: new Date(Date.now() - 1000),
        date: "2026-01-01",
        text: "A private reminder",
      })
      .run();
    await app.notifier.tick();
    const alerts = () => h.fake.requests.filter((item) => item.headers["apns-push-type"] === "alert");
    for (let i = 0; i < 40 && alerts().length < 3; i++) {
      await app.mobilePush.drain();
      await h.spin(30);
    }
    const delivered = alerts();
    expect(delivered).toHaveLength(3);
    const tokenBHex = Buffer.from(tokenB, "base64url").toString("hex");
    for (const item of delivered) {
      expect(item.headers[":path"]).toBe(`/3/device/${tokenBHex}`);
      const parsed = readRemoteAlert(item.body);
      expect(parsed?.installationId).toBe(installationId);
      // iPadOS hands the app a dictionary; the Swift module re-serializes it with JSONSerialization (other key order, escaped slashes).
      const reordered = JSON.stringify({
        eventHandle: parsed.eventHandle,
        installationId,
        aps: { "thread-id": installationId, sound: "default", alert: parsed.aps.alert },
      }).replace(/\//g, "\\/");
      expect(readRemoteAlert(reordered)?.eventHandle).toBe(parsed.eventHandle);
    }
    const account = {
      partition: "p",
      installationId,
      categories: [...categories],
      server: server,
      live: () => true,
      ...deliveryLedger(replica),
      copy: async () => ({ title: "t", body: "b" }),
    };
    const events = await listPending(account);
    expect(events.length).toBe(3);
    for (const event of events) {
      expect(event.eventHandle).toEqual(expect.any(String));
      expect(await resolveTap(account, event.eventHandle, () => true)).toEqual({ destination: event.destination });
    }

    // An assignment: once, with nothing of the item in it, and a tap finds the item in its database.
    const space = (await admin.post("/api/workspaces", { name: "Team" })).json().workspace.id;
    expect((await admin.put(`/api/workspaces/${space}/members`, { userId: accountId, role: "editor" })).statusCode).toBe(200);
    const databaseId = (await admin.post("/api/databases", { workspaceId: space, title: "Confidential tasks" })).json().database.id;
    const column = async (name, type, config = {}) => (await admin.post(`/api/databases/${databaseId}/properties`, { name, type, config })).json().property.id;
    const options = [
      { id: "todo", name: "To do", color: "gray", group: "todo" },
      { id: "done", name: "Done", color: "green", group: "done" },
    ];
    const [status, assignee, due] = [await column("Status", "status", { options }), await column("Who", "person"), await column("Due", "date")];
    expect((await admin.put(`/api/databases/${databaseId}/task-columns`, { status, assignee, due })).statusCode).toBe(200);
    const newAlerts = async (wanted) => {
      await app.eventDelivery.idle();
      await app.notices.tick(Date.now() + NOTICE_WAIT + 1000);
      await app.eventDelivery.idle();
      const before = alerts().length;
      // A few passes more than are needed, for one that comes twice.
      for (let i = 0; i < 40 && alerts().length < before + wanted; i++) {
        await app.mobilePush.drain();
        await h.spin(30);
      }
      for (let i = 0; i < 5; i++) {
        await app.mobilePush.drain();
        await h.spin(30);
      }
      return alerts().slice(before);
    };
    const row = (await admin.post(`/api/databases/${databaseId}/rows`, { title: "Confidential item", values: { [assignee]: [accountId] } })).json().row.id;
    const [assigned, ...more] = await newAlerts(1);
    expect(more).toEqual([]);
    const { eventHandle, aps } = readRemoteAlert(assigned.body);
    expect(JSON.parse(assigned.body)).toEqual({
      aps: { alert: { "loc-key": "PUSH_ASSIGNED" }, "thread-id": installationId, sound: "default" },
      installationId,
      eventHandle,
    });
    expect(aps.alert["loc-key"]).toBe("PUSH_ASSIGNED");
    expect(await resolveTap(account, eventHandle, () => true)).toEqual({ destination: { pageId: row, databaseId, noticeId: expect.any(String) } });

    // Ten quick changes to what is watched: one.
    expect((await reader.put(`/api/pages/${row}/watch`, { watching: true })).statusCode).toBe(200);
    for (let i = 0; i < 9; i++)
      expect((await admin.patch(`/api/databases/${databaseId}/rows/${row}`, { values: { [status]: i % 2 ? "todo" : "done" } })).statusCode).toBe(200);
    expect((await admin.patch(`/api/databases/${databaseId}/rows/${row}`, { values: { [due]: { start: "2027-02-05" } } })).statusCode).toBe(200);
    expect((await newAlerts(1)).map(({ body }) => JSON.parse(body).aps.alert["loc-key"])).toEqual(["PUSH_WATCHED"]);

    // Out of the space before it is sent: nothing, and the tap on the earlier one leads nowhere.
    await admin.post(`/api/databases/${databaseId}/rows`, { title: "Another", values: { [assignee]: [accountId] } });
    await app.eventDelivery.idle();
    await app.notices.tick(Date.now() + NOTICE_WAIT + 1000);
    await app.eventDelivery.idle();
    expect((await admin.delete(`/api/workspaces/${space}/members/${accountId}`)).statusCode).toBe(200);
    expect(await newAlerts(0)).toEqual([]);
    expect(await resolveTap(account, eventHandle, () => true)).toEqual({ failure: "missing" });

    // App-signed revoke at the real relay, then DELETE at the server.
    const binding = { sender: second.done.sender, installationId };
    const revoked = await revokeAtRelay(deviceRelay, binding, { read: async () => installationId, sign: crypto.sign });
    expect(revoked.revoked).toBe(true);
    expect(await revokeAtRelay(deviceRelay, binding, { read: async () => installationId, sign: crypto.sign })).toMatchObject({ revoked: true });
    expect((await server("DELETE", "/registration", JSON.stringify({ installationId }))).status).toBe(204);
    expect(await registration()).toMatchObject({ status: "unregistered" });
    // The same key must not be accepted again by the server.
    const reuse = await server("POST", "/registration/prepare", JSON.stringify({ installationId }));
    expect(reuse.status).toBe(404);
  } finally {
    for (const close of closes.reverse()) await close();
    await app.close();
    app.db.$client.close();
    await removeTestTempDir(app.config.dataDir);
    await removeTestTempDir(dir);
    await h.close();
  }
}, 120_000);
