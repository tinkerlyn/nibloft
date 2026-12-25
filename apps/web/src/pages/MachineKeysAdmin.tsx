import { useEffect, useState, useSyncExternalStore } from "react";
import { useSession } from "../lib/session";
import { subscribeToSessionChange } from "../lib/session-change";
import { copyText } from "../lib/browser";
import { createMachineKeysClient } from "../machine-keys/client";
import { bindLifecycle, createMachineKeysController } from "../machine-keys/controller";
import { MachineKeysView } from "../machine-keys/MachineKeysView";

/**
 * Administration › Machine keys: the keys other servers use to manage this instance through the machine API.
 * Everything it knows is kept in a controller of its own, never in the shared query cache or in browser storage, so
 * that a one-time secret can be dropped for certain: when dismissed, when this page is left, and when the session
 * changes.
 */
export function MachineKeysAdmin() {
  const { user } = useSession();
  const userId = user?.id;
  const [controller] = useState(() => createMachineKeysController({ client: createMachineKeysClient(), copy: copyText }));
  const state = useSyncExternalStore(controller.subscribe, controller.getState);

  useEffect(() => {
    const unbind = bindLifecycle(controller, {
      onSessionChange: subscribeToSessionChange,
      onPageHide: (listener) => {
        window.addEventListener("pagehide", listener);
        return () => window.removeEventListener("pagehide", listener);
      },
    });
    void controller.load();
    return () => {
      unbind();
      // Leaving the section, or another administrator signing in: nothing stays behind, the secret least of all.
      controller.reset();
    };
  }, [controller, userId]);

  return <MachineKeysView state={state} controller={controller} now={new Date()} />;
}
