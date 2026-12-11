import { retainSceneAccounts } from "../../modules/shell";
import { connection } from "../connection/runtime";
import { sceneAccounts } from "./policy";

// Runs while any account screen is shown, including when sign-out or deletion unmounts the shell.
function discardEndedAccounts() {
  const snapshot = connection.getSnapshot();
  if (snapshot.ready) void retainSceneAccounts(sceneAccounts(snapshot.accounts)).catch(() => undefined);
}
connection.subscribe(discardEndedAccounts);
discardEndedAccounts();
