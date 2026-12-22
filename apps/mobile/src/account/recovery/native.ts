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

/** Shares each file, then the work that names them. A file that can't be copied whole is left out and no longer named. */
export async function shareWork(
  content: string,
  files: readonly RecoveryFile[] = [],
  stillAuthorized: () => Promise<boolean> = async () => true,
  contentWithout: (names: ReadonlySet<string>) => string = () => content,
): Promise<boolean | "incomplete"> {
  const root = child(await expoReplicaFiles.root(), "recovery-exports");
  await expoReplicaFiles.mkdir(root, true);
  const directory = child(root, expoReplicaFiles.randomId());
  await expoReplicaFiles.mkdir(directory, true);
  const work = child(directory, "Nibloft-unsent-work.txt");
  try {
    // Copy everything before anything is shared: a file can go at any time, and the text has to say what is missing.
    const copies: string[] = [];
    const missing = new Set<string>();
    for (const { name, path, hash } of files) {
      if (!(await stillAuthorized())) return false;
      const copy = child(directory, name);
      try {
        await expoReplicaFiles.copy(path, copy, true);
        if ((await expoReplicaFiles.digest(copy)).hash === hash) copies.push(copy);
        else missing.add(name);
      } catch {
        missing.add(name);
      }
    }
    if (!(await stillAuthorized())) return false;
    await expoReplicaFiles.writeText(work, missing.size ? contentWithout(missing) : content, true);
    for (const file of [...copies, work]) {
      if (!(await stillAuthorized())) return false;
      const result = await Share.share({ url: "file://" + encodeURI(file) });
      if (result.action !== Share.sharedAction) return false;
    }
    return missing.size ? "incomplete" : true;
  } finally {
    await expoReplicaFiles.remove(directory);
  }
}
