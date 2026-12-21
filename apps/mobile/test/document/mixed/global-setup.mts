import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { makeTestTempDir, removeTestTempDir, removeTestTempDirSync } from "../../../../../scripts/test-temp.mjs";

/** Builds the web app once per run, into a temporary directory the servers of every file serve. */
export default function setup(project: { provide(key: string, value: unknown): void }) {
  const web = fileURLToPath(new URL("../../../../web/", import.meta.url));
  const dir = makeTestTempDir("nibloft-mixed-web-");
  try {
    execFileSync(process.execPath, [join(web, "node_modules/vite/bin/vite.js"), "build", "--outDir", dir, "--emptyOutDir", "--logLevel", "error"], {
      cwd: web,
      stdio: ["ignore", "ignore", "inherit"],
    });
    if (!existsSync(join(dir, "index.html"))) throw new Error(`The web build left no index.html in ${dir}`);
  } catch (error) {
    removeTestTempDirSync(dir);
    throw error;
  }
  project.provide("mixedWebDir", dir);
  return () => removeTestTempDir(dir);
}
