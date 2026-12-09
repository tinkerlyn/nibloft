import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { lockedPods } from "../../../scripts/mobile-lockfiles.mjs";
import { buildSource } from "./build-source.cjs";

const workspace = fileURLToPath(new URL("../", import.meta.url));
const root = resolve(workspace, "../..");
const snapshot = join(workspace, "legal/pods.lock.yml");
const nativeLock = join(workspace, "ios/Podfile.lock");
const updateCommand = "pnpm --filter @nibloft/mobile notices --update-pods";
const { values } = parseArgs({
  options: { "update-pods": { type: "boolean" }, check: { type: "boolean" }, "bundle-dir": { type: "string" } },
});

function snapshotContents() {
  const versions = lockedPods(nativeLock)
    .map(({ name, version }) => `  - ${name} (${version})`)
    .sort();
  return ["# Generated from ios/Podfile.lock. See apps/mobile/legal/README.md.", "PODS:", ...versions, ""].join("\n");
}

function main() {
  if (values["update-pods"]) {
    writeFileSync(snapshot, snapshotContents());
  }
  const native = values["bundle-dir"] || (!values.check && existsSync(nativeLock));
  if (native) {
    const actual = snapshotContents();
    const expected = readFileSync(snapshot, "utf8");
    if (actual !== expected) {
      const expectedLines = new Set(expected.trimEnd().split("\n"));
      const actualLines = new Set(actual.trimEnd().split("\n"));
      const removed = [...expectedLines].filter((line) => !actualLines.has(line));
      const added = [...actualLines].filter((line) => !expectedLines.has(line));
      throw new Error(
        [
          "ios/Podfile.lock differs from apps/mobile/legal/pods.lock.yml.",
          ...removed.map((line) => `- ${line.trim()}`),
          ...added.map((line) => `+ ${line.trim()}`),
          `Run ${updateCommand} and update apps/mobile/legal/inventory.json for new or changed pods.`,
        ].join("\n"),
      );
    }
  }

  const output = values["bundle-dir"] ? join(resolve(values["bundle-dir"]), "NibloftLegal") : join(workspace, "legal/dist");
  execFileSync(
    process.execPath,
    [
      join(root, "scripts/mobile-notices.mjs"),
      "--lockfile",
      join(root, "pnpm-lock.yaml"),
      "--workspace",
      workspace,
      "--inventory",
      join(workspace, "legal/inventory.json"),
      "--podfile-lock",
      native ? nativeLock : snapshot,
      "--source-url",
      buildSource(process.env).url,
      "--out-dir",
      output,
    ],
    {
      stdio: "inherit",
      env: { ...process.env, PATH: `${dirname(process.execPath)}:${process.env.PATH ?? ""}` },
    },
  );
}

try {
  main();
} catch (error) {
  console.error(`Mobile notices: ${error.message}`);
  process.exitCode = 1;
}
