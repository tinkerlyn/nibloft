import { accountManagementDestination } from "@nibloft/shared";
import { mobileRedirectsFromEnv } from "./mobile/sessions/client.js";
import path from "node:path";
import { s3SettingsFromEnv, type S3Settings } from "./s3.js";
import { aiProviderFromEnv, type AiProviderConfig } from "./ai/config.js";
import { backupDestinationsFromEnv, type BackupDestinationsFile } from "./machine/backup-destination-config.js";

export interface Config {
  port: number;
  host: string;
  dataDir: string;
  appUrl: string;
  appSecret: string;
  /** Directory holding the built web app, served as static files. Optional in dev. */
  webDir: string | null;
  isProduction: boolean;
  maxUploadMb: number;
  /** Largest import from files (all the files sent together, archives included), in MB. */
  importMaxMb: number;
  /** Days of notice before an owner can approve a history retention preview. */
  historyRetentionGraceDays?: number;
  /** Bounds browser offline access by the confirmed session expiry. Off by default. */
  browserOfflineAuthorization?: boolean;
  /** Bounds offline use of native apps by the device session's own expiry. Off by default. */
  deviceOfflineAuthorization?: boolean;
  /** Optional external account management destination for signed-in browser clients. */
  accountManagementUrl?: string;
  /** Deployment policy that disallows SSO linking by email. Off by default. */
  ssoStrictLinking?: boolean;
  /** Notion's API, for imports. Changed in tests only. */
  notionApiUrl: string;
  /** Pause between two requests to Notion (it allows about 3 per second). */
  notionRequestInterval: number;
  /** GitHub's API, for connected repositories. Changed in tests only: nothing that somebody types changes which host is asked. */
  githubApiUrl: string;
  /** Gives each new user a demo page (on their first visit). Off with DEMO_PAGE=false. */
  demoPage?: boolean;
  /** Looks for new Nibloft releases (on GitHub) to tell administrators. Off unless UPDATE_CHECK=true. */
  updateCheck?: boolean;
  /** Where the latest release is read from. Changed in tests only. */
  updateCheckUrl?: string;
  /**
   * Which reverse proxies are believed about the visitor's address (X-Forwarded-For…): true (any), false (none), or
   * a list of addresses and ranges. TRUST_PROXY; by default, proxies on the same machine or the local network.
   */
  trustProxy?: boolean | string;
  /** Sends a Content-Security-Policy with the interface. Off with CONTENT_SECURITY_POLICY=off. */
  contentSecurityPolicy?: boolean;
  /** Attached files in an S3-compatible bucket (FILES_S3_*) rather than in the data folder. */
  files?: S3Settings | null;
  /**
   * Where the source code of the running version can be found (SOURCE_CODE_URL), linked from the interface as the
   * AGPL asks (section 13).
   */
  sourceCodeUrl: string;
  /**
   * SESSION_HINT_COOKIE_DOMAIN (e.g. "nibloft.com"): while someone is signed in, a cookie `nibloft_signed_in=1` is set on
   * that domain, so that the landing page next to the app can offer "Open workspace" instead of "Log in". It says
   * nothing else. Null (the default): no such cookie.
   */
  sessionHintCookieDomain?: string | null;
  mobileOAuthRedirectUris?: string[];
  mobileOAuthAllowCustomScheme?: boolean;
  mobileBootstrap?: boolean;
  mobilePasswordSignIn?: boolean;
  appleWebCredentialApps?: string[];
  mobilePushRelayOrigin?: string;
  aiProvider?: AiProviderConfig;
  /** Where account and team backups may go (BACKUP_DESTINATIONS_FILE). Off by default. */
  backupDestinations?: BackupDestinationsFile;
}

export const GITHUB_API = "https://api.github.com";

/** The source code linked from the interface when SOURCE_CODE_URL isn't set. */
export const DEFAULT_SOURCE_CODE_URL = "https://github.com/tinkerlyn/nibloft";

/** Proxies trusted by default: on the server itself or its private network (a public visitor can't pose as one). */
export const DEFAULT_TRUST_PROXY = "loopback, linklocal, uniquelocal";
export const DEFAULT_HISTORY_RETENTION_GRACE_DAYS = 90;

