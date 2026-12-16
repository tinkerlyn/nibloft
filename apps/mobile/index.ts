import "./src/runtime/install";
import { registerRootComponent } from "expo";
import { AppState } from "react-native";
import { MobileApp } from "./src/navigation/MobileApp";
import { ReplicaError } from "./src/storage/errors";
import { expoReplicaFiles, replicaStorage } from "./src/storage/expo";
import { child } from "./src/storage/layout";

registerRootComponent(MobileApp);

// An upgrade may follow a force quit while an older version was sharing a private CSV.
async function removeLegacyAuditExports() {
  const root = await expoReplicaFiles.root();
  const parent = root.slice(0, root.lastIndexOf("/"));
  const names = await expoReplicaFiles.list(parent);
  await Promise.all(names.filter((name) => name.startsWith("audit-export-")).map((name) => expoReplicaFiles.remove(child(parent, name))));
}

void removeLegacyAuditExports().catch(() => {
  console.warn("Audit export cleanup deferred");
});

function recoverReplicaDeletions() {
  void replicaStorage
    .initialize()
    .then((issues) => {
      if (issues.length) console.warn("Replica deletion recovery deferred", issues.length);
    })
    .catch((error: unknown) => {
      console.warn("Replica startup recovery deferred", error instanceof ReplicaError ? error.code : "unexpected-error");
    });
}

recoverReplicaDeletions();
AppState.addEventListener("change", (state) => {
  if (state === "active") recoverReplicaDeletions();
});
