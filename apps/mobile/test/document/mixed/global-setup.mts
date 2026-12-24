import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { makeTestTempDir, removeTestTempDir, removeTestTempDirSync } from "../../../../../scripts/test-temp.mjs";

/**
 * The file this harness writes into each folder it makes in the temp directory, with the process ID of the run that
 * made it: the run's temporary root (`scripts/vitest-temp.mts`) and its web build.
 */
export const MARKER = ".nibloft-mixed-harness";
const PREFIXES = ["nibloft-test-run-", "nibloft-mixed-web-"];

function running(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: a process of another user holds the ID; it runs.
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function mark(dir: string) {
  writeFileSync(join(dir, MARKER), JSON.stringify({ harness: "nibloft-mixed", pid: process.pid }));
}

/**
 * Removes what interrupted runs of this harness left in `parent`: a folder with one of this harness's prefixes, holding
 * its marker, whose run's process is gone. A folder without the marker (another suite's run, or one this harness did
 * not finish marking) and a folder of a run still going are kept. Returns the folders removed.
 */
export function sweepLeftovers(parent = tmpdir()) {
  const removed: string[] = [];
  for (const name of readdirSync(parent)) {
    if (!PREFIXES.some((prefix) => name.startsWith(prefix))) continue;
    const dir = join(parent, name);
    let owner: { harness?: unknown; pid?: unknown };
    try {
      owner = JSON.parse(readFileSync(join(dir, MARKER), "utf8"));
    } catch {
      continue;
    }
    if (owner.harness !== "nibloft-mixed" || !Number.isInteger(owner.pid) || running(owner.pid as number)) continue;
    removeTestTempDirSync(dir);
    removed.push(dir);
  }
  return removed;
}

/**
 * Clears what interrupted runs left, marks this run's temporary root, and builds the web app once per run into a
 * temporary directory the servers of every file serve.
 */
export default function setup(project: { provide(key: string, value: unknown): void; config: { env?: Record<string, string> } }) {
  sweepLeftovers();
  const root = project.config.env?.TMPDIR;
  if (root) mark(root);
  const web = fileURLToPath(new URL("../../../../web/", import.meta.url));
  const dir = makeTestTempDir("nibloft-mixed-web-");
  // Marked before the build, which writes into a folder of its own below it (the build empties its output folder).
  mark(dir);
  const out = join(dir, "web");
  try {
    execFileSync(process.execPath, [join(web, "node_modules/vite/bin/vite.js"), "build", "--outDir", out, "--emptyOutDir", "--logLevel", "error"], {
      cwd: web,
      stdio: ["ignore", "ignore", "inherit"],
      // The build has no limit of its own; a run that hangs here would say nothing.
      timeout: 600_000,
    });
    if (!existsSync(join(out, "index.html"))) throw new Error(`The web build left no index.html in ${out}`);
  } catch (error) {
    removeTestTempDirSync(dir);
    throw error;
  }
  project.provide("mixedWebDir", out);
  return () => removeTestTempDir(dir);
}
