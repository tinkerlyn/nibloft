import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  importTauriProfiles,
  loadProfiles,
  remove,
  sanitize,
  saveProfiles,
  sorted,
  tauriProfilesFile,
  touch,
  update,
  upsert,
  type Profiles,
} from "../src/servers/profiles.js";

const dirs: string[] = [];
function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nibloft-desktop-test-"));
  dirs.push(dir);
  return dir;
}
afterEach(() => dirs.splice(0).forEach((d) => fs.rmSync(d, { recursive: true, force: true })));

const empty = (): Profiles => ({ profiles: [], last: null });

describe("profiles", () => {
  it("keeps one profile per address, named after the host by default", () => {
    const list = empty();
    const a = upsert(list, "", "https://notes.example.org", "3.4.0");
    expect(a.name).toBe("notes.example.org");
    const b = upsert(list, "  Maison ", "https://notes.example.org", null);
    expect(b.id).toBe(a.id);
    expect(b.name).toBe("Maison");
    expect(b.version).toBe("3.4.0");
    expect(list.profiles).toHaveLength(1);
    expect(upsert(list, "", "http://localhost:3000", null).name).toBe("localhost:3000");
  });

  it("forgets the last opened server when it is removed", () => {
    const list = empty();
    const a = upsert(list, "A", "https://a.example", null);
    touch(list, a.id, 1000);
    expect(list.last).toBe(a.id);
    expect(remove(list, a.id)).toBe("https://a.example");
    expect(list.last).toBeNull();
    expect(list.profiles).toEqual([]);
  });

  it("says whose stored data may be deleted with a removed server", () => {
    const list = empty();
    const a = upsert(list, "A", "https://a.example", null);
    const b = upsert(list, "B", "https://b.example", null);
    // Saved twice (a profiles file written by hand or by an older version): the other one still uses the data.
    list.profiles.push({ ...b, id: "twin" });
    expect(remove(list, "twin")).toBeNull();
    expect(remove(list, b.id)).toBe("https://b.example");
    expect(remove(list, "unknown")).toBeNull();
    expect(list.profiles.map((p) => p.id)).toEqual([a.id]);
  });

  it("edits a server in place, keeping it the one reopened at start", () => {
    const list = empty();
    const a = upsert(list, "A", "https://a.example", "1.0.0");
    touch(list, a.id, 1000);
    const edited = update(list, a.id, "", "https://b.example", null)!;
    expect(edited).toMatchObject({ id: a.id, name: "b.example", url: "https://b.example", version: null, lastUsedAt: 1000 });
    expect(list.last).toBe(a.id);
    expect(update(list, "missing", "x", "https://c.example", null)).toBeUndefined();
  });

  it("merges a server edited onto the address of another", () => {
    const list = empty();
    const a = upsert(list, "A", "https://a.example", null);
    const b = upsert(list, "B", "https://b.example", null);
    touch(list, b.id, 1000);
    update(list, a.id, "A", "https://b.example", "2.0.0");
    expect(list.profiles.map((p) => p.id)).toEqual([a.id]);
    expect(list.last).toBeNull();
  });

  it("lists the most recently used first, never opened last, then by name", () => {
    const list = empty();
    const c = upsert(list, "charlie", "https://c.example", null);
    upsert(list, "Bravo", "https://b.example", null);
    upsert(list, "alpha", "https://a.example", null);
    const d = upsert(list, "delta", "https://d.example", null);
    touch(list, c.id, 1000);
    touch(list, d.id, 2000);
    expect(sorted(list).map((p) => p.name)).toEqual(["delta", "charlie", "alpha", "Bravo"]);
  });

  it("drops damaged entries instead of the whole file", () => {
    const list = sanitize({
      profiles: [
        { id: "1", name: "Good", url: "https://good.example/some/page", version: null, lastUsedAt: null },
        { id: "2", name: "No url" },
        { id: "3", name: "Bad url", url: "javascript:alert(1)" },
        { id: "1", name: "Same id", url: "https://other.example" },
        { id: "4", name: "Same url", url: "https://good.example" },
        { id: "5", name: 42, url: "http://nas.lan:3000", version: 7, lastUsedAt: "yesterday" },
        null,
      ],
      last: "3",
    });
    expect(list.profiles).toEqual([
      { id: "1", name: "Good", url: "https://good.example", version: null, lastUsedAt: null },
      { id: "5", name: "nas.lan:3000", url: "http://nas.lan:3000", version: null, lastUsedAt: null },
    ]);
    expect(list.last).toBeNull();
    expect(sanitize("nonsense")).toEqual(empty());
  });

  it("saves atomically and reads back; a missing or corrupt file is an empty list", () => {
    const file = path.join(tempDir(), "sub", "profiles.json");
    expect(loadProfiles(file)).toEqual(empty());
    const list = empty();
    const a = upsert(list, "A", "https://a.example", "1.0.0");
    touch(list, a.id, 1234);
    saveProfiles(file, list);
    expect(loadProfiles(file)).toEqual(list);
    expect(fs.existsSync(`${file}.tmp`)).toBe(false);
    fs.writeFileSync(file, "{not json");
    expect(loadProfiles(file)).toEqual(empty());
  });

  it("reads the Tauri app's file, whose missing values are null", () => {
    const file = path.join(tempDir(), "profiles.json");
    fs.writeFileSync(
      file,
      JSON.stringify({ profiles: [{ id: "x", name: "Home", url: "https://home.example", version: null, lastUsedAt: null }], last: null }, null, 2),
    );
    expect(loadProfiles(file).profiles[0]).toMatchObject({ id: "x", name: "Home", url: "https://home.example" });
  });
});

describe("importing the Tauri app's servers", () => {
  it("looks where the Tauri app kept them", () => {
    expect(tauriProfilesFile(path.join("C:", "Users", "me", "AppData", "Roaming"))).toBe(
      path.join("C:", "Users", "me", "AppData", "Roaming", "app.nibloft.desktop", "profiles.json"),
    );
  });

  it("imports once, on the first start, without the local space", () => {
    const appData = tempDir();
    const legacy = tauriProfilesFile(appData);
    fs.mkdirSync(path.dirname(legacy), { recursive: true });
    fs.writeFileSync(
      legacy,
      JSON.stringify({ profiles: [{ id: "a", name: "Work", url: "https://work.example", version: "0.1.0", lastUsedAt: 5 }], last: "local" }),
    );
    const target = path.join(appData, "Nibloft", "profiles.json");

    expect(importTauriProfiles(target, legacy)).toBe(true);
    expect(loadProfiles(target)).toEqual({ profiles: [{ id: "a", name: "Work", url: "https://work.example", version: "0.1.0", lastUsedAt: 5 }], last: null });

    // Later starts keep the app's own list, even emptied.
    saveProfiles(target, empty());
    expect(importTauriProfiles(target, legacy)).toBe(false);
    expect(loadProfiles(target)).toEqual(empty());
  });

  it("does nothing without a Tauri file", () => {
    const dir = tempDir();
    expect(importTauriProfiles(path.join(dir, "profiles.json"), path.join(dir, "missing.json"))).toBe(false);
    expect(fs.existsSync(path.join(dir, "profiles.json"))).toBe(false);
  });
});
