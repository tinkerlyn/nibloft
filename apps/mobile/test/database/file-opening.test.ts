import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";

const address = "https://a.example/page";
const plist = (body: string) => `<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0"><dict>${body}</dict></plist>`;
const binary = Buffer.from([0x62, 0x70, 0x6c, 0x69, 0x73, 0x74, 0x30, 0x30, 0xd1, 0x01, 0x02, 0x00, 0x08]);
const archive = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00]);

/** Whatever may do more in the system's viewer than be shown, with what the app does instead. */
const kinds: Record<string, [content: string | Buffer, opening: "text" | "share"]> = {
  "link.webloc": [plist(`<key>URL</key><string>${address}</string>`), "text"],
  "LINK.WEBLOC": [plist(`<key>URL</key><string>${address}</string>`), "text"],
  "binary.webloc": [binary, "share"],
  "link.url": [`[InternetShortcut]\r\nURL=${address}\r\n`, "text"],
  "link.inetloc": [plist(`<key>URL</key><string>${address}</string>`), "text"],
  "link.fileloc": [plist(`<key>URL</key><string>file:///etc/hosts</string>`), "text"],
  "page.html": [`<script src="${address}"></script>`, "text"],
  "page.htm": [`<img src="${address}">`, "text"],
  "page.xhtml": [`<html xmlns="http://www.w3.org/1999/xhtml"/>`, "text"],
  "page.mht": ["MIME-Version: 1.0\r\n", "text"],
  "page.webarchive": [binary, "share"],
  "drawing.svg": [`<svg xmlns="http://www.w3.org/2000/svg"><script href="${address}"/></svg>`, "text"],
  "profile.mobileconfig": [plist("<key>PayloadType</key><string>Configuration</string>"), "text"],
  "event.ics": ["BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n", "text"],
  "person.vcf": ["BEGIN:VCARD\r\nEND:VCARD\r\n", "text"],
  "ticket.pkpass": [archive, "share"],
  "steps.shortcut": [binary, "share"],
  "songs.m3u8": [`#EXTM3U\n${address}\n`, "text"],
  "songs.pls": [`[playlist]\nFile1=${address}\n`, "text"],
  "stream.asx": [`<asx><ref href="${address}"/></asx>`, "text"],
  "stream.ram": [`${address}\n`, "text"],
  "mail.eml": ["Subject: Hello\r\n\r\nHello", "text"],
  "model.usdz": [archive, "share"],
  "files.zip": [archive, "share"],
  "book.epub": [archive, "share"],
  "letters.ttf": [Buffer.from([0, 1, 0, 0]), "share"],
  "server.crt": ["-----BEGIN CERTIFICATE-----\n", "text"],
  "no ending": [Buffer.from([0xff, 0xfe, 0]), "share"],
  "ending in a dot.": ["Words", "text"],
  "photo.png.webloc": [plist(`<key>URL</key><string>${address}</string>`), "text"],
  "notes.md": ["# Notes", "text"],
  "data.json": ["{}", "text"],
  // The viewer reads up to 64 KB of it, and that ends within a letter.
  "long.log": ["a" + "é".repeat(40_000), "text"],
  "empty.bin": ["", "share"],
};
/** The viewer is given these under their own name, whatever is in them: it goes by the name, and shows such files as what they are called. */
const shown = ["photo.PNG", "scan.jpeg", "photo.heic", "moving.gif", "plan.pdf", "film.mov", "film.mp4", "voice.m4a", "song.mp3", "letter.docx", "letter.doc", "table.xlsx", "slides.pptx", "letter.pages", "letter.rtf", "table.csv", "notes.txt"];

const swift = process.platform === "darwin";
const opened = new Map<string, string[]>();
let dir: string;
beforeAll(() => {
  if (!swift) return;
  dir = mkdtempSync(join(tmpdir(), "nibloft-file-opening-"));
  const binaryPath = join(dir, "check");
  execFileSync("xcrun", ["swiftc", "modules/nibloft-core/ios/FileOpening.swift", "test/database/FileOpeningTests.swift", "-parse-as-library", "-o", binaryPath], { stdio: "pipe" });
  const [first, second] = [join(dir, "first"), join(dir, "second")];
  mkdirSync(first);
  mkdirSync(second);
  // Two names that differ in their case only don't fit into one folder.
  for (const [name, [content]] of Object.entries(kinds)) writeFileSync(join(name === "LINK.WEBLOC" ? second : first, name), content);
  for (const name of shown) writeFileSync(join(second, name), archive);
  for (const folder of [first, second])
    for (const line of execFileSync(binaryPath, [folder], { encoding: "utf8" }).trim().split("\n")) {
      const [name, ...rest] = line.split("\t");
      opened.set(name!, rest);
    }
}, 120_000);
afterAll(() => swift && rmSync(dir, { recursive: true, force: true }));

it.runIf(swift).each(Object.entries(kinds).map(([name, [, opening]]) => [name, opening] as const))("does not give %s to the system's viewer as what it is: %s", (name, opening) => {
  expect(opened.get(name)).toEqual([opening, opening === "text" ? `${name}.txt` : name]);
});

it.runIf(swift).each(shown)("shows %s", (name) => {
  expect(opened.get(name)).toEqual(["viewer", name]);
});
