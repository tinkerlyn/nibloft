import { requireNativeModule } from "expo";
import type { AuthBrowser, FlowActivity } from "../../src/auth/authorization";

export const browserAuth = requireNativeModule<
  AuthBrowser & {
    addListener(event: "onFlowChange", listener: (activity: FlowActivity) => void): { remove(): void };
    claimedRedirectUri(): string | null;
    appVersion(): string | null;
    consumeColdStart(): Promise<boolean>;
    simulatorMode(): "check" | null;
    checkCallbackMatching?(): Record<string, boolean>;
    prepareReloadCheck?(id: string): Promise<boolean>;
    reloadCheckStatus?(): Promise<boolean | null>;
    simulateSceneDisconnect?(id: string): Promise<boolean>;
    writeCheckResult?(json: string): Promise<void>;
  }
>("BrowserAuth");
