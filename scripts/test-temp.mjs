import { mkdtempSync, rmSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const removeOptions = { recursive: true, force: true, maxRetries: 3, retryDelay: 50 };

export function makeTestTempDir(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}

export async function removeTestTempDir(dir) {
  if (process.env.NIBLOFT_KEEP_TEST_TMP !== "1") await rm(dir, removeOptions);
}

export function removeTestTempDirSync(dir) {
  if (process.env.NIBLOFT_KEEP_TEST_TMP !== "1") rmSync(dir, removeOptions);
}
