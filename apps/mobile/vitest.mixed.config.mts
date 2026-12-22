import { defineConfig } from "vitest/config";

/**
 * The Document editor's acceptance harness (src/document/edit/README.md, "Acceptance harness"): a real web client in
 * headless Chromium and the iPad's code under Node against a throwaway local server. Run with
 * `pnpm --filter @nibloft/mobile test:mixed`; the default `pnpm test` never loads this file or its tests, whose names
 * (`*.mixed.mjs`) the default projects do not match.
 */
export default defineConfig({
  test: {
    name: "mobile-mixed",
    globalSetup: ["../../scripts/vitest-temp.mts", "./test/document/mixed/global-setup.mts"],
    setupFiles: "./test/setup.ts",
    include: ["test/document/mixed/**/*.mixed.mjs"],
    // The run's record, its last line: commit, a clean tree or not, the counts and the expected failures by name.
    reporters: ["default", "./test/document/mixed/record.mts"],
    // Every scenario starts a server and a browser of its own; three files run at a time.
    maxWorkers: 3,
    testTimeout: 180_000,
    hookTimeout: 120_000,
  },
});
