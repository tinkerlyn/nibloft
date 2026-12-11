import { removeTestTempDirSync } from "../../../scripts/test-temp.mjs";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "vite";
import { expect, it } from "vitest";

it("emits the project licences, dependency notices and PDF asset licences in the web build", async () => {
  const result = await build({
    root: fileURLToPath(new URL("../", import.meta.url)),
    logLevel: "silent",
    publicDir: false,
    build: { write: false, rollupOptions: { input: fileURLToPath(new URL("../src/editor/imageGeometry.ts", import.meta.url)) } },
  });
  if (Array.isArray(result) || !("output" in result)) throw new Error("Expected a web build with one output");
  const files = result.output.flatMap((entry) => (entry.type === "asset" ? [entry] : []));
  const text = (name: string) => {
    const source = files.find((entry) => entry.fileName === name)?.source;
    expect(source, name).toBeDefined();
    return typeof source === "string" ? source : Buffer.from(source!).toString("utf8");
  };
  expect(text("LICENSE.txt")).toBe(fs.readFileSync(new URL("../../../LICENSE", import.meta.url), "utf8"));
  expect(text("NOTICE.txt")).toBe(fs.readFileSync(new URL("../../../NOTICE.md", import.meta.url), "utf8"));
  const notices = text("THIRD-PARTY-NOTICES.txt");
  expect(notices).toMatch(/\nfastify \S+ — MIT\n/);
  expect(notices).toMatch(/\nreact \S+ — MIT\n/);
  expect(notices).toMatch(/\npdfjs-dist \S+ — Apache-2.0\n/);
  expect(notices).toContain("Leaflet 1.9.4 — BSD-2-Clause");
  expect(notices).toContain("SIL OPEN FONT LICENSE Version 1.1");
  expect(notices).toContain("GNU LESSER GENERAL PUBLIC LICENSE");
  expect(notices).not.toContain("\0");
  for (const file of ["standard_fonts/LICENSE_FOXIT", "standard_fonts/LICENSE_LIBERATION", "cmaps/LICENSE", "wasm/LICENSE_OPENJPEG", "iccs/LICENSE"]) {
    expect(
      files.some((entry) => entry.fileName.startsWith("assets/pdfjs-") && entry.fileName.endsWith(`/${file}`)),
      file,
    ).toBe(true);
  }
}, 15_000);

it("uses the staged server versions in both installer layouts", () => {
  const server = fs.mkdtempSync(path.join(os.tmpdir(), "nibloft-notices-"));
  const script = fileURLToPath(new URL("../../../scripts/third-party-notices.mjs", import.meta.url));
  try {
    for (const [location, version] of [
      ["node_modules/fastify", "1.2.3"],
      ["node_modules/.pnpm/fastify@4.5.6/node_modules/fastify", "4.5.6"],
    ]) {
      const dir = path.join(server, location);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "fastify", version, license: "MIT" }));
      fs.writeFileSync(path.join(dir, "LICENSE"), `Licence for staged Fastify ${version}`);
    }

    const notices = execFileSync(process.execPath, [script, "--stdout", server], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
    expect(notices.match(/^fastify .*$/gm)).toEqual(["fastify 1.2.3 — MIT", "fastify 4.5.6 — MIT"]);
    expect(notices).toContain("Licence for staged Fastify 1.2.3");
    expect(notices).toContain("Licence for staged Fastify 4.5.6");
  } finally {
    removeTestTempDirSync(server);
  }
}, 15_000);
