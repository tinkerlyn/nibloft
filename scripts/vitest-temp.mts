import { makeTestTempDir, removeTestTempDir } from "./test-temp.mjs";

export function setup(project: { config: { env?: Record<string, string> } }) {
  const root = makeTestTempDir("nibloft-test-run-");
  // The workers and their child processes inherit the run's temp directory.
  project.config.env = { ...project.config.env, TMPDIR: root };
  return () => {
    if (process.env.NIBLOFT_KEEP_TEST_TMP === "1") console.log(`Kept test temp files in ${root}`);
    return removeTestTempDir(root);
  };
}

export async function withTestTempDir(runSuite: () => Promise<void>): Promise<void> {
  const root = process.env.TMPDIR;
  const dir = makeTestTempDir("file-");
  process.env.TMPDIR = dir;
  try {
    await runSuite();
  } finally {
    if (root === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = root;
    await removeTestTempDir(dir);
  }
}
