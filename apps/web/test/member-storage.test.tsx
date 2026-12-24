import { LOCALES, setLocaleResolver, t, type MemberStorage } from "@nibloft/shared";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ImageUploadError } from "../src/components/ImageUpload";
import { formatStorage, StorageFigures } from "../src/components/YourStorage";
import { api, checkStorageRetry, clearApiCooldowns, createFilePage } from "../src/lib/api";
import {
  cancelClientPolicyReads,
  endPolicySession,
  memberStorage,
  policyMessage,
  refreshClientPolicy,
  startPolicySession,
  storageChanged,
  suspendWorkspacePluginPolicies,
  trackWorkspacePolicy,
  waitForClientPolicy,
  watchMemberStorage,
  workspacePolicy,
} from "../src/lib/client-policy";
import { uploadCustomIcon } from "../src/lib/custom-icons";
import { createImageUpload, uploadImage } from "../src/lib/image-upload";
import { changingSession } from "../src/lib/session-change";
import { sharedStorageLimitReason, storageLimitMessage } from "../src/lib/storage-limit";
import type { SurfaceStatus, SurfaceStore } from "../src/surface/store";
import { retryRefusedDrawings, StorageLimitNotice } from "../src/surface/StorageLimitNotice";

const MB = 1024 ** 2;
const figures: MemberStorage = { allocationBytes: 10 * MB, usedBytes: 2 * MB, reservedBytes: MB, availableBytes: 7 * MB };
const me = "/api/auth/me/policy";
const policyPath = (id: string) => `/api/auth/workspaces/${id}/policy`;
const policy = (storage?: unknown) =>
  Response.json({ revision: 1, instanceRevision: 1, limits: {}, features: {}, storage: { usedBytes: 1, reservedBytes: 0 }, memberStorage: storage });

const fetchMock = vi.fn<typeof fetch>();
const reads = (id = "team") => fetchMock.mock.calls.filter(([url]) => url === policyPath(id)).length;
const releases: (() => void)[] = [];
let network: { onLine: boolean };
let page: { visibilityState: string };
let kept: Map<string, string>;

/** Holds every read of a space's policy until the test answers it. */
function holdReads() {
  const held: ((response: Response) => void)[] = [];
  fetchMock.mockImplementation(async (url) => (url === me ? policy() : new Promise<Response>((resolve) => held.push(resolve))));
  return held;
}

/** Opens the figures with what the server says about them: undefined for one that says nothing. */
async function show(storage: unknown) {
  fetchMock.mockImplementation(async (url) => (url === me ? policy() : policy(storage)));
  startPolicySession("alice", false);
  releases.push(watchMemberStorage("team"));
  await waitForClientPolicy();
}

beforeEach(() => {
  network = { onLine: true };
  page = { visibilityState: "visible" };
  kept = new Map();
  vi.stubGlobal("window", new EventTarget());
  vi.stubGlobal("document", page);
  vi.stubGlobal("navigator", network);
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => kept.get(key) ?? null,
    setItem: (key: string, value: string) => kept.set(key, value),
    removeItem: (key: string) => kept.delete(key),
  });
  vi.stubGlobal("fetch", fetchMock);
  fetchMock.mockReset();
  clearApiCooldowns();
});

afterEach(() => {
  releases.splice(0).forEach((release) => release());
  endPolicySession();
  setLocaleResolver(() => "en");
  vi.unstubAllGlobals();
});

