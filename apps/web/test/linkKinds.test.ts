import type { DatabaseData, DatabaseProperty, PropertyConfig } from "@nibloft/shared";
import { createElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { afterEach, expect, it, vi } from "vitest";
import { LinkKinds } from "../src/database/LinkKinds";

vi.mock("../src/lib/branding", () => ({}));
vi.mock("../src/lib/session", () => ({}));

afterEach(() => vi.unstubAllGlobals());

const relation = (id: string, config: PropertyConfig): DatabaseProperty => ({ id, name: id, type: "relation", config: { databaseId: "d", ...config }, position: 1 });

/** The settings as people see them, and each kind's switch: these tests run without a browser. */
function settings(properties: DatabaseProperty[], values: Record<string, string[]>[] = []) {
  const mutate = vi.fn();
  const data = { id: "d", properties, rows: values.map((values, i) => ({ id: `r${i}`, values })) } as unknown as DatabaseData;
  const actions = { setStructure: { mutate, isPending: false }, updateProperty: { mutate: vi.fn() } };
  let tree: ReactNode;
  function Settings() {
    return (tree = LinkKinds({ data, actions } as unknown as Parameters<typeof LinkKinds>[0]));
  }
  const html = renderToStaticMarkup(createElement(MemoryRouter, null, createElement(Settings)));
  const all = (node: ReactNode): ReactElement<Record<string, unknown>>[] =>
    Array.isArray(node)
      ? node.flatMap(all)
      : node && typeof node === "object" && "props" in node
        ? [node as never, ...all((node.props as { children?: ReactNode }).children)]
        : [];
  const toggle = (kind: string) => {
    const part = all(tree).find(({ props }) => props["data-link-kind"] === kind)!;
    (all(part).find(({ props }) => props.role === "switch")!.props.onChange as () => void)();
  };
  return { html, toggle, mutate, offers: (html.match(/aria-expanded/g) ?? []).length };
}

it("switches a kind on at once, and off only after a question that names what goes", () => {
  const confirm = vi.fn((_question: string) => false);
  vi.stubGlobal("confirm", confirm);
  const pair = [relation("Before", { role: "blockedBy", twinPropertyId: "After" }), relation("After", { role: "blocks", twinPropertyId: "Before" })];
  const { toggle, mutate } = settings(pair, [{ Before: ["r1"] }, { After: ["r0"] }, { Before: [] }]);
  toggle("related");
  expect(confirm).not.toHaveBeenCalled();
  expect(mutate.mock.calls).toEqual([[{ related: true }]]);

  toggle("dependencies");
  expect(mutate).toHaveBeenCalledTimes(1);
  expect(confirm.mock.calls[0]![0]).toMatch(/Before.*After/);
  expect(confirm.mock.calls[0]![0]).toMatch(/\b2\b/);
  confirm.mockReturnValue(true);
  toggle("dependencies");
  expect(mutate).toHaveBeenLastCalledWith({ dependencies: false });
});

it("offers an existing column for each kind that is off, when one fits", () => {
  expect(settings([relation("free", {})]).offers).toBe(4);
  expect(settings([relation("free", {}), relation("rel", { role: "related", twinPropertyId: "rel" })]).offers).toBe(3);
  expect(settings([relation("elsewhere", { databaseId: "other" })]).offers).toBe(0);
});
