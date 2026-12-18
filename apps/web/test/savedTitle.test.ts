import { QueryClient, QueryObserver } from "@tanstack/react-query";
import type { PageDetail } from "@nibloft/shared";
import { afterEach, expect, it } from "vitest";
import { TextDraft } from "../src/lib/editedText";
import { keys, showSavedPage } from "../src/lib/queries";

const wait = (ms = 0) => new Promise((r) => setTimeout(r, ms));
const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const f of cleanup.splice(0)) f();
});

/**
 * A page open in the page view, with its title field as useEditedText runs it, and the server behind it: a reload
 * answers with the title the server had when it read the page, `delay` ms later.
 */
function openPage(title: string) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const key = keys.page("p");
  const server = { title, delay: 0 };
  qc.setQueryData(key, { id: "p", title } as PageDetail);
  const observer = new QueryObserver(qc, {
    queryKey: key,
    staleTime: Infinity,
    queryFn: async () => {
      const read = server.title;
      await wait(server.delay);
      return { id: "p", title: read } as PageDetail;
    },
  });
  const draft = new TextDraft(title);
  const field = { shown: title, stored: title };
  const show = (next: string | null) => {
    if (next !== null) field.shown = next;
  };
  const unsubscribe = observer.subscribe((result) => {
    const stored = result.data?.title;
    if (stored === undefined || stored === field.stored) return;
    field.stored = stored;
    show(draft.stored(stored));
  });
  cleanup.push(() => {
    unsubscribe();
    qc.clear();
  });
  /** A live `pages` event: the page view reloads. */
  const reload = () => qc.invalidateQueries({ queryKey: key });
  /** PagePage's save of a typed title: the request, the cache, the lists, then the field is told it is over. */
  async function save(value: string) {
    await wait(20);
    server.title = value;
    await showSavedPage(qc, "p", { title: value });
    await wait(50);
    show(draft.settled(value, true));
  }
  const type = (value: string) => {
    draft.typed(value);
    field.shown = value;
  };
  return { qc, key, server, field, reload, save, type };
}

it("does not let a reload that read the page before the save bring the older title back", async () => {
  const page = openPage("Notes A");
  // The previous save's live event: a reload reads "Notes A" and answers slowly.
  page.server.delay = 60;
  void page.reload();
  await wait(5);
  page.type("Notes AB");
  await page.save("Notes AB");
  expect(page.field.shown).toBe("Notes AB");
  await wait(60);
  expect(page.qc.getQueryData<PageDetail>(page.key)?.title).toBe("Notes AB");
  // The next keystroke saves on top of the newest title.
  page.type(`${page.field.shown}x`);
  expect(page.field.shown).toBe("Notes ABx");
});

it("keeps the page's data, and still shows a rename by someone else made after the save", async () => {
  const page = openPage("Notes A");
  page.server.delay = 60;
  void page.reload();
  await wait(5);
  page.type("Notes AB");
  await page.save("Notes AB");
  expect(page.qc.getQueryState(page.key)).toMatchObject({ status: "success", fetchStatus: "idle" });
  // Someone renames it after; the live event that follows reloads the page view.
  page.server.title = "Plan";
  page.server.delay = 5;
  await page.reload();
  expect(page.field.shown).toBe("Plan");
});
