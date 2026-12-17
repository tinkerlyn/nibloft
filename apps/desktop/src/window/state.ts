// The main window's position, size and maximized state, kept in `window-state.json` in the app's data folder and
// restored at the next start if it still fits a connected display.

import fs from "node:fs";
import path from "node:path";

import type { BrowserWindow, Rectangle } from "electron";

export const DEFAULT_SIZE = { width: 1280, height: 840 } as const;
export const MIN_SIZE = { width: 400, height: 500 } as const;
export const WINDOW_STATE_FILE = "window-state.json";
const SAVE_DELAY_MS = 500;
/** A window snapped to a display's edge can be reported a pixel past it. */
const EDGE_TOLERANCE = 1;
/** Where Windows puts a minimized window. */
const WINDOWS_MINIMIZED = -32000;

export interface WindowState {
  x: number;
  y: number;
  width: number;
  height: number;
  maximized: boolean;
}

type Rect = Pick<Rectangle, "x" | "y" | "width" | "height">;

/** What can be trusted of a saved file: whole numbers, at least the minimum size, not the bounds of a minimized window. */
export function parseWindowState(raw: unknown): WindowState | null {
  const s = raw as Partial<WindowState> | null;
  if (!s || typeof s !== "object") return null;
  const numbers = [s.x, s.y, s.width, s.height];
  if (!numbers.every((n) => typeof n === "number" && Number.isInteger(n) && Math.abs(n) < 100_000)) return null;
  const state = { x: s.x!, y: s.y!, width: s.width!, height: s.height!, maximized: s.maximized === true };
  if (state.width < MIN_SIZE.width || state.height < MIN_SIZE.height) return null;
  if (state.x <= WINDOWS_MINIMIZED || state.y <= WINDOWS_MINIMIZED) return null;
  return state;
}

export function fitsDisplay(bounds: Rect, display: Rect): boolean {
  return (
    bounds.x >= display.x - EDGE_TOLERANCE &&
    bounds.y >= display.y - EDGE_TOLERANCE &&
    bounds.x + bounds.width <= display.x + display.width + EDGE_TOLERANCE &&
    bounds.y + bounds.height <= display.y + display.height + EDGE_TOLERANCE
  );
}

/** The saved state if it fits one of the displays connected now (a laptop off its external screen…), else none. */
export function restorableState(saved: WindowState | null, displays: readonly Rect[]): WindowState | null {
  return saved && displays.some((display) => fitsDisplay(saved, display)) ? saved : null;
}

type WindowLike = Pick<BrowserWindow, "isMinimized" | "isMaximized" | "isFullScreen" | "getBounds" | "getNormalBounds">;

/**
 * The state to save now. A minimized window reports stale or meaningless bounds (Windows: -32000, macOS: its frame
 * before minimizing), so the state seen before is kept. A maximized or full-screen window saves its normal bounds, to
 * come back to when it is restored.
 */
export function currentState(win: WindowLike, previous: WindowState | null): WindowState | null {
  if (win.isMinimized()) return previous;
  const maximized = win.isMaximized();
  const bounds = maximized || win.isFullScreen() ? win.getNormalBounds() : win.getBounds();
  const state = parseWindowState({ ...roundRect(bounds), maximized });
  return state ?? previous;
}

function roundRect(r: Rect): Rect {
  return { x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), height: Math.round(r.height) };
}

export function loadWindowState(file: string): WindowState | null {
  try {
    return parseWindowState(JSON.parse(fs.readFileSync(file, "utf8")));
  } catch {
    return null;
  }
}

function saveWindowState(file: string, state: WindowState): void {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(`${file}.tmp`, JSON.stringify(state));
    fs.renameSync(`${file}.tmp`, file);
  } catch {
    // Losing the window's position is not worth bothering anyone about.
  }
}

/**
 * Saves the window's state shortly after it moves or resizes, and once more when it closes. Returns the function that
 * saves it now, for a window about to be destroyed without closing (a quit to install an update).
 */
export function trackWindowState(win: BrowserWindow, file: string, initial: WindowState | null): () => void {
  let last = initial;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const save = () => {
    clearTimeout(timer);
    timer = undefined;
    if (win.isDestroyed()) return;
    last = currentState(win, last);
    if (last) saveWindowState(file, last);
  };
  const schedule = () => {
    clearTimeout(timer);
    timer = setTimeout(save, SAVE_DELAY_MS);
  };
  for (const event of ["resize", "move", "maximize", "unmaximize", "enter-full-screen", "leave-full-screen"] as const) {
    win.on(event as "resize", schedule);
  }
  win.on("close", save);
  return save;
}
