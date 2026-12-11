import { expect, it, vi } from "vitest";
import { useCommandRunner } from "./useCommandRunner";

const hooks = vi.hoisted(() => ({ ref: undefined as { current: unknown } | undefined }));
vi.mock("react", () => ({
  useRef: (initial: unknown) => (hooks.ref ??= { current: initial }),
  useLayoutEffect: (effect: () => void) => effect(),
  useCallback: (callback: unknown) => callback,
}));

it("rechecks the current command list when the palette dismisses", () => {
  const previous = vi.fn();
  const current = vi.fn();
  const trash = { id: "page:trash", title: () => "Trash", section: "page" as const };
  const back = { id: "history:back", title: () => "Back", section: "go" as const };
  const choose = useCommandRunner([trash, back], "page-a", previous);
  useCommandRunner([back], "page-a", current);
  choose(trash.id);
  expect(current).not.toHaveBeenCalled();
  choose(back.id);
  expect(current).toHaveBeenCalledExactlyOnceWith(back.id, back);
  expect(previous).not.toHaveBeenCalled();
});

it("discards a delayed page action if selection switched to a different page", () => {
  const run = vi.fn();
  const trash = { id: "page:trash", title: () => "Trash", section: "page" as const };
  const previous = useCommandRunner([trash], "page-a", run);
  const current = useCommandRunner([trash], "page-b", run);
  previous(trash.id);
  expect(run).not.toHaveBeenCalled();
  current(trash.id);
  expect(run).toHaveBeenCalledExactlyOnceWith(trash.id, trash);
});
