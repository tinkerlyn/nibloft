import type { AnyExtension } from "@tiptap/core";
import { useQuery } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, expect, it, vi } from "vitest";
import { PublicDatabase } from "../src/database/DatabaseBlockView";
import { PublicContent } from "../src/editor/PublicContent";
import { api } from "../src/lib/api";

const editor = vi.hoisted(() => ({ open: vi.fn((_options: { extensions: AnyExtension[] }) => null) }));
vi.mock("@tiptap/react", async (original) => ({ ...(await original<object>()), EditorContent: () => null, useEditor: editor.open }));
vi.mock("@tanstack/react-query", async (original) => ({ ...(await original<object>()), useQuery: vi.fn(() => ({})) }));
vi.mock("../src/lib/api", async (original) => ({ ...(await original<object>()), api: vi.fn(async () => ({ database: {} })) }));
vi.mock("../src/lib/branding", () => ({ useBranding: () => ({ name: "Nibloft" }) }));
vi.mock("../src/lib/session", () => ({ useSession: () => ({ user: null }) }));
vi.mock("../src/plugins/registry", () => ({ usePlugins: () => ({ data: [] }), usePluginPropertyTypes: () => [] }));

beforeEach(() => vi.clearAllMocks());

it("tells the databases of a public page which page they are on, and nothing that edits", () => {
  renderToStaticMarkup(<PublicContent content={{ type: "doc" }} token="token" pageId="host" />);
  const options = (name: string) => editor.open.mock.lastCall![0].extensions.find((e) => e.name === name)!.options;
  expect(options("databaseBlock")).toMatchObject({ publicToken: "token", pageId: "host" });
  for (const name of ["syncedBlock", "video", "buttonBlock"]) expect(options(name).pageId).toBeNull();
});

/** The key and the address a public database is asked for with. */
async function asked(owner?: { pageId: string; blockId: string }) {
  renderToStaticMarkup(<PublicDatabase id="tasks" token="token" owner={owner} />);
  const { queryKey, queryFn } = vi.mocked(useQuery).mock.lastCall![0] as unknown as { queryKey: unknown[]; queryFn: () => Promise<unknown> };
  await queryFn();
  return { key: JSON.stringify(queryKey), path: vi.mocked(api).mock.lastCall![0] };
}

it("asks for the views of each block, also when two pages hold copies of it", async () => {
  const own = await asked();
  const here = await asked({ pageId: "a", blockId: "block" });
  const there = await asked({ pageId: "b", blockId: "block" });
  expect([own.path, here.path, there.path]).toEqual([
    "/public/token/databases/tasks",
    "/public/token/databases/tasks?page=a&block=block",
    "/public/token/databases/tasks?page=b&block=block",
  ]);
  expect(new Set([own.key, here.key, there.key]).size).toBe(3);
});