function historyRetentionGraceDays(value: string | undefined) {
  if (value === undefined) return DEFAULT_HISTORY_RETENTION_GRACE_DAYS;
  const days = Number(value);
  if (!/^\d+$/.test(value.trim()) || !Number.isSafeInteger(days) || days < 1 || !Number.isFinite(new Date(Date.now() + days * 86_400_000).getTime())) {
    throw new Error("HISTORY_RETENTION_GRACE_DAYS must be a positive whole number of days within the supported date range.");
  }
  return days;
}

function trustProxy(value: string | undefined): boolean | string {
  const v = value?.trim();
  if (!v) return DEFAULT_TRUST_PROXY;
  if (/^(true|yes|on|all)$/i.test(v)) return true;
  if (/^(false|no|off|none|0)$/i.test(v)) return false;
  return v;
}

const EXAMPLE_SECRETS = new Set([
  "replace-me-with-a-long-random-string",
  "dev-secret-do-not-use-in-production",
  "remplacez-moi-par-une-longue-chaine-aleatoire",
  "collez-ici-une-longue-chaine-aleatoire",
]);

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const isProduction = env.NODE_ENV === "production";
  const appSecret = env.APP_SECRET ?? (isProduction ? "" : "dev-secret-do-not-use-in-production");
  if (appSecret.length < 16) {
    throw new Error("APP_SECRET must be set and be at least 16 characters long.");
  }
  // The values written in the examples are public: a server must never run with one.
  if (isProduction && EXAMPLE_SECRETS.has(appSecret)) {
    throw new Error("APP_SECRET still holds the example value. Replace it with a random string (openssl rand -hex 32).");
  }
  const port = Number(env.PORT ?? 3000);
  const appUrl = (env.APP_URL ?? `http://localhost:${port}`).replace(/\/+$/, "");
  const browserOfflineAuthorization = env.BROWSER_OFFLINE_AUTHORIZATION ?? "false";
  if (browserOfflineAuthorization !== "true" && browserOfflineAuthorization !== "false") {
    throw new Error("BROWSER_OFFLINE_AUTHORIZATION must be true or false.");
  }
  const deviceOfflineAuthorization = env.DEVICE_OFFLINE_AUTHORIZATION ?? "false";
  if (deviceOfflineAuthorization !== "true" && deviceOfflineAuthorization !== "false") {
    throw new Error("DEVICE_OFFLINE_AUTHORIZATION must be true or false.");
  }
  const ssoStrictLinking = env.SSO_STRICT_LINKING ?? "false";
  if (ssoStrictLinking !== "true" && ssoStrictLinking !== "false") {
    throw new Error("SSO_STRICT_LINKING must be true or false.");
  }
  return {
    port,
    host: env.HOST ?? "0.0.0.0",
    dataDir: path.resolve(env.DATA_DIR ?? "./data"),
    appUrl,
    appSecret,
    ssoStrictLinking: ssoStrictLinking === "true",
    aiProvider: aiProviderFromEnv(env),
    backupDestinations: backupDestinationsFromEnv(env),
    webDir: env.WEB_DIR ? path.resolve(env.WEB_DIR) : null,
    isProduction,
    maxUploadMb: Number(env.MAX_UPLOAD_MB ?? 50),
    importMaxMb: Number(env.IMPORT_MAX_MB ?? 500),
    historyRetentionGraceDays: historyRetentionGraceDays(env.HISTORY_RETENTION_GRACE_DAYS),
    browserOfflineAuthorization: browserOfflineAuthorization === "true",
    deviceOfflineAuthorization: deviceOfflineAuthorization === "true",
    accountManagementUrl: accountManagementDestination(env.ACCOUNT_MANAGEMENT_URL, appUrl),
    notionRequestInterval: Number(env.NOTION_REQUEST_INTERVAL ?? 340),
    demoPage: env.DEMO_PAGE !== "false",
    // Off by default: Nibloft is deployed by its owner, who follows its releases.
    updateCheck: /^(true|yes|on|1)$/i.test(env.UPDATE_CHECK?.trim() ?? ""),
    updateCheckUrl: env.UPDATE_CHECK_URL ?? "https://api.github.com/repos/tinkerlyn/nibloft/releases/latest",
    trustProxy: trustProxy(env.TRUST_PROXY),
    contentSecurityPolicy: !/^(off|false|no|0)$/i.test(env.CONTENT_SECURITY_POLICY?.trim() ?? ""),
    githubApiUrl: (env.GITHUB_API_URL ?? GITHUB_API).replace(/\/+$/, ""),
    notionApiUrl: (env.NOTION_API_URL ?? "https://api.notion.com").replace(/\/+$/, ""),
    files: s3SettingsFromEnv(env),
    sourceCodeUrl: sourceCodeUrl(env.SOURCE_CODE_URL),
    // Left unset without the variable, so the server can tell an operator's list from the built-in one.
    mobileOAuthRedirectUris: env.MOBILE_OAUTH_REDIRECT_URIS === undefined ? undefined : mobileRedirectsFromEnv(env.MOBILE_OAUTH_REDIRECT_URIS),
    mobileOAuthAllowCustomScheme: env.MOBILE_OAUTH_ALLOW_CUSTOM_SCHEME === "true",
    mobileBootstrap: env.MOBILE_BOOTSTRAP !== "false",
    mobilePasswordSignIn: env.MOBILE_PASSWORD_SIGN_IN !== "false",
    appleWebCredentialApps: appleAppIds(env.APPLE_WEBCREDENTIALS_APP_IDS),
    mobilePushRelayOrigin: pushRelayOrigin(env.MOBILE_PUSH_RELAY_ORIGIN),
    sessionHintCookieDomain: sessionHintCookieDomain(env.SESSION_HINT_COOKIE_DOMAIN, appUrl),
  };
}

