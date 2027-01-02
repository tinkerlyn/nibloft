// The web links and pages of a page as people see them: who can change them, from when they are without a connection, and what
// "Linked from" adds to the backlinks. What is read, kept and sent is in real-server.test.mjs.
import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { hasAdded, LinksSection, PageLinksSection } from "../../src/database/links/LinksSection";
import { LinkHostContext, useLinks, type LinkHost } from "../../src/pageLinks/host";
import { useLinkedFrom } from "../../src/pageLinks/LinkGroups";
import type { ShownLinks, ShownPage } from "../../src/pageLinks/replica";
import { nativeRoot } from "../database/native-tree";

vi.mock("react", async () => {
  const { createRequire } = await import("node:module");
  return createRequire(new URL("../../../web/package.json", import.meta.url))("react");
});
vi.mock("react-native", async () => {
  const { native } = await import("../database/native-tree");
  return {
    AccessibilityInfo: { announceForAccessibility: vi.fn() },
    Alert: { alert: vi.fn(), prompt: vi.fn() },
    Linking: { openURL: vi.fn(async () => {}) },
    Pressable: native("Pressable"),
    StyleSheet: { create: (rules: unknown) => rules, hairlineWidth: 0.5 },
    Text: native("Text"),
    useWindowDimensions: () => ({ width: 1194, height: 834, fontScale: 1 }),
    View: native("View"),
  };
});
vi.mock("../../modules/shell", async () => ({ NativeShellSymbol: (await import("../database/native-tree")).native("Symbol") }));
vi.mock("../../src/database/gallery/GalleryPreview", () => ({ GalleryIcon: () => null }));
vi.mock("../../src/account/preferences/AccountProvider", async () => {
  const { tIn } = await import("../../src/reuse/i18n");
  const presentation = { t: tIn.bind(null, "en"), locale: "en", scheme: "light", dateOrder: null };
  return { useAccountPresentation: () => presentation };
});

const linkedPage = (id: string, title: string, more: Partial<ShownPage> = {}): ShownPage => ({
  id,
  title,
  icon: null,
  kind: "page",
  pageType: "document",
  ...more,
});
const lists: ShownLinks = {
  web: [{ id: "w", url: "https://nibloft.invalid/docs", title: "The docs" }],
  links: [linkedPage("p", "Opening hours")],
  linkedFrom: [linkedPage("f", "Specification"), linkedPage("m", "Mentioned", { mentioned: true }), linkedPage("b", "Listed already")],
  readAt: Date.UTC(2027, 0, 1, 9, 30),
  waiting: false,
};

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0)) await close();
  vi.unstubAllGlobals();
});

function hostOf(shown: ShownLinks | undefined, { online = true, supported = true } = {}) {
  const queued = vi.fn(async () => {});
  const opened = vi.fn();
  const host: LinkHost = {
    engine: {
      supportsPageLinks: () => supported,
      readPageLinks: async () => shown,
      queuePageLink: queued,
      askPageLinks: async () => {},
      subscribePageLinks: () => () => {},
      search: async () => [],
    },
    ask: async () => ({ web: [], links: [], linkedFrom: [] }),
    online,
    send: vi.fn(),
    open: opened,
  };
  return { host, queued, opened };
}

async function draw(host: LinkHost, edits: boolean) {
  const { container, render, unmount } = nativeRoot();
  cleanup.push(unmount);
  await render(
    <LinkHostContext.Provider value={host}>
      <PageLinksSection pageId="page" edits={edits} online={host.online} inspector={false} send={() => {}} />
    </LinkHostContext.Provider>,
  );
  const labels = () => container.all().flatMap((element) => (element.kind === "Pressable" ? [element.props.accessibilityLabel as string] : []));
  const press = (label: string) =>
    act(async () => void container.all().find((element) => element.kind === "Pressable" && element.props.accessibilityLabel === label)!.props.onPress());
  return { container, labels, press };
}

describe("the section “Links” of an ordinary page", () => {
  it("shows pages and web links, and lets an editor remove them", async () => {
    const { host, queued, opened } = hostOf(lists);
    const { container, labels, press } = await draw(host, true);
    expect(container.text).toContain("Opening hours");
    expect(container.text).toContain("The docs");
    expect(container.text).not.toContain("As of");
    expect(labels()).toContain("Add link");
    await press("Remove link: Opening hours (Page)");
    expect(queued).toHaveBeenCalledWith({ type: "pageLink.remove", payload: { id: "page", targetId: "p" } });
    expect(host.send).toHaveBeenCalled();
    await press("Page, Opening hours");
    expect(opened).toHaveBeenCalledWith(lists.links[0]);
  });

  it("gives a viewer nothing that changes it", async () => {
    const { labels } = await draw(hostOf(lists).host, false);
    expect(labels().filter((label) => /^(Add|Remove|Rename|New name)/.test(label))).toEqual([]);
  });

  it("says from when the lists are without a connection", async () => {
    const { container } = await draw(hostOf(lists, { online: false }).host, false);
    const dated = container.all().filter((element) => element.kind === "Text" && element.text.startsWith("As of"));
    expect(dated.map((element) => element.text)).toEqual([expect.stringMatching(/^As of Jan 1, 2027/)]);
    expect(container.text).toContain("The docs");
  });

  it("isn't there where nothing was added, nor on a server without it", async () => {
    const empty = await draw(hostOf({ ...lists, web: [], links: [] }).host, true);
    expect(empty.container.text).toBe("");
    const old = await draw(hostOf(lists, { supported: false }).host, true);
    expect(old.container.text).toBe("");
    expect(hasAdded(undefined)).toBe(false);
  });

  it("offers no way to add on an item whose lists can't be shown here, as past its offline limit", async () => {
    function Item() {
      const links = useLinks("page");
      return <LinksSection pageId="page" links={links} edits adds offerEmpty editable={false} online inspector={false} send={() => {}} />;
    }
    const drawn = async (shown: ShownLinks | undefined) => {
      const { container, render, unmount } = nativeRoot();
      cleanup.push(unmount);
      await render(
        <LinkHostContext.Provider value={hostOf(shown).host}>
          <Item />
        </LinkHostContext.Provider>,
      );
      return container.text;
    };
    expect(await drawn({ ...lists, web: [], links: [] })).toContain("Add link");
    expect(await drawn(undefined)).toBe("");
  });

  it("adds to the backlinks who links the page under “Links” alone, with its date where it can't be read again", async () => {
    let rows: ReturnType<typeof useLinkedFrom>["rows"] = [];
    function Probe() {
      rows = useLinkedFrom("page", [{ page: { id: "b" } }]).rows;
      return null;
    }
    const { container, render, unmount } = nativeRoot();
    cleanup.push(unmount);
    await render(
      <LinkHostContext.Provider value={hostOf(lists, { online: false }).host}>
        <Probe />
      </LinkHostContext.Provider>,
    );
    expect(rows.map(({ page }) => page.title)).toEqual(["Specification"]);
    expect(rows[0]!.excerpt).toMatch(/^Under its “Links” · As of Jan 1, 2027/);
    expect(container.text).toBe("");
  });
});
