import { readFileSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { validateBackupDestinationS3 } from "./backup-destination-s3.js";
import { validateBackupDestinationWebDav } from "./backup-destination-webdav.js";
import { backupId, destinationName } from "./backup-destinations.js";

export const BACKUP_DESTINATIONS_SETTING = "BACKUP_DESTINATIONS_FILE";
const text = z.string().min(1);
const scopeId = z.string().min(1).max(64);
const maxArtifactBytes = z.int().positive().optional();
const s3 = z.strictObject({
  endpoint: text,
  region: text,
  bucket: text,
  prefix: text,
  accessKeyId: text,
  secretAccessKey: text,
  pathStyle: z.boolean().default(true),
  verifiedCreateOnly: z.literal(true),
  maxArtifactBytes,
});
const webdav = z.strictObject({
  endpoint: text,
  address: text,
  certificateSha256: text,
  username: text,
  password: text,
  verifiedProvider: z.literal(true),
  maxArtifactBytes,
});
const common = { name: destinationName, generation: backupId };
const destination = z.union([
  z.strictObject({ ...common, scope: z.strictObject({ kind: z.enum(["account", "team"]), id: scopeId }), s3 }),
  // A WebDAV collection only takes a team's backups, as in backupDestinationBindings.
  z.strictObject({ ...common, scope: z.strictObject({ kind: z.literal("team"), id: scopeId }), webdav }),
]);
const file = z.strictObject({
  scratchDir: text.refine(path.isAbsolute),
  /** For destinations whose address the operator didn't choose: the server's own network is out of reach. */
  publicAddressesOnly: z.boolean().optional(),
  // Empty while there is none yet: the file is read again when it changes.
  destinations: z.array(destination).max(1000),
});

export type BackupDestinationsConfig = z.infer<typeof file>;

export interface BackupDestinationsFile {
  name: string;
  /** As read, to tell when the file changed. */
  contents: string;
  config: BackupDestinationsConfig;
}

export const wrongFile = (reason: string) => new Error(`${BACKUP_DESTINATIONS_SETTING}: ${reason}. See docs/DEPLOYMENT.md.`);

/** The first setting that is wrong, by its place in the file. Never a value: the file holds credentials. */
function wrongSetting(input: unknown, error: z.ZodError): string {
  const place = (keys: readonly PropertyKey[]) =>
    keys.reduce<string>((name, key) => (typeof key === "number" ? `${name}[${key}]` : name ? `${name}.${String(key)}` : String(key)), "");
  let issue = error.issues[0]!;
  let at = [...issue.path];
  while (issue.code === "invalid_union" && issue.errors.length) {
    // Two kinds of destination: report on the one it was meant to be.
    const entry = at.reduce<unknown>((value, key) => (value as Record<PropertyKey, unknown> | undefined)?.[key], input);
    const meant = entry && typeof entry === "object" && "webdav" in entry ? 1 : 0;
    issue = issue.errors[meant]![0]! as typeof issue;
    at = [...at, ...issue.path];
  }
  if (issue.code === "unrecognized_keys") return `${place(at) || "the file"} has a setting that isn't known or doesn't go with the others`;
  return `${place(at) || "the file"} is missing or not valid`;
}

/**
 * Where scoped backups may go: a JSON file, kept out of the environment because it holds one set of credentials per
 * destination. Off without the setting. Everything that can be checked without the network is checked here.
 */
export function backupDestinationsFromEnv(env: NodeJS.ProcessEnv): BackupDestinationsFile | undefined {
  const name = env[BACKUP_DESTINATIONS_SETTING]?.trim();
  if (!name) return undefined;
  const contents = readBackupDestinations(name);
  return { name, contents, config: parseBackupDestinations(contents) };
}

export function readBackupDestinations(name: string): string {
  try {
    return readFileSync(name, "utf8");
  } catch (error) {
    throw wrongFile(`the file can't be read (${(error as NodeJS.ErrnoException).code ?? "unknown error"})`);
  }
}

export function parseBackupDestinations(contents: string): BackupDestinationsConfig {
  let input: unknown;
  try {
    input = JSON.parse(contents);
  } catch (error) {
    // The parser's own message quotes the file.
    const position = /\(line \d+ column \d+\)/.exec((error as Error).message)?.[0];
    throw wrongFile(`the file isn't valid JSON${position ? ` ${position}` : ""}`);
  }
  const parsed = file.safeParse(input);
  if (!parsed.success) throw wrongFile(wrongSetting(input, parsed.error));
  for (const [index, target] of parsed.data.destinations.entries()) {
    if (parsed.data.publicAddressesOnly && "webdav" in target) {
      throw wrongFile(`destinations[${index}]: webdav has a private address, which publicAddressesOnly doesn't allow`);
    }
    try {
      if ("webdav" in target) validateBackupDestinationWebDav(target.webdav);
      else validateBackupDestinationS3(target.s3);
    } catch (error) {
      throw wrongFile(`destinations[${index}]: ${(error as Error).message}`);
    }
  }
  return parsed.data;
}
