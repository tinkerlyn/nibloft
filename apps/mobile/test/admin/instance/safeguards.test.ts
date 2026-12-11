import { expect, it, vi } from "vitest";
import { instanceAdminApi } from "../../../src/admin/instance/api";
import { performInstanceWrite, UncertainWrite, withoutConflictingSettings } from "../../../src/admin/instance/writes";
import type { AdminSectionProps } from "../../../src/admin/sections";
import { ConnectionError } from "../../../src/connection/errors";
import type { AccountRequest } from "../../../src/security/request";

const signal = () => new AbortController().signal;
const request: AccountRequest = vi.fn(async () => {
  throw new Error("Unconfigured fixture request");
});
const stepUp: AdminSectionProps["stepUp"] = (_, action, owner = signal()) => action(request, owner);

it("does not enter step-up or dispatch if offline", async () => {
  const authorized = vi.fn();
  const authorize: AdminSectionProps["stepUp"] = (...args) => {
    authorized();
    return stepUp(...args);
  };
  const write = vi.fn();
  await expect(performInstanceWrite(authorize, () => false, signal(), write)).rejects.toMatchObject({ code: "offline" });
  expect(authorized).not.toHaveBeenCalled();
  expect(write).not.toHaveBeenCalled();
});

it("checks online again immediately after preflight and before dispatch", async () => {
  let online = true;
  const dispatch = vi.fn();
  await expect(
    performInstanceWrite(
      stepUp,
      () => online,
      signal(),
      (_request, _signal, send) => {
        online = false;
        return send(dispatch);
      },
    ),
  ).rejects.toMatchObject({ code: "offline" });
  expect(dispatch).not.toHaveBeenCalled();
});

it("refuses a second attempt if the session changed after the browser confirmation", async () => {
  const owner = new AbortController();
  const write = vi.fn();
  const authorize: AdminSectionProps["stepUp"] = (_, action, attempt = signal()) => {
    owner.abort();
    return action(request, attempt);
  };
  await expect(performInstanceWrite(authorize, () => true, owner.signal, write)).rejects.toMatchObject({ code: "cancelled" });
  expect(write).not.toHaveBeenCalled();
});

it("keeps an expired ceremony distinct from loss of a write response", async () => {
  const authorize = vi.fn(async () => {
    throw new ConnectionError("timeout", { delivery: "unknown" });
  });
  const action = vi.fn();
  await expect(performInstanceWrite(authorize, () => true, signal(), action)).rejects.toMatchObject({ code: "timeout" });
  expect(action).not.toHaveBeenCalled();

  const write = vi.fn(async () => {
    throw new ConnectionError("timeout", { delivery: "unknown" });
  });
  await expect(
    performInstanceWrite(
      stepUp,
      () => true,
      signal(),
      (_request, _signal, send) => send(write),
    ),
  ).rejects.toBeInstanceOf(UncertainWrite);
  expect(write).toHaveBeenCalledOnce();
});

it("only classifies ambiguity after crossing the write boundary", async () => {
  const timeout = new ConnectionError("timeout");
  await expect(
    performInstanceWrite(
      stepUp,
      () => true,
      signal(),
      async () => {
        throw timeout;
      },
    ),
  ).rejects.toBe(timeout);
  const rateLimited = new ConnectionError("throttled", { status: 429 });
  await expect(
    performInstanceWrite(
      stepUp,
      () => true,
      signal(),
      (_request, _signal, send) =>
        send(async () => {
          throw rateLimited;
        }),
    ),
  ).rejects.toBe(rateLimited);
});

function reply(data: unknown) {
  return { status: 200, notModified: false, data };
}

function withReplies(replies: Record<string, unknown>) {
  return vi.fn(async (path: string) => {
    if (!Object.hasOwn(replies, path)) throw new Error("Unconfigured path");
    return reply(replies[path]);
  });
}

it("drops credentials and raw diagnostics before keeping responses in view state", async () => {
  const secret = "never-keep-this-credential";
  const request = withReplies({
    "/api/admin/mail": { settings: { provider: "smtp", from: "from@example.test", hasSecret: true, smtp: { host: "smtp.example.test", password: secret } } },
    "/api/admin/backups/schedule": {
      schedule: {
        destination: { type: "webdav", url: `https://user:${secret}@example.test/folder?password=${secret}`, password: secret, hasPassword: true },
        lastError: secret,
      },
    },
    "/api/admin/sso": {
      settings: {
        issuer: `https://user:${secret}@sso.example.test/provider?token=${secret}#${secret}`,
        clientSecret: secret,
        hasSecret: true,
        scim: { enabled: true, token: secret },
      },
    },
    "/api/admin/plugins": {
      plugins: [
        {
          id: "p",
          name: "Plug-in",
          settings: [{ key: "pass", label: "Password", type: "password", default: secret }],
          values: { pass: secret },
          error: secret,
        },
      ],
      broken: [{ dir: "plugin-dir", error: secret }],
    },
  });
  const api = instanceAdminApi(request as AccountRequest);
  const reads = await Promise.all([api.mail(signal()), api.backups(signal()), api.sso(signal()), api.plugins(signal())]);
  expect(JSON.stringify(reads).includes(secret)).toBe(false);
  expect(reads[1]).toMatchObject({ schedule: { destination: { url: "https://example.test/folder", hasPassword: true }, failed: true } });
  expect(reads[2]).toMatchObject({ issuer: "https://sso.example.test/provider" });
  expect(reads[3]).toMatchObject({ plugins: [{ failed: true, settings: [{ masked: true, set: false }] }], broken: ["plugin-dir"] });
});

it("accepts only the versioned logo route from the selected server", async () => {
  const request = withReplies({
    "/api/admin/settings": { settings: {} },
    "/api/branding": { branding: { name: "Test", logoUrl: "https://other.example/api/branding/logo?v=abcd" } },
  });
  const getSmallAsset = vi.fn();
  const api = instanceAdminApi(request as AccountRequest);
  await expect(api.branding({ getSmallAsset }, signal())).rejects.toMatchObject({ code: "malformed" });
  expect(getSmallAsset).not.toHaveBeenCalled();
});

it("writes only the permitted plugin field at one encoded plugin route", async () => {
  const request = vi.fn(async () => reply({ plugin: {} }));
  await instanceAdminApi(request as AccountRequest).togglePlugin("test#plugin", false, signal());
  expect(request).toHaveBeenCalledWith("/api/admin/plugins/test%23plugin", { method: "PATCH", body: { enabled: false }, signal: expect.any(AbortSignal) });
});

it("drops only conflicting edits, including individual optional page types", () => {
  expect(
    withoutConflictingSettings(
      {
        appName: "My draft",
        allowGuests: false,
        peertubeOrigins: ["https://video.example"],
        pageTypes: { file: true, notebook: false },
      },
      ["appName", "file"],
    ),
  ).toEqual({
    allowGuests: false,
    peertubeOrigins: ["https://video.example"],
    pageTypes: { notebook: false },
  });
});
