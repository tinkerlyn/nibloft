// What the window shows and which server it is connected to: the picker, or a saved server's web app. The picker's
// bridge calls end up here (`ipc/register.ts`), as do the menu's "Switch server…" and a server that can't be reached.

import type { BrowserWindow } from "electron";

import type { Language } from "../i18n/language.js";
import type { LauncherStrings } from "../i18n/launcher.js";
import { probe, type Fetch } from "../servers/probe.js";
import * as profiles from "../servers/profiles.js";
import type { Profile, Profiles } from "../servers/profiles.js";
import { loadLauncher } from "../window/mainWindow.js";

/** Why the picker is back: the server it tried to open couldn't be reached. Shown once, with "Try again". */
export interface LauncherNotice {
  profileId: string;
  name: string;
  code: string;
}

export interface LauncherState {
  profiles: Profile[];
  version: string;
  lang: Language;
  strings: LauncherStrings;
  notice: LauncherNotice | null;
}

export type LauncherResult<T = object> = ({ ok: true } & T) | { ok: false; code: string };

export interface ShellDeps {
  profilesFile: string;
  appVersion: string;
  lang: Language;
  strings: LauncherStrings;
  fetch: Fetch;
  /** The main window, created if there is none. */
  window(): BrowserWindow;
  /** Deletes what the window's session stored for a server: cookies, offline copies of notes, caches. */
  clearStorage(origin: string): Promise<void>;
  /** The window leaves its server, for the picker or another server: a sign-in under way for it ends. */
  onLeaveServer?(): void;
}

export class Shell {
  private readonly deps: ShellDeps;
  private list: Profiles;
  private connected: Profile | null = null;
  private notice: LauncherNotice | null = null;

  constructor(deps: ShellDeps) {
    this.deps = deps;
    this.list = profiles.loadProfiles(deps.profilesFile);
  }

  /** The server the window is connected to, null while the picker shows. */
  get server(): Profile | null {
    return this.connected;
  }

  /** At start: the server opened last, or the picker if there is none. */
  start(): void {
    if (!this.list.last || !this.openServer(this.list.last)) this.showLauncher();
  }

  showLauncher(notice: LauncherNotice | null = null): void {
    this.deps.onLeaveServer?.();
    this.connected = null;
    this.notice = notice;
    loadLauncher(this.deps.window());
  }

  /**
   * Loads the server's web app in the window, without checking first that it answers: the web app works offline
   * (its service worker), and a server that can't be reached sends the window back to the picker (`loadFailed`).
   */
  openServer(id: string): boolean {
    const profile = profiles.touch(this.list, id);
    if (!profile) return false;
    this.save();
    this.deps.onLeaveServer?.();
    this.connected = profile;
    this.notice = null;
    this.deps
      .window()
      .loadURL(profile.url)
      .catch(() => {});
    return true;
  }

  loadFailed(code: string): void {
    const server = this.connected;
    this.showLauncher(server ? { profileId: server.id, name: server.name, code } : null);
  }

  launcherState(): LauncherState {
    const notice = this.notice;
    this.notice = null;
    return { profiles: profiles.sorted(this.list), version: this.deps.appVersion, lang: this.deps.lang, strings: this.deps.strings, notice };
  }

  async check(url: string): Promise<LauncherResult<{ url: string; version: string | null; insecure: boolean }>> {
    const result = await probe(url, this.deps.fetch, this.deps.appVersion);
    return result.ok ? { ok: true, url: result.url, version: result.version, insecure: result.insecure } : { ok: false, code: result.code };
  }

  /** Checks the server again, then saves it. */
  async add(url: string, name: string): Promise<LauncherResult<{ profile: Profile }>> {
    const checked = await probe(url, this.deps.fetch, this.deps.appVersion);
    if (!checked.ok) return { ok: false, code: checked.code };
    const profile = profiles.upsert(this.list, name, checked.url, checked.version);
    return this.save() ? { ok: true, profile } : { ok: false, code: "save_failed" };
  }

  async update(id: string, url: string, name: string): Promise<LauncherResult<{ profile: Profile }>> {
    const checked = await probe(url, this.deps.fetch, this.deps.appVersion);
    if (!checked.ok) return { ok: false, code: checked.code };
    const profile = profiles.update(this.list, id, name, checked.url, checked.version);
    if (!profile) return { ok: false, code: "unknown" };
    return this.save() ? { ok: true, profile } : { ok: false, code: "save_failed" };
  }

  /**
   * Forgets a server and deletes what the app kept on this computer for it (the picker's confirmation says so):
   * signed in, it would otherwise stay signed in for whoever adds it again, with its notes' offline copies.
   */
  async remove(id: string): Promise<LauncherResult> {
    const orphan = profiles.remove(this.list, id);
    if (!this.save()) return { ok: false, code: "save_failed" };
    if (orphan) await this.deps.clearStorage(orphan).catch(() => {});
    return { ok: true };
  }

  private save(): boolean {
    try {
      profiles.saveProfiles(this.deps.profilesFile, this.list);
      return true;
    } catch {
      return false;
    }
  }
}
