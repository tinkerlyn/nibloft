import { expect, it } from "vitest";
import { canMovePage, WORKSPACE_ROLE_TO_PAGE_ROLE } from "@nibloft/shared";

it("offers sidebar Move only for full access to a page or database", () => {
  expect(canMovePage("page", WORKSPACE_ROLE_TO_PAGE_ROLE.owner)).toBe(true);
  expect(canMovePage("page", WORKSPACE_ROLE_TO_PAGE_ROLE.editor)).toBe(true);
  expect(canMovePage("database", "full")).toBe(true);
  for (const role of ["editor", "commenter", "viewer", null, undefined] as const) {
    expect(canMovePage("page", role)).toBe(false);
  }
  expect(canMovePage("row", "full")).toBe(false);
  expect(canMovePage("block", "full")).toBe(false);
});
