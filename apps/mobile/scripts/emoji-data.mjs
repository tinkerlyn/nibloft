// Writes the icon picker's emoji data: emojibase-data's compact sets, trimmed to the emojis and fields the picker uses
// (see emojiList in packages/shared/src/emoji.ts). The app bundles the trimmed files instead of the full sets.
// Run after changing the emojibase-data version: node scripts/emoji-data.mjs (or --check to compare only).
import { readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export const EMOJI_LOCALES = ["en", "fr", "de", "es", "it"];
const require = createRequire(import.meta.url);
const output = fileURLToPath(new URL("../src/icons/emoji/", import.meta.url));

/** The files to write, by path, from the installed emojibase-data. */
export function emojiDataFiles() {
  const { version } = require("emojibase-data/package.json");
  const files = new Map([[join(output, "source.json"), JSON.stringify({ "emojibase-data": version }, null, 2) + "\n"]]);
  for (const locale of EMOJI_LOCALES) {
    const entries = require(`emojibase-data/${locale}/compact.json`)
      // Lone components (group 2) and entries without a group are never offered.
      .filter((entry) => entry.group !== undefined && entry.group !== 2)
      .map(({ unicode, label, group, tags }) => (tags?.length ? { unicode, label, group, tags } : { unicode, label, group }));
    // One emoji per line keeps version updates readable in a diff.
    files.set(join(output, `${locale}.json`), "[\n" + entries.map((entry) => JSON.stringify(entry)).join(",\n") + "\n]\n");
  }
  return files;
}

/** Paths whose contents differ from what the installed emojibase-data gives. */
export function staleEmojiData() {
  return [...emojiDataFiles()]
    .filter(([path, contents]) => {
      try {
        return readFileSync(path, "utf8") !== contents;
      } catch {
        return true;
      }
    })
    .map(([path]) => path);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (process.argv.includes("--check")) {
    const stale = staleEmojiData();
    if (stale.length) {
      console.error(`The trimmed emoji data differs from the installed emojibase-data. Run node scripts/emoji-data.mjs.\n${stale.join("\n")}`);
      process.exit(1);
    }
  } else {
    for (const [path, contents] of emojiDataFiles()) writeFileSync(path, contents);
  }
}
