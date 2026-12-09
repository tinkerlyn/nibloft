import { requireNativeModule } from "expo";

export const nibloftAbout = requireNativeModule<{
  buildNumber(): string | null;
  readBundleResource(name: "LICENSE" | "NOTICE" | "THIRD-PARTY-NOTICES" | "notices"): Promise<string>;
  fixtureRequested(): boolean;
  writeCheckResult(json: string): Promise<void>;
}>("NibloftAbout");
