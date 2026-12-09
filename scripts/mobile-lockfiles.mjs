import { execFileSync } from "node:child_process";

// CocoaPods uses Ruby's YAML library for its lockfile. Use it for both locks so
// quoted keys, flow mappings and CocoaPods' symbol keys are read consistently.
export function readLockfile(file) {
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

export function lockedPods(file) {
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
    pods.set(JSON.stringify([name, version]), component);
  }
  return [...pods.values()];
}
