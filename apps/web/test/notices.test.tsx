import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  LOCALES,
  setLocaleResolver,
  t,
  type DatabaseData,
  type DatabaseViewInfo,
  type FeatureNoticeSettings,
  type Notice,
  type NoticeKind,
  type NoticeList,
  type NoticesAnswer,
  type PageDetail,
  type WatchInfo,
} from "@nibloft/shared";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { InboxPage, stillListed } from "../src/notices/InboxPage";
import { laterChoices } from "@nibloft/shared";
import { noticesKey, watchedViewsKey, watchKey } from "../src/notices/queries";
import { EmailSettings, emailPrefsKey, FeatureNotices, featureNoticesKey, pushDevicesKey, PushSettings, WatchedViews, watchPrefsKey, WatchSettings } from "../src/notices/NoticeSettings";
import { ViewWatchPanel } from "../src/notices/ViewWatchPanel";
import { ViewWatchButton, WatchButton } from "../src/notices/WatchButton";
import { WatchPanel } from "../src/notices/WatchPanel";

vi.mock("../src/lib/api", async (importOriginal) => ({ ...(await importOriginal<typeof import("../src/lib/api")>()), api: () => new Promise(() => {}) }));
vi.mock("../src/lib/branding", () => ({ BrandLogo: () => null, useBranding: () => ({ name: "Nibloft" }) }));

beforeEach(() => setLocaleResolver(() => "en"));
afterEach(() => setLocaleResolver(() => "en"));

const qc = new QueryClient();
afterEach(() => qc.clear());
const html = (ui: ReactNode) =>
  renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <MemoryRouter>{ui}</MemoryRouter>
    </QueryClientProvider>,
  )
    .replaceAll("&#x27;", "'")
    .replaceAll("&quot;", '"');

const notice = (kind: NoticeKind, more: Partial<Notice> = {}): Notice => ({
  id: `n-${kind}`,
  kind,
  at: "2026-12-30T10:00:00.000Z",
  unread: false,
  laterUntil: null,
  done: false,
  actorName: "Olga",
  automatic: false,
  ...more,
});
const inbox = (notices: Notice[], list: NoticeList = "open") => {
  const answer: NoticesAnswer = {
    groups: notices.length ? [{ pageId: "p1", title: "Login form", icon: null, kind: "row", key: "WEB-1", notices }] : [],
    more: false,
  };
  qc.setQueryData([...noticesKey, list, 30], answer);
  return html(<InboxPage />);
};

it("names later times that are still to come, in the reader's own time", () => {
  const names = (at: Date) => laterChoices(at).map(({ key }) => key);
  const wednesday = new Date(2026, 11, 30, 10, 15);
  expect(laterChoices(wednesday)).toEqual([
    { key: "inAnHour", at: new Date(2026, 11, 30, 11, 15) },
    { key: "thisEvening", at: new Date(2026, 11, 30, 18) },
    { key: "tomorrow", at: new Date(2026, 11, 31, 9) },
    { key: "nextWeek", at: new Date(2027, 0, 4, 9) },
  ]);
  // Late in the day there is no evening left; on a Sunday next week is tomorrow; on a Monday it is the one after.
  expect(names(new Date(2026, 11, 30, 17))).not.toContain("thisEvening");
  expect(names(new Date(2027, 0, 3, 10))).toEqual(["inAnHour", "thisEvening", "tomorrow"]);
  expect(laterChoices(new Date(2027, 0, 4, 8)).at(-1)!.at).toEqual(new Date(2027, 0, 11, 9));
  for (let hour = 0; hour < 24 * 8; hour++) {
    const now = new Date(2026, 11, 27, hour, 30);
    for (const { at } of laterChoices(now)) expect(at.getTime()).toBeGreaterThan(now.getTime());
  }
});

