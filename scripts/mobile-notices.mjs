import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { readPolicy, requiredText, selectLicence } from "./mobile-licence-policy.mjs";
import { packageNotices } from "./package-notices.mjs";

const repo = fileURLToPath(new URL("../", import.meta.url));
const repositoryUrl = "https://github.com/tinkerlyn/nibloft";
const licenceFile = "LICENSE.txt";
const projectNoticeFile = "NOTICE.txt";
const noticesFile = "THIRD-PARTY-NOTICES.txt";
const componentKinds = new Set(["npm", "workspace", "pod", "swift-package", "vendored-native", "font", "image", "copied-code"]);
const componentKey = ({ kind, name, version }) => JSON.stringify([kind, name, version]);
const componentLabel = ({ kind, name, version }) => `${kind} ${name}@${version}`;
const readJson = (file) => JSON.parse(fs.readFileSync(file, "utf8"));
const slashPath = (file) => file.split(path.sep).join("/");

function sourceUrl(value, field) {
  const url = URL.parse(requiredText(value, field));
  if (!url || !["https:", "http:"].includes(url.protocol) || url.username || url.password) {
    throw new Error(`${field} must be a public HTTP(S) URL`);
  }
  return url.href;
}

function readInventory(file) {
  const inventory = readJson(file);
  if (inventory.schemaVersion !== 1 || !Array.isArray(inventory.components)) {
    throw new Error(`${file}: expected schemaVersion 1 and a components array`);
  }
  const components = new Map();
  for (const entry of inventory.components) {
    const { kind, modified, modifiedDate } = entry;
    if (!componentKinds.has(kind)) throw new Error(`Unknown inventory component kind: ${kind}`);
    const name = requiredText(entry.name, "Inventory component name");
    const version = requiredText(entry.version, `${kind} ${name} version`);
    const label = componentLabel({ kind, name, version });
    const date = typeof modifiedDate === "string" ? new Date(modifiedDate) : null;
    const validDate = date && !Number.isNaN(date.valueOf()) && date.toISOString().slice(0, 10) === modifiedDate;
    if (typeof modified !== "boolean" || (modified ? !validDate : modifiedDate !== null)) {
      throw new Error(`${label}: provide modified and a valid YYYY-MM-DD modifiedDate, or null when unmodified`);
    }
    const component = {
      kind,
      name,
      version,
      licence: requiredText(entry.licence, `${label} licence`),
      source: sourceUrl(entry.source, `${label} source`),
      origin: requiredText(entry.origin, `${label} origin`),
      copyright: requiredText(entry.copyright, `${label} copyright`),
      modified,
      modifiedDate,
      noticeFiles: entry.noticeFiles,
    };
    const key = componentKey(component);
    if (components.has(key)) throw new Error(`${label}: duplicate inventory entry`);
    components.set(key, component);
  }
  return components;
}

function inventoryNotices(component, inventoryDir) {
  const label = componentLabel(component);
  if (!Array.isArray(component.noticeFiles) || !component.noticeFiles.length) throw new Error(`${label}: missing notice text (declare noticeFiles)`);
  return component.noticeFiles.map((name) => {
    const file = path.resolve(inventoryDir, requiredText(name, `${label} notice file`));
    const text = fs.existsSync(file) && fs.readFileSync(file, "utf8").trim();
    if (!text || text.includes("\0")) throw new Error(`${label}: missing or invalid notice text in ${name}`);
    return { file: name, text };
  });
}

// CocoaPods uses Ruby's YAML library for its lockfile. Use it for both locks so
// quoted keys, flow mappings and CocoaPods' symbol keys are read consistently.
function readLockfile(file) {
  try {
    return JSON.parse(
      execFileSync(
        "ruby",
        ["-rjson", "-ryaml", "-e", "print JSON.generate(YAML.safe_load(File.read(ARGV.fetch(0)), permitted_classes: [Symbol]))", "--", file],
        { encoding: "utf8", maxBuffer: 8 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] },
      ),
    );
  } catch (error) {
    throw new Error(`Cannot read ${file} with Ruby YAML: ${error.stderr?.trim().split("\n")[0] || error.message}`);
  }
}