describe("a member's storage figures", () => {
  const render = (patch: Partial<MemberStorage> = {}, adding?: number) =>
    renderToStaticMarkup(<StorageFigures storage={{ ...figures, ...patch }} adding={adding} />);

  it("shows what is used, set aside, being uploaded and available", () => {
    const html = render();
    for (const bytes of [2 * MB, 10 * MB, MB, 7 * MB]) expect(html).toContain(`>${formatStorage(bytes)}<`);
    expect(html).toContain(t("policy.storage.uploading"));
    expect(html).toContain(t("policy.storage.advice"));
    expect(formatStorage(5 * 1024 * MB)).toBe("5 GB");
    expect(formatStorage(1.5 * MB)).toBe("1.5 MB");
  });

  it("tells an allocation of nothing from no allocation, and nothing available from no limit", () => {
    const zero = render({ allocationBytes: 0, usedBytes: 0, reservedBytes: 0, availableBytes: 0 });
    expect(zero).toContain(t("policy.storage.zeroHelp"));
    expect(zero).not.toContain(t("policy.storage.sharedHelp"));
    expect(zero).not.toContain(t("policy.storage.notAllocated"));

    const unlimited = render({ allocationBytes: null, availableBytes: null });
    expect(unlimited).toContain(`>${t("policy.storage.notAllocated")}<`);
    expect(unlimited).toContain(`>${t("policy.storage.noLimit")}<`);
    expect(unlimited).toContain(t("policy.storage.sharedHelp"));
    expect(unlimited).not.toContain(t("policy.storage.zeroHelp"));
    expect(unlimited).not.toContain(t("policy.storage.fullHelp"));

    const full = render({ allocationBytes: null, availableBytes: 0 });
    expect(full).toContain(t("policy.storage.sharedHelp"));
    expect(full).toContain(t("policy.storage.fullHelp"));
    expect(full).not.toContain(t("policy.storage.noLimit"));
  });

  it("explains an allocation that was lowered below what is already used", () => {
    const html = render({ allocationBytes: MB, availableBytes: 0 });
    expect(html).toContain(t("policy.storage.overHelp"));
    expect(html).not.toContain(t("policy.storage.fullHelp"));
  });

  it("only advises about a selection that seems not to fit", () => {
    const warning = (bytes: number) => t("policy.storage.mayNotFit", { size: formatStorage(bytes) });
    expect(render({}, 8 * MB)).toContain(warning(8 * MB));
    expect(render({}, 7 * MB)).not.toContain(warning(7 * MB));
    expect(render({ allocationBytes: null, availableBytes: null }, 8 * MB)).not.toContain(warning(8 * MB));
  });

  it("shows no figures while they are being read again", () => {
    const html = renderToStaticMarkup(<StorageFigures storage="checking" layout="section" />);
    expect(html).toContain(t("policy.storage.checking"));
    expect(html).not.toContain("<dl");
  });
});