it("groups what happened by item, says what changed, and marks what is new", () => {
  const shown = inbox([
    notice("assigned", { unread: true, assignees: { added: { names: ["Ben"], others: 0 }, removed: { names: ["Gina"], others: 1 } } }),
    notice("status", { status: { before: { name: "To do", color: "gray" }, after: { name: null, color: "blue" } } }),
    notice("comment", { comment: { threadId: "t1", excerpt: "Looks good", count: 3 } }),
  ]);
  expect(shown.match(/data-notice-group/g)).toHaveLength(1);
  for (const part of [
    "WEB-1",
    "Login form",
    t("notices.by.assigned", { name: "Olga", count: 1 }),
    "To do",
    t("notices.unknown"),
    "Looks good",
    t("notices.by.comment", { name: "Olga", count: 3 }),
  ])
    expect(shown).toContain(part);
  // The one who reads was added: the sentence says so already.
  expect(shown).not.toContain(t("notices.added", { names: "Ben" }));
  expect(shown).toContain("Gina");
  expect(shown).toContain('href="/page/p1?comment=t1"');
  expect(shown.match(/data-unread/g)).toHaveLength(1);
});

it("says how many items an import brought, in every language", () => {
  for (const locale of LOCALES) {
    setLocaleResolver(() => locale);
    for (const actorName of ["Olga", null]) {
      const shown = inbox([notice("assigned", { actorName, items: 5000 })]);
      expect(shown.replace(/\D/g, "") + shown, locale).toContain("5000");
      expect(shown.includes("Olga"), locale).toBe(!!actorName);
      expect(shown, locale).not.toContain("notices.");
    }
  }
});

it("has a sentence for every kind in every language, also without a name", () => {
  const kinds: NoticeKind[] = ["assigned", "added", "entered", "status", "due", "assignee", "comment", "mention", "reply", "page_mention", "reminder"];
  for (const locale of LOCALES) {
    setLocaleResolver(() => locale);
    for (const actorName of ["Olga", null]) {
      const shown = inbox(kinds.map((kind) => notice(kind, { actorName, ...(kind === "reminder" && { date: "2026-12-31" }) })));
      for (const kind of kinds) expect(shown, `${locale} ${kind}`).toContain(`data-notice="${kind}"`);
      // A missing text shows as its key.
      expect(shown, locale).not.toMatch(/(notices|reminders|watch|mentions|comments)\.[a-z]/i);
      expect(shown.includes("Olga"), locale).toBe(!!actorName);
    }
  }
});

it("says what a feature for spaces tells in the words it came with", () => {
  const shown = inbox([notice("feature", { text: "All checks of <main> passed", unread: true })]);
  expect(shown).toContain("All checks of &lt;main&gt; passed");
  expect(shown).toContain('data-notice="feature"');
});

it("hides what was put off only until the server's list says so, or it would never come back", () => {
  const answer = (...kinds: NoticeKind[]): NoticesAnswer => ({
    groups: [{ pageId: "p1", title: "A", icon: null, kind: "row", key: null, notices: kinds.map((kind) => notice(kind)) }],
    more: false,
  });
  const gone = new Set(["n-status"]);
  expect(stillListed(gone, answer("status", "due"))).toBe(gone);
  expect([...stillListed(gone, answer("due"))]).toEqual([]);
});

it("says that an empty inbox is empty", () => {
  expect(inbox([])).not.toContain("data-notice-group");
  expect(inbox([])).toContain(t("notices.emptyOpen"));
});

const page = (more: Partial<PageDetail> = {}) => ({ id: "p1", kind: "row", title: "Login form", watching: false, ...more }) as PageDetail;

it("shows the bell of pages and rows, and what the panel knows before what the page said", () => {
  expect(html(<WatchButton page={page()} />)).toContain('data-watch="off"');
  expect(html(<WatchButton page={page({ kind: "page", watching: true })} />)).toContain('data-watch="on"');
  for (const none of [{ kind: "database" }, { template: true }, { home: true }] as Partial<PageDetail>[])
    expect(html(<WatchButton page={page(none)} />)).toBe("");
  qc.setQueryData<WatchInfo>(watchKey("p1"), { watching: true, reason: "commented", people: [], changes: true });
  expect(html(<WatchButton page={page()} />)).toContain('data-watch="on"');
});

