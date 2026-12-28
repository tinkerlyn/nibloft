import type { DatabaseProperty, PropertyConfig } from "@nibloft/shared";
import type { NumberingPreview } from "@nibloft/shared/property-meanings";
import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { expect, it, vi } from "vitest";
import { t } from "@nibloft/shared";
import NumberPer from "../src/database/NumberPer";

const seen = vi.hoisted(() => ({
  projects: {} as object,
  preview: {} as object,
  asked: [] as { queryKey: unknown[]; enabled: boolean }[],
  chosen: [] as string[],
}));
// What somebody chose under "Number per", the first state of the dialog.
vi.mock("react", async (original) => {
  const react = await original<typeof import("react")>();
  return { ...react, useState: (initial: unknown) => react.useState(seen.chosen.length ? seen.chosen.shift() : initial) };
});
vi.mock("../src/lib/branding", () => ({}));
vi.mock("../src/lib/session", () => ({}));
vi.mock("../src/components/ui", () => ({
  Modal: ({ children }: { children: ReactNode }) => children,
  Button: "button",
  CancelButton: () => null,
  useModalClose: (close: () => void) => close,
}));
vi.mock("../src/database/hooks", () => ({ useDatabase: () => ({ data: seen.projects }) }));
vi.mock("@tanstack/react-query", () => ({
  keepPreviousData: undefined,
  useQuery: (options: { queryKey: unknown[]; enabled: boolean }) => (seen.asked.push(options), { data: options.enabled ? seen.preview : undefined }),
}));

const relation = { id: "project", name: "Project", type: "relation", config: { databaseId: "projects", single: true }, position: 1 } as DatabaseProperty;
/** The dialog as it opens, or with `chosen`. These tests run without a browser. */
function dialog(config: PropertyConfig, keys: string[] = ["WEB"], preview: Partial<NumberingPreview> = {}, project = relation, chosen?: string) {
  const prop: DatabaseProperty = { id: "id", name: "ID", type: "unique_id", config, position: 2 };
  seen.asked = [];
  seen.chosen = chosen === undefined ? [] : [chosen];
  seen.preview = { several: 0, total: 0, projects: [], without: { items: 3, given: 0 }, ...preview };
  seen.projects = {
    title: "Projects",
    properties: [{ id: "key", name: "Key", type: "text", config: { meaning: ["number.key"] }, position: 1 }],
    rows: keys.map((key, at) => ({ id: String(at), values: { key } })),
  };
  const props = { prop, properties: [project, prop], databaseId: "items", onSetMeaning: async () => {}, onClose() {} };
  return renderToStaticMarkup(createElement(MemoryRouter, null, createElement(NumberPer, props))).replaceAll("&quot;", '"');
}
const numberBy = { relationPropertyId: "project", keyPropertyId: "key" };

it("doesn't keep its preview where the databases on screen are looked for", () => {
  dialog({ numberBy });
  expect(seen.asked[0]).toMatchObject({ enabled: true });
  expect(seen.asked[0]!.queryKey[0]).not.toBe("database");
});

it("says that the numbers are paused by what is stored", () => {
  const paused = t("numberPer.paused");
  expect(dialog({ numberBy })).not.toContain(paused);
  expect(dialog({})).not.toContain(paused);
  // "All rows together" chosen, and not saved.
  expect(dialog({ numberBy }, ["WEB"], {}, relation, "")).not.toContain(paused);
  expect(dialog({ numberBy: { ...numberBy, relationPropertyId: "gone" } })).toContain(paused);
  expect(dialog({ numberBy: { ...numberBy, keyPropertyId: "gone" } })).toContain(paused);
  expect(dialog({ numberBy }, ["WEB"], {}, { ...relation, config: { databaseId: "projects" } })).toContain(paused);
});

/** The dialog of a column that counts all rows together, once the relation is chosen. */
const choosing = (config: PropertyConfig, keys?: string[], preview?: Partial<NumberingPreview>) => dialog(config, keys, preview, relation, "project");

it("keeps the prefix of the column for rows without a project, unless a project has it as its key", () => {
  const field = (html: string) => /<input class="[^"]*uppercase"[^>]* value="([^"]*)"/.exec(html)?.[1];
  expect(field(choosing({ prefix: "Task" }))).toBe("TASK");
  expect(field(choosing({ prefix: "TASK" }, ["WEB", "task"]))).toBe("");
  // Not one that can't be a key, and not once it is switched on: then it is as it was chosen.
  expect(field(choosing({ prefix: "MY_TASK" }))).toBe("");
  expect(field(dialog({ prefix: "TASK", numberBy }))).toBe("");
  expect(field(dialog({ prefix: "TASK", numberBy: { ...numberBy, prefix: "GEN" } }))).toBe("GEN");
});

it("says before which texts change: the bare numbers, and those of a project with that key", () => {
  const bare = t("numberPer.bare", { name: "Project", prefix: "MY_TASK" });
  expect(choosing({ prefix: "MY_TASK" })).toContain(bare);
  expect(choosing({ prefix: "MY_TASK" }, ["WEB"], { without: { items: 0, given: 0 } })).not.toContain(bare);
  expect(choosing({ prefix: "TASK" })).not.toContain(t("numberPer.bare", { name: "Project", prefix: "TASK" }));
  const replacing = t("numberPer.replacing", { name: "Chores", prefix: "TASK" });
  expect(choosing({ prefix: "Task" }, ["TASK"], { replacing: "Chores" })).toContain(replacing);
  expect(choosing({ prefix: "Task" })).not.toContain(replacing);
});
