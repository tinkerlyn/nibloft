import { QueryClient, QueryClientProvider, QueryObserver } from "@tanstack/react-query";
import { LOCALES, setLocaleResolver, t, type DatabaseData } from "@nibloft/shared";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DatabaseTable } from "../src/database/DatabaseTable";
import { PublicDatabase } from "../src/database/DatabaseBlockView";
import { databaseQuery, dbKey } from "../src/database/hooks";
import { ReadState } from "../src/database/ReadState";
import { api, ApiError, clearApiCooldowns } from "../src/lib/api";
import { busyRetry, isLost, pollingAfter } from "../src/lib/busy-read";

// Rendered as text, where React wants a second way to read what changes outside it.
vi.mock("react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react")>()),
  useSyncExternalStore: (_subscribe: unknown, read: () => unknown) => read(),
}));
vi.mock("../src/lib/branding", () => ({}));
vi.mock("../src/lib/mobile", () => ({ useIsMobile: () => false }));
vi.mock("../src/lib/print", () => ({ usePrinting: () => false }));
vi.mock("../src/lib/session", () => ({ useSession: () => ({ user: null }), getSessionUser: () => null }));
vi.mock("../src/plugins/registry", () => ({ usePluginPropertyTypes: () => [] }));
vi.mock("../src/plugins/resourceScope", async () => ({
  DatabasePluginWorkspace: (await import("react")).createContext(undefined),
  usePluginResourceWorkspace: () => undefined,
}));

const data = {
  id: "db",
  title: "Roadmap",
  icon: null,
  role: "viewer",
  locked: false,
  properties: [{ id: "name", name: "Name", type: "title", config: {}, position: 0 }],
  views: [{ id: "v", name: "All", type: "table", config: {}, position: 0 }],
  rows: [{ id: "a", title: "First row", pageType: "document", icon: null, values: { name: "First row" }, cover: null, coverPosition: 0, createdAt: "", updatedAt: "", createdBy: null }],
  people: {},
  related: {},
  rollupTargets: {},
  templates: [],
  defaultTemplateId: null,
} as unknown as DatabaseData;
const publicKey = ["public", "token", "database", "db", null, null];

const refused = (status: number, seconds?: number) =>
  Response.json(
    { error: status === 429 ? "too_many_requests" : status === 422 ? "formulas_too_long" : "try_again", message: `Said by the server (${status}).` },
    { status, headers: seconds === undefined ? {} : { "retry-after": String(seconds) } },
  );
