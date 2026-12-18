import { QueryClient, QueryObserver } from "@tanstack/react-query";
import type { PageDetail } from "@nibloft/shared";
import { afterEach, expect, it, vi } from "vitest";
import { refreshTree } from "../src/lib/live";
import { keys } from "../src/lib/queries";

vi.mock("../src/plugins/registry", () => ({ dispatchPluginLive: () => {} }));

const clients: QueryClient[] = [];
afterEach(() => {
  for (const qc of clients.splice(0)) qc.clear();
});

/** A page open in the app: its query has an observer, as when the page frame shows it. */
function openPage(qc: QueryClient, id: string, workspaceId: string, fetchTitle: () => Promise<string>) {
  const fetched = vi.fn(async () => ({ id, workspaceId, title: await fetchTitle() }) as PageDetail);
  qc.setQueryData(keys.page(id), { id, workspaceId, title: "Ancien titre" } as PageDetail);
  const observer = new QueryObserver(qc, { queryKey: keys.page(id), queryFn: fetched, staleTime: Infinity });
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
