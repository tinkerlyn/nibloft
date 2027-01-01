import { QueryClient, QueryObserver } from "@tanstack/react-query";
import type { PageDetail } from "@nibloft/shared";
import { afterEach, expect, it, vi } from "vitest";
import { refreshGrantAccess, refreshSharingViews, refreshTree } from "../src/lib/live";
import { keys, PAGE_VIEW } from "../src/lib/queries";
import { teamDirectoryKey } from "../src/team-workspaces/client";

vi.mock("../src/plugins/registry", () => ({ dispatchPluginLive: () => {} }));

const clients: QueryClient[] = [];
afterEach(() => {
  for (const qc of clients.splice(0)) qc.clear();
});

/** A page shown in the app: by the page view (PagePage, marked), or by a link or a tab in it. */
function openPage(qc: QueryClient, id: string, workspaceId: string, fetchTitle: () => Promise<string>, view = true) {
  const fetched = vi.fn(async () => ({ id, workspaceId, title: await fetchTitle() }) as PageDetail);
  qc.setQueryData(keys.page(id), { id, workspaceId, title: "Ancien titre" } as PageDetail);
  const observer = new QueryObserver(qc, { queryKey: keys.page(id), queryFn: fetched, staleTime: Infinity, meta: view ? PAGE_VIEW : undefined });
  const unsubscribe = observer.subscribe(() => {});
  return { fetched, unsubscribe };
}

it("fetches again the open pages of a space whose page tree changed, and only those", async () => {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  clients.push(qc);
  const renamed = openPage(qc, "p1", "w1", async () => "Renommée par Boris");
  const elsewhere = openPage(qc, "p2", "w2", async () => "Ailleurs");

  await refreshTree(qc, "w1");
  expect(renamed.fetched).toHaveBeenCalledTimes(1);
  expect(qc.getQueryData<PageDetail>(keys.page("p1"))?.title).toBe("Renommée par Boris");
  expect(elsewhere.fetched).not.toHaveBeenCalled();

  // After a lost connection, every open page is fetched again.
  await refreshTree(qc);
  expect(elsewhere.fetched).toHaveBeenCalledTimes(1);
  renamed.unsubscribe();
  elsewhere.unsubscribe();
});

it("fetches again an open page that no longer loads (in the trash), so it comes back once restored", async () => {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  clients.push(qc);
  let trashed = true;
  const page = openPage(qc, "p1", "w1", async () => {
    if (trashed) throw new Error("not found");
    return "Restaurée";
  });

  await refreshTree(qc, "w1");
  expect(qc.getQueryState(keys.page("p1"))?.status).toBe("error");
  trashed = false;
  await refreshTree(qc, "w1");
  expect(qc.getQueryState(keys.page("p1"))?.status).toBe("success");
  expect(qc.getQueryData<PageDetail>(keys.page("p1"))?.title).toBe("Restaurée");
  page.unsubscribe();
});

it("does not reload the pages an open page links to: one request per change, for the open page", async () => {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  clients.push(qc);
  const open = openPage(qc, "hub", "w1", async () => "Sommaire");
  const links = Array.from({ length: 30 }, (_, i) => openPage(qc, `link${i}`, "w1", async () => `Lien ${i}`, false));

  await refreshTree(qc, "w1");
  await refreshTree(qc);
  expect(open.fetched).toHaveBeenCalledTimes(2);
  expect(links.reduce((n, link) => n + link.fetched.mock.calls.length, 0)).toBe(0);
  for (const page of [open, ...links]) page.unsubscribe();
});

it("asks again for a page opened earlier in the space, once it is shown again", async () => {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  clients.push(qc);
  const body = [...keys.page("before"), "body"];
  qc.setQueryData(keys.page("before"), { id: "before", workspaceId: "w1" } as PageDetail);
  qc.setQueryData(keys.page("elsewhere"), { id: "elsewhere", workspaceId: "w2" } as PageDetail);
  qc.setQueryData(body, { pageType: "file" });

  await refreshTree(qc, "w1");
  expect(qc.getQueryState(keys.page("before"))?.isInvalidated).toBe(true);
  expect(qc.getQueryState(keys.page("elsewhere"))?.isInvalidated).toBe(false);
  expect(qc.getQueryState(body)?.isInvalidated).toBe(false);
  // After a lost connection or changed access, nothing kept of a page shows before the server allowed it again.
  const shown = openPage(qc, "shown", "w2", async () => "Ouverte");
  await refreshTree(qc);
  expect(
    qc
      .getQueryCache()
      .findAll({ queryKey: ["page"] })
      .map(({ queryKey }) => queryKey[1]),
  ).toEqual(["shown"]);
  shown.unsubscribe();
});

it("asks again for the people and groups one sees when one's access changed", async () => {
  const qc = new QueryClient();
  clients.push(qc);
  qc.setQueryData(keys.users, [{ id: "u1", name: "Avery" }]);
  qc.setQueryData(keys.groups, [{ id: "g1", name: "Design" }]);
  await refreshGrantAccess(qc);
  expect(qc.getQueryState(keys.users)?.isInvalidated).toBe(true);
  expect(qc.getQueryState(keys.groups)?.isInvalidated).toBe(true);
});

it("reads databases again when one's access changed: other rows, options and names may be shown", async () => {
  const qc = new QueryClient();
  clients.push(qc);
  const keysOf = [
    ["database", "db"],
    ["database-row", "row"],
  ];
  for (const key of keysOf) qc.setQueryData(key, {});
  await refreshGrantAccess(qc);
  for (const key of keysOf) expect(qc.getQueryState(key)?.isInvalidated).toBe(true);
});

it("reads the links of pages again when one's access changed: a linked page may be theirs to see, or no longer", async () => {
  const qc = new QueryClient();
  clients.push(qc);
  const keysOf = [
    ["page-links", "a"],
    ["web-links", "a"],
  ];
  for (const key of keysOf) qc.setQueryData(key, {});
  await refreshGrantAccess(qc);
  for (const key of keysOf) expect(qc.getQueryState(key)?.isInvalidated).toBe(true);
});

it("clears stale sharing data and prevents an in-flight directory read from restoring it", async () => {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  clients.push(qc);
  const scope = "current-session";
  const queryKey = [...teamDirectoryKey, scope, "team"];
  const shares = ["shares", "page", scope];
  const members = ["members", "workspace", scope];
  const link = ["public-link", "page", scope];
  const entries = { members: [{ id: "alice", name: "Alice" }], groups: [] };
  for (const key of [queryKey, shares, members, link]) qc.setQueryData(key, entries);
  qc.setQueryData(keys.users, [{ id: "independent" }]);
  const old = Promise.withResolvers<typeof entries>();
  const pending = qc.fetchQuery({ queryKey, queryFn: () => old.promise });
  const cancelled = expect(pending).rejects.toMatchObject({ name: "Error", message: "CancelledError" });
  await refreshSharingViews(qc);
  old.resolve(entries);
  await cancelled;
  for (const key of [queryKey, shares, members, link]) expect(qc.getQueryData(key)).toBeUndefined();
  expect(qc.getQueryData(keys.users)).toEqual([{ id: "independent" }]);
});
