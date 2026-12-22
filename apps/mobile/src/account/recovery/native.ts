import { Share } from "react-native";
import { expoReplicaFiles } from "../../storage/expo";
import { child } from "../../storage/layout";
import type { RecoveryFile, RecoveryIntent, RecoveryJournal } from "./flow";

export function fileJournal(key: string): RecoveryJournal {
  const path = async () => child(await expoReplicaFiles.root(), "recovery-" + key + ".json");
  return {
    async load() {
      const file = await path();
      return (await expoReplicaFiles.exists(file)) ? (JSON.parse(await expoReplicaFiles.readText(file)) as RecoveryIntent) : null;
    },
    async save(intent) {
      const file = await path();
      const stage = file + "." + expoReplicaFiles.randomId();
      await expoReplicaFiles.writeText(stage, JSON.stringify(intent), false);
      try {
        await expoReplicaFiles.replace(stage, file);
      } finally {
        await expoReplicaFiles.remove(stage);
      }
    },
    async remove() {
      await expoReplicaFiles.remove(await path());
    },
  };
}

export async function shareWork(content: string, files: readonly RecoveryFile[] = [], stillAuthorized?: () => Promise<boolean>): Promise<boolean> {
  const root = child(await expoReplicaFiles.root(), "recovery-exports");
  await expoReplicaFiles.mkdir(root, true);
  const directory = child(root, expoReplicaFiles.randomId());
  await expoReplicaFiles.mkdir(directory, true);
  const file = child(directory, "Nibloft-unsent-work.txt");
  try {
    if (stillAuthorized && !(await stillAuthorized())) return false;
    await expoReplicaFiles.writeText(file, content, true);
    for (const attachment of files) {
      if (stillAuthorized && !(await stillAuthorized())) return false;
      const copy = child(directory, attachment.name);
      await expoReplicaFiles.copy(attachment.path, copy, true);
      if (stillAuthorized && !(await stillAuthorized())) return false;
      const result = await Share.share({ url: "file://" + encodeURI(copy) });
      if (result.action !== Share.sharedAction) return false;
    }
    if (stillAuthorized && !(await stillAuthorized())) return false;
    const result = await Share.share({ url: "file://" + encodeURI(file) });
    return result.action === Share.sharedAction;
  } finally {
    await expoReplicaFiles.remove(directory);
  }
}