function lockedPods(file) {
  const lock = readLockfile(file);
  if (!lock?.PODS && lock?.COCOAPODS && !lock.DEPENDENCIES && !lock["SPEC CHECKSUMS"]) return [];
  if (!Array.isArray(lock?.PODS)) throw new Error(`${file}: missing or invalid PODS section`);
  const pods = new Map();
  for (const entry of lock.PODS) {
    const [spec] = typeof entry === "string" ? [entry] : Object.keys(entry ?? {});
    const match = /^([\w.+-]+)(?:\/[\w./+-]+)? \(([\w.+-]+)\)$/.exec(spec);
    if (!match) throw new Error(`${file}: invalid locked pod ${JSON.stringify(entry)}`);
    const [, name, version] = match;
    const component = { kind: "pod", name, version };
    pods.set(componentKey(component), component);
  }
  return [...pods.values()];
}

const dependencyMaps = (item) => [item.dependencies, item.optionalDependencies];
const packageName = "(?:@[a-zA-Z0-9._~-]+/)?[a-zA-Z0-9._~-]+";
const listedDependency = new RegExp(`^(.+?):(${packageName})(?: npm:(${packageName}))?@(.+)$`);

function supportsPlatform(constraints, actual) {
  const allowed = constraints?.filter((value) => !value.startsWith("!")) ?? [];
  return !constraints?.includes(`!${actual}`) && (!allowed.length || allowed.includes(actual) || allowed.includes("any"));
}

function lockedPackages(lockfile, workspace, manifest) {
  const root = path.dirname(lockfile);
  if (path.basename(lockfile) !== "pnpm-lock.yaml") throw new Error("--lockfile must point to a pnpm-lock.yaml");
  const lock = readLockfile(lockfile);
  if (String(lock?.lockfileVersion) !== "9.0") throw new Error(`${lockfile}: expected pnpm lockfile version 9.0`);
  const importerPath = slashPath(path.relative(root, workspace)) || ".";
  const importer = lock.importers?.[importerPath];
  if (!importer) throw new Error(`${lockfile}: missing workspace importer ${importerPath}`);
  const lockedNames = new Set(dependencyMaps(importer).flatMap((deps) => Object.keys(deps ?? {})));
  for (const name of Object.keys({ ...manifest.dependencies, ...manifest.optionalDependencies })) {
    if (!lockedNames.has(name)) throw new Error(`${manifest.name}: production dependency ${name} is missing from ${lockfile}`);
  }

  // pnpm resolves linked workspaces, aliases, optional packages and peer variants.
  // Its parseable output lists unique paths, while JSON repeats subtrees.
  const output = execFileSync("pnpm", ["list", "--lockfile-only", "--prod", "--depth", "Infinity", "--parseable", "--long", `--config.lockfile-dir=${root}`], {
    cwd: workspace,
    encoding: "utf8",
    maxBuffer: 8 * 1024 * 1024,
    shell: process.platform === "win32",
  });
  const [project, ...lines] = output.trim().split(/\r?\n/);
  if (!project.startsWith(`${workspace}:${manifest.name}@${manifest.version}`)) {
    throw new Error(`Expected one locked workspace package at ${workspace}`);
  }
  return lines.map((line) => {
    const match = listedDependency.exec(line);
    if (!match) throw new Error(`Cannot read locked pnpm package from ${line}`);
    const [, file, listedName, aliasedName, ref] = match;
    const name = aliasedName ?? listedName;
    const directory = path.resolve(root, "node_modules", file);
    if (ref.startsWith("link:")) {
      const linkedImporter = slashPath(path.relative(root, directory)) || ".";
      if (!Object.hasOwn(lock.importers, linkedImporter)) {
        throw new Error(`Workspace dependency ${name}: no locked workspace importer at ${linkedImporter}`);
      }
      return { name, ref, directory };
    }
    const key = `${name}@${ref}`;
    const pkg = lock.packages?.[key];
    if (!pkg?.resolution) throw new Error(`Missing registry resolution for ${key} in ${lockfile}`);
    const { resolution, os, cpu } = pkg;
    const artifact = resolution.tarball ?? `https://registry.npmjs.org/${name}/-/${name.split("/").at(-1)}-${ref}.tgz`;
    const availableForBuild = supportsPlatform(os, process.platform) && supportsPlatform(cpu, process.arch);
    const availableForApp = supportsPlatform(os, "ios") && supportsPlatform(cpu, "arm64");
    return { name, ref, directory, artifact, foreignPlatform: !availableForBuild && !availableForApp };
  });
}

