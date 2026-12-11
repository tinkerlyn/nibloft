/* eslint-disable @typescript-eslint/no-require-imports -- Loaded as CommonJS by Expo. */
const { writeFileSync } = require("node:fs");
const { isBuiltin } = require("node:module");
const { dirname, resolve, sep } = require("node:path");
const { getDefaultConfig } = require("expo/metro-config");

const config = getDefaultConfig(__dirname);
const workspaceSources = ["shared", "surface", "mobile-push-contract"].map((name) => resolve(__dirname, "../../packages", name, "src") + sep);
const resolveRequest = config.resolver.resolveRequest;
config.resolver.resolveRequest = (context, name, platform) => {
  // Expo can alias built-ins to an empty shim. Reject the original request.
  if (name.startsWith("node:") || isBuiltin(name)) {
    throw new Error(`Node built-in ${name} imported from ${context.originModulePath}`);
  }
  if (name === "lib0/webcrypto" && context.originModulePath.includes("/node_modules/lib0/")) {
    name = resolve(__dirname, "src/runtime/lib0-webcrypto.ts");
  }
  // The workspace packages publish raw TS with Node-compatible .js specifiers.
  if (
    /^\.\.?\//.test(name) &&
    name.endsWith(".js") &&
    workspaceSources.some((root) => context.originModulePath.startsWith(root)) &&
    !context.fileSystemLookup(resolve(dirname(context.originModulePath), name)).exists
  ) {
    name = name.slice(0, -3);
  }
  return (resolveRequest ?? context.resolveRequest)(context, name, platform);
};

const output = process.env.NIBLOFT_METRO_GRAPH;

if (output) {
  const serialize = config.serializer.customSerializer;
  config.serializer.customSerializer = (entry, preModules, graph, options) => {
    const paths = [...preModules.map((module) => module.path), ...graph.dependencies.keys()];
    writeFileSync(output, JSON.stringify(paths));
    return serialize(entry, preModules, graph, options);
  };
}

module.exports = config;