describe("reading a member's storage", () => {
  it("keeps only the person's own figures, in memory and apart from the policy", async () => {
    await show({ ...figures, members: [{ name: "Someone else", usedBytes: 987_654 }] });
    expect(memberStorage("team")).toEqual(figures);
    expect(workspacePolicy("team")).toBeDefined();
    expect(workspacePolicy("team")).not.toHaveProperty("memberStorage");
    expect([...kept.values()].join()).not.toMatch(/usedBytes|987654|Someone else/);
  });

  it.each([
    ["an older server", undefined],
    ["null", null],
    ["a missing figure", { allocationBytes: 1, usedBytes: 1, availableBytes: 1 }],
    ["a negative figure", { ...figures, usedBytes: -1 }],
    ["a fraction", { ...figures, availableBytes: 0.5 }],
    ["text", { ...figures, allocationBytes: "10" }],
  ])("shows nothing for %s and still accepts the policy", async (_name, value) => {
    await show(value);
    expect(memberStorage("team")).toBeUndefined();
    expect(workspacePolicy("team")).toBeDefined();
  });

  it("keeps and requests nothing while no figures are shown", async () => {
    fetchMock.mockImplementation(async (url) => (url === me ? policy() : policy(figures)));
    startPolicySession("alice", false);
    releases.push(trackWorkspacePolicy("team"));
    await waitForClientPolicy();
    expect(memberStorage("team")).toBeUndefined();
    await storageChanged();
    expect(reads()).toBe(1);

    const hide = watchMemberStorage("team");
    await vi.waitFor(() => expect(memberStorage("team")).toEqual(figures));
    expect(reads()).toBe(2);
    hide();
    expect(memberStorage("team")).toBeUndefined();
    await storageChanged();
    window.dispatchEvent(new Event("focus"));
    await waitForClientPolicy();
    expect(reads()).toBe(2);
  });

  it("asks nothing for guests", async () => {
    startPolicySession("guest", true);
    releases.push(watchMemberStorage("team"));
    await storageChanged();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(memberStorage("team")).toBeUndefined();
  });

  it("withdraws the figures as soon as something changed and ignores a reply that began before", async () => {
    await show(figures);
    const held = holdReads();
    const first = storageChanged();
    expect(memberStorage("team")).toBe("checking");
    await vi.waitFor(() => expect(held).toHaveLength(1));

    const second = storageChanged();
    held[0]!(policy(figures));
    await vi.waitFor(() => expect(held).toHaveLength(2));
    expect(memberStorage("team")).toBe("checking");
    held[1]!(policy({ ...figures, usedBytes: 3 * MB }));
    await Promise.all([first, second]);
    expect(memberStorage("team")).toMatchObject({ usedBytes: 3 * MB });
  });

  it("drops the figures when the new read fails, without losing the policy", async () => {
    await show(figures);
    fetchMock.mockRejectedValue(new TypeError("disconnected"));
    await storageChanged();
    expect(memberStorage("team")).toBeUndefined();
    expect(workspacePolicy("team")).toBeDefined();
  });

  it("shows nothing offline and doesn't bring the old figures back on reconnect", async () => {
    await show(figures);
    network.onLine = false;
    expect(memberStorage("team")).toBeUndefined();
    const before = fetchMock.mock.calls.length;
    await storageChanged();
    expect(fetchMock).toHaveBeenCalledTimes(before);
    network.onLine = true;
    expect(memberStorage("team")).toBeUndefined();

    fetchMock.mockImplementation(async (url) => (url === me ? policy() : policy({ ...figures, usedBytes: 4 * MB })));
    await refreshClientPolicy();
    expect(memberStorage("team")).toMatchObject({ usedBytes: 4 * MB });
    // The server can also go away while the device keeps its network.
    suspendWorkspacePluginPolicies();
    expect(memberStorage("team")).toBeUndefined();
  });

  it("reads again when the person comes back to the window or the app", async () => {
    await show(figures);
    expect(reads()).toBe(1);
    page.visibilityState = "hidden";
    window.dispatchEvent(new Event("focus"));
    expect(memberStorage("team")).toEqual(figures);
    page.visibilityState = "visible";
    window.dispatchEvent(new Event("focus"));
    expect(memberStorage("team")).toBe("checking");
    await waitForClientPolicy();
    expect(reads()).toBe(2);

    cancelClientPolicyReads();
    expect(memberStorage("team")).toBe("checking");
    await refreshClientPolicy();
    expect(memberStorage("team")).toEqual(figures);
  });

  it("ignores a late reply for the space that was shown before", async () => {
    const held = holdReads();
    startPolicySession("alice", false);
    const leave = watchMemberStorage("one");
    await vi.waitFor(() => expect(held).toHaveLength(1));
    leave();
    releases.push(watchMemberStorage("two"));
    await vi.waitFor(() => expect(held).toHaveLength(2));
    held[0]!(policy(figures));
    held[1]!(policy({ ...figures, usedBytes: 5 * MB }));
    await waitForClientPolicy();
    expect(memberStorage("one")).toBeUndefined();
    expect(memberStorage("two")).toMatchObject({ usedBytes: 5 * MB });
  });

  it("never shows one account's figures to the next", async () => {
    await show(figures);
    const held = holdReads();
    void storageChanged();
    await vi.waitFor(() => expect(held).toHaveLength(1));
    await changingSession(async () => {});
    expect(memberStorage("team")).toBeUndefined();
    startPolicySession("bob", false);
    expect(memberStorage("team")).toBeUndefined();
    await vi.waitFor(() => expect(held).toHaveLength(2));
    held[0]!(policy(figures));
    held[1]!(policy({ ...figures, usedBytes: 6 * MB }));
    await waitForClientPolicy();
    expect(memberStorage("team")).toMatchObject({ usedBytes: 6 * MB });
  });

  it("drops the figures when the space is no longer available and stops asking", async () => {
    await show(figures);
    fetchMock.mockImplementation(async (url) => (url === me ? policy() : Response.json({ error: "not_found" }, { status: 404 })));
    await refreshClientPolicy();
    expect(memberStorage("team")).toBeUndefined();
    const before = reads();
    await storageChanged();
    expect(reads()).toBe(before);
  });

  it.each([
    ["POST", "/pages/one/move", true],
    ["POST", "/pages/one/duplicate", true],
    ["POST", "/databases/one/rows/two/duplicate", true],
    ["DELETE", "/pages/one/permanent", true],
    ["DELETE", "/workspaces/team/content", true],
    ["PATCH", "/pages/one", false],
    ["DELETE", "/pages/one", false],
  ])("%s %s reads the figures again: %s", async (method, path, again) => {
    await show(figures);
    fetchMock.mockImplementation(async (url) => {
      if (url === me) return policy();
      return url === policyPath("team") ? policy(figures) : Response.json({ ok: true });
    });
    await api(path, { method });
    await waitForClientPolicy();
    expect(reads()).toBe(again ? 2 : 1);
    expect(memberStorage("team")).toEqual(figures);
  });
});

