import { readFileSync } from "node:fs";
import { isBuiltin } from "node:module";
import { join, relative } from "node:path";
import { pathToFileURL } from "node:url";

const singletons = ["react", "react-native", "yjs"];
const forbidden = new Set([
  "react-native-webview",
  "@expo/dom-webview",
  "react-dom",
  "react-native-web",
  "prosemirror-view",
  "@tiptap/react",
  "jsdom",
  "happy-dom",
  "dompurify",
  "pdfjs-dist",
  "y-indexeddb",
  "better-sqlite3",
  "sharp",
  "postgres",
  "undici",
  "isomorphic-webcrypto",
]);

export function checkBundleGraph(file, { runtimeTests = false } = {}) {
  const yjsEntries = new Set();
  const roots = new Map(singletons.map((name) => [name, new Set()]));
  const paths = JSON.parse(readFileSync(file, "utf8"));
  const runtimeModules = paths.filter((path) => path.includes("/apps/mobile/test/runtime/"));
  if (runtimeTests ? !runtimeModules.some((path) => path.endsWith("/ios-entry.tsx")) : runtimeModules.length > 0) {
    throw new Error("Portable test modules must be present only in the runtime-tests bundle.");
  }
  if (!paths.some((path) => path.endsWith("/apps/mobile/src/runtime/lib0-webcrypto.ts"))) {
    throw new Error("Metro did not include the native lib0 entropy adapter.");
  }
  if (!paths.some((path) => path.endsWith("/packages/document-model/src/index.ts"))) {
    throw new Error("Metro did not include the Document model.");
  }
  for (const path of paths) {
    if (path.startsWith("node:") || isBuiltin(path) || /\/apps\/(web|server)\/src\//.test(path)) {
      throw new Error(`Web/server or Node-only module in the native Metro graph: ${path}`);
    }
    // Use Metro's paths as module identities. Two aliases of the same physical
    // package can still be instantiated separately if Metro includes both.
    const marker = "/node_modules/";
    const offset = path.lastIndexOf(marker);
    if (offset === -1) continue;
    const subpath = path.slice(offset + marker.length).split("/");
    const name = subpath[0].startsWith("@") ? subpath.slice(0, 2).join("/") : subpath[0];
    const root = path.slice(0, offset + marker.length + name.length);
    if (forbidden.has(name)) throw new Error(`Unsupported package in the native Metro graph: ${root}`);
    roots.get(name)?.add(root);
    if (name === "yjs" && /^(dist\/yjs\.[cm]js|src\/index\.js)$/.test(path.slice(root.length + 1))) {
      yjsEntries.add(path);
    }
  }

  if (yjsEntries.size > 1) {
    throw new Error(`The Metro graph contains multiple Yjs runtime entries: ${[...yjsEntries].join(", ")}`);
  }

  return Object.fromEntries(
    [...roots].map(([name, paths]) => {
      if (paths.size !== 1) {
        throw new Error(`Expected one ${name} in the Metro graph, found ${paths.size}: ${[...paths].join(", ")}`);
      }
      const [root] = paths;
      const { version } = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
      return [name, { version, path: relative(process.cwd(), root) }];
    }),
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (!process.argv[2]) throw new Error("Usage: node scripts/check-bundle-graph.mjs <metro-graph.json>");
  console.log(JSON.stringify(checkBundleGraph(process.argv[2], { runtimeTests: process.argv.includes("--runtime-tests") }), null, 2));
}
