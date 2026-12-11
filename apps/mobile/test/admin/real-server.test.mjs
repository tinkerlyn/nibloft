import { createHash, randomBytes } from "node:crypto";
import { expect, it, vi } from "vitest";
import { auditApi, auditCsv, emptyFilters } from "../../src/admin/audit/api";
import { writeAdmin } from "../../src/admin/operation";
import { peopleApi } from "../../src/admin/people/api";
import { AdminSession, mayOpenAdministration } from "../../src/admin/session";
import { ConnectionClient } from "../../src/connection/client";
import { ConnectionError } from "../../src/connection/errors";
import { withStepUp } from "../../src/security/stepUp";
import { startConnectionServers } from "../connection/real-server.mjs";

const redirect = "https://nibloft.com/ipad/callback";
const token = () => randomBytes(32).toString("base64url");
const crypto = {
  randomToken: token,
  pkceChallenge: async (value) => createHash("sha256").update(value).digest("base64url"),
};

function device(wire, writes) {
  const values = new Map();
  let catalog = { profiles: [], accounts: [] };
  const save = (value) => {
    writes.push(JSON.stringify(value));
    return structuredClone(value);
  };
  return new ConnectionClient({
    vault: {
      loadCatalog: async () => structuredClone(catalog),
      saveCatalog: async (value) => {
        catalog = save(value);
      },
      read: async (key) => structuredClone(values.get(key) ?? null),
      write: async (key, value) => {
        values.set(key, save(value));
      },
      remove: async (key) => {
        values.delete(key);
      },
      loadRevocations: async () => [],
      saveRevocations: async (value) => {
        save(value);
      },
    },
    transport: wire,
    assetTransport: async (request) => {
      const response = await wire(request);
      return response.status === 200
        ? { ...response, asset: { base64: Buffer.from(response.body).toString("base64"), contentType: response.headers["content-type"] } }
        : response;
    },
    crypto,
    clock: () => ({ elapsedMs: performance.now(), wallMs: Date.now(), bootId: "admin-test" }),
  });
}

async function signIn(client, instance, cookie) {
  const profile = await client.connectServer(instance.issuer);
  const { handle, authorizeUrl } = await client.beginAuthorization(profile, { redirectUri: redirect, deviceName: "Administration iPad" });
  const identity = await client.completeAuthorization(handle, await instance.approve(authorizeUrl, cookie));
  const remote = client.forAccount(identity);
  const session = new AdminSession(identity, remote.request, remote.getSmallAsset, () => true, vi.fn());
  const open = vi.fn((url) => instance.approveStepUp(url));
  const stepUp = async (actionClass, action, signal) => {
    const { request } = await client.pinAccount(identity);
    return withStepUp(
      {
        actionClass,
        issuer: identity.issuer,
        redirect,
        request,
        crypto,
        elapsed: () => performance.now(),
        withBrowser: (_signal, work) => work({ open, beginExchange: async () => true }),
      },
      signal,
      (signal) => action(request, signal),
    );
  };
  return { profile, identity, session, remote, stepUp, open };
}

async function body(response, status = 200) {
  const result = await response;
  expect(result.status).toBe(status);
  return JSON.parse(result.body);
}

async function accept(transport, instance, url, email, name) {
  const acceptPath = "/api/invitations/" + new URL(url).pathname.split("/").pop() + "/accept";
  const response = await transport({
    url: instance.issuer + acceptPath,
    method: "POST",
    headers: { origin: instance.issuer, "content-type": "application/json" },
    body: JSON.stringify({ email, name, password: token(), locale: "en" }),
  });
  expect(response.status).toBe(200);
  return response.headers["set-cookie"].find((item) => item.startsWith("nibloft_session=")).split(";", 1)[0];
}

