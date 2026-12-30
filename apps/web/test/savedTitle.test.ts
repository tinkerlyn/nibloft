import { QueryClient, QueryObserver } from "@tanstack/react-query";
import type { PageDetail } from "@nibloft/shared";
import { afterEach, expect, it } from "vitest";
import { TextDraft } from "../src/lib/editedText";
import { keys, showSavedPage } from "../src/lib/queries";
import { noteRead, readMark } from "../src/lib/reads";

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
  const settle = (value: string) => show(draft.settled(value, true));
  return { qc, key, server, field, reload, save, type, settle };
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
  // The cancelled reload is started again; the page keeps its data meanwhile, and the new reload reads the saved title.
  expect(page.qc.getQueryState(page.key)).toMatchObject({ status: "success", data: { title: "Notes AB" } });
  await wait(60);
  expect(page.qc.getQueryState(page.key)).toMatchObject({ status: "success", fetchStatus: "idle", data: { title: "Notes AB" } });
  // Someone renames it after; the live event that follows reloads the page view.
  page.server.title = "Plan";
  page.server.delay = 5;
  await page.reload();
  expect(page.field.shown).toBe("Plan");
});

it("cancels the stale reload before showing the save, even when both answer in the same tick", async () => {
  // The reload read the page before the save reached the server, and its answer arrives together with the save's;
  // the save goes on a few steps later. Showing the save first, or not waiting for the cancel, lets the old title back.
  for (let steps = 0; steps <= 8; steps++) {
    const page = openPage("T0");
    let answer!: () => void;
    const answered = new Promise<void>((resolve) => (answer = resolve));
    const reloadDone = page.qc.fetchQuery({
      queryKey: page.key,
      queryFn: async () => {
        const read = page.server.title;
        await answered;
        return { id: "p", title: read } as PageDetail;
      },
    });
    void reloadDone.catch(() => {});
    page.type("T1");
    const save = (async () => {
      await answered;
      for (let i = 0; i < steps; i++) await Promise.resolve();
      await showSavedPage(page.qc, "p", { title: "T1" });
      await wait(5);
      page.settle("T1");
    })();
    page.server.title = "T1";
    answer();
    await save;
    await wait(10);
    expect(page.field.shown, `save going on ${steps} steps after the answers`).toBe("T1");
  }
});

/** A page view whose reloads are counted, for saves of settings that bring no live event of their own. */
function openSettingsPage() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const key = keys.page("p");
  const server = { id: "p", title: "Plan", icon: null as string | null, fullWidth: false };
  qc.setQueryData(key, { ...server } as unknown as PageDetail);
  let reads = 0;
  const observer = new QueryObserver(qc, {
    queryKey: key,
    staleTime: Infinity,
    queryFn: async () => {
      reads++;
      const read = { ...server };
      await wait(30);
      return read as unknown as PageDetail;
    },
  });
  const unsubscribe = observer.subscribe(() => {});
  cleanup.push(() => {
    unsubscribe();
    qc.clear();
  });
  const shown = () => qc.getQueryData(key) as unknown as typeof server;
  return { qc, key, server, shown, reads: () => reads };
}

it("still shows someone else's change that was being reloaded when a save with no live event answers", async () => {
  const page = openSettingsPage();
  // Someone else sets an icon; their live event reloads the page view.
  page.server.icon = "🌲";
  void page.qc.invalidateQueries({ queryKey: page.key });
  await wait(5);
  // The person's own save of a setting that sends no live event (full width) answers now.
  page.server.fullWidth = true;
  await showSavedPage(page.qc, "p", { fullWidth: true } as Partial<PageDetail>);
  expect(page.shown().fullWidth).toBe(true);
  await wait(100);
  expect(page.shown()).toMatchObject({ icon: "🌲", fullWidth: true });
  // One reload in place of the cancelled one, and nothing more.
  expect(page.reads()).toBe(2);
});

it("does not reload after a save when no reload was in flight", async () => {
  const page = openSettingsPage();
  page.server.fullWidth = true;
  await showSavedPage(page.qc, "p", { fullWidth: true } as Partial<PageDetail>);
  await wait(60);
  expect(page.shown().fullWidth).toBe(true);
  expect(page.reads()).toBe(0);
});

it("leaves queries nested under the page's key alone, such as a file's body on its first load", async () => {
  const page = openSettingsPage();
  const bodyKey = [...page.key, "body", "editor"];
  let loads = 0;
  const body = new QueryObserver(page.qc, { queryKey: bodyKey, queryFn: async () => (loads++, await wait(30), { text: "body" }) });
  cleanup.push(body.subscribe(() => {}));
  await wait(5);
  await showSavedPage(page.qc, "p", { title: "Plan B" });
  await wait(60);
  expect(page.qc.getQueryState(bodyKey)).toMatchObject({ status: "success", fetchStatus: "idle", data: { text: "body" } });
  // Loaded once: not cancelled (and not started again).
  expect(loads).toBe(1);
  expect(page.reads()).toBe(0);
});

it("reads the page again when a reload brought someone else's newer title before the save answered", async () => {
  const page = openSettingsPage();
  const since = readMark();
  // The server took "Notes" from here, then "Plan B" from someone else, whose live event reloaded the page.
  page.server.title = "Plan B";
  await page.qc.invalidateQueries({ queryKey: page.key });
  noteRead(page.key);
  expect(page.shown().title).toBe("Plan B");
  await showSavedPage(page.qc, "p", { title: "Notes" }, since);
  await wait(60);
  expect(page.shown().title).toBe("Plan B");
  // Nothing was read meanwhile: nothing is read after.
  const reads = page.reads();
  await showSavedPage(page.qc, "p", { fullWidth: true } as Partial<PageDetail>, readMark());
  await wait(60);
  expect(page.reads()).toBe(reads);
});
