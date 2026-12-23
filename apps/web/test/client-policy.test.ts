import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { t } from "@nibloft/shared";
import { api, clearApiCooldowns, createFilePage } from "../src/lib/api";
import {
  endPolicySession,
  refreshClientPolicy,
  retryDeadline,
  startPolicySession,
  trackWorkspacePolicy,
  waitForClientPolicy,
  watchPolicyAccess,
  workspacePolicy,
} from "../src/lib/client-policy";
import { changingSession } from "../src/lib/session-change";

const me = "/api/auth/me/policy";
const workspace = (id: string) => `/api/auth/workspaces/${id}/policy`;
const snapshot = (features = {}, usedBytes = 1) =>
  Response.json({ revision: 1, instanceRevision: 2, limits: {}, features, storage: { usedBytes, reservedBytes: 0 } });

const fetchMock = vi.fn<typeof fetch>();
const releases: (() => void)[] = [];
const track = (id: string) => releases.push(trackWorkspacePolicy(id));

beforeEach(() => {
  vi.stubGlobal("window", new EventTarget());
  vi.stubGlobal("navigator", { onLine: true });
  const values = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
  });
  vi.stubGlobal("fetch", fetchMock);
  fetchMock.mockReset();
  clearApiCooldowns();
});

afterEach(() => {
  releases.splice(0).forEach((release) => release());
  endPolicySession();
  vi.unstubAllGlobals();
});

