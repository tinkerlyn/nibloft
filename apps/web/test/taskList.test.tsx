import type { DatabaseData, DatabaseProperty } from "@nibloft/shared";
import { t } from "@nibloft/shared";
import type { ColumnMeaning } from "@nibloft/shared/property-meanings";
import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { TaskList } from "../src/database/TaskList";

vi.mock("../src/lib/api", () => ({}));
vi.mock("../src/components/ui", () => ({
  Modal: ({ children }: { children: ReactNode }) => children,
  Button: ({ variant: _variant, ...props }: { variant?: string }) => createElement("button", props),
  CancelButton: () => null,
  useModalClose: (close: () => void) => close,
}));

const column = (name: string, type: DatabaseProperty["type"], ...meaning: ColumnMeaning[]): DatabaseProperty => ({
  id: name,
  name,
  type,
  config: meaning.length ? { meaning } : {},
  position: 0,
});
/** The dialog as it opens. These tests run without a browser. */
function dialog(...properties: DatabaseProperty[]) {
  const html = renderToStaticMarkup(
    createElement(TaskList, { data: { id: "db", properties } as unknown as DatabaseData, refresh: async () => {}, onClose() {} }),
  );
  const [, submit] = html.match(/<button type="submit"([^>]*)>/)!;
  return {
    html,
    chosen: [...html.matchAll(/<option value="([^"]*)" selected="">/g)].map(([, value]) => value),
    canSave: !submit!.includes("disabled"),
    has: (key: Parameters<typeof t>[0]) => html.replaceAll("&#x27;", "'").includes(t(key)),
  };
}
const people = [column("Contact", "person"), column("Assignee", "person")];

it("suggests columns for a database that is no task list yet", () => {
  const opened = dialog(column("Name", "title"), column("Phase", "status"), ...people, column("Bought on", "date"));
  expect(opened.chosen).toEqual(["Phase", "Assignee", ""]);
  expect(opened.canSave).toBe(true);
  expect(opened.has("taskList.stop")).toBe(false);
  expect(opened.html).not.toContain("Name");
});

it("shows what is declared, and suggests nothing for a part that was left out", () => {
  const opened = dialog(column("Status", "status"), column("Phase", "status", "task.status"), ...people, column("Due", "date", "task.due"));
  expect(opened.chosen).toEqual(["Phase", "", "Due"]);
  expect(opened.canSave).toBe(false);
  expect(opened.has("taskList.stop")).toBe(true);
  expect(opened.has("taskList.ended")).toBe(false);
});

it("says that it is no task list any more once the status is gone, and keeps the rest", () => {
  const rest = [column("Assignee", "person", "task.assignee"), column("Due", "date")];
  const mended = dialog(column("Phase", "status"), ...rest);
  expect(mended.has("taskList.ended")).toBe(true);
  expect(mended.chosen).toEqual(["Phase", "Assignee", ""]);
  expect(mended.canSave).toBe(true);
  const without = dialog(...rest);
  expect(without.has("taskList.noStatus")).toBe(true);
  expect(without.canSave).toBe(false);
  expect(without.has("taskList.stop")).toBe(true);
});
