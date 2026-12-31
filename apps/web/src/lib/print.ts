import { useEffect, useRef, useSyncExternalStore } from "react";
import { flushSync } from "react-dom";
import { t } from "@nibloft/shared";
import { dismissToast, toast } from "../components/Toasts";
import { getFocusedPane, usePane, watchPlace } from "./panes";
import { checkAuthorization, lossGeneration } from "./offline-authorization";
import { captureContentAccess } from "./content-access";

/**
 * Printing a page (and "Save as PDF", which is the browser's printer of that name).
 *
 * The print stylesheet (index.css, `@media print`) hides what is not the page: sidebar, buttons, handles, panels.
 * It opens toggles and lets the page run over several sheets. What CSS alone can't do is done here, while the
 * browser prints: databases show all their rows (not only the first batch), and a dark theme is put aside.
 *
 * Ctrl+P works too (`usePrintKey`). The browser's own menu can't be made to wait: its `beforeprint` puts the page in the same state, and
 * what isn't loaded by then, such as a view on a tab never opened, is missing on the sheets.
 */

/** Where a new sheet starts: never on its own, before each heading 1, or before headings 1 and 2. */
export type PrintBreaks = "none" | "h1" | "h2";

export interface PrintOptions {
  breaks: PrintBreaks;
  /** The address of each link is written after it, since a sheet of paper can't be clicked. */
  linkUrls: boolean;
}

const OPTIONS_KEY = "nibloft-print";
export const DEFAULT_PRINT_OPTIONS: PrintOptions = { breaks: "none", linkUrls: true };

export function readPrintOptions(): PrintOptions {
  try {
    const saved = JSON.parse(localStorage.getItem(OPTIONS_KEY) ?? "null") as Partial<PrintOptions> | null;
    if (!saved || typeof saved !== "object") return DEFAULT_PRINT_OPTIONS;
    return {
      breaks: saved.breaks === "h1" || saved.breaks === "h2" ? saved.breaks : "none",
      linkUrls: saved.linkUrls !== false,
    };
  } catch {
    return DEFAULT_PRINT_OPTIONS;
  }
}

function saveOptions(options: PrintOptions) {
  try {
    localStorage.setItem(OPTIONS_KEY, JSON.stringify(options));
  } catch {
    // Private window: the choice is only for this time.
  }
}

/** The options as attributes of <html>, which the print stylesheet reads. */
function applyOptions(options: PrintOptions) {
  const root = document.documentElement;
  if (options.breaks === "none") delete root.dataset.printBreaks;
  else root.dataset.printBreaks = options.breaks;
  if (options.linkUrls) root.dataset.printLinks = "";
  else delete root.dataset.printLinks;
}

let printing = false;
let wasDark = false;
const listeners = new Set<() => void>();

function setPrinting(on: boolean) {
  if (printing === on) return;
  printing = on;
  const root = document.documentElement;
  if (on) {
    // Paper is white: the dark theme is put aside while printing.
    wasDark = root.classList.contains("dark");
    root.classList.remove("dark");
    root.dataset.printing = "";
    // With two pages side by side, the one being worked in is printed.
    root.dataset.printPane = getFocusedPane();
  } else {
    if (wasDark) root.classList.add("dark");
    delete root.dataset.printing;
    delete root.dataset.printPane;
  }
  // At once, before the browser lays the page out for printing.
  flushSync(() => listeners.forEach((l) => l()));
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** True while the page is being printed: views show everything instead of a batch at a time. */
export function usePrinting(): boolean {
  return useSyncExternalStore(subscribe, () => printing);
}

if (typeof window !== "undefined") {
  // Ctrl+P, or the browser's menu: same state as the button, with the options last chosen.
  window.addEventListener("beforeprint", () => {
    flushSync(checkAuthorization);
    if (!printing) applyOptions(readPrintOptions());
    leaveField();
    setPrinting(true);
  });
  window.addEventListener("afterprint", () => setPrinting(false));
}

/** What is being typed in a property is saved first: the sections of another tab are drawn anew for the paper. */
function leaveField() {
  const active = document.activeElement as HTMLElement | null;
  if (active?.closest("[data-layout-column]")) active.blur();
}

const nextFrame = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));

/**
 * Prints the open page with these options (remembered for the next time). Every row is put on the page first, and
 * the images still loading are awaited a moment, so the sheets aren't printed half filled. Who goes to another page meanwhile
 * doesn't get that one printed.
 */
export async function printPage(options: PrintOptions, allowed = captureContentAccess()) {
  if (!allowed()) return;
  // Content of anything lost meanwhile may still be on the sheets.
  const before = lossGeneration();
  const stays = watchPlace();
  saveOptions(options);
  applyOptions(options);
  leaveField();
  setPrinting(true);
  await nextFrame();
  await nextFrame();
  const page = document.querySelector("main") ?? document.body;
  let notice: number | undefined;
  const slow = setTimeout(() => (notice = toast({ text: t("print.preparing"), lasts: true })), 500);
  const complete = await rowsLoaded(page, 10_000, stays);
  await imagesLoaded(page, stays() ? 3000 : 0);
  clearTimeout(slow);
  if (notice !== undefined) dismissToast(notice);
  try {
    flushSync(checkAuthorization);
    if (!stays() || !allowed() || before !== lossGeneration()) return;
    window.print();
    if (!complete) toast({ text: t("print.incomplete"), tone: "error" });
  } finally {
    // window.print() returns once the dialog is closed (most browsers); afterprint may not come on all of them.
    setPrinting(false);
  }
}

/** On a Mac, Ctrl+P goes up a line in a text. */
export const isPrintKey = ({ key, ctrlKey, metaKey, shiftKey, altKey }: KeyboardEvent) =>
  key.toLowerCase() === "p" && !shiftKey && !altKey && (/Mac|iPhone|iPad/.test(navigator.platform) ? metaKey && !ctrlKey : ctrlKey && !metaKey);

/** Ctrl+P (⌘P) on a page prints as its menu does, with the options last chosen: the browser's own print waits for nothing. */
export function usePrintKey(allowed: () => boolean) {
  const pane = usePane();
  const latest = useRef(allowed);
  latest.current = allowed;
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (!isPrintKey(event) || event.defaultPrevented || getFocusedPane() !== pane) return;
      event.preventDefault();
      if (!event.repeat && !printing) void printPage(readPrintOptions(), latest.current);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [pane]);
}

/** Waits for the views (database/ViewSlot.tsx), lists and names of links on the page that are only read now, for at most `ms`. Whether all are there. */
async function rowsLoaded(root: Element, ms: number, goOn: () => boolean) {
  const until = Date.now() + ms;
  const waits = () => !!root.querySelector("[data-print-wait]");
  while (waits() && goOn() && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 50));
  return !waits();
}

/** Waits for the images of an element to load (lazy ones are asked to load now), for at most `ms`. */
function imagesLoaded(root: Element, ms: number) {
  const pending = [...root.querySelectorAll("img")].filter((img) => {
    if (img.loading === "lazy") img.loading = "eager";
    return !img.complete;
  });
  if (!pending.length) return Promise.resolve();
  const all = Promise.all(
    pending.map(
      (img) =>
        new Promise<void>((resolve) => {
          img.addEventListener("load", () => resolve(), { once: true });
          img.addEventListener("error", () => resolve(), { once: true });
        }),
    ),
  );
  return Promise.race([all, new Promise<void>((resolve) => setTimeout(resolve, ms))]);
}

/** Opens the browser's PDF viewer, whose print command uses the original PDF bytes. */
export function openOriginalForPrint(url: string) {
  window.open(url, "_blank", "noopener");
}