it("says why one watches, that stopping stays, and who else does", () => {
  const panel = (info: WatchInfo) => {
    qc.setQueryData(watchKey("p1"), info);
    return html(<WatchPanel page={page()} />);
  };
  const olga = { id: "u1", name: "Olga", avatarUrl: null };
  const watching = panel({ watching: true, reason: "assigned", people: [olga], changes: true });
  for (const part of [t("watch.stop"), t("watch.why.assigned"), "Olga"]) expect(watching).toContain(part);
  const stopped = panel({ watching: false, reason: "assigned", people: [], changes: true });
  for (const part of [t("watch.watch"), t("watch.stopped"), t("watch.nobody")]) expect(stopped).toContain(part);
  expect(panel({ watching: false, reason: null, people: [], changes: true })).not.toContain(t("watch.stopped"));
});

it("has a switch for each reason to watch and for each kind of e-mail, or says that e-mail isn't set up", () => {
  const checked = (markup: string) =>
    [...markup.matchAll(/<input[^>]*>/g)].map(([input]) => [/data-switch="(\w+)"/.exec(input)![1], input.includes("checked")]);
  const watching = { created: false, assigned: true, commented: true, mentioned: true };
  qc.setQueryData(watchPrefsKey, { prefs: watching });
  expect(checked(html(<WatchSettings />))).toEqual(Object.entries(watching));
  const prefs = { assigned: true, mentions: true, replies: false, watched: false, reminders: true };
  qc.setQueryData(emailPrefsKey, { enabled: true, prefs });
  const shown = html(<EmailSettings />);
  expect(checked(shown)).toEqual(Object.entries(prefs));
  for (const label of [t("account.email_assigned"), t("account.email_watched")]) expect(shown).toContain(label);
  qc.setQueryData(emailPrefsKey, { enabled: false, prefs });
  expect(html(<EmailSettings />)).toContain(t("account.emailsOff"));
  expect(html(<EmailSettings />)).not.toContain("<input");
});

it("has a switch for each kind of notice that features for spaces have, by place, and no section without any", () => {
  const show = (settings?: Partial<FeatureNoticeSettings>) => {
    const kinds = ["done", "late"].map((kind) => ({ key: `probe.${kind}`, label: `Probe: ${kind}` }));
    const prefs = { inbox: { "probe.done": true, "probe.late": false }, email: { "probe.done": false, "probe.late": true } };
    if (settings) qc.setQueryData(featureNoticesKey, { kinds, prefs, mail: true, ...settings });
    return html(<FeatureNotices section={(content) => <section>{content}</section>} />);
  };
  const switches = (markup: string) => [...markup.matchAll(/<input[^>]*>/g)].map(([input]) => [/data-switch="([^"]+)"/.exec(input)![1], input.includes("checked")]);
  expect(show()).toBe("");
  const shown = show({});
  // What isn't told in Nibloft isn't mailed either, so there is no switch for it.
  expect(switches(shown)).toEqual([
    ["probe.done", true],
    ["probe.late", false],
    ["probe.done", false],
  ]);
  for (const text of ["Probe: done", t("account.featureNotices_inbox"), t("account.featureNotices_email")]) expect(shown).toContain(text);
  expect(switches(show({ mail: false }))).toHaveLength(2);
  expect(show({ kinds: [] })).toBe("");
});

