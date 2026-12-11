import { build } from "esbuild";

await build({
  // The server, and the command that moves attached files between the data folder and a bucket.
  entryPoints: ["src/index.ts", "src/files-move.ts"],
  bundle: true,
  platform: "node",
  target: "node22",
  format: "esm",
  outdir: "dist",
  // Native modules and fastify plugins stay in node_modules.
  packages: "external",
  // Workspace packages are TypeScript sources: bundle them. Each entry point a package exports needs its own line,
  // because an alias replaces the package name and keeps whatever follows it.
  alias: {
    "@nibloft/shared/server/database-evaluation": "../../packages/shared/src/database-evaluation-server.ts",
    "@nibloft/shared": "../../packages/shared/src/index.ts",
    "@nibloft/mobile-push-contract": "../../packages/mobile-push-contract/src/index.ts",
    "@nibloft/surface": "../../packages/surface/src/index.ts",
  },
  banner: {
    js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);",
  },
});
