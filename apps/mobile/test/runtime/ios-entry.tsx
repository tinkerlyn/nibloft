import "../../src/runtime/install";
import { registerRootComponent } from "expo";
import { getRandomValues as expoGetRandomValues } from "expo-crypto";
import { useEffect } from "react";
import { Text } from "react-native";
import { nibloftCore } from "../../modules/nibloft-core";
import { getRandomValues as lib0GetRandomValues } from "../../src/runtime/lib0-webcrypto";
import { crashStorageTest } from "../storage/crash-fixture";
import { iosStorageCorpus } from "../storage/ios-fixture";
import { corpora } from "./corpora";
import { runCase, type RuntimeResult } from "./suite";

async function run() {
  const crashMode = nibloftCore.replicaCrashMode();
  if (crashMode) {
    await crashStorageTest(crashMode);
    return;
  }
  if (!nibloftCore.checkReplicaLeaseReload()) throw new Error("Replica leases did not survive the runtime invalidation test.");
  const hermesInternal = (
    globalThis as {
      HermesInternal?: { getRuntimeProperties?: () => Record<string, unknown> };
    }
  ).HermesInternal;
  const results: RuntimeResult[] = [];
  for (const test of [...corpora, ...iosStorageCorpus]) results.push(await runCase(test));
  await nibloftCore.writeSmokeResult(
    JSON.stringify({
      checks: {
        hermes: hermesInternal != null,
        hermesRuntime: hermesInternal?.getRuntimeProperties?.(),
        developmentBundle: __DEV__,
        nativeLib0Entropy: lib0GetRandomValues === expoGetRandomValues,
        replicaLeaseReload: true,
      },
      results,
    }),
  );
}

function RuntimeTests() {
  const enabled = nibloftCore.smokeRequested();
  useEffect(() => {
    if (enabled) void run().catch((error: unknown) => nibloftCore.writeSmokeResult(JSON.stringify({ error: String(error) })));
  }, [enabled]);
  return <Text>{enabled ? "Nibloft runtime checks" : "Launch with --nibloft-smoke to run runtime checks"}</Text>;
}

registerRootComponent(RuntimeTests);
