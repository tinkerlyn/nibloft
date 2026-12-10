import { browserAuth } from "../../modules/browser-auth";
import { codeFor } from "../auth/authorization";
import { assertActive } from "../connection/http";
import { watchSecurityCallback } from "./browserCallback";
import type { WithSecurityBrowser } from "./stepUp";

export function anchoredSecurityBrowser(anchorTag: number): WithSecurityBrowser {
  return async (signal, run) => {
    assertActive(signal);
    const id = await browserAuth.acquire(anchorTag);
    const cancel = () => void browserAuth.cancelBrowser(id).catch(() => undefined);
    signal.addEventListener("abort", cancel, { once: true });
    try {
      assertActive(signal);
      return await run({
        open: async (url, redirect, browserSignal, state) => {
          assertActive(browserSignal);
          let unwatch: (() => void) | undefined;
          const linked = new Promise<string>((receive) => {
            if (state) unwatch = watchSecurityCallback({ redirect, state, receive });
          });
          browserSignal.addEventListener("abort", cancel, { once: true });
          try {
            return await Promise.race([browserAuth.start(id, url, redirect, false), linked]);
          } catch (error) {
            if (codeFor(error) === "cancelled") return null;
            throw error;
          } finally {
            unwatch?.();
            browserSignal.removeEventListener("abort", cancel);
            await browserAuth.cancelBrowser(id).catch(() => undefined);
          }
        },
        beginExchange: () => browserAuth.beginExchange(id),
      });
    } finally {
      signal.removeEventListener("abort", cancel);
      await browserAuth.release(id).catch(() => undefined);
    }
  };
}
