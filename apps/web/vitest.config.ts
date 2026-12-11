import { defineConfig, mergeConfig } from "vitest/config";
import viteConfig from "./vite.config.ts";

export default mergeConfig(viteConfig, defineConfig({
  test: { globalSetup: "../../scripts/vitest-temp.mts", setupFiles: "./test/setup.ts" },
}));
