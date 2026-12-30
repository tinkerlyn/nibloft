import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useEditedProperty } from "../src/database/useEditedProperty";
import { draw, forget } from "./hookedTree";

vi.mock("react", async (original) => ({
  ...(await original<typeof import("react")>()),
  ...(await import("./hookedTree")).reactHooks,
  useEffectEvent: <T,>(run: T) => run,
}));

/** An element as far as the hook asks: `editor` is a field that text is typed into. */
const element = (editor = false) => ({ isConnected: true, closest: () => null, matches: (selector: string) => editor && selector === "input" });
const page = { activeElement: null as unknown, menu: false, listeners: new Set<[string, (event: object) => void]>() };
let hook: ReturnType<typeof useEditedProperty>;
function Properties() {
  hook = useEditedProperty();
  return null;
}
const redraw = () => void draw(<Properties />);

beforeEach(() => {
  vi.useFakeTimers();
  forget();
  Object.assign(page, { activeElement: null, menu: false, listeners: new Set() });
  vi.stubGlobal("document", {
    get activeElement() {
      return page.activeElement;
    },
    querySelector: () => (page.menu ? {} : null),
    addEventListener: (type: string, listener: (event: object) => void) => page.listeners.add([type, listener]),
    removeEventListener: (type: string, listener: (event: object) => void) => {
      for (const entry of page.listeners) if (entry[0] === type && entry[1] === listener) page.listeners.delete(entry);
    },
  });
  redraw();
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

/** An event as the browser sends it: the document's listeners first, then React's on the property, then what it does. */
function event(type: "pointerdown" | "pointerup" | "click" | "keydown" | "keyup", property?: string, does = () => {}, target = element()) {
  const native = { type };
  for (const [listened, listener] of [...page.listeners]) if (listened === type) listener(native);
  const handlers = property && hook.watch(property, false);
  const react = { nativeEvent: native, target } as never;
  if (handlers && type === "pointerdown") handlers.onPointerDownCapture(react);
  if (handlers && type === "click") handlers.onClickCapture(react);
  if (handlers && type === "keydown") handlers.onKeyDownCapture(react);
  redraw();
  does();
  vi.runAllTimers();
  redraw();
}
function press(property?: string, does?: () => void) {
  event("pointerdown", property);
  event("pointerup", property);
  event("click", property, does);
}
const at = () => [hook.edited?.propertyId ?? null, hook.busy];

it("stays at a property while its menu is open, without any focus, as Safari has it", () => {
  press("who", () => (page.menu = true));
  expect(at()).toEqual(["who", true]);
  // A press on a name in the menu: from its start to its end the property is there.
  event("pointerdown", "who");
  expect(at()).toEqual(["who", true]);
  event("pointerup", "who");
  event("click", "who", () => (page.menu = false));
  expect(at()).toEqual([null, false]);

  // Opened with a key, closed with another one.
  event("keydown", "who", () => (page.menu = true));
  event("keyup");
  expect(at()).toEqual(["who", true]);
  event("keyup", undefined, () => (page.menu = false));
  expect(at()).toEqual([null, false]);
});

it("leaves it with a press elsewhere, and goes to the property pressed next", () => {
  press("who", () => (page.menu = true));
  event("pointerdown", "due");
  expect(at()).toEqual(["due", true]);
  event("pointerup", "due", () => (page.menu = false));
  expect(at()).toEqual([null, false]);
  press("due", () => (page.menu = true));
  // Another menu of the page opens: it isn't the property's.
  event("pointerdown");
  expect(hook.edited).toBeNull();
  event("pointerup");
  expect(at()).toEqual([null, false]);
});

it("follows the focus while somebody types, and doesn't wait for a press that opened nothing", () => {
  const field = element(true);
  page.activeElement = field;
  hook.watch("notes", true).onFocus({ target: field } as never);
  redraw();
  expect(at()).toEqual(["notes", true]);
  event("keydown", "notes", undefined, field);
  expect(hook.edited).toMatchObject({ hidden: true });
  page.activeElement = null;
  event("keyup");
  expect(at()).toEqual([null, false]);
  press("done");
  expect(at()).toEqual([null, false]);
});

it("stays busy from the press that leaves a field until its click is done", () => {
  const field = element(true);
  page.activeElement = field;
  hook.watch("title", false).onFocus({ target: field } as never);
  redraw();
  expect(hook.busy).toBe(true);
  event("pointerdown", undefined, () => {
    page.activeElement = null;
  });
  // The field has lost the focus, and a page rearranged now would take away what is being pressed.
  expect(hook.edited).toBeNull();
  expect(hook.busy).toBe(true);
  event("pointerup");
  expect(hook.busy).toBe(false);
});
