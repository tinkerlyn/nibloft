// A stand-in for the app's connection that sends each request to an in-process server through `app.inject`, signed
// in with a device token. Shared by make-fixture.mjs, which runs in a checkout of an older commit, and by the test
// that replays the saved replica, so both talk to the server the same way. Only what the transports use is here.
import { readFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { apiError, ConnectionError } from "../../../../src/connection/errors";

export function injectConnection(app, accessToken, identity) {
  const state = { offline: false, sent: [] };
  let profile;

  async function send(path, options = {}, payload, contentType) {
    if (state.offline) throw new ConnectionError("offline");
    if (options.signal?.aborted) throw new ConnectionError("cancelled");
    await options.beforeSend?.();
    const headers = { accept: "application/json", authorization: "Bearer " + accessToken };
    if (options.ifMatch !== undefined) headers["if-match"] = options.ifMatch;
    if (options.ifNoneMatch !== undefined) headers["if-none-match"] = options.ifNoneMatch;
    if (options.idempotencyKey !== undefined) headers["idempotency-key"] = options.idempotencyKey;
    if (options.generation !== undefined) headers["x-nibloft-generation"] = options.generation;
    if (options.surfaceAccount) {
      headers["x-nibloft-account-id"] = options.surfaceAccount.accountId;
      if (options.surfaceAccount.incarnation !== undefined) headers["x-nibloft-sync-incarnation"] = options.surfaceAccount.incarnation;
    }
    if (options.contentWrite) {
      headers["x-nibloft-generation"] = options.contentWrite.generation;
      headers["idempotency-key"] = options.contentWrite.id;
    }
    if (payload === undefined && options.body !== undefined) {
      payload = JSON.stringify(options.body);
      contentType = "application/json";
    }
    if (contentType) headers["content-type"] = contentType;
    const method = options.method ?? "GET";
    state.sent.push({ method, path, idempotencyKey: headers["idempotency-key"], body: options.body });
    const response = await app.inject({ method, url: path, headers, payload });
    const etag = response.headers.etag;
    if (response.statusCode === 304) return { status: 304, etag, notModified: true };
    const data = response.body ? JSON.parse(response.body) : undefined;
    if (response.statusCode >= 400) {
      const retryAfter = Number(response.headers["retry-after"]);
      throw apiError(response.statusCode, data, Number.isFinite(retryAfter) ? retryAfter * 1000 : undefined);
    }
    // In-process responses carry no Date header: the server's clock is this process's clock.
    options.observeServerClock?.(Date.parse(response.headers.date ?? new Date().toUTCString()), {
      elapsedMs: performance.now(),
      wallMs: Date.now(),
      bootId: "old-replica",
    });
    return { status: response.statusCode, etag, data, notModified: false };
  }

  async function postFilePage(idempotencyKey, fields, file, signal) {
    const boundary = "nibloft-" + randomUUID();
    const parts = Object.entries(fields).map(([name, value]) =>
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`),
    );
    const head = `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${file.filename}"\r\nContent-Type: ${file.contentType}\r\n\r\n`;
    const body = Buffer.concat([...parts, Buffer.from(head), await readFile(file.path), Buffer.from(`\r\n--${boundary}--\r\n`)]);
    return send("/api/file-pages", { method: "POST", idempotencyKey, signal }, body, "multipart/form-data; boundary=" + boundary);
  }

  async function checkServerProfile() {
    const discovery = await app.inject({ method: "GET", url: "/api/mobile/discovery" });
    profile = { issuer: identity.issuer, instanceId: identity.instanceId, descriptor: JSON.parse(discovery.body) };
    return profile;
  }

  return {
    state,
    checkServerProfile,
    getSnapshot: () => ({ accounts: [], profiles: profile ? [{ profile }] : [] }),
    pinAccount: async () => ({ request: (path, options) => send(path, options), postFilePage }),
  };
}
