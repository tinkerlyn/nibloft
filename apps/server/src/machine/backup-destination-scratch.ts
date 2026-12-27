import fs from "node:fs/promises";
import path from "node:path";

export const storageError = () => new Error("Backup destination storage operation failed");

/** A new folder in the scratch root, which must be this account's alone and outside the live data. */
export async function makeScratch(scratchRoot: string, dataDir: string, prefix: string) {
  try {
    const root = await fs.realpath(scratchRoot);
    const relative = path.relative(await fs.realpath(dataDir), root);
    const stat = await fs.stat(root);
    if (
      (!path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`)) ||
      !stat.isDirectory() ||
      (process.platform !== "win32" && ((stat.mode & 0o077) !== 0 || stat.uid !== process.getuid!()))
    ) {
      throw new Error();
    }
    return await fs.mkdtemp(path.join(root, prefix));
  } catch {
    throw new Error("Backup destination scratch must be private and outside the live data directory");
  }
}

export async function disposeScratch(directory: string) {
  await fs.rm(directory, { recursive: true, force: true }).catch(() => {
    throw storageError();
  });
}
