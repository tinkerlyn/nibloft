import type { PluginSetting, SsoSettingsInput } from "../../reuse/operator";
import type { AccountAssetFile } from "../../connection/assets";
import type { ConnectionClient } from "../../connection/client";
import { ConnectionError, record } from "../../connection/errors";
import { AVATAR_TYPES } from "../../reuse/account";
import { instanceSettingsInput, type InstanceSettings } from "../../reuse/contracts";
import { readSecurityJson, type AccountRequest } from "../../security/request";
import { isAdminRefusal } from "../session";

export type SettingsPatch = Partial<Omit<InstanceSettings, "logo" | "pageTypes">> & {
  pageTypes?: Partial<InstanceSettings["pageTypes"]>;
};

type Brand = { name: string; logoUrl: string | null };
export type BrandingView = Brand & { image?: string; svg?: boolean; previewFailed?: boolean };
type Assets = Pick<ReturnType<ConnectionClient["forAccount"]>, "getSmallAsset" | "postSmallAsset">;

const brandPath = "/api/branding";
const settingsPath = "/api/admin/settings";
const mailPath = "/api/admin/mail";
const backupPath = "/api/admin/backups/schedule";
const ssoPath = "/api/admin/sso";
const pluginsPath = "/api/admin/plugins";
const updatePath = "/api/admin/update";

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new ConnectionError("malformed");
  return record(value);
}

function branding(value: unknown): Brand {
  const { name, logoUrl } = object(value);
  if (typeof name !== "string" || (logoUrl !== null && (typeof logoUrl !== "string" || !/^\/api\/branding\/logo\?v=[a-f0-9]+$/.test(logoUrl)))) {
    throw new ConnectionError("malformed");
  }
  return { name, logoUrl };
}

function settings(value: unknown): InstanceSettings {
  const result = instanceSettingsInput.safeParse(object(value));
  if (!result.success) throw new ConnectionError("malformed");
  return result.data;
}

function displayUrl(value: string) {
  try {
    const url = new URL(value);
    url.username = "";
    url.password = "";
    url.search = "";
    url.hash = "";
    return url.href;
  } catch {
    return "";
  }
}

export type MailView = {
  provider: "smtp" | "resend";
  from: string;
  smtp: { host: string; port: number; security: "tls" | "starttls" | "none"; user: string } | null;
  hasSecret: boolean;
};

export type BackupView = {
  enabled: boolean;
  frequency: "daily" | "weekly";
  weekday: number;
  time: string;
  timeZone: string;
  keep: number;
  destination: { type: "folder"; path: string } | { type: "webdav"; url: string; username: string; hasPassword: boolean };
  nextRunAt: string | null;
  lastRunAt: string | null;
  lastName: string | null;
  lastSize: number | null;
  failed: boolean;
};

export type SsoView = {
  label: string;
  issuer: string;
  clientId: string;
  signup: "invited" | "domains" | "anyone";
  signupRole: "member" | "guest";
  domains: string[];
  linkByEmail: boolean;
  trustProviderEmail: boolean;
  passwordLogin: boolean;
  sessionHours: number;
  deviceSessionHours: number | null;
  hasSecret: boolean;
  redirectUri: string;
  scim: { url: string; enabled: boolean };
};

export function observeSso(expected: Omit<SsoSettingsInput, "clientSecret">, replaces: boolean) {
  const fields = Object.entries({ ...expected, issuer: displayUrl(expected.issuer.replace(/\/+$/, "")) });
  return (current: SsoView | null) => {
    const matches = current && fields.every(([key, value]) => JSON.stringify(current[key as keyof typeof expected]) === JSON.stringify(value));
    return matches ? (replaces ? undefined : true) : false;
  };
}

type PluginsResponse = {
  plugins: {
    id: string;
    name: string;
    version: string;
    description: string;
    enabled: boolean;
    builtin: boolean;
    error: string | null;
    settings: PluginSetting[];
    values: Record<string, unknown>;
  }[];
  broken: { dir: string }[];
};

export type UpdateView = {
  current: string;
  checking: boolean;
  checkedAt: string | null;
  latest: { version: string; url: string; publishedAt: string | null } | null;
  available: boolean;
  dismissed: boolean;
};

