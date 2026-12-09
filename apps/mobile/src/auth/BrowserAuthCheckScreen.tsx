import { reloadAppAsync } from "expo";
import { useRef, type ComponentRef } from "react";
import { findNodeHandle, View } from "react-native";
import { browserAuth } from "../../modules/browser-auth";
import { DEFAULT_REDIRECT_URI as SCHEME_CALLBACK } from "../connection/types";
import { codeFor } from "./authorization";

const authorize = "https://localhost:1/authorize";

export function BrowserAuthCheckScreen() {
  const anchor = useRef<ComponentRef<typeof View>>(null);
  const started = useRef(false);

  async function check() {
    const tag = findNodeHandle(anchor.current);
    const { writeCheckResult, reloadCheckStatus, prepareReloadCheck } = browserAuth;
    if (started.current || typeof tag !== "number" || !writeCheckResult || !reloadCheckStatus || !prepareReloadCheck) return;
    started.current = true;
    try {
      const reloaded = await reloadCheckStatus();
      const id = await browserAuth.acquire(tag);
      const first = browserAuth.start(id, authorize, SCHEME_CALLBACK, true).then(() => "callback", codeFor);
      if (reloaded === null) {
        if (!(await prepareReloadCheck(id))) throw new Error("The browser session did not start before reload.");
        await reloadAppAsync("Nibloft browser auth reload check");
        return;
      }

      const secondFlow = await browserAuth.acquire(tag).then(() => "acquired", codeFor);
      const second = await browserAuth.start(id, authorize, SCHEME_CALLBACK, true).then(() => "callback", codeFor);
      await browserAuth.cancel(id);
      const cancelled = await first;
      await browserAuth.release(id);
      await writeCheckResult(
        JSON.stringify({
          secondFlow,
          second,
          cancelled,
          reloaded,
          matching: browserAuth.checkCallbackMatching?.(),
          embeddedRelease: !__DEV__,
          hermes: "HermesInternal" in globalThis,
        }),
      );
    } catch (error) {
      await writeCheckResult(JSON.stringify({ error: codeFor(error), message: error instanceof Error ? error.message : undefined }));
    }
  }

  return (
    <View
      style={{ flex: 1 }}
      ref={anchor}
      collapsable={false}
      onLayout={() => {
        void check();
      }}
    />
  );
}
