// Ctrl+P (⌘P) on a page: prints as the page's menu does, says so when that takes a while, and gives up when the page is left.
import { t } from "@nibloft/shared";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Toasts } from "../src/components/Toasts";
import { setMainPane } from "../src/lib/panes";
import { usePrintKey } from "../src/lib/print";
import type { TinyNode } from "./tinyDom";

const { print } = await vi.hoisted(async () => {
  const { tinyDom } = await import("./tinyDom");
  const document = tinyDom();
  const body = (document.createElement as (tag: string) => TinyNode)("body");
  Object.assign(body, { querySelectorAll: () => [] });
  Object.assign(document, { body, activeElement: null });
  Object.assign(document.documentElement as object, { dataset: {}, classList: { contains: () => false, remove() {}, add() {} } });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("navigator", { platform: "Win32", userAgent: "", onLine: true });
  vi.stubGlobal("requestAnimationFrame", (run: () => void) => setTimeout(run, 16));
  const print = vi.fn();
  // The faked ones: a DOM window keeps those it was made with.
  Object.assign(window, { print, setTimeout: (run: () => void, ms: number) => setTimeout(run, ms), clearTimeout: (timer: number) => clearTimeout(timer) });
  return { print };
});
vi.mock("../src/lib/panes", async (original) => ({ ...(await original<object>()), usePane: () => "main" }));

const allowed = vi.fn(() => true);
const Page = () => (usePrintKey(allowed), null);
let root: Root;
let shown: TinyNode;
let waiting: TinyNode;
beforeEach(async () => {
  vi.useFakeTimers();
  print.mockClear();
  allowed.mockReturnValue(true);
  setMainPane("/page/one?tab=a", () => {});
  waiting = document.createElement("i") as unknown as TinyNode;
  shown = document.createElement("div") as unknown as TinyNode;
  root = createRoot(shown as unknown as Element);
  await act(async () =>
    root.render(
      <>
        <Page />
        <Toasts />
      </>,
    ),
  );
});
afterEach(async () => {
  waiting.parentNode?.removeChild(waiting);
  await act(async () => void (await vi.advanceTimersByTimeAsync(30_000)));
  await act(async () => root.unmount());
  vi.useRealTimers();
});
const press = async () => {
  const event = Object.assign(new Event("keydown", { cancelable: true }), { key: "p", ctrlKey: true, metaKey: false, shiftKey: false, altKey: false });
  await act(async () => void window.dispatchEvent(event));
  return event.defaultPrevented;
};
const pass = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
const notices = () => shown.having("data-toast").map(({ textContent }) => textContent);
/** Something on the page is still loading. */
const load = () => {
  waiting.setAttribute("data-print-wait", "");
  (document.body as unknown as TinyNode).appendChild(waiting);
};
const loaded = () => waiting.removeAttribute("data-print-wait");

it("prints in place of the browser, unless the page may not be shown any more", async () => {
  expect(await press()).toBe(true);
  await pass(400);
  expect(print).toHaveBeenCalledOnce();
  expect(notices()).toEqual([]);
  allowed.mockReturnValue(false);
  await press();
  await pass(400);
  expect(print).toHaveBeenCalledOnce();
  await act(async () => root.render(null));
  expect(await press()).toBe(false);
});

it("waits for what is still loading, says so, and prints once", async () => {
  load();
  await press();
  await pass(6000);
  expect(notices()).toEqual([t("print.preparing")]);
  await press();
  // Another tab of the same page is no other page.
  setMainPane("/page/one?tab=b", () => {});
  loaded();
  await pass(200);
  expect(print).toHaveBeenCalledOnce();
  expect(notices()).toEqual([]);
});

it("prints after ten seconds what is there, and says that something is missing", async () => {
  load();
  await press();
  await pass(9000);
  expect(print).not.toHaveBeenCalled();
  await pass(1500);
  expect(print).toHaveBeenCalledOnce();
  expect(notices()).toEqual([t("print.incomplete")]);
});

it("doesn't print another page when the person went there meanwhile", async () => {
  load();
  await press();
  await pass(1500);
  setMainPane("/page/two", () => {});
  await pass(200);
  expect(notices()).toEqual([]);
  expect("printing" in document.documentElement.dataset).toBe(false);
  loaded();
  await pass(12_000);
  expect(print).not.toHaveBeenCalled();
  // The next one is printed as any.
  await press();
  await pass(400);
  expect(print).toHaveBeenCalledOnce();
});
