import { QueryClient, QueryClientProvider, QueryObserver } from "@tanstack/react-query";
import type { DatabaseData, DatabaseProperty, SelectOption } from "@nibloft/shared";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import type { CellProps } from "../src/database/Cell";
import { databaseQuery, dbKey } from "../src/database/hooks";
import { RowProperties } from "../src/database/RowProperties";

const cell = vi.hoisted(() => {
  vi.stubGlobal("document", { querySelector: () => null, documentElement: { style: {} }, visibilityState: "visible" });
  return { props: undefined as unknown };
});
vi.mock("react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react")>()),
  useSyncExternalStore: (_subscribe: unknown, read: () => unknown) => read(),
}));
vi.mock("../src/database/Cell", () => ({ Cell: (props: unknown) => ((cell.props = props), null) }));

const settled = () => new Promise((resolve) => setTimeout(resolve, 5));

it("keeps what a colleague changed in a column while the answer to an option added on a row's page was on its way", async () => {
  const option = (name: string) => ({ id: name, name, color: "gray" }) as SelectOption;
  const column = (...names: string[]) => ({ id: "tag", name: "Tag", type: "select", config: { options: names.map(option) }, position: 0 }) as DatabaseProperty;
  let server = column("a");
  let reads = 0;
  let sent: unknown;
  let answer!: (property: DatabaseProperty) => void;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url: string, init: RequestInit) => {
      if (init.method === "PATCH") sent = JSON.parse(String(init.body));
      if (init.method === "PATCH") return new Promise((resolve) => (answer = (property) => resolve(Response.json({ property }))));
      reads++;
      const row = { id: "r", title: "", icon: null, values: { tag: "a" } };
      return Response.json({ database: { id: "db", role: "owner", properties: [server], views: [], rows: [row], people: {}, related: {}, rollupTargets: {} }, presentation: { version: 0, document: null } });
    }),
  );
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false, networkMode: "always" } } });
  // The table beside the row's page.
  const table = new QueryObserver(qc, databaseQuery("db"));
  const leave = table.subscribe(() => {});
  await settled();
  renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <RowProperties databaseId="db" rowId="r" />
    </QueryClientProvider>,
  );
  const change = (cell.props as CellProps).onOptions!;
  const add = (name: string) => change((options) => [...options, option(name)]);
  const names = () => qc.getQueryData<DatabaseData>(dbKey("db"))!.properties[0]!.config.options!.map((o) => o.name);

  reads = 0;
  let done = add("b");
  await settled();
  // The server deletes no option that this list doesn't know of.
  expect(sent).toEqual({ config: { options: [option("a"), option("b")] }, optionsBefore: [{ id: "a" }] });
  answer((server = column("a", "b")));
  await done;
  await settled();
  expect(names()).toEqual(["a", "b"]);
  expect(reads).toBe(0);

  done = add("c");
  await settled();
  const mine = column("a", "b", "c");
  server = column("a", "b", "c", "theirs");
  await table.refetch();
  answer(mine);
  await done;
  await settled();
  expect(names()).toEqual(["a", "b", "c", "theirs"]);
  leave();
});