function sourceCodeUrl(value: string | undefined): string {
  const v = value?.trim();
  if (!v) return DEFAULT_SOURCE_CODE_URL;
  if (!/^https?:\/\//i.test(v)) throw new Error("SOURCE_CODE_URL must start with https:// or http://.");
  return v;
}

/**
 * The domain of the signed-in hint cookie: APP_URL's host or a parent domain of it (browsers refuse any other), without
 * a leading dot.
 */
function sessionHintCookieDomain(value: string | undefined, appUrl: string): string | null {
  const domain = value?.trim().toLowerCase().replace(/^\./, "");
  if (!domain) return null;
  if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(domain)) throw new Error("SESSION_HINT_COOKIE_DOMAIN must be a domain name, such as nibloft.com.");
  const host = new URL(appUrl).hostname.toLowerCase();
  if (host !== domain && !host.endsWith(`.${domain}`)) {
    throw new Error(`SESSION_HINT_COOKIE_DOMAIN (${domain}) must be the host of APP_URL (${host}) or a parent domain of it.`);
  }
  return domain;
}

function pushRelayOrigin(value: string | undefined) {
  const configured = value?.trim().replace(/\/$/, "");
  if (!configured) return undefined;
  if (/^https:\/\/[^\s/?#@\\]+$/.test(configured)) {
    try {
      return new URL(configured).origin;
    } catch {
      // Report only the setting name.
    }
  }
  throw new Error("MOBILE_PUSH_RELAY_ORIGIN must be an HTTPS origin without a path, credentials, query or fragment.");
}

/** Apps (TEAMID.bundle.id) whose AutoFill may offer this site's saved passwords. Unset: no association file. */
function appleAppIds(value: string | undefined): string[] | undefined {
  const ids = value?.split(",").map((id) => id.trim()).filter(Boolean);
  if (!ids?.length) return undefined;
  if (ids.length > 10 || ids.some((id) => !/^[A-Z0-9]{10}\.[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/.test(id)))
    throw new Error("APPLE_WEBCREDENTIALS_APP_IDS must list up to 10 comma-separated app IDs such as ABCDE12345.com.example.app.");
  return [...new Set(ids)];
}