describe("browser policy discovery", () => {
  it("reads account and selected workspace separately, then replaces usage even without a revision change", async () => {
    let used = 1;
    fetchMock.mockImplementation(async (url) => (url === me ? snapshot({ publicLinks: false }) : snapshot({}, used)));
    startPolicySession("alice", false);
    track("one");
    await waitForClientPolicy();
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([me, workspace("one")]);
    expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({ credentials: "same-origin", cache: "no-store" });
    expect(workspacePolicy("one")?.features.publicLinks).toBeUndefined();
    expect(workspacePolicy("one")?.storage?.usedBytes).toBe(1);

    used = 5;
    await refreshClientPolicy();
    expect(workspacePolicy("one")).toMatchObject({ revision: 1, instanceRevision: 2, storage: { usedBytes: 5 } });
  });

  it("ignores a previous workspace response after navigation", async () => {
    let respond!: (response: Response) => void;
    fetchMock.mockImplementation(async (url) => {
      if (url === workspace("one"))
        return new Promise((resolve) => {
          respond = resolve;
        });
      return snapshot({ publicForms: false });
    });
    startPolicySession("alice", false);
    const leave = trackWorkspacePolicy("one");
    await Promise.resolve();
    leave();
    track("two");
    respond(snapshot({ guests: false }));
    await waitForClientPolicy();
    expect(workspacePolicy("one")).toBeUndefined();
    expect(workspacePolicy("two")?.features).toEqual({ publicForms: false });
  });

  it("keeps the existing app usable on old servers, on page-only shares and for guests", async () => {
    fetchMock.mockImplementation(async (url) =>
      url === "/api/pages/shared-page" ? Response.json({ page: { role: "full" } }) : new Response("<html>Unavailable</html>", { status: 404 }),
    );
    startPolicySession("guest", true);
    track("one");
    await waitForClientPolicy();
    expect(fetchMock).not.toHaveBeenCalled();
    startPolicySession("alice", false);
    await waitForClientPolicy();
    expect(workspacePolicy("one")).toBeUndefined();
    await expect(api("/pages/shared-page")).resolves.toEqual({ page: { role: "full" } });
  });

  it("keeps an advisory snapshot through network errors, then drops it on a workspace 404 and rechecks access", async () => {
    const recheck = vi.fn();
    const stop = watchPolicyAccess(vi.fn(), recheck);
    releases.push(stop);
    fetchMock.mockImplementation(async () => snapshot({ guests: false }));
    startPolicySession("alice", false);
    track("one");
    await waitForClientPolicy();
    fetchMock.mockRejectedValue(new TypeError("disconnected"));
    await refreshClientPolicy();
    expect(workspacePolicy("one")?.features.guests).toBe(false);
    fetchMock.mockImplementation(async (url) => (url === me ? snapshot() : Response.json({ error: "not_found" }, { status: 404 })));
    await refreshClientPolicy();
    expect(workspacePolicy("one")).toBeUndefined();
    expect(recheck).toHaveBeenCalledOnce();
  });

  it("refreshes selected policy when ordinary API requests can reach the server again", async () => {
    fetchMock.mockImplementation(async () => snapshot({ guests: false }));
    startPolicySession("alice", false);
    track("one");
    await waitForClientPolicy();
    fetchMock.mockRejectedValueOnce(new TypeError("disconnected"));
    await expect(api("/health")).rejects.toMatchObject({ status: 0 });
    fetchMock.mockImplementation(async (url) => (url === "/api/health" ? Response.json({ ok: true }) : snapshot({ guests: true })));
    await api("/health");
    await waitForClientPolicy();
    expect(workspacePolicy("one")?.features.guests).toBe(true);
  });

  it("discards a delayed refusal from an earlier cookie session, and sends a current 401 to the access-loss flow", async () => {
    let respond!: (response: Response) => void;
    const lost = vi.fn();
    releases.push(watchPolicyAccess(lost, vi.fn()));
    fetchMock.mockImplementation(async (url) => {
      if (url === "/api/pages/one")
        return new Promise((resolve) => {
          respond = resolve;
        });
      return snapshot({ publicLinks: false });
    });
    startPolicySession("alice", false);
    track("one");
    await waitForClientPolicy();
    const old = api("/pages/one").catch((error: unknown) => error);
    await changingSession(async () => {});
    expect(workspacePolicy("one")).toBeUndefined();
    startPolicySession("bob", false);
    await waitForClientPolicy();
    respond(Response.json({ error: "unauthorized" }, { status: 401 }));
    await old;
    expect(lost).not.toHaveBeenCalled();
    expect(workspacePolicy("one")?.features.publicLinks).toBe(false);

    fetchMock.mockImplementation(async () => Response.json({ error: "unauthorized" }, { status: 401 }));
    await refreshClientPolicy();
    expect(lost).toHaveBeenCalledOnce();
    expect(workspacePolicy("one")).toBeUndefined();
  });

  it("refreshes after a localized refusal while preserving the workspace's removal operation", async () => {
    let blocked = false;
    fetchMock.mockImplementation(async (url, init) => {
      if (url === me || url === workspace("one")) return snapshot({ publicLinks: !blocked });
      if (init?.method === "PUT") {
        blocked = true;
        return Response.json({ error: "public_links_off", message: "Other locale" }, { status: 403 });
      }
      return Response.json({ ok: true });
    });
    const check = vi.fn();
    releases.push(watchPolicyAccess(vi.fn(), check));
    startPolicySession("alice", false);
    track("one");
    await waitForClientPolicy();
    const path = "/pages/one/public-link";
    await expect(api(path, { method: "PUT" })).rejects.toMatchObject({
      code: "public_links_off",
      message: t("policy.publicLinksOff"),
    });
    await waitForClientPolicy();
    expect(workspacePolicy("one")?.features.publicLinks).toBe(false);
    expect(check).toHaveBeenCalledOnce();
    await expect(api(path, { method: "DELETE" })).resolves.toEqual({ ok: true });
  });

  it("explains a refused public form to its signed-in manager, refreshes policy and leaves removal available", async () => {
    let blocked = false;
    fetchMock.mockImplementation(async (url, init) => {
      if (url === me || url === workspace("one")) return snapshot({ publicForms: !blocked });
      if (init?.method === "PUT") {
        blocked = true;
        return Response.json({ error: "public_forms_off", message: "Other locale" }, { status: 403 });
      }
      return Response.json({ ok: true });
    });
    const check = vi.fn();
    releases.push(watchPolicyAccess(vi.fn(), check));
    startPolicySession("alice", false);
    track("one");
    await waitForClientPolicy();
    const path = "/buttons/public-link";
    await expect(api(path, { method: "PUT" })).rejects.toMatchObject({ status: 403, code: "public_forms_off", message: t("policy.publicFormsOff") });
    await waitForClientPolicy();
    expect(workspacePolicy("one")?.features.publicForms).toBe(false);
    expect(check).toHaveBeenCalledOnce();
    await expect(api(path, { method: "DELETE" })).resolves.toEqual({ ok: true });
  });

  // The current answer for anything unavailable, then the codes older servers gave with the same status.
  it.each([
    ["/forms/token", "GET", "not_found"],
    ["/forms/token", "POST", "not_found"],
    ["/public/token", "GET", "not_found"],
    ["/public/token/pages/one", "GET", "not_found"],
    ["/public/token/unlock", "POST", "not_found"],
    ["/forms/token", "GET", "public_forms_off"],
    ["/forms/token", "POST", "public_forms_off"],
    ["/public/token", "GET", "public_links_off"],
  ])("keeps the anonymous refusal of %s (%s, %s) generic and does not refresh private policy", async (path, method, error) => {
    const lost = vi.fn();
    const check = vi.fn();
    releases.push(watchPolicyAccess(lost, check));
    fetchMock.mockImplementation(async (url) => (url === me ? snapshot() : Response.json({ error, message: "Unavailable" }, { status: 404 })));
    startPolicySession("alice", false);
    await waitForClientPolicy();
    await expect(api(path, { method })).rejects.toMatchObject({ status: 404, code: error, message: "Unavailable" });
    await waitForClientPolicy();
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([me, `/api${path}`]);
    expect(lost).not.toHaveBeenCalled();
    expect(check).not.toHaveBeenCalled();
  });

  it("returns a localized storage refusal from a multipart PDF upload and allows a retry with the same file and key", async () => {
    let status = 413;
    const sent: { file: FormDataEntryValue | null; key?: string }[] = [];
    class UploadRequest {
      status = status;
      response = status === 413 ? { error: "storage_limit", message: "Other locale" } : { page: { id: "pdf" }, body: {} };
      upload = {};
      onload?: () => void;
      onloadend?: () => void;
      key?: string;
      open() {}
      getResponseHeader() {
        return null;
      }
      setRequestHeader(_header: string, value: string) {
        this.key = value;
      }
      send(data: FormData) {
        sent.push({ file: data.get("file"), key: this.key });
        queueMicrotask(() => {
          this.onload?.();
          this.onloadend?.();
        });
      }
    }
    vi.stubGlobal("XMLHttpRequest", UploadRequest);
    const file = new File(["pdf"], "example.pdf", { type: "application/pdf" });
    const input = { file, workspaceId: "one", idempotencyKey: "same-attempt" };
    await expect(createFilePage(input)).rejects.toMatchObject({ code: "storage_limit", message: t("policy.storageLimit") });
    status = 201;
    await expect(createFilePage(input)).resolves.toMatchObject({ page: { id: "pdf" } });
    expect(sent).toHaveLength(2);
    for (const upload of sent) {
      expect(upload.key).toBe(input.idempotencyKey);
      expect(await (upload.file as File).text()).toBe(await file.text());
    }
  });

  it("honors both rate-limit hints without blocking ordinary text writes", async () => {
    const now = 1_800_000_000_000;
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    try {
      fetchMock.mockResolvedValueOnce(
        Response.json(
          { error: "too_many_requests", retryAfterSeconds: 30 },
          {
            status: 429,
            headers: { "Retry-After": new Date(now + 60_000).toUTCString() },
          },
        ),
      );
      const path = "/plugins/assistant/request";
      await expect(api(path, { method: "POST" })).rejects.toMatchObject({ retryAt: now + 60_000 });
      await expect(api(path, { method: "POST" })).rejects.toMatchObject({ retryAt: now + 60_000 });
      expect(fetchMock).toHaveBeenCalledTimes(1);

      fetchMock.mockImplementation(async () => Response.json({ ok: true }));
      await expect(api("/pages/one", { method: "PATCH" })).resolves.toEqual({ ok: true });
      clock.mockReturnValue(now + 60_000);
      await expect(api(path, { method: "POST" })).resolves.toEqual({ ok: true });
      expect(retryDeadline("5", 10, now)).toBe(now + 10_000);
      expect(retryDeadline("invalid", -1, now)).toBeUndefined();
    } finally {
      clock.mockRestore();
    }
  });
});
