// Who tells the person that a version is ready (or must be downloaded by hand). The web app of a recent server shows
// its own notice: it listens with `window.nibloftDesktop.onUpdateState`, and the preload tells the main process how
// many listeners the page has. The web app of an older server says nothing, so the app shows one native message box
// instead, once per version and run, when:
// - the window shows a page of the server (not the picker, where a form may be half typed, nor an identity provider's
//   sign-in page), and
// - that page has had a few seconds to start listening, and doesn't.

import type { DesktopUpdateState } from "@nibloft/shared/desktop";

import type { PageKind } from "../origins.js";

/** How long a page of the server has to start listening before the app speaks for it. */
export const PAGE_SETTLE_MS = 5_000;

export interface PromptInput {
  state: DesktopUpdateState;
  /** What the main window shows, null without a window. */
  page: PageKind | null;
  /** Listeners the page in the window has registered with `onUpdateState`. */
  listeners: number;
  /** Since the page was committed. */
  pageAgeMs: number;
  /** Versions already shown in a message box this run (by the menu or by this rule). */
  shown: ReadonlySet<string>;
}

export type PromptDecision = { show: "ready" | "manual"; version: string } | { waitMs: number } | null;

export function decidePrompt({ state, page, listeners, pageAgeMs, shown }: PromptInput): PromptDecision {
  const kind = state.status === "downloaded" ? "ready" : state.status === "manual" ? "manual" : null;
  const version = state.availableVersion;
  if (!kind || !version || shown.has(version)) return null;
  // Asked again when the window shows something else (`index.ts`).
  if (page !== "server" || listeners > 0) return null;
  if (pageAgeMs < PAGE_SETTLE_MS) return { waitMs: PAGE_SETTLE_MS - pageAgeMs };
  return { show: kind, version };
}
