import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Catalog } from "../../src/connection/credentials";
import { accountKey } from "../../src/connection/types";
import { accountAssetLimit, coverAssetLimit } from "../../src/connection/assets";

vi.setConfig({ testTimeout: 20_000 }); // One of these tests takes two seconds or more, and longer on a busy machine.

const native = vi.hoisted(() => ({
  clock: vi.fn(() => ({ wallMs: 1000, elapsedMs: 1000, bootId: null })),
  loadCatalog: vi.fn(),
  saveCatalog: vi.fn(async () => {}),
  readCredential: vi.fn(),
  request: vi.fn(),
  requestBinary: vi.fn(),
  requestMultipart: vi.fn(),
  prepareFilePage: vi.fn(),
  prepareCoverMultipart: vi.fn(),
  requestCoverMultipart: vi.fn(),
  replicaRemove: vi.fn(async () => {}),
  cancelRequest: vi.fn(async () => {}),
}));
vi.mock("expo", () => ({ requireNativeModule: () => native }));
vi.mock("expo-crypto", () => ({ getRandomValues: (buffer: Uint8Array) => buffer }));

vi.stubGlobal("__DEV__", false);
const { createNativeConnection } = await import("../../src/connection/runtime");

const identity = { issuer: "https://nibloft.example", instanceId: "1".repeat(32), userId: "account" };
const descriptor = {
  ...identity,
  contractVersion: 1,
  minContractVersion: 1,
  version: "1.0.0",
  oauthMetadataUrl: `${identity.issuer}/.well-known/oauth-authorization-server`,
  sourceCodeUrl: "https://code.example/nibloft",
  branding: { name: "Nibloft", logoUrl: null },
  operations: { sessions: { signIn: true, refresh: true, revoke: true } },
  pageTypes: { supported: ["document"], creatable: ["document"] },
  oauthClient: { clientId: "nibloft-ipad", redirectUris: ["nibloft://oauth/callback"] },
};
const catalog: Catalog = {
  profiles: [{ profile: { ...identity, contractVersion: 1, descriptor }, retired: false }],
  accounts: [{ identity, status: "active" }],
};
const endpoint = "/api/users/account/avatar";
const file = { filename: "avatar.png", contentType: "image/png", base64: "iVBORw0KGgo=" };
const json = (status: number, body: unknown) => ({ status, headers: {}, body: JSON.stringify(body) });

