import { removeTestTempDirSync } from "../../../scripts/test-temp.mjs";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it } from "vitest";

const repo = fileURLToPath(new URL("../../../", import.meta.url));
const fixture = fileURLToPath(new URL("./fixtures/mobile-notices/", import.meta.url));
let root: string;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "nibloft-mobile-notices-"));
  fs.cpSync(fixture, root, { recursive: true });
  for (const [name, version] of [
    ["direct", "1.0.0"],
    ["dual", "2.0.0"],
    ["transitive", "3.0.0"],
  ]) {
    fs.cpSync(path.join(root, "registry", name), installed(name, version), { recursive: true });
  }
});
afterEach(() => removeTestTempDirSync(root));

function installed(name: string, version: string) {
  return path.join(root, "node_modules", ".pnpm", `${name}@${version}`, "node_modules", name);
}

function editJson(file: string, mutate: (data: Record<string, unknown>) => void) {
  const data = JSON.parse(fs.readFileSync(file, "utf8"));
  mutate(data);
  fs.writeFileSync(file, JSON.stringify(data));
}

function directLicence(licence?: string) {
  editJson(path.join(installed("direct", "1.0.0"), "package.json"), (data) => {
    data.license = licence;
  });
}

function generate(...args: string[]) {
  return spawnSync(
    process.execPath,
    [
      path.join(repo, "scripts/mobile-notices.mjs"),
      "--lockfile",
      path.join(root, "pnpm-lock.yaml"),
      "--workspace",
      path.join(root, "apps/ipad"),
      "--inventory",
      path.join(root, "inventory.json"),
      "--podfile-lock",
      path.join(root, "Podfile.lock"),
      "--out-dir",
      path.join(root, "output"),
      "--source-url",
      "https://example.org/releases/ipad-v0.2.0/source.tar.gz",
      ...args,
    ],
    { encoding: "utf8" },
  );
}

function expectFailure(message: string, ...args: string[]) {
  const result = generate(...args);
  expect(result.status, result.stderr).toBe(1);
  expect(result.stderr).toContain(message);
  expect(fs.existsSync(path.join(root, "output"))).toBe(false);
}

it("snapshots the offline notices and manifest for exactly the locked production inputs", () => {
  const result = generate();
  expect(result.status, result.stderr).toBe(0);
  const output = (name: string) => fs.readFileSync(path.join(root, "output", name), "utf8");
  expect(output("LICENSE.txt")).toBe(fs.readFileSync(path.join(repo, "LICENSE"), "utf8"));
  expect(output("NOTICE.txt")).toBe(fs.readFileSync(path.join(repo, "NOTICE.md"), "utf8"));
  expect(output("THIRD-PARTY-NOTICES.txt")).toMatchSnapshot();
  expect(JSON.parse(output("notices.json"))).toMatchSnapshot();
});

it("rejects an undeclared package licence", () => {
  directLicence();
  expectFailure("npm direct@1.0.0: undeclared licence");
});

it("rejects an unrecognised licence", () => {
  directLicence("LicenseRef-Unknown");
  expectFailure("npm direct@1.0.0: unknown licence LicenseRef-Unknown");
});

it("rejects a refused licence, even alongside a compatible licence in an AND expression", () => {
  directLicence("MIT AND SSPL-1.0");
  expectFailure("npm direct@1.0.0: licence SSPL-1.0 is refused by policy");
});

it("rejects a dependency missing its notice text", () => {
  fs.writeFileSync(path.join(installed("direct", "1.0.0"), "LICENSE"), " \n");
  expectFailure("npm direct@1.0.0: missing notice text");
});

it("rejects an installed closure entry missing metadata and an inventory entry", () => {
  fs.rmSync(installed("transitive", "3.0.0"), { recursive: true });
  expectFailure("npm transitive@3.0.0: missing installed registry metadata and inventory entry");
});

it("uses the exact inventory entry when installed registry metadata is missing", () => {
  fs.rmSync(installed("transitive", "3.0.0"), { recursive: true });
  const inventory = path.join(root, "inventory.json");
  fs.writeFileSync(path.join(root, "transitive.NOTICE.txt"), "Example notice for the transitive dependency.");
  editJson(inventory, (data) => {
    data.components = [
      ...(data.components as object[]),
      {
        kind: "npm",
        name: "transitive",
        version: "3.0.0",
        licence: "Apache-2.0",
        source: "https://example.org/transitive/source/v3.0.0",
        origin: "v3.0.0",
        copyright: "Copyright (c) 2026 transitive fixture authors",
        modified: false,
        modifiedDate: null,
        noticeFiles: ["transitive.NOTICE.txt"],
      },
    ];
  });
  const result = generate();
  expect(result.status, result.stderr).toBe(0);
  const notices = fs.readFileSync(path.join(root, "output", "THIRD-PARTY-NOTICES.txt"), "utf8");
  expect(notices).toContain("Example notice for the transitive dependency.");
  expect(notices).toContain("Locked artifact: https://example.org/transitive-3.0.0.tgz");
});

it("rejects a locked native pod missing from the inventory", () => {
  editJson(path.join(root, "inventory.json"), (data) => {
    data.components = [];
  });
  expectFailure("pod SampleKit@1.2.3: missing from the mobile inventory");
});

it("reports the compatible choice for a dual-licensed package", () => {
  const result = generate();
  expect(result.status, result.stderr).toBe(0);
  const notices = fs.readFileSync(path.join(root, "output", "THIRD-PARTY-NOTICES.txt"), "utf8");
  expect(notices).toContain("Declared licence: (MIT OR SSPL-1.0) AND BSD-2-Clause. Using MIT AND BSD-2-Clause.");
});

it("uses a reviewed exception only for its exact package version", () => {
  const policyFile = path.join(root, "policy.json");
  fs.copyFileSync(path.join(repo, "apps/mobile/legal/policy.json"), policyFile);
  directLicence("MIT WITH Fixture-exception");
  const entry = { name: "direct", version: "2.0.0", licence: "MIT WITH Fixture-exception", reason: "Reviewed the fixture terms." };
  editJson(policyFile, (data) => {
    data.reviewedExceptions = [entry];
  });
  expectFailure("unknown licence MIT WITH Fixture-exception", "--policy", policyFile);

  entry.version = "1.0.0";
  editJson(policyFile, (data) => {
    data.reviewedExceptions = [entry];
  });
  const result = generate("--policy", policyFile);
  expect(result.status, result.stderr).toBe(0);
  expect(fs.readFileSync(path.join(root, "output", "THIRD-PARTY-NOTICES.txt"), "utf8")).toContain("Reviewed exception: Reviewed the fixture terms.");
});
