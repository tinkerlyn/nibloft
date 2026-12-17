// Who may call the main process. `ipcMain` hears every web contents of the app, child windows included, and the
// preload runs on every page the window loads, an identity provider's too. So each call is checked here, not only
// where the bridge is exposed: it must come from the main window's top-level frame (not a child window, not an
// embedded frame), and that frame must be on a page allowed for the channel.

import { pageKind } from "../origins.js";

export type TrustedKind = "launcher" | "server";

export interface FrameLike {
  readonly url: string;
}

export interface IpcEventLike {
  readonly sender: { readonly id: number };
  readonly senderFrame: FrameLike | null;
}

export interface MainContentsLike {
  readonly id: number;
  readonly mainFrame: FrameLike;
}

/** The kind of trusted page that sent `event`, or null if it isn't one. */
export function trustedSenderKind(event: IpcEventLike, main: MainContentsLike | null, server: string | null): TrustedKind | null {
  if (!main || event.sender.id !== main.id) return null;
  let url: string;
  try {
    // A frame that navigated away or was destroyed meanwhile is gone: Electron gives null, or throws on access.
    if (!event.senderFrame || event.senderFrame !== main.mainFrame) return null;
    url = event.senderFrame.url;
  } catch {
    return null;
  }
  const kind = pageKind(url, server);
  return kind === "launcher" || kind === "server" ? kind : null;
}

export function isAllowedSender(event: IpcEventLike, main: MainContentsLike | null, server: string | null, allowed: readonly TrustedKind[]): boolean {
  const kind = trustedSenderKind(event, main, server);
  return kind !== null && allowed.includes(kind);
}
