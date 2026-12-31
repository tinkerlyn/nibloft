import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { expect, it, vi } from "vitest";
import { api } from "../src/lib/api";
import { keys } from "../src/lib/queries";
import { readHome } from "../src/pages/HomePage";

vi.mock("../src/lib/api", async (original) => ({ ...(await original<object>()), api: vi.fn() }));
vi.mock("../src/pages/PagePage", () => ({ PagePage: () => null }));
vi.mock("../src/lib/branding", () => ({}));
vi.mock("../src/lib/session", () => ({}));
vi.mock("../src/components/SidebarLayout", () => ({ MenuButton: () => null }));

it("doesn't keep a list that was asked for before the pages were made and comes after them", async () => {
  const qc = new QueryClient();
  const answers: ((pages: string[]) => void)[] = [];
  const queryFn = () => new Promise<string[]>((resolve) => answers.push(resolve));
  const sidebar = new QueryObserver(qc, { queryKey: keys.pages("space"), queryFn, retry: false });
  const stop = sidebar.subscribe(() => {});
  vi.mocked(api).mockResolvedValueOnce({ pageId: "home", examples: true });
  await readHome(qc);
  await vi.waitFor(() => expect(answers).toHaveLength(2));
  answers[0]!([]);
  answers[1]!(["example"]);
  await vi.waitFor(() => expect(sidebar.getCurrentResult().data).toEqual(["example"]));
  stop();
});

it("has the sidebar read its pages again when the first visit made the example pages, and only then", async () => {
  const qc = new QueryClient();
  const outdated = () => qc.getQueryState(keys.pages("space"))!.isInvalidated;
  // The sidebar read its list before the pages were made.
  qc.setQueryData(keys.pages("space"), []);
  vi.mocked(api).mockResolvedValueOnce({ pageId: "home" });
  expect(await readHome(qc)).toBe("home");
  expect(outdated()).toBe(false);
  vi.mocked(api).mockResolvedValueOnce({ pageId: "home", examples: true });
  expect(await readHome(qc)).toBe("home");
  expect(outdated()).toBe(true);
});
