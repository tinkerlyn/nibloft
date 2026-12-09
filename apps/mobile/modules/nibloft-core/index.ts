import { requireNativeModule } from "expo";

export const nibloftCore = requireNativeModule<{
  ping(): string;
  smokeRequested(): boolean;
  checkFileProtection(): Promise<{
    requestedClass: string;
    reportedClass: string | null;
    contentsMatch: boolean;
  }>;
  resizeSmokeWindow(expanded: boolean): Promise<void>;
  writeSmokeResult(json: string): Promise<void>;
}>("NibloftCore");