const fetchMock = vi.fn<typeof fetch>();
let qc: QueryClient;
const watching: (() => void)[] = [];

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(Math, "random").mockReturnValue(0.5);
  vi.stubGlobal("fetch", fetchMock);
  vi.stubGlobal("document", { querySelector: () => null, visibilityState: "visible" });
  qc = new QueryClient({ defaultOptions: { queries: { retry: false, networkMode: "always", retryOnMount: false, refetchOnMount: false } } });
  clearApiCooldowns();
});
afterEach(() => {
  for (const stop of watching.splice(0)) stop();
  qc.clear();
  fetchMock.mockReset();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const html = (node: ReactElement) =>
  renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <MemoryRouter>{node}</MemoryRouter>
    </QueryClientProvider>,
  );
/** Reads the way the visitor's page does. */
const watchPublic = () => {
  const observer = new QueryObserver(qc, { queryKey: publicKey, queryFn: () => api("/public/token/databases/db"), ...busyRetry });
  watching.push(observer.subscribe(() => {}));
  return observer;
};
const signedIn = () => html(<DatabaseTable id="db" />);
const visitor = () => html(<PublicDatabase id="db" token="token" />);
/** What a query has after a failure, over `data` or without any. */
function failed(queryKey: readonly unknown[], error: Error, before?: DatabaseData) {
  const query = qc.getQueryCache().build(qc, { queryKey });
  query.setState({ data: before, dataUpdatedAt: before ? Date.now() : 0, status: "error", error, fetchFailureReason: error, fetchStatus: "idle", errorUpdatedAt: Date.now() });
}

describe("a database a busy server refuses", () => {
  it.each([429, 503])("is asked for three more times after %i, each time later and never before the time the server names", async (status) => {
    const start = Date.now();
    const at: number[] = [];
    fetchMock.mockImplementation(async () => (at.push(Date.now() - start), refused(status, 5)));
    const observer = watchPublic();
    await vi.advanceTimersByTimeAsync(6900);
    expect(at).toHaveLength(1);
    // Until then the page says that it loads, and why it takes so long.
    expect(observer.getCurrentResult()).toMatchObject({ isPending: true, failureReason: { message: `Said by the server (${status}).` } });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(at).toEqual([0, 7000, 16_000, 29_000]);
    expect(observer.getCurrentResult()).toMatchObject({ isPending: false, error: { status } });
  });

  it("shows as soon as one of the tries is answered", async () => {
    fetchMock.mockImplementationOnce(async () => refused(503, 1)).mockImplementation(async () => Response.json({ database: data }));
    const observer = watchPublic();
    await vi.advanceTimersByTimeAsync(3100);
    expect(observer.getCurrentResult()).toMatchObject({ isSuccess: true, failureReason: null });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("isn't asked for by itself when that can't help, or only after a long time", () => {
    expect(busyRetry.retry(0, new ApiError(422, "formulas_too_long", ""))).toBe(false);
    expect(busyRetry.retry(0, new ApiError(404, "not_found", ""))).toBe(false);
    expect(busyRetry.retry(0, new ApiError(500, "internal", ""))).toBe(false);
    expect(busyRetry.retry(0, new ApiError(429, "too_many_requests", "", Date.now() + 3_600_000))).toBe(false);
  });

  it("is asked for changes less often after a refusal, and not at all while nothing of it shows", () => {
    const error = new ApiError(503, "try_again", "");
    expect(pollingAfter(5000, { error, data })).toBe(60_000);
    expect(pollingAfter(5000, { error, data: undefined })).toBe(false);
    expect(pollingAfter(5000, { error: null, data })).toBe(5000);
    expect(pollingAfter(5000, { error: new ApiError(404, "not_found", ""), data: undefined })).toBe(5000);
  });

  it("is read that way by the app's own views", () => {
    expect(databaseQuery("db")).toMatchObject(busyRetry);
  });
});

describe.each([
  ["someone signed in", signedIn, dbKey("db")],
  ["a visitor", visitor, publicKey],
] as const)("%s", (who, screen, key) => {
  it("sees that it loads", () => {
    expect(screen()).toContain('data-read-state="loading"');
    expect(screen()).toContain("nt-skeleton");
  });

  it.each([422, 429, 503])("is told what the server says after %i, with a button to ask again", (status) => {
    failed(key, new ApiError(status, "x", "Said by the server."));
    const shown = screen();
    expect(shown).toContain("Said by the server.");
    expect(shown).toContain(t("common.tryAgain"));
    expect(shown).not.toContain(t("database.notFound"));
  });

  it.each([0, 422, 429, 500, 503])("keeps the rows on screen when reading them again fails (%i)", (status) => {
    failed(key, new ApiError(status, "x", "Said by the server."), data);
    expect(screen()).toContain("First row");
    expect(screen()).not.toContain("Said by the server.");
  });

  it("is not told that a missing database is busy", () => {
    failed(key, new ApiError(404, "not_found", "Said by the server."));
    expect(screen()).not.toContain(t("common.tryAgain"));
    expect(screen().includes(t("database.notFound"))).toBe(who !== "a visitor");
  });
});

it("takes the rows off the screen when they aren't shared any more", () => {
  for (const status of [401, 403, 404, 410]) expect(isLost(new ApiError(status, "x", ""))).toBe(true);
  failed(dbKey("db"), new ApiError(403, "forbidden", ""), data);
  expect(signedIn()).not.toContain("First row");
  expect(signedIn()).toContain(t("database.notFound"));
});

it("offers to try again in every language", () => {
  const read = { data: undefined, error: new ApiError(503, "try_again", "…"), isPending: false, failureReason: null, refetch: vi.fn() };
  const labels = LOCALES.map((locale) => {
    setLocaleResolver(() => locale);
    return /<button[^>]*>([^<]+)<\/button>/.exec(html(<ReadState read={read as never} lost={null} />))![1];
  });
  setLocaleResolver(() => "en");
  expect(new Set(labels).size).toBe(LOCALES.length);
});