function registryComponent(dep, root, appSource) {
  const workspace = dep.ref.startsWith("link:");
  const packageFile = path.join(dep.directory, "package.json");
  const manifest = fs.existsSync(packageFile) ? readJson(packageFile) : null;
  if (!manifest && dep.foreignPlatform) return null;
  let version = dep.ref;
  if (workspace) {
    if (!manifest) throw new Error(`Workspace dependency ${dep.name}: missing package.json at ${dep.directory}`);
    version = requiredText(manifest.version, `Workspace dependency ${dep.name} version`);
  }
  const component = { kind: workspace ? "workspace" : "npm", name: dep.name, version };
  const expected = componentLabel(component);
  if (manifest && (manifest.name !== dep.name || manifest.version !== version)) {
    throw new Error(`${expected}: installed package metadata has ${manifest.name}@${manifest.version}. Run pnpm install --frozen-lockfile`);
  }
  const metadataLicence = manifest?.license ?? (manifest?.licenses?.length === 1 ? manifest.licenses[0] : undefined);
  const licence = typeof metadataLicence === "string" ? metadataLicence : metadataLicence?.type;
  const source = workspace ? appSource : dep.artifact;
  const origin = workspace ? slashPath(path.relative(root, dep.directory)) : undefined;
  return { ...component, licence, source, origin, metadata: manifest, directory: dep.directory };
}

function generatedComponent(component, entry, policy, inventoryDir) {
  const { kind, name, version } = component;
  const label = componentLabel(component);
  if (!entry && !component.metadata) throw new Error(`${label}: missing installed registry metadata and inventory entry`);
  const declared = component.licence?.trim();
  if (declared && entry && declared !== entry.licence) {
    throw new Error(`${label}: inventory licence "${entry.licence}" differs from installed licence "${declared}"`);
  }
  const selection = selectLicence(declared || entry?.licence, component, policy);
  const copyright = entry?.copyright;
  const source = sourceUrl(entry?.source ?? component.source, `${label} source`);
  const origin = entry?.origin ?? component.origin;
  let publishedNotices = [];
  if (kind === "workspace" && name.startsWith("@nibloft/") && selection.licence === "AGPL-3.0-only") {
    publishedNotices = [
      { file: licenceFile, text: fs.readFileSync(path.join(repo, "LICENSE"), "utf8").trim() },
      { file: projectNoticeFile, text: fs.readFileSync(path.join(repo, "NOTICE.md"), "utf8").trim() },
    ];
  } else if (component.metadata) {
    publishedNotices = packageNotices(component.directory)
      .map(([file, text]) => ({ file, text: text.trim() }))
      .filter(({ text }) => text);
  }
  const declaredNotices = entry ? inventoryNotices(entry, inventoryDir) : [];
  if (!declaredNotices.length && !publishedNotices.some(({ file }) => !file.includes("/") && !/^patents(?=$|[._ -])/i.test(file))) {
    throw new Error(`${label}: missing notice text. Declare the original notice files in the inventory`);
  }
  const notices = [...new Map([...declaredNotices, ...publishedNotices].map((notice) => [notice.text, notice])).values()];
  return {
    kind,
    name,
    version,
    ...selection,
    source,
    ...(entry && component.source && component.source !== source && kind === "npm" ? { artifact: sourceUrl(component.source, `${label} artifact`) } : {}),
    ...(origin ? { origin } : {}),
    ...(entry ? { copyright, modified: entry.modified, modifiedDate: entry.modifiedDate } : {}),
    notices,
  };
}

