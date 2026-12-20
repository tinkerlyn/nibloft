import { expect, it, vi } from "vitest";
import { apiError } from "../connection/errors";
import { connectionsApi } from "../connections/api";
import { securityApi, supportsOtherSessions } from "./api";
import type { AccountRequest } from "./request";

const signal = new AbortController().signal;
const ok = (data: unknown) => ({ status: 200, notModified: false, data });

function requests(...responses: unknown[]) {
  const mock = vi.fn();
  for (const response of responses) mock.mockResolvedValueOnce(response);
  return { mock, security: securityApi(mock as AccountRequest), connections: connectionsApi(mock as AccountRequest) };
}

it("does not display another device as the current session when responses disagree", async () => {
  const { security } = requests(ok({ sessions: [{ id: "another" }] }), ok({ session: { id: "current" } }));
  await expect(security.sessions(signal)).rejects.toMatchObject({ code: "malformed" });
});

it.each([{ status: 304, notModified: true }, ok(undefined), ok(null)])("requires a fresh JSON result for account reads", async (response) => {
  const { security } = requests(response);
  await expect(security.codes(signal)).rejects.toMatchObject({ code: "malformed" });
});

it("keeps credential payloads out of normal token, passkey and two-step state even if the server adds fields", async () => {
  const token = {
    id: "token-id",
    name: "Automation",
    readOnly: true,
    prefix: "nt_abcd",
    app: false,
    expiresAt: null,
    lastUsedAt: null,
    workspaceIds: ["space"],
    createdAt: "2026-12-10T12:00:00.000Z",
  };
  const passkey = { id: "key", name: "Passkey", createdAt: token.createdAt, lastUsedAt: null, backedUp: true };
  const codes = { enabled: true, recoveryCodesLeft: 1 };
  const { connections, security } = requests(
    ok({ tokens: [{ ...token, token: "fixture-value" }] }),
    ok({ available: true, origin: "https://nibloft.example", passkeys: [{ ...passkey, privateKey: "fixture-value" }] }),
    ok({ ...codes, recoveryCodes: ["fixture-value"], secret: "fixture-value" }),
  );
  expect(await connections.list(signal)).toEqual([token]);
  expect(await security.passkeys(signal)).toEqual({ available: true, origin: "https://nibloft.example", passkeys: [passkey] });
  expect(await security.codes(signal)).toEqual(codes);
});

it.each([undefined, null, "", 42])("rejects a malformed show-once value", async (value) => {
  const { connections, security } = requests(ok({ token: value }), ok({ secret: value }), ok({ recoveryCodes: [value] }));
  await expect(connections.create({ name: "Personal", workspaceIds: ["space"], readOnly: true, expiresInDays: null }, signal)).rejects.toMatchObject({
    code: "malformed",
  });
  await expect(security.setupCodes(signal)).rejects.toMatchObject({ code: "malformed" });
  await expect(security.enableCodes("123456", signal)).rejects.toMatchObject({ code: "malformed" });
});

it("rejects an empty recovery-code response and does not send an invalid token draft", async () => {
  const { mock, connections, security } = requests(ok({ recoveryCodes: [] }));
  await expect(connections.create({ name: "Personal", workspaceIds: [], readOnly: true, expiresInDays: null }, signal)).rejects.toMatchObject({
    code: "invalid_request",
  });
  expect(mock).not.toHaveBeenCalled();
  await expect(security.enableCodes("123456", signal)).rejects.toMatchObject({ code: "malformed" });
});

it("does not offer scopes from malformed or partial catalog pages", async () => {
  const cursor = "x".repeat(32) + ".1." + "x".repeat(43);
  const { mock, connections } = requests(
    ok({
      watermark: { incarnation: "a".repeat(32), seq: "1", frameCount: 2, proof: "x".repeat(43) },
      entries: [{ type: "space", id: "space", name: "Personal", kind: "shared", icon: null, role: "owner", order: 0 }],
      nextCursor: cursor,
    }),
    ok({ entries: [] }),
  );
  await expect(connections.spaces(signal)).rejects.toMatchObject({ code: "malformed" });
  expect(mock.mock.calls.map(([path]) => path)).toEqual(["/api/mobile/v1/catalog/snapshot", "/api/mobile/v1/catalog/snapshot?cursor=" + cursor]);
});

it("lists browser sessions with only their id and dates, and ends one or every other session at the advertised routes", async () => {
  const session = { id: "b".repeat(32), createdAt: "2026-12-10T12:00:00.000Z", expiresAt: "2027-01-09T12:00:00.000Z" };
  const { mock, security } = requests(
    ok({ browserSessions: [{ ...session, tokenHash: "fixture-value", userId: "user" }] }),
    { status: 204, notModified: false, data: undefined },
    ok({ ok: true, ended: { browserSessions: 0, deviceSessions: 1 } }),
  );
  expect(await security.browserSessions(signal)).toEqual([session]);
  expect(await security.endBrowserSession("a/b", signal)).toBe(true);
  expect(await security.endOtherSessions(signal)).toEqual({ browserSessions: 0, deviceSessions: 1 });
  expect(mock.mock.calls.map(([path, init]) => [path, init.method, init.body])).toEqual([
    ["/api/mobile/v1/account/browser-sessions", undefined, undefined],
    ["/api/mobile/v1/account/browser-sessions/a%2Fb", "DELETE", undefined],
    ["/api/mobile/v1/account/end-other-sessions", "POST", {}],
  ]);
});

it.each([
  { browserSessions: null },
  { browserSessions: [{ id: "", createdAt: "x", expiresAt: "x" }] },
  { browserSessions: [{ id: "id", createdAt: 1, expiresAt: "x" }] },
])("rejects a malformed browser-session list", async (data) => {
  const { security } = requests(ok(data));
  await expect(security.browserSessions(signal)).rejects.toMatchObject({ code: "malformed" });
});

it("treats the 404 for a browser session that is no longer listed as already ended, and passes other errors on", async () => {
  const refused = apiError(403, { error: "step_up_required", actionClass: "account-security" });
  const mock = vi
    .fn()
    .mockRejectedValueOnce(apiError(404, { error: "not_found" }))
    .mockRejectedValueOnce(refused);
  const security = securityApi(mock as AccountRequest);
  expect(await security.endBrowserSession("gone", signal)).toBe(false);
  await expect(security.endBrowserSession("kept", signal)).rejects.toBe(refused);
});

it.each([{ ok: true }, { ok: true, ended: { browserSessions: -1, deviceSessions: 0 } }, { ok: true, ended: { browserSessions: 1.5, deviceSessions: 0 } }])(
  "reports sessions as ended without counts when the server's counts cannot be read",
  async (data) => {
    const { security } = requests(ok(data));
    expect(await security.endOtherSessions(signal)).toBeNull();
  },
);

it("offers native browser sessions only when the server advertises them", () => {
  expect(supportsOtherSessions(undefined)).toBe(false);
  expect(supportsOtherSessions({ accountAdmin: {} })).toBe(false);
  expect(supportsOtherSessions({ accountAdmin: { otherSessions: true } })).toBe(true);
});
