import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { t, type PageDetail, type PageVersion } from "@nibloft/shared";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { HistoryDialog } from "../src/components/HistoryDialog";

vi.hoisted(() => vi.stubGlobal("document", { querySelector: () => null, documentElement: { style: {} } }));

const version = (id: string, agent: string | null): PageVersion =>
  ({ id, title: "Item", createdAt: "2026-12-30T10:00:00.000Z", authors: [], restoredFrom: null, agent }) as PageVersion;

function render(history: { versions: PageVersion[]; projectSince?: string }) {
  const client = new QueryClient();
  client.setQueryData(["history", "item"], history);
  const page = { id: "item", title: "Item", parentId: "database", role: "editor", locked: false } as PageDetail;
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <HistoryDialog page={page} onClose={() => {}} />
    </QueryClientProvider>,
  );
}

it("offers to show the past of an item to the people of its project only when the server says that they don't have it", () => {
  const html = render({ versions: [version("one", null)], projectSince: "2026-12-29T10:00:00.000Z" });
  expect(html).toContain(t("history.showEarlier"));
  expect(html).toMatch(/versions, comments and activity from Dec \d+, 2026 on/);
  expect(render({ versions: [version("one", null)] })).not.toContain(t("history.showEarlier"));
});

it("names the app that wrote a version, or says only that one did", () => {
  const html = render({ versions: [version("one", "Claude"), version("two", ""), version("three", null)] });
  expect(html.match(/data-version-agent/g)).toHaveLength(2);
  expect(html).toContain(t("history.agent", { name: "Claude" }));
  expect(html).toContain(t("itemActivity.wayApi"));
});