function renderNotices({ app, components }) {
  const sections = [
    [
      `Nibloft for iPad — third-party notices`,
      `Version: ${app.version}`,
      `App licence: ${app.licence} (bundled ${app.licenceFile})`,
      app.attribution,
      `Nibloft for iPad is part of the modified version of Nootion. Work on the iPad app started on ${app.modifiedSince}.`,
      `Project copyright and modifications: ${app.projectNoticeFile}`,
      app.warranty,
      `App source: ${app.source}`,
    ],
    ...components.map((component) => [
      `${component.name} ${component.version} — ${component.licence}`,
      `Component: ${component.kind}`,
      ...(component.licence === component.declaredLicence ? [] : [`Declared licence: ${component.declaredLicence}. Using ${component.licence}.`]),
      ...(component.reviewReasons ?? []).map((reason) => `Reviewed exception: ${reason}`),
      `Source: ${component.source}`,
      ...(component.artifact ? [`Locked artifact: ${component.artifact}`] : []),
      ...(component.origin ? [`Origin: ${component.origin}`] : []),
      ...(component.copyright ? [component.copyright] : []),
      ...(component.modified !== undefined ? [`Modified: ${component.modified ? `yes (${component.modifiedDate})` : "no"}`] : []),
      ...component.notices.map(({ file, text }) => `\n--- ${file} ---\n${text}`),
    ]),
  ];
  return sections.map((lines) => lines.join("\n")).join(`\n\n${"-".repeat(72)}\n\n`) + "\n";
}

function main() {
  const { values } = parseArgs({
    options: {
      lockfile: { type: "string" },
      workspace: { type: "string" },
      inventory: { type: "string" },
      policy: { type: "string", default: path.join(repo, "apps/mobile/legal/policy.json") },
      "podfile-lock": { type: "string" },
      "out-dir": { type: "string" },
      "source-url": { type: "string", default: repositoryUrl },
    },
  });
  const absolute = (option) => path.resolve(requiredText(values[option], `--${option}`));
  const workspace = fs.realpathSync(absolute("workspace"));
  const lockfileArg = absolute("lockfile");
  const lockfile = path.join(fs.realpathSync(path.dirname(lockfileArg)), path.basename(lockfileArg));
  const inventoryFile = absolute("inventory");
  const output = absolute("out-dir");
  const appSource = sourceUrl(values["source-url"], "--source-url");
  const manifest = readJson(path.join(workspace, "package.json"));
  const policy = readPolicy(readJson(absolute("policy")));
  if (manifest.license !== "AGPL-3.0-only") throw new Error(`${manifest.name}: app package.json must declare AGPL-3.0-only`);
  const app = {
    name: "Nibloft for iPad",
    version: requiredText(manifest.version, "App package version"),
    licence: manifest.license,
    licenceFile,
    projectNoticeFile,
    noticesFile,
    attribution: "Based on Nootion by Boris Tronquoy. Copyright (C) 2026 Boris Tronquoy.",
    modifiedSince: "2026-12-09",
    warranty: "Nibloft is distributed without warranty. See the bundled licence for the warranty terms.",
    source: appSource,
  };
  const inventory = readInventory(inventoryFile);
  if (values["podfile-lock"]) {
    for (const component of lockedPods(absolute("podfile-lock"))) {
      if (!inventory.has(componentKey(component))) throw new Error(`${componentLabel(component)}: missing from the mobile inventory`);
    }
  }

  const components = new Map();
  const inventoryDir = path.dirname(inventoryFile);
  for (const dep of lockedPackages(lockfile, workspace, manifest)) {
    const component = registryComponent(dep, path.dirname(lockfile), appSource);
    if (!component) continue;
    const key = componentKey(component);
    const resolved = generatedComponent(component, inventory.get(key), policy, inventoryDir);
    const previous = components.get(key);
    if (previous && JSON.stringify(previous) !== JSON.stringify(resolved)) {
      throw new Error(`${componentLabel(component)}: locked installations disagree about licence, notices or source`);
    }
    components.set(key, resolved);
  }
  for (const [key, component] of inventory) {
    if (!components.has(key)) components.set(key, generatedComponent(component, component, policy, inventoryDir));
  }
  const bundle = {
    schemaVersion: 1,
    app,
    components: [...components.values()].sort((a, b) => componentLabel(a).localeCompare(componentLabel(b), "en")),
  };

  fs.mkdirSync(output, { recursive: true });
  fs.copyFileSync(path.join(repo, "LICENSE"), path.join(output, licenceFile));
  fs.copyFileSync(path.join(repo, "NOTICE.md"), path.join(output, projectNoticeFile));
  fs.writeFileSync(path.join(output, noticesFile), renderNotices(bundle));
  fs.writeFileSync(path.join(output, "notices.json"), JSON.stringify(bundle, null, 2) + "\n");
}

try {
  main();
} catch (error) {
  console.error(`Mobile notices: ${error.message}`);
  process.exitCode = 1;
}