describe("retrying what storage refused", () => {
  const unreachable = { code: "offline", message: t("offline.unavailable") };
  const gone = () => Response.json({ error: "not_found" }, { status: 404 });

  it("waits for a read of that space that began with the retry, and asks once", async () => {
    await show(figures);
    const held = holdReads();
    void storageChanged();
    await vi.waitFor(() => expect(held).toHaveLength(1));
    const accountReads = fetchMock.mock.calls.filter(([url]) => url === me).length;
    let ready = false;
    const retry = checkStorageRetry("team").then(() => (ready = true));
    await vi.waitFor(() => expect(held).toHaveLength(2));
    expect(memberStorage("team")).toBe("checking");
    held[0]!(policy(figures));
    await new Promise((resolve) => setTimeout(resolve));
    expect(ready).toBe(false);

    // Full is still an answer: the server decides about the upload itself.
    held[1]!(policy({ ...figures, availableBytes: 0 }));
    await retry;
    expect(memberStorage("team")).toMatchObject({ availableBytes: 0 });
    expect(held).toHaveLength(2);
    expect(fetchMock.mock.calls.filter(([url]) => url === me)).toHaveLength(accountReads);
  });

  it("allows a retry in a space whose figures aren't shown", async () => {
    fetchMock.mockImplementation(async () => policy());
    startPolicySession("alice", false);
    await waitForClientPolicy();
    await checkStorageRetry("team");
    expect(reads()).toBe(1);
    expect(memberStorage("team")).toBeUndefined();
  });

  it.each([
    ["the connection fails", () => Promise.reject(new TypeError("disconnected"))],
    ["the server fails", async () => Response.json({ error: "internal" }, { status: 500 })],
    ["the answer is a saved copy", async () => new Response(policy(figures).body, { headers: { "x-nibloft-offline": "1" } })],
  ])("stops when %s, without old figures", async (_name, answer) => {
    await show(figures);
    fetchMock.mockImplementation(answer);
    await expect(checkStorageRetry("team")).rejects.toMatchObject(unreachable);
    expect(reads()).toBe(2);
    expect(memberStorage("team")).toBeUndefined();
  });

  it("stops offline without a request", async () => {
    await show(figures);
    network.onLine = false;
    await expect(checkStorageRetry("team")).rejects.toMatchObject(unreachable);
    expect(reads()).toBe(1);
  });

  it("stops when the person left the team or another account signed in", async () => {
    await show(figures);
    fetchMock.mockImplementation(async (url) => (url === me ? policy() : gone()));
    await expect(checkStorageRetry("team")).rejects.toMatchObject({ code: "forbidden" });
    expect(memberStorage("team")).toBeUndefined();

    endPolicySession();
    kept.clear();
    await show(figures);
    const held = holdReads();
    const retry = expect(checkStorageRetry("team")).rejects.toMatchObject({ code: "forbidden" });
    await vi.waitFor(() => expect(held).toHaveLength(1));
    await changingSession(async () => {});
    held[0]!(policy(figures));
    await retry;
    expect(memberStorage("team")).toBeUndefined();
  });

  it("leaves guests and page shares, who can't read a policy, to the check of the page", async () => {
    startPolicySession("guest", true);
    await checkStorageRetry("team");
    expect(fetchMock).not.toHaveBeenCalled();

    fetchMock.mockImplementation(async (url) => (url === me ? policy() : gone()));
    startPolicySession("alice", false);
    releases.push(trackWorkspacePolicy("team"));
    await waitForClientPolicy();
    const before = reads();
    await checkStorageRetry("team", true);
    expect(reads()).toBe(before);
  });

  it("allows no retry into a space the person can't read, unless a page of it is shared with them", async () => {
    await show(figures);
    fetchMock.mockImplementation(async (url) => (url === me ? policy() : gone()));
    await expect(checkStorageRetry("team", true)).rejects.toMatchObject({ code: "forbidden" });
    // Known by now, and still refused for an import or a new page in the space itself.
    await expect(checkStorageRetry("team")).rejects.toMatchObject({ code: "forbidden" });
    await checkStorageRetry("team", true);

    // Access that came back counts as soon as the server confirms it.
    fetchMock.mockImplementation(async (url) => (url === me ? policy() : policy(figures)));
    await checkStorageRetry("team");
  });

  it("allows no retry in a tab that hasn't noticed yet that the session changed", async () => {
    await show(figures);
    const before = fetchMock.mock.calls.length;
    // Another tab signed someone else in, and its storage event is still on the way.
    kept.set("nibloft-session-change", "another-session");
    await expect(checkStorageRetry("team")).rejects.toMatchObject({ code: "forbidden" });
    await expect(checkStorageRetry()).rejects.toMatchObject({ code: "forbidden" });
    expect(fetchMock).toHaveBeenCalledTimes(before);
  });

  it("queues refused drawings again only after that read", async () => {
    await show(figures);
    const before: number[] = [];
    const store = { retryStorageRefusals: vi.fn(async () => void before.push(reads())) } as unknown as SurfaceStore;
    await retryRefusedDrawings(store, "team");
    expect(before).toEqual([2]);
    fetchMock.mockImplementation(async (url) => (url === me ? policy() : gone()));
    await expect(retryRefusedDrawings(store, "team")).rejects.toMatchObject({ code: "forbidden" });
    expect(before).toEqual([2]);
  });

  describe("for a custom icon", () => {
    const image = new File(["image"], "logo.png", { type: "image/png" });
    const icon = { id: "icon", name: "logo", url: "/api/icons/icon/image", canDelete: true };
    const refusal = () => Response.json({ error: "storage_limit", message: "Other locale", reason: "instance_limit" }, { status: 413 });
    const urls = () => fetchMock.mock.calls.map(([url]) => url);

    it("explains the refusal, then reads the person's own policy before it sends the image again", async () => {
      fetchMock.mockImplementation(async (url) => (url === me ? policy() : refusal()));
      startPolicySession("alice", false);
      await waitForClientPolicy();
      await expect(uploadCustomIcon(image)).rejects.toMatchObject({ code: "storage_limit", message: t("policy.storage.instanceLimit") });
      await waitForClientPolicy();

      fetchMock.mockClear();
      fetchMock.mockRejectedValue(new TypeError("disconnected"));
      await expect(uploadCustomIcon(image, true)).rejects.toMatchObject(unreachable);
      expect(urls()).toEqual([me]);

      fetchMock.mockClear();
      fetchMock.mockImplementation(async (url) => (url === me ? policy() : Response.json({ icon })));
      await expect(uploadCustomIcon(image, true)).resolves.toEqual(icon);
      expect(urls()).toEqual([me, "/api/icons"]);
    });

    it("doesn't give one account the answer for another, or send an image that is too large", async () => {
      let answer!: (response: Response) => void;
      fetchMock.mockImplementation(async (url) => (url === me ? policy() : new Promise<Response>((resolve) => (answer = resolve))));
      startPolicySession("alice", false);
      await waitForClientPolicy();
      const upload = expect(uploadCustomIcon(image)).rejects.toMatchObject({ code: "unauthorized" });
      await vi.waitFor(() => expect(answer).toBeDefined());
      await changingSession(async () => {});
      answer(refusal());
      await upload;

      fetchMock.mockClear();
      await expect(uploadCustomIcon(new File([new Uint8Array(MB + 1)], "large.png"))).rejects.toMatchObject({ message: t("error.iconTooLarge") });
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });

  describe.each(["/auth/me/avatar", "/admin/branding/logo"])("for the image of %s", (path) => {
    const image = new File(["image"], "photo.png", { type: "image/png" });
    const refusal = () => Response.json({ error: "storage_limit", message: "Other locale", reason: "instance_limit" }, { status: 413 });
    const urls = () => fetchMock.mock.calls.map(([url]) => url);
    const saved = vi.fn();
    const send = async (file: File, retry: boolean) => saved(await uploadImage(path, file, retry));
    const signIn = async (answer: () => Promise<Response>) => {
      fetchMock.mockImplementation(async (url) => (url === me ? policy() : answer()));
      startPolicySession("alice", false);
      await waitForClientPolicy();
      fetchMock.mockClear();
    };
    beforeEach(() => void saved.mockReset());

    it("keeps a refused image until the person sends it again, after a read of their policy", async () => {
      await signIn(async () => refusal());
      const images = createImageUpload();
      await images.upload(image, send);
      await waitForClientPolicy();
      expect(images.getState()).toMatchObject({ busy: false, refused: image, error: { code: "storage_limit", message: t("policy.storage.instanceLimit") } });
      const notice = () => renderToStaticMarkup(<ImageUploadError {...images.getState()} retry={async () => {}} />);
      expect(notice()).toContain(t("surfaceSync.retry"));
      expect(urls().filter((url) => url === `/api${path}`)).toHaveLength(1);

      fetchMock.mockClear();
      fetchMock.mockRejectedValue(new TypeError("disconnected"));
      await images.upload(images.getState().refused!, send);
      expect(urls()).toEqual([me]);
      expect(images.getState()).toMatchObject({ refused: image, error: unreachable });

      fetchMock.mockClear();
      fetchMock.mockImplementation(async (url) => (url === me ? policy() : Response.json({ saved: true })));
      await images.upload(images.getState().refused!, send);
      expect(urls()).toEqual([me, `/api${path}`]);
      expect(saved).toHaveBeenCalledExactlyOnceWith({ saved: true });
      expect(images.getState()).toEqual({ busy: false, error: null, refused: null });
    });

    it("offers no retry for an image refused for another reason", async () => {
      await signIn(async () => Response.json({ error: "bad_image", message: "Not an image" }, { status: 400 }));
      const images = createImageUpload();
      await images.upload(image, send);
      expect(images.getState()).toMatchObject({ refused: null, error: { message: "Not an image" } });
      expect(renderToStaticMarkup(<ImageUploadError {...images.getState()} retry={async () => {}} />)).not.toContain("<button");
    });

    it("gives neither the image nor its answer to the next account", async () => {
      let answer!: (response: Response) => void;
      await signIn(() => new Promise<Response>((resolve) => (answer = resolve)));
      const images = createImageUpload();
      const upload = images.upload(image, send);
      await vi.waitFor(() => expect(answer).toBeDefined());
      await changingSession(async () => {});
      images.reset();
      answer(Response.json({ user: { id: "alice" } }));
      await upload;
      expect(saved).not.toHaveBeenCalled();
      expect(images.getState()).toEqual({ busy: false, error: null, refused: null });

      // The picker was open while the session changed, and the page it belonged to is gone.
      const left = createImageUpload();
      await changingSession(async () => {});
      fetchMock.mockClear();
      await left.upload(image, send);
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });
});

describe("the reason of a storage refusal", () => {
  const reasons = ["member_allocation", "reserved_for_members", "pool_limit", "instance_limit"] as const;

  it.each(LOCALES)("has its own message in %s, and the general one when missing or unknown", (locale) => {
    setLocaleResolver(() => locale);
    const general = t("policy.storageLimit");
    expect(new Set([general, ...reasons.map(storageLimitMessage)]).size).toBe(reasons.length + 1);
    for (const other of [undefined, null, "", "future_limit", "toString", 3, {}]) expect(storageLimitMessage(other)).toBe(general);
    expect(policyMessage("storage_limit", "pool_limit")).toBe(t("policy.storage.poolLimit"));
    expect(policyMessage("storage_limit")).toBe(general);
  });

  it("names a reason for several refusals only when it is the same for all", () => {
    expect(sharedStorageLimitReason(["pool_limit", "pool_limit"])).toBe("pool_limit");
    expect(sharedStorageLimitReason(["pool_limit", "member_allocation"])).toBeUndefined();
    expect(sharedStorageLimitReason(["pool_limit", undefined])).toBeUndefined();
    expect(sharedStorageLimitReason([])).toBeUndefined();
  });

  it("isn't shown to someone who may not see the owner's totals now, even when it was kept with a draft", async () => {
    const status = { state: "conflict", pending: 0, storageRefused: true, storageReason: "pool_limit" } as SurfaceStatus;
    const notice = () => renderToStaticMarkup(<StorageLimitNotice store={{} as SurfaceStore} status={status} workspaceId="team" />);
    await show(figures);
    expect(notice()).toContain(t("policy.storage.poolLimit"));

    const withoutTotals = { ...(await policy().json()), storage: null };
    fetchMock.mockImplementation(async (url) => (url === me ? policy() : Response.json(withoutTotals)));
    await refreshClientPolicy();
    expect(notice()).toContain(t("policy.storageLimit"));
    expect(notice()).not.toContain(t("policy.storage.poolLimit"));

    fetchMock.mockImplementation(async (url) => (url === me ? policy() : Response.json({ error: "not_found" }, { status: 404 })));
    await refreshClientPolicy();
    expect(notice()).not.toContain(t("policy.storage.poolLimit"));
  });

  it("reaches the person with the refusal, which also reads the figures again", async () => {
    await show(figures);
    fetchMock.mockImplementation(async (url) => {
      if (url === me) return policy();
      if (url === policyPath("team")) return policy({ ...figures, availableBytes: 0 });
      return Response.json({ error: "storage_limit", message: "Other locale", reason: "member_allocation" }, { status: 413 });
    });
    await expect(api("/pages/one/duplicate", { method: "POST" })).rejects.toMatchObject({
      code: "storage_limit",
      reason: "member_allocation",
      message: t("policy.storage.memberAllocation"),
    });
    await waitForClientPolicy();
    expect(reads()).toBe(2);
    expect(memberStorage("team")).toMatchObject({ availableBytes: 0 });
  });

  it("isn't taken from public pages, where the visitor has no storage", async () => {
    fetchMock.mockImplementation(async () => Response.json({ error: "storage_limit", message: "Try later", reason: "pool_limit" }, { status: 413 }));
    const refused: unknown = await api("/forms/one", { method: "POST" }).catch((error: unknown) => error);
    expect(refused).toMatchObject({ code: "storage_limit", message: "Try later" });
    expect((refused as { reason?: string }).reason).toBeUndefined();
  });

  it.each([
    ["reserved_for_members", "reserved_for_members", "policy.storage.reservedForMembers"],
    ["future_limit", undefined, "policy.storageLimit"],
  ] as const)("explains %s for a refused PDF upload", async (sent, reason, message) => {
    class RefusedUpload {
      status = 413;
      response = { error: "storage_limit", message: "Other locale", reason: sent };
      upload = {};
      onload?: () => void;
      onloadend?: () => void;
      open() {}
      setRequestHeader() {}
      getResponseHeader() {
        return null;
      }
      send() {
        queueMicrotask(() => {
          this.onload?.();
          this.onloadend?.();
        });
      }
    }
    vi.stubGlobal("XMLHttpRequest", RefusedUpload);
    const refused: unknown = await createFilePage({ file: new File(["pdf"], "example.pdf"), workspaceId: "team", idempotencyKey: "one" }).catch(
      (error: unknown) => error,
    );
    expect(refused).toMatchObject({ code: "storage_limit", message: t(message) });
    expect((refused as { reason?: string }).reason).toBe(reason);
  });
});
