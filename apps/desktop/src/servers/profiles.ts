// The servers this app knows, kept in `profiles.json` in the app's data folder, in the same format as the Tauri app
// that came before (whose file is imported once, see `importTauriProfiles`). No password is kept here: the session is
// the window's cookie, as in a browser.

import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { normalizeUrl } from "./probe.js";

export interface Profile {
  id: string;
  name: string;
  /** Origin of the server, normalised by `probe.normalizeUrl`: `https://notes.example.org`. */
  url: string;
  /** Version the server reported the last time it was checked. */
  version?: string | null;
  /** Milliseconds since the epoch. */
  lastUsedAt?: number | null;
}

export interface Profiles {
  profiles: Profile[];
  /** The profile opened last, reopened at start. */
  last?: string | null;
}

export const PROFILES_FILE = "profiles.json";

/** "notes.example.org" for "https://notes.example.org". */
function defaultName(url: string): string {
  try {
    return new URL(url).host || url;
  } catch {
    return url;
  }
}

function cleanName(name: string, url: string): string {
  const trimmed = name.trim().slice(0, 200);
  return trimmed || defaultName(url);
}

/** Adds a server, or updates the one with the same address (no duplicates). Returns the saved profile. */
export function upsert(list: Profiles, name: string, url: string, version: string | null): Profile {
  const existing = list.profiles.find((p) => p.url === url);
  if (existing) {
    existing.name = cleanName(name, url);
    existing.version = version ?? existing.version ?? null;
    return { ...existing };
  }
  const profile: Profile = { id: randomUUID(), name: cleanName(name, url), url, version, lastUsedAt: null };
  list.profiles.push(profile);
  return { ...profile };
}

/**
 * Changes a server's name and address in place, so it keeps its place and stays the one reopened at start. Another
 * profile already at the new address is merged into this one. Undefined if there is no profile `id`.
 */
export function update(list: Profiles, id: string, name: string, url: string, version: string | null): Profile | undefined {
  const profile = list.profiles.find((p) => p.id === id);
  if (!profile) return undefined;
  const twin = list.profiles.find((p) => p.url === url && p.id !== id);
  if (twin) remove(list, twin.id);
  if (profile.url !== url) profile.version = null;
  profile.url = url;
  profile.name = cleanName(name, url);
  profile.version = version ?? profile.version ?? null;
  return { ...profile };
}

/** Removes a server. Returns its address if no other saved server has it: what the app stored for it can go too. */
export function remove(list: Profiles, id: string): string | null {
  const removed = list.profiles.find((p) => p.id === id);
  list.profiles = list.profiles.filter((p) => p.id !== id);
  if (list.last === id) list.last = null;
  return removed && !list.profiles.some((p) => p.url === removed.url) ? removed.url : null;
}

/** Marks a server as opened now, and as the one to reopen at start. */
export function touch(list: Profiles, id: string, now = Date.now()): Profile | undefined {
  const profile = list.profiles.find((p) => p.id === id);
  if (!profile) return undefined;
  profile.lastUsedAt = now;
  list.last = id;
  return { ...profile };
}

/** Most recently used first (never opened last), then by name. */
export function sorted(list: Profiles): Profile[] {
  return [...list.profiles].sort((a, b) => (b.lastUsedAt ?? -1) - (a.lastUsedAt ?? -1) || a.name.toLowerCase().localeCompare(b.name.toLowerCase()));
}

/** Keeps what is usable of a parsed file: a damaged entry is dropped rather than making the whole list unreadable. */
export function sanitize(raw: unknown): Profiles {
  const data = raw as { profiles?: unknown; last?: unknown } | null;
  const profiles: Profile[] = [];
  if (data && Array.isArray(data.profiles)) {
    for (const item of data.profiles as Record<string, unknown>[]) {
      if (!item || typeof item.id !== "string" || !item.id || typeof item.url !== "string") continue;
      const url = normalizeUrl(item.url);
      if (!url.ok || profiles.some((p) => p.id === item.id || p.url === url.origin)) continue;
      profiles.push({
        id: item.id,
        name: cleanName(typeof item.name === "string" ? item.name : "", url.origin),
        url: url.origin,
        version: typeof item.version === "string" ? item.version : null,
        lastUsedAt: typeof item.lastUsedAt === "number" && Number.isFinite(item.lastUsedAt) ? item.lastUsedAt : null,
      });
    }
  }
  const last = typeof data?.last === "string" && profiles.some((p) => p.id === data.last) ? data.last : null;
  return { profiles, last };
}

/** A missing or unreadable file is an empty list: the person adds a server again rather than being stuck. */
export function loadProfiles(file: string): Profiles {
  try {
    return sanitize(JSON.parse(fs.readFileSync(file, "utf8")));
  } catch {
    return { profiles: [], last: null };
  }
}

/** Written to a temporary file then renamed, so a crash never leaves half a file. */
export function saveProfiles(file: string, list: Profiles): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify({ profiles: list.profiles, last: list.last ?? null }, null, 2)}\n`);
  fs.renameSync(tmp, file);
}

/**
 * Where the Tauri app kept its `profiles.json`: its config folder, named after its identifier, in the folder Electron
 * calls `appData` (`%APPDATA%`, `~/Library/Application Support`, `~/.config`).
 */
export function tauriProfilesFile(appData: string): string {
  return path.join(appData, "app.nibloft.desktop", PROFILES_FILE);
}

/**
 * The first time this app starts (no `profiles.json` of its own yet), it takes over the servers saved by the Tauri
 * app, once. The Tauri app's "On this computer" space doesn't exist here, so a `last` of "local" is dropped.
 * Returns whether something was imported.
 */
export function importTauriProfiles(target: string, legacy: string): boolean {
  if (fs.existsSync(target) || !fs.existsSync(legacy)) return false;
  // `sanitize` drops a `last` that names no saved server, such as the Tauri app's "local".
  const list = loadProfiles(legacy);
  saveProfiles(target, list);
  return list.profiles.length > 0;
}
