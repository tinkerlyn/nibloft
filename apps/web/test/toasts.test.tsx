import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { expect, it } from "vitest";
import { toast, toastError, Toasts } from "../src/components/Toasts";

const shown = () =>
  renderToStaticMarkup(
    <MemoryRouter>
      <Toasts />
    </MemoryRouter>,
  );

it("announces an error at once, with its message, and other messages politely", () => {
  expect(shown()).toBe("");
  toast({ text: "Saved" });
  expect(shown()).toContain('role="status"');
  expect(shown()).not.toContain('role="alert"');
  toastError(new Error("This page is locked"));
  expect(shown()).toMatch(/role="alert"[^>]*><span[^>]*>This page is locked</);
  toastError("Offline");
  expect(shown()).toContain(">Offline<");
});

it("keeps three messages at most", () => {
  for (let i = 0; i < 10; i++) toastError(new Error(`Failed ${i}`));
  expect(shown().match(/Failed \d/g)).toEqual(["Failed 7", "Failed 8", "Failed 9"]);
});
