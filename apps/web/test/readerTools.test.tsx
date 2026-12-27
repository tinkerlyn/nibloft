import { setLocaleResolver, type FileInfo } from "@nibloft/shared";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/lib/branding", () => ({}));
vi.mock("../src/lib/i18n", () => ({}));
import { TopBar } from "../src/reader/TopBar";

const info = {
  file: { id: "file", filename: "a.pdf", url: "/api/attachments/file" },
  page: { id: "page", title: "A", icon: null, kind: "page", pageType: "file" },
  workspace: { id: "space" },
  permissions: { canAnnotate: true, canEditAll: true },
} as unknown as FileInfo;

/** The tools that can be chosen. */
function usable(editable: boolean) {
  const html = renderToStaticMarkup(
    <MemoryRouter>
      <TopBar info={info} embedded page={0} pageCount={1} tool="select" editable={editable} />
    </MemoryRouter>,
  );
  const tools = [...html.matchAll(/<button[^>]*data-tool="(\w+)"[^>]*>/g)];
  expect(tools).toHaveLength(4);
  return tools.filter(([tag]) => !/ disabled=/.test(tag)).map(([, id]) => id);
}

beforeEach(() => setLocaleResolver(() => "en"));

describe("the tools of a PDF", () => {
  it("can't be chosen while the file can't be drawn on, so that no stroke is lost", () => {
    expect(usable(false)).toEqual(["select"]);
    expect(usable(true)).toEqual(["select", "highlight", "pen", "region"]);
  });
});
