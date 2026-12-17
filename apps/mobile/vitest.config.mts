import { defaultExclude, defineConfig } from "vitest/config";

const integration = [
  "test/**/*real-server.test.mjs",
  "test/discussion/review-server.test.mjs",
  "test/home/server-default.test.mjs",
  "test/notifications/review-real-*.test.mjs",
  "test/security/end-current.test.mjs",
  "test/import/journal.test.ts",
  "test/library/{device-links,discovery}.test.ts",
  "test/storage/storage-recovery.test.ts",
  "src/account/preferences/runtime.test.ts",
];
const setupFiles = "./test/setup.ts";

export default defineConfig({
  test: {
    globalSetup: "../../scripts/vitest-temp.mts",
    projects: [
      { test: { name: "mobile", setupFiles, exclude: [...defaultExclude, ...integration], maxWorkers: 6 } },
      {
        test: {
          name: "mobile-integration",
          setupFiles,
          include: integration,
          // Server fixtures run SQLite migrations, TLS setup and password hashing.
          // Run them in their own group so they do not compete with the other files.
          sequence: { groupOrder: 1 },
          maxWorkers: 4,
          testTimeout: 30_000,
          hookTimeout: 60_000,
        },
      },
    ],
  },
});
