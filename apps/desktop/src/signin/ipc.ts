// The bridge's side of the sign-in through the browser (`signInWithBrowser`, `cancelBrowserSignIn`): what a page may
// ask, and when. `ipc/register.ts` has already checked that the caller is the connected server's page in the main
// window's top frame, and the preload that the page is handling a click or a key press (`navigator.userActivation`).
//
// A server's own approval page could complete a sign-in without the person (it receives everything it needs), and a
// completed sign-in brings the window to the front, where the page could start the next one. The click needed for each
// start breaks that loop; besides, starts without input in the window since the previous one wait longer each time, and
// the window takes the focus from other apps only once per input in it.

import os from "node:os";

import type { SignInResult } from "./browserSignIn.js";

/** The least time between two starts a page asks for, so that a page cannot open browser tab after tab. */
export const SIGN_IN_INTERVAL_MS = 2000;
/** The longest wait between two starts with no input in the window between them: it doubles from `SIGN_IN_INTERVAL_MS`. */
export const MAX_SIGN_IN_INTERVAL_MS = 5 * 60_000;

/** Input events of the person in the main window (`webContents` "input-event"), not mouse moves or scrolling. */
export const USER_INPUT_TYPES: ReadonlySet<string> = new Set(["mouseDown", "rawKeyDown", "keyDown", "touchStart", "gestureTap"]);

/** When the person last clicked, typed or tapped in the main window. */
export class UserInput {
  private last = -Infinity;

  get lastAt(): number {
    return this.last;
  }

  note(type: string, now: number): void {
    if (USER_INPUT_TYPES.has(type)) this.last = now;
  }
}

/**
 * Whether bringing the window to the front may take the focus from the app in use: the first time, and then only after
 * new input in the window since the last time. Otherwise the window only asks for attention (dock, taskbar).
 */
export function focusGate(input: Pick<UserInput, "lastAt">): (now: number) => boolean {
  let last = -Infinity;
  return (now) => {
    if (last !== -Infinity && input.lastAt <= last) return false;
    last = now;
    return true;
  };
}

/** The page's argument: `{ next?: string }`, nothing else. */
export function parseSignInOptions(value: unknown): { next?: string } {
  if (value === undefined || value === null) return {};
  if (typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid argument");
  const next = (value as { next?: unknown }).next;
  if (next === undefined) return {};
  if (typeof next !== "string" || next.length > 2048) throw new Error("Invalid argument");
  return { next };
}

export interface StarterDeps {
  /** The connected server's origin, null on the picker. */
  origin(): string | null;
  /** Whether the main window has the focus: a page in a window in the background starts nothing. */
  focused(): boolean;
  now(): number;
  start(origin: string, next: string | undefined): Promise<SignInResult>;
  /** When the person last clicked or typed in the window (`UserInput`). */
  lastInputAt(): number;
  intervalMs?: number;
}

/**
 * A start asked for by a page: only from a focused window, at most one per `SIGN_IN_INTERVAL_MS`, and, when nobody
 * clicked or typed in the window since the previous start, twice as long as the previous wait (up to
 * `MAX_SIGN_IN_INTERVAL_MS`).
 */
export function signInStarter(deps: StarterDeps): (value: unknown) => Promise<SignInResult> {
  let last = -Infinity;
  let unattended = 0;
  const interval = deps.intervalMs ?? SIGN_IN_INTERVAL_MS;
  return async (value) => {
    const { next } = parseSignInOptions(value);
    const origin = deps.origin();
    const now = deps.now();
    const attended = deps.lastInputAt() > last;
    const wait = attended ? interval : Math.min(interval * 2 ** unattended, MAX_SIGN_IN_INTERVAL_MS);
    if (!origin || !deps.focused() || now - last < wait) return { ok: false, code: "busy" };
    unattended = attended ? 0 : unattended + 1;
    last = now;
    return deps.start(origin, next);
  };
}

/**
 * Test hooks, for development runs only (an installed app ignores them, like `NIBLOFT_DESKTOP_DEV_UPDATES`):
 * - `NIBLOFT_DESKTOP_SIGNIN_URL_FILE=<path>`: the sign-in page's address is written to that file instead of opening
 *   the browser, so that an automated test can open it in a browser of its own.
 * - `NIBLOFT_DESKTOP_SIGNIN_TIMEOUT_MS=<ms>`: a shorter wait than five minutes.
 */
export function signInTestHooks(isPackaged: boolean, env: Record<string, string | undefined>): { urlFile: string | null; timeoutMs: number | undefined } {
  if (isPackaged) return { urlFile: null, timeoutMs: undefined };
  const urlFile = env.NIBLOFT_DESKTOP_SIGNIN_URL_FILE?.trim() || null;
  const timeout = Number(env.NIBLOFT_DESKTOP_SIGNIN_TIMEOUT_MS);
  return { urlFile, timeoutMs: Number.isInteger(timeout) && timeout > 0 ? timeout : undefined };
}

/** This computer's name for the approval page ("Work laptop"), without controls, or the app and system names. */
export function deviceName(hostname: string = os.hostname(), fallback = "Nibloft"): string {
  const name = hostname
    .replace(/\.local$/i, "")
    .replace(/[\p{Cc}\p{Bidi_Control}]/gu, "")
    .trim()
    .slice(0, 80);
  return name || fallback;
}
