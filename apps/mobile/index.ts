import "./src/runtime/install";
import { registerRootComponent } from "expo";
import { AppState } from "react-native";
import { removeAbandonedAuditExports } from "./src/admin/audit/share";
import { MobileApp } from "./src/navigation/MobileApp";
import { ReplicaError } from "./src/storage/errors";
import { expoReplicaFiles, replicaStorage } from "./src/storage/expo";

registerRootComponent(MobileApp);

void removeAbandonedAuditExports(expoReplicaFiles).catch(() => {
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
