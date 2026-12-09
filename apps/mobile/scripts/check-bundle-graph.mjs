import { readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { pathToFileURL } from "node:url";

const singletons = ["react", "react-native", "yjs"];
const forbidden = new Set(["react-native-webview", "@expo/dom-webview"]);

export function checkBundleGraph(file) {
  const yjsEntries = new Set();
  const roots = new Map(singletons.map((name) => [name, new Set()]));
  for (const path of JSON.parse(readFileSync(file, "utf8"))) {
    // Use Metro's paths as module identities. Two aliases of the same physical
    // package can still be instantiated separately if Metro includes both.
    const marker = "/node_modules/";
    const offset = path.lastIndexOf(marker);
    if (offset === -1) continue;
    const subpath = path.slice(offset + marker.length).split("/");
    const name = subpath[0].startsWith("@") ? subpath.slice(0, 2).join("/") : subpath[0];
    const root = path.slice(0, offset + marker.length + name.length);
    if (forbidden.has(name)) throw new Error(`WebView in native Metro graph: ${root}`);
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
  console.log(JSON.stringify(checkBundleGraph(process.argv[2]), null, 2));
}
