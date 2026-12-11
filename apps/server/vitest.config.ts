import { defineConfig } from "vitest/config";

export default defineConfig({
  test: { globalSetup: "../../scripts/vitest-temp.mts", setupFiles: "./test/setup.ts" },
});
