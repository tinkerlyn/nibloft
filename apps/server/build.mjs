import fs from "node:fs";
import { build } from "esbuild";

const shared = "../../packages/shared";
/** The entry points the shared package exports: an alias for the package's name alone would keep whatever follows it. */
const entryPoints = Object.entries(JSON.parse(fs.readFileSync(new URL(`${shared}/package.json`, import.meta.url), "utf8")).exports)
  .sort(([a], [b]) => b.length - a.length)
  .map(([name, file]) => [`@nibloft/shared${name.slice(1)}`, `${shared}${file.slice(1)}`]);

await build({
  entryPoints: ["src/index.ts", "src/files-move.ts", "src/sso-migrate.ts"],
  bundle: true,
  platform: "node",
  target: "node22",
  format: "esm",
  outdir: "dist",
  // Native modules and fastify plugins stay in node_modules.
  packages: "external",
  // Workspace packages are TypeScript sources: bundle them.
  alias: {
    ...Object.fromEntries(entryPoints),
    "@nibloft/mobile-push-contract": "../../packages/mobile-push-contract/src/index.ts",
    "@nibloft/surface": "../../packages/surface/src/index.ts",
  },
  banner: {
    js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);",
  },
});
