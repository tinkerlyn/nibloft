import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { NodeViewProps } from "@tiptap/react";
import type { DatabaseProperty } from "@nibloft/shared";
// @ts-expect-error The built-in plugin is shipped as a JavaScript module.
import { activate as activateEmbed } from "../../server/plugins/embed/client.js";
import { Cell } from "../src/database/Cell";
import { baseExtensions } from "../src/editor/extensions";
import type { EmbedProvider } from "../src/plugins/embeds";
import { PluginBlockView } from "../src/plugins/PluginBlockView";
import { activateClient, loadPlugins, setEnabledPlugins } from "../src/plugins/registry";
import { DatabasePluginWorkspace } from "../src/plugins/resourceScope";

vi.mock("react", async (original) => ({ ...(await original<object>()), useSyncExternalStore: (_: unknown, read: () => unknown) => read() }));
vi.mock("../src/lib/branding", () => ({ brandingNow: () => ({}) }));
vi.mock("../src/lib/session", () => ({ getSessionUser: () => null, useSession: vi.fn() }));

const block = { id: "embed", title: "Embed", description: "", icon: "", keywords: "", defaultData: {} };
const plugin = (enabled: boolean) => ({
  id: "embed",
  name: "Embeds",
  version: "1",
  enabled,
  clientUrl: null,
  blocks: [block],
  propertyTypes: [],
  formulaFunctions: [],
});

/** An embed provider, as the server sends it with a public page that names its site. */
const miro = { name: "Miro", match: ["miro.com/app/board/{id}"], src: "https://miro.com/app/live-embed/{id}/", origins: ["https://miro.com"] };
const board = "https://miro.com/app/board/abc";

/** A visitor without an account, on a server with the plugin on or off. */
async function visit(enabled: boolean) {
  vi.stubGlobal("fetch", async () => Response.json({ plugins: [plugin(enabled)] }));
  await loadPlugins();
  await activateClient({ id: "embed" }, (sdk) => {
    activateEmbed(sdk);
    sdk.registerPropertyType("stars", { Cell: ({ value }) => <b>{value} stars</b> });
  });
}
/** The block as the read-only view with these options draws it. */
function drawBlock(view: { publicToken?: string; pageId?: string; workspaceId?: string; embeds?: EmbedProvider[] }, url = "https://youtu.be/dQw4w9WgXcQ") {
  const extension = baseExtensions({ collaborative: false, plugins: [plugin(true)], ...view }).find((e) => e.name === "plugin_embed__embed")!;
  const props = {
    node: { attrs: { data: JSON.stringify({ kind: "frame", url }) } },
    extension,
    editor: { isEditable: false, isDestroyed: false },
    updateAttributes() {},
  };
  return renderToStaticMarkup(<PluginBlockView {...(props as unknown as NodeViewProps)} />);
}
const column: DatabaseProperty = { id: "p", name: "Rating", type: "plugin", config: { plugin: { id: "embed", type: "stars" } }, position: 0 };
const cell = <Cell prop={column} value="4" rowId="row" people={{}} editable={false} onChange={() => {}} />;

beforeEach(() => {
  vi.stubGlobal("window", new EventTarget());
  vi.stubGlobal("navigator", { onLine: true });
});
afterEach(() => {
  setEnabledPlugins([]);
  vi.unstubAllGlobals();
});

it("draws the blocks and columns of plugins that are on for visitors of a public page", async () => {
  await visit(true);
  expect(drawBlock({ publicToken: "token", pageId: "page" })).toContain('<iframe src="https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ"');
  expect(drawBlock({ publicToken: "token", pageId: "page", embeds: [miro] }, board)).toContain('<iframe src="https://miro.com/app/live-embed/abc/"');
  expect(renderToStaticMarkup(<DatabasePluginWorkspace.Provider value={undefined}>{cell}</DatabasePluginWorkspace.Provider>)).toContain("<b>4 stars</b>");
});

it("shows a link instead of the frame when the public page came without the provider", async () => {
  await visit(true);
  expect(drawBlock({ publicToken: "token", pageId: "page" }, board)).toContain('<a href="https://miro.com/app/board/abc"');
});

it("keeps them undrawn on a public page when the plugin is off", async () => {
  await visit(false);
  expect(drawBlock({ publicToken: "token", pageId: "page" })).not.toContain("<iframe");
  expect(renderToStaticMarkup(<DatabasePluginWorkspace.Provider value={undefined}>{cell}</DatabasePluginWorkspace.Provider>)).not.toContain("<b>");
});

it("still needs a space that allows the plugin anywhere else", async () => {
  await visit(true);
  for (const view of [{}, { pageId: "page" }, { pageId: "page", workspaceId: "team" }]) expect(drawBlock(view), JSON.stringify(view)).not.toContain("<iframe");
  expect(renderToStaticMarkup(cell)).not.toContain("<b>");
});