describe("account assets through the native bridge", () => {
  let client: ReturnType<ReturnType<typeof createNativeConnection>["forAccount"]>;

  beforeEach(() => {
    vi.resetAllMocks();
    native.loadCatalog.mockResolvedValue(JSON.stringify({ ...catalog, version: 1 }));
    native.readCredential.mockImplementation(async (key) =>
      key === accountKey(identity)
        ? JSON.stringify({
            accessToken: "test-access",
            refreshToken: "test-refresh",
            tokenUrl: `${identity.issuer}/api/oauth/token`,
          })
        : null,
    );
    native.request.mockImplementation(async (_id, url) => (url.endsWith("/api/mobile/discovery") ? json(200, descriptor) : json(200, {})));
    native.requestBinary.mockResolvedValue({ status: 200, headers: { "content-type": "image/png" }, body: "", base64: file.base64 });
    native.requestMultipart.mockResolvedValue(json(200, { ok: true }));
    client = createNativeConnection().forAccount(identity);
  });

  it("passes the pinned bearer to binary GET and returns bytes and type", async () => {
    expect(await client.getSmallAsset(endpoint)).toEqual({ base64: file.base64, contentType: "image/png" });
    expect(native.requestBinary).toHaveBeenCalledWith(
      expect.any(String),
      `${identity.issuer}${endpoint}`,
      expect.objectContaining({ authorization: "Bearer test-access" }),
      8000,
    );
  });

  it("passes one multipart file and fields and reads the JSON reply", async () => {
    const fields = { purpose: "profile" };
    expect(await client.postSmallAsset("/api/auth/me/avatar", { file, fields })).toMatchObject({ data: { ok: true } });
    expect(native.requestMultipart).toHaveBeenCalledWith(
      expect.any(String),
      `${identity.issuer}/api/auth/me/avatar`,
      expect.objectContaining({ authorization: "Bearer test-access" }),
      file,
      fields,
      8000,
    );
  });

  it("spools a PDF with its text fields and sends the ordinary key on the pinned account", async () => {
    const pdf = { filename: "Notes.pdf", contentType: "application/pdf", size: 3456, hash: "b".repeat(64),
      path: "/replica/originals/notes", temporaryDirectory: "/replica/caches" };
    const fields = { title: "Notes", workspaceId: "space", parentId: "parent" };
    const pinned = await createNativeConnection().pinAccount(identity);
    native.prepareFilePage.mockResolvedValueOnce({ path: "/replica/caches/request", contentType: "multipart/form-data; boundary=example" });
    native.requestCoverMultipart.mockResolvedValueOnce(json(201, { page: { id: "created" } }));
    expect(await pinned.postFilePage("attempt", fields, pdf, new AbortController().signal)).toMatchObject({ data: { page: { id: "created" } } });
    expect(native.prepareFilePage).toHaveBeenCalledExactlyOnceWith({ ...pdf, size: String(pdf.size) }, fields);
    expect(native.requestCoverMultipart).toHaveBeenCalledExactlyOnceWith(
      expect.any(String),
      identity.issuer + "/api/file-pages",
      { accept: "application/json", authorization: "Bearer test-access", "idempotency-key": "attempt" },
      "/replica/caches/request", "multipart/form-data; boundary=example", expect.any(Number),
    );
    expect(native.replicaRemove).toHaveBeenCalledWith("/replica/caches/request");
  });

  it("preserves the native PDF space refusal without starting a request", async () => {
    const pinned = await createNativeConnection().pinAccount(identity);
    native.prepareFilePage.mockResolvedValueOnce({ error: "pdf_disk_full" });
    const pdf = { filename: "Notes.pdf", contentType: "application/pdf", size: 3456, hash: "b".repeat(64),
      path: "/replica/originals/notes", temporaryDirectory: "/replica/caches" };
    await expect(pinned.postFilePage("attempt", { workspaceId: "space" }, pdf, new AbortController().signal)).rejects.toMatchObject({
      code: "storage", details: { delivery: "unsent", serverCode: "pdf_disk_full" },
    });
    expect(native.requestCoverMultipart).not.toHaveBeenCalled();
  });

  it("passes only file metadata and a size-based deadline to the native cover upload", async () => {
    const cover = { filename: file.filename, contentType: file.contentType, size: 50 * 1024 * 1024,
      path: "/replica/originals/cover", temporaryDirectory: "/replica/caches", hash: "a".repeat(64) };
    const pinned = await createNativeConnection().pinAccount(identity);
    const query = "?pageId=page&incarnation=" + "0".repeat(32);
    native.prepareCoverMultipart.mockResolvedValueOnce({ path: "/replica/caches/request", contentType: "multipart/form-data; boundary=example" });
    native.requestCoverMultipart.mockResolvedValueOnce(json(200, { cover: "/api/attachments/cover" }));
    expect(await pinned.postCoverImage(query, cover)).toMatchObject({ data: { cover: "/api/attachments/cover" } });
    expect(native.requestMultipart).not.toHaveBeenCalled();
    expect(native.prepareCoverMultipart).toHaveBeenCalledExactlyOnceWith({ ...cover, size: String(cover.size) });
    expect(native.requestCoverMultipart).toHaveBeenCalledExactlyOnceWith(
      expect.any(String),
      identity.issuer + "/api/mobile/v1/covers/upload" + query,
      expect.objectContaining({ authorization: "Bearer test-access" }),
      "/replica/caches/request",
      "multipart/form-data; boundary=example",
      860_000,
    );
    expect(native.replicaRemove).toHaveBeenCalledWith("/replica/caches/request");
  });

  it("refuses oversized binary replies and oversized multipart files", async () => {
    native.requestBinary.mockResolvedValueOnce({ error: "response_too_large" });
    await expect(client.getSmallAsset(endpoint)).rejects.toMatchObject({ code: "response_too_large" });
    const base64 = Buffer.alloc(accountAssetLimit + 1).toString("base64");
    native.requestBinary.mockResolvedValueOnce({ status: 200, headers: {}, body: "", base64 });
    await expect(client.getSmallAsset(endpoint)).rejects.toMatchObject({ code: "response_too_large" });
    await expect(client.postSmallAsset(endpoint, { file: { ...file, base64 } })).rejects.toMatchObject({ code: "request_too_large" });
    expect(native.requestMultipart).not.toHaveBeenCalled();
  });

  it("rejects a cover over 50 MiB before invoking the multipart file bridge", async () => {
    const pinned = await createNativeConnection().pinAccount(identity);
    await expect(pinned.postCoverImage("?pageId=page", {
      filename: "large.png", contentType: "image/png", size: coverAssetLimit + 1,
      path: "/replica/originals/cover", temporaryDirectory: "/replica/caches", hash: "a".repeat(64),
    })).rejects.toMatchObject({ code: "request_too_large", details: { delivery: "unsent" } });
    expect(native.prepareCoverMultipart).not.toHaveBeenCalled();
    expect(native.requestCoverMultipart).not.toHaveBeenCalled();
  });

  it("preserves typed server errors and blocks redirects", async () => {
    native.requestBinary.mockResolvedValueOnce(json(403, { error: "forbidden" }));
    await expect(client.getSmallAsset(endpoint)).rejects.toMatchObject({ code: "forbidden" });
    native.requestMultipart.mockResolvedValueOnce(json(400, { error: "bad_image" }));
    await expect(client.postSmallAsset(endpoint, { file })).rejects.toMatchObject({ code: "api_error", details: { serverCode: "bad_image" } });
    native.requestBinary.mockResolvedValueOnce({ ...json(307, {}), headers: { location: "https://other.example" } });
    await expect(client.getSmallAsset(endpoint)).rejects.toMatchObject({ code: "redirect_blocked" });
  });

  it("refuses both operations on a different origin before crossing the bridge", async () => {
    const wrong = `https://other.example${endpoint}`;
    await expect(client.getSmallAsset(wrong)).rejects.toMatchObject({ code: "outside_issuer" });
    await expect(client.postSmallAsset(wrong, { file })).rejects.toMatchObject({ code: "outside_issuer" });
    expect(native.requestBinary).not.toHaveBeenCalled();
    expect(native.requestMultipart).not.toHaveBeenCalled();
  });

  it("does not send a parent account's bearer to a registered nested deployment", async () => {
    const issuer = `${identity.issuer}/nested`;
    const nested = { ...descriptor, issuer, instanceId: "2".repeat(32), oauthMetadataUrl: `${issuer}/.well-known/oauth-authorization-server` };
    native.loadCatalog.mockResolvedValue(
      JSON.stringify({
        ...catalog,
        profiles: [...catalog.profiles, { profile: { issuer, instanceId: nested.instanceId, contractVersion: 1, descriptor: nested }, retired: false }],
      }),
    );
    const connection = createNativeConnection();
    await connection.checkServerProfile(identity);
    const scoped = connection.forAccount(identity);
    native.clock.mockReturnValue({ wallMs: 90_000, elapsedMs: 90_000, bootId: null });
    native.request.mockClear();
    const path = "/nested/api/users/account/avatar";
    await expect(scoped.getSmallAsset(path)).rejects.toMatchObject({ code: "outside_issuer" });
    await expect(scoped.postSmallAsset(path, { file })).rejects.toMatchObject({ code: "outside_issuer" });
    expect(native.request).not.toHaveBeenCalled();
    expect(native.requestBinary).not.toHaveBeenCalled();
    expect(native.requestMultipart).not.toHaveBeenCalled();
  });

  it("rechecks the nested issuer boundary immediately before transmission", async () => {
    const issuer = `${identity.issuer}/nested`;
    const nested = { ...descriptor, issuer, instanceId: "2".repeat(32), oauthMetadataUrl: `${issuer}/.well-known/oauth-authorization-server` };
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    native.request.mockImplementation(async (_id, url) => {
      if (url === `${issuer}/api/mobile/discovery`) return json(200, nested);
      await gate;
      return json(200, descriptor);
    });
    const connection = createNativeConnection();
    const response = connection.forAccount(identity).getSmallAsset("/nested/api/users/account/avatar");
    const result = expect(response).rejects.toMatchObject({ code: "outside_issuer" });
    try {
      await vi.waitFor(() => expect(native.request).toHaveBeenCalled());
      await connection.connectServer(issuer);
    } finally {
      release();
    }
    await result;
    expect(native.requestBinary).not.toHaveBeenCalled();
  });

  it("publishes the refreshed descriptor for registered accounts", async () => {
    const connection = createNativeConnection();
    await connection.checkServerProfile(identity);
    expect(connection.getSnapshot().profiles[0]?.profile.descriptor.version).toBe("1.0.0");
    native.request.mockImplementation(async (_id, url) =>
      url.endsWith("/api/mobile/discovery")
        ? json(200, { ...descriptor, version: "2.0.0", operations: { ...descriptor.operations, accountAdmin: { preferences: true } } })
        : json(200, {}),
    );
    await connection.checkServerProfile(identity);
    expect(connection.getSnapshot().profiles[0]?.profile.descriptor).toMatchObject({
      version: "2.0.0",
      operations: { accountAdmin: { preferences: true } },
    });
  });

  it.each(["binary", "multipart"] as const)("cancels a running native %s request", async (kind) => {
    const controller = new AbortController();
    const method = kind === "binary" ? native.requestBinary : native.requestMultipart;
    method.mockImplementationOnce(async () => {
      controller.abort();
      return { error: "cancelled" };
    });
    const request =
      kind === "binary"
        ? client.getSmallAsset(endpoint, { signal: controller.signal })
        : client.postSmallAsset(endpoint, { file }, { signal: controller.signal });
    await expect(request).rejects.toMatchObject({ code: "cancelled" });
    expect(native.cancelRequest).toHaveBeenCalledWith(method.mock.calls[0]?.[0]);
  });
});