it("has the same switches for each iPad with push notifications, says how to get one, and what doesn't come yet", () => {
  const off = { assigned: false, mentions: false, replies: false, watched: false, reminders: false };
  const show = (names: string[], complete = true, prefs = off) => {
    qc.setQueryData(pushDevicesKey, { devices: names.map((name) => ({ id: name, name, prefs })), complete });
    return html(<PushSettings />);
  };
  expect(show([])).toContain(t("account.pushesNone"));
  const one = show(["Desk"], true, { ...off, assigned: true });
  expect(one).toContain(t("account.pushesHelp", { name: "Desk" }));
  expect([...one.matchAll(/<input[^>]*>/g)].map(([input]) => input.includes("checked"))).toEqual([true, false, false, false, false]);
  const two = show(["Desk", "Bag"]);
  for (const name of ["Desk", "Bag"]) expect(two).toContain(t("account.pushesHelp", { name }));
  expect(two.match(/<input/g)).toHaveLength(10);
  expect(show(["Desk"], false, { ...off, watched: true })).toContain(t("account.pushesLater"));
  for (const quiet of [show(["Desk"], false, { ...off, mentions: true }), show(["Desk"], true, { ...off, watched: true })])
    expect(quiet).not.toContain(t("account.pushesLater"));
});

it("names the views an item came into, and says how many an import brought", () => {
  const views = [
    { id: "a", name: "Open bugs" },
    { id: "b", name: "Web" },
  ];
  for (const locale of LOCALES) {
    setLocaleResolver(() => locale);
    const one = inbox([notice("entered", { views })]);
    expect(one, locale).toContain(t("notices.by.entered", { name: "Olga" }));
    expect(one, locale).toContain("Open bugs, Web");
    // The watching is of the view, not of the item.
    expect(one, locale).not.toContain(t("notices.youWatch"));
    expect(inbox([notice("entered", { views: [views[0]!], items: 40 })]), locale).toContain(t("notices.by.importedView", { name: "Olga", count: 40 }));
  }
});

it("the bell of a view: on for those one watches, and what the panel last said counts", () => {
  const view = { id: "v1", name: "Web", type: "table", position: 0, config: {} } as DatabaseViewInfo;
  const data = { id: "d", properties: [{ id: "p", name: "Name", type: "title", config: {}, position: 0 }], rows: [], views: [view] } as unknown as DatabaseData;
  expect(html(<ViewWatchButton data={data} view={view} />)).toContain('data-watch-view="off"');
  const watched = { ...data, watchedViews: ["v1"] };
  expect(html(<ViewWatchButton data={watched} view={view} />)).toContain('data-watch-view="on"');
  qc.setQueryData(watchedViewsKey, { views: [] });
  expect(html(<ViewWatchButton data={watched} view={view} />)).toContain('data-watch-view="off"');
  // Without a filter in effect, new items are all it tells of.
  expect(html(<ViewWatchPanel data={data} view={view} watching={false} />)).toContain(t("watch.viewTellsAll"));
  const filtered = { ...view, config: { filters: [{ propertyId: "p", operator: "contains" as const, value: "x" }] } };
  expect(html(<ViewWatchPanel data={data} view={filtered} watching />)).toContain(t("watch.viewTells"));
});

it("lists the views one watches, with where they are, to open and to stop", () => {
  const database = { id: "d", title: "Tasks", icon: null };
  qc.setQueryData(watchedViewsKey, {
    views: [
      { id: "a", name: "Open bugs", type: "board", database, page: null },
      { id: "b", name: "Web", type: "table", database, page: { id: "p", title: "Weekly" } },
    ],
  });
  const shown = html(<WatchedViews />);
  for (const part of ["Open bugs", "Tasks", "Tasks on Weekly", 'href="/page/d"', 'href="/page/p"', t("watch.viewStop", { name: "Web" })]) expect(shown).toContain(part);
  qc.setQueryData(watchedViewsKey, { views: [] });
  expect(html(<WatchedViews />)).toContain(t("watch.viewsNone"));
});

it("offers to add people only to who may comment", () => {
  qc.setQueryData(watchKey("p1"), { watching: false, reason: null, people: [], changes: false } satisfies WatchInfo);
  const panel = (role: string) => html(<WatchPanel page={{ id: "p1", role } as PageDetail} />);
  expect(panel("viewer")).not.toContain("data-add-watchers");
  expect(panel("commenter")).toContain("data-add-watchers");
});