it("enforces instance roles and step-up, reconciles lost invitations, and filters and exports the real audit log", async () => {
  const fixture = await startConnectionServers();
  const logged = [];
  const spies = ["log", "info", "warn", "error", "debug", "trace"].map((method) =>
    vi.spyOn(console, method).mockImplementation((...values) => {
      logged.push(values);
    }),
  );
  try {
    const [instance, other] = fixture.instances;
    const writes = [];
    const traffic = [];
    let loseResponse = false;
    const wire = async (request) => {
      traffic.push([request.method, new URL(request.url).pathname]);
      const response = await fixture.transport(request);
      if (loseResponse && request.method === "POST" && request.url.endsWith("/api/admin/invitations") && response.status === 200) {
        loseResponse = false;
        throw new ConnectionError("offline", { delivery: "unknown" });
      }
      return response;
    };
    const seeded = await body(instance.browser("POST", "/api/admin/invitations", { role: "member", email: "member@example.test" }));
    const memberCookie = await accept(fixture.transport, instance, seeded.url, "member@example.test", "Test Member");
    const client = device(wire, writes);
    const owner = await signIn(client, instance);
    const member = await signIn(client, instance, memberCookie);
    const foreign = await signIn(client, other);
    const { session } = owner;
    const signal = session.signal;
    const api = peopleApi(owner.remote.request);
    const me = (await owner.remote.request("/api/auth/me")).data.user;
    const colleague = (await member.remote.request("/api/auth/me")).data.user;
    expect(mayOpenAdministration(me.role, owner.identity, owner.profile)).toBe(true);
    expect(mayOpenAdministration(colleague.role, member.identity, owner.profile)).toBe(false);
    expect(mayOpenAdministration(me.role, owner.identity, foreign.profile)).toBe(false);
    for (const path of ["/users", "/guests", "/invitations", "/audit", "/audit/actors", "/audit/export"]) {
      await expect(member.remote.request("/api/admin" + path)).rejects.toMatchObject({ details: { status: 403, serverCode: "forbidden" } });
    }
    const listed = await api.accounts(signal);
    expect(listed.map(({ id }) => id)).toEqual([me.id, colleague.id]);
    expect(listed[0]).not.toHaveProperty("twoFactor");

    const space = (await body(instance.browser("GET", "/api/workspaces"))).workspaces[0];
    const page = (await body(instance.browser("POST", "/api/pages", { workspaceId: space.id, parentId: null, title: "Guest page" }))).page;
    const guestInvite = await body(instance.browser("POST", "/api/pages/" + page.id + "/guests", { email: "guest@example.test", role: "viewer" }));
    await accept(fixture.transport, instance, guestInvite.url, "guest@example.test", "Test Guest");
    expect(await api.guests(signal)).toEqual([
      expect.objectContaining({
        name: "Test Guest",
        pages: [{ id: page.id, role: "viewer", title: "Guest page" }],
      }),
    ]);
    expect((await api.accounts(signal)).map(({ id }) => id)).toEqual([me.id, colleague.id]);

    const promote = (request, signal, beforeSend) => peopleApi(request).change(colleague.id, { role: "admin" }, signal, beforeSend);
    await expect(promote(owner.remote.request, signal, () => {})).rejects.toMatchObject({ details: { status: 403, actionClass: "administration-users" } });
    const mutation = (action) => writeAdmin(session, owner.stepUp, action);
    const patch = (id, value) => mutation((request, signal, beforeSend) => peopleApi(request).change(id, value, signal, beforeSend));
    await expect(patch(me.id, { role: "member" })).resolves.toMatchObject({ kind: "failed", error: { details: { serverCode: "last_admin" } } });
    await expect(mutation(promote)).resolves.toMatchObject({ kind: "saved", value: { user: { role: "admin" } } });
    expect(owner.open).toHaveBeenCalledOnce();
    await expect(patch(me.id, { disabled: true })).resolves.toMatchObject({ kind: "failed", error: { details: { serverCode: "self_disable" } } });
    expect((await api.accounts(signal)).find(({ id }) => id === colleague.id).role).toBe("admin");
    await expect(patch(colleague.id, { disabled: true })).resolves.toMatchObject({ kind: "saved", value: { user: { disabled: true } } });
    await expect(patch(colleague.id, { disabled: false })).resolves.toMatchObject({ kind: "saved", value: { user: { disabled: false } } });
    await expect(patch(colleague.id, { role: "member" })).resolves.toMatchObject({ kind: "saved", value: { user: { role: "member" } } });

    const issue = (role, email) =>
      mutation((request, signal, beforeSend) => peopleApi(request).invite({ role, email }, owner.identity.issuer, signal, beforeSend));
    const issued = await issue("admin", "invite@example.test");
    expect(issued.kind).toBe("saved");
    const summary = (await api.invitations(signal)).find(({ email }) => email === "invite@example.test");
    expect(summary).toMatchObject({ role: "admin", usedAt: null });
    expect(JSON.stringify(summary).includes(issued.value.url)).toBe(false);
    await expect(mutation((request, signal, beforeSend) => peopleApi(request).withdraw(summary.id, signal, beforeSend))).resolves.toMatchObject({
      kind: "saved",
    });
    expect((await api.invitations(signal)).some(({ id }) => id === summary.id)).toBe(false);

    traffic.length = 0;
    loseResponse = true;
    expect((await issue("member", "lost@example.test")).kind).toBe("unknown");
    const reconciled = await api.invitations(signal);
    expect(reconciled.filter(({ email }) => email === "lost@example.test")).toHaveLength(1);
    expect(traffic.filter(([, path]) => path === "/api/admin/invitations")).toEqual([
      ["POST", "/api/admin/invitations"],
      ["GET", "/api/admin/invitations"],
    ]);

    const audit = auditApi(owner.remote.request);
    const today = new Date();
    const day = [today.getFullYear(), String(today.getMonth() + 1).padStart(2, "0"), String(today.getDate()).padStart(2, "0")].join("-");
    const filters = { ...emptyFilters, actorId: me.id, action: "user.role_changed", from: day, to: day };
    expect((await audit.actors(signal)).some(({ id }) => id === me.id)).toBe(true);
    const auditPage = await audit.read(filters, signal);
    expect(auditPage.events).toHaveLength(2);
    expect(auditPage.events.every(({ action, actor }) => action === filters.action && actor.id === me.id)).toBe(true);
    const bytes = await auditCsv(session, filters);
    const csv = Buffer.from(bytes).toString("utf8");
    expect(csv).toMatch(/^\uFEFF/);
    expect(csv.match(/user\.role_changed/g)).toHaveLength(2);
    expect(csv).not.toContain("user.invited");
    const allEvents = (await audit.read(emptyFilters, signal)).events;
    expect(allEvents.every(({ action }) => !action.startsWith("auth.") && !action.includes("device_session"))).toBe(true);

    const previous = session.resource("accounts");
    previous.snapshot = { value: listed, at: Date.now() };
    session.close();
    expect(signal.aborted).toBe(true);
    expect(previous.snapshot).toBeUndefined();
    expect(foreign.session.resource("accounts").snapshot).toBeUndefined();
    expect((await peopleApi(foreign.remote.request).accounts(foreign.session.signal)).map(({ name }) => name)).toEqual(["Admin 1"]);
    expect((writes.join("\n") + JSON.stringify(logged)).includes(issued.value.url), "Invitation link escaped the response").toBe(false);
  } finally {
    for (const spy of spies) spy.mockRestore();
    await fixture.close();
  }
}, 60_000);