export function instanceAdminApi(request: AccountRequest) {
  const json = <T>(path: string, signal: AbortSignal) => readSecurityJson<T>(request, path, { signal });
  return {
    settings: async (signal: AbortSignal) => settings((await json<{ settings: unknown }>(settingsPath, signal)).settings),
    saveSettings: async (patch: SettingsPatch, signal: AbortSignal) =>
      settings((await readSecurityJson<{ settings: unknown }>(request, settingsPath, { method: "PUT", body: patch, signal })).settings),
    branding: async (assets: Pick<Assets, "getSmallAsset">, signal: AbortSignal): Promise<BrandingView> => {
      // The branding read is public. Verify administrator access before exposing this panel.
      await json(settingsPath, signal);
      const brand = branding((await json<{ branding: unknown }>(brandPath, signal)).branding);
      if (!brand.logoUrl) return brand;
      try {
        const { base64, contentType } = await assets.getSmallAsset(brand.logoUrl, { signal });
        if (contentType === "image/svg+xml") return { ...brand, svg: true };
        if ((AVATAR_TYPES as readonly string[]).includes(contentType)) return { ...brand, image: `data:${contentType};base64,${base64}` };
        return { ...brand, previewFailed: true };
      } catch (error) {
        if (isAdminRefusal(error) || signal.aborted) throw error;
        return { ...brand, previewFailed: true };
      }
    },
    replaceLogo: async (assets: Pick<Assets, "postSmallAsset">, file: AccountAssetFile, signal: AbortSignal) => {
      const result = await assets.postSmallAsset<{ branding: unknown }>("/api/admin/branding/logo", { file }, { signal });
      if (result.notModified) throw new ConnectionError("malformed");
      return branding(result.data?.branding);
    },
    removeLogo: async (signal: AbortSignal) => {
      await request("/api/admin/branding/logo", { method: "DELETE", signal });
    },
    mail: async (signal: AbortSignal) => {
      const { settings } = await json<{ settings: MailView | null }>(mailPath, signal);
      if (settings === null) return null;
      const { provider, from, smtp, hasSecret } = settings;
      return { provider, from, smtp: smtp && { host: smtp.host, port: smtp.port, security: smtp.security, user: smtp.user }, hasSecret };
    },
    stopMail: async (signal: AbortSignal) => {
      await request(mailPath, { method: "DELETE", signal });
    },
    testMail: async (to: string | undefined, signal: AbortSignal) => {
      const result = await readSecurityJson<{ ok: boolean; to: string }>(request, mailPath + "/test", {
        method: "POST",
        body: to ? { to } : {},
        signal,
      });
      if (result.ok !== true || typeof result.to !== "string") throw new ConnectionError("malformed");
      return result.to;
    },
    backups: async (signal: AbortSignal) => {
      const { schedule, filesBucket } = await json<{
        schedule: (Omit<BackupView, "failed"> & { lastError: string | null }) | null;
        filesBucket: string | null;
      }>(backupPath, signal);
      if (schedule === null) return { schedule, filesBucket };
      const { enabled, frequency, weekday, time, timeZone, keep, destination, nextRunAt, lastRunAt, lastName, lastSize, lastError } = schedule;
      const target =
        destination.type === "folder"
          ? { type: destination.type, path: destination.path }
          : { type: destination.type, url: displayUrl(destination.url), username: destination.username, hasPassword: destination.hasPassword };
      return {
        schedule: { enabled, frequency, weekday, time, timeZone, keep, destination: target, nextRunAt, lastRunAt, lastName, lastSize, failed: !!lastError },
        filesBucket,
      };
    },
    stopBackups: async (signal: AbortSignal) => {
      await request(backupPath, { method: "DELETE", signal });
    },
    sso: async (signal: AbortSignal) => {
      const { settings } = await json<{ settings: SsoView | null }>(ssoPath, signal);
      if (settings === null) return null;
      const {
        label,
        issuer,
        clientId,
        signup,
        signupRole,
        domains,
        linkByEmail,
        trustProviderEmail,
        passwordLogin,
        sessionHours,
        deviceSessionHours,
        hasSecret,
        redirectUri,
        scim,
      } = settings;
      return {
        label,
        issuer: displayUrl(issuer),
        clientId,
        signup,
        signupRole,
        domains,
        linkByEmail,
        trustProviderEmail,
        passwordLogin,
        sessionHours,
        deviceSessionHours,
        hasSecret,
        redirectUri,
        scim: { url: scim.url, enabled: scim.enabled },
      };
    },
    plugins: async (signal: AbortSignal) => {
      const { plugins, broken } = await json<PluginsResponse>(pluginsPath, signal);
      return {
        plugins: plugins.map(({ id, name, version, description, builtin, enabled, error, settings, values }) => ({
          id,
          name,
          version,
          description,
          builtin,
          enabled,
          failed: !!error,
          settings: settings.map(({ key, label, type, default: fallback, options }) => {
            const value = Object.hasOwn(values, key) ? values[key] : undefined;
            if (type === "password" || typeof record(value).set === "boolean") {
              return { key, label, masked: true, set: record(value).set === true } as const;
            }
            return {
              key,
              label,
              type,
              fallback,
              options: options?.map(({ value, label }) => ({ value, label })),
              value: ["string", "number", "boolean"].includes(typeof value) ? (value as string | number | boolean) : undefined,
            } as const;
          }),
        })),
        broken: broken.map(({ dir }) => dir),
      };
    },
    togglePlugin: async (id: string, enabled: boolean, signal: AbortSignal) => {
      await request(`${pluginsPath}/${encodeURIComponent(id)}`, { method: "PATCH", body: { enabled }, signal });
    },
    updates: (signal: AbortSignal) => json<UpdateView>(updatePath, signal),
    checkUpdate: (signal: AbortSignal) => readSecurityJson<UpdateView>(request, updatePath + "/check", { method: "POST", body: {}, signal }),
    dismissUpdate: (version: string | null, signal: AbortSignal) =>
      readSecurityJson<UpdateView>(request, updatePath + "/dismiss", { method: "POST", body: { version }, signal }),
  };
}

export type PluginList = Awaited<ReturnType<ReturnType<typeof instanceAdminApi>["plugins"]>>;
export type PluginView = PluginList["plugins"][number];
