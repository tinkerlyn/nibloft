import fs from "node:fs";
import path from "node:path";
import { gunzipSync } from "node:zlib";

const noticeName = /^(?:licen[cs]es?|unlicense|copying|copyright|notices?|ofl|patents|third[-_ ]party[-_ ](?:licen[cs]es?|notices?))(?=$|[._ -])/i;

export function packageNotices(dir, prefix = "") {
  const notices = [];
  for (const entry of fs.readdirSync(path.join(dir, prefix), { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name, "en"))) {
    const file = path.join(prefix, entry.name);
    if (entry.isDirectory() && entry.name !== "node_modules") {
      notices.push(...packageNotices(dir, file));
    } else if (entry.isFile() && noticeName.test(entry.name) && !/\.(?:[cm]?js|tsx?|map)$/i.test(entry.name)) {
      const content = fs.readFileSync(path.join(dir, file));
      const text = (file.endsWith(".gz") ? gunzipSync(content) : content).toString("utf8");
      if (text.includes("\0")) throw new Error(`Unsupported licence file format: ${path.join(dir, file)}`);
      notices.push([file.split(path.sep).join("/"), text]);
    }
  }
  return notices;
}
