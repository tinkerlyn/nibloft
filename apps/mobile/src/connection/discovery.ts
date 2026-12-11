import { negotiateMobileContract, type MobileContractRange } from "../reuse/contracts";
import { discoverPlugins } from "../plugins/fallback/catalog";
import { ConnectionError, record } from "./errors";
import {
  assertActive,
  controlResponseLimit,
  defaultTimeoutMs,
  exchangeHttp,
  isRedirect,
  json,
  receiveHttp,
  responseError,
  successful,
  type WireResponse,
  type WireTransport,
} from "./http";
import { HOSTED_ISSUER, MOBILE_CLIENT_ID, type ServerProfile } from "./types";
import { containsUrl, normalizeServerUrl, parseWebUrl, pinnedUrl } from "./urls";

const discoveryPath = "/api/mobile/discovery";
const supported = { minContractVersion: 1, contractVersion: 2 };
const controlLimits = { timeoutMs: defaultTimeoutMs, maxResponseBytes: controlResponseLimit };

function isHtml(response: WireResponse) {
  return /text\/html/i.test(response.headers["content-type"] ?? "") || /^\s*<(?:!doctype\s+html|html\b)/i.test(response.body);
}

function negotiate(payload: unknown, range: MobileContractRange, allowLoopbackHttp: boolean) {
  const result = negotiateMobileContract(payload, range);
  const data = record(payload);
  if (result.state !== "malformed" || typeof data.issuer !== "string") return result;

  // The released shared contract only accepts root issuers. Keep its envelope and descriptor validation
  // for prefixed deployments, with the original issuer separately validated and retained for OAuth.
  const url = parseWebUrl(data.issuer, allowLoopbackHttp);
  if (url.pathname === "/" || data.issuer !== normalizeServerUrl(data.issuer, allowLoopbackHttp)) return result;
  const prefixed = negotiateMobileContract({ ...data, issuer: url.origin }, range);
  if (prefixed.state !== "compatible") return result;
  return { ...prefixed, descriptor: { ...prefixed.descriptor, issuer: data.issuer } };
}

export class Discovery {
  private readonly cache = new Map<string, { etag: string; payload: unknown }>();

  constructor(
    private readonly transport: WireTransport,
    private readonly allowLoopbackHttp: boolean,
    private readonly range: MobileContractRange = supported,
  ) {}

  async probe(input: string, signal?: AbortSignal): Promise<ServerProfile> {
    const issuer = normalizeServerUrl(input, this.allowLoopbackHttp);
    let url = `${issuer}${discoveryPath}`;
    for (let hop = 0; hop <= 3; hop++) {
      assertActive(signal);
      const cached = this.cache.get(url);
      const headers: Record<string, string> = { accept: "application/json" };
      if (cached) headers["if-none-match"] = cached.etag;
      const response = await receiveHttp(this.transport, { url, method: "GET", headers, ...controlLimits, signal });
      assertActive(signal);
      if (isRedirect(response.status)) {
        url = this.redirectTarget(issuer, url, response);
        continue;
      }
      if (response.status === 404) {
        await this.checkLegacyServer(issuer, signal);
        throw new ConnectionError(isHtml(response) ? "captive_portal" : "not_nibloft");
      }
      if (isHtml(response)) throw new ConnectionError("captive_portal");
      if (response.status === 426) throw new ConnectionError("upgrade_required");
      if (response.status === 503 && record(this.tryJson(response)).error === "mobile_unavailable") throw new ConnectionError("update_server");
      if (response.status !== 304 && !successful(response.status)) throw responseError(response);
      const payload = response.status === 304 && cached ? cached.payload : json(response);
      const profile = this.profile(payload, issuer);
      if (response.status !== 304) {
        const etag = response.headers.etag;
        if (etag) {
          if (this.cache.size >= 64) this.cache.delete(this.cache.keys().next().value!);
          this.cache.set(url, { etag, payload });
        } else this.cache.delete(url);
      }
      const plugins = await discoverPlugins(this.transport, profile.issuer, signal);
      return plugins ? { ...profile, plugins } : profile;
    }
    throw new ConnectionError("redirect_blocked");
  }

  private profile(payload: unknown, issuer: string): ServerProfile {
    const result = negotiate(payload, this.range, this.allowLoopbackHttp);
    switch (result.state) {
      case "update_app":
        throw new ConnectionError("upgrade_required");
      case "update_server":
        throw new ConnectionError("update_server");
      case "not_mobile_endpoint":
        throw new ConnectionError("not_nibloft");
      case "malformed":
        throw new ConnectionError("malformed");
    }
    const { descriptor, version } = result;
    const canonical = normalizeServerUrl(descriptor.issuer, this.allowLoopbackHttp);
    if (canonical !== issuer) {
      if (issuer === HOSTED_ISSUER) throw new ConnectionError("issuer_mismatch");
      throw new ConnectionError("redirect_confirmation", { target: canonical });
    }
    // Keep the advertised tour bit while the shared discovery schema and the
    // server admission for this capability are being released independently.
    const spaceAdmin = record(record(record(payload).operations).spaceAdmin);
    return { issuer: canonical, instanceId: descriptor.instanceId, contractVersion: version, descriptor, ...(spaceAdmin.tour === true && { spaceTour: true as const }) };
  }

  private redirectTarget(issuer: string, from: string, response: WireResponse): string {
    const location = response.headers.location;
    if (!location) throw new ConnectionError("redirect_blocked");
    let next: URL;
    try {
      next = parseWebUrl(new URL(location, from).href, this.allowLoopbackHttp);
    } catch (error) {
      if (error instanceof ConnectionError) throw error;
      throw new ConnectionError("redirect_blocked");
    }
    if (containsUrl(issuer, next) && !next.hash && !next.search && next.pathname === new URL(`${issuer}${discoveryPath}`).pathname) return next.href;
    const path = next.pathname.endsWith(discoveryPath) ? next.pathname.slice(0, -discoveryPath.length) : "";
    const target = normalizeServerUrl(`${next.origin}${path}`, this.allowLoopbackHttp);
    if (target === issuer) throw new ConnectionError("redirect_blocked");
    if (issuer === HOSTED_ISSUER) throw new ConnectionError("issuer_mismatch");
    throw new ConnectionError("redirect_confirmation", { target });
  }

  private async checkLegacyServer(issuer: string, signal?: AbortSignal) {
    const response = await receiveHttp(this.transport, {
      url: `${issuer}/api/health`,
      method: "GET",
      headers: { accept: "application/json" },
      ...controlLimits,
      signal,
    });
    assertActive(signal);
    if (!successful(response.status)) return;
    const health = record(this.tryJson(response));
    if (health.ok === true && typeof health.version === "string" && typeof health.sourceCodeUrl === "string") throw new ConnectionError("update_server");
  }

  private tryJson(response: WireResponse) {
    try {
      return json(response);
    } catch {
      return undefined;
    }
  }
}

export function requireMobileSignIn(profile: ServerProfile) {
  const { oauthClient, operations } = profile.descriptor;
  if (oauthClient?.clientId !== MOBILE_CLIENT_ID || operations.sessions?.signIn !== true || operations.sessions.refresh !== true) {
    throw new ConnectionError("mobile_sign_in_unavailable");
  }
  return oauthClient;
}

export type AuthorizationMetadata = { authorizeUrl: string; tokenUrl: string; revokeUrl?: string };

export async function oauthMetadata(
  transport: WireTransport,
  profile: ServerProfile,
  allowLoopbackHttp: boolean,
  signal?: AbortSignal,
): Promise<AuthorizationMetadata> {
  const { issuer, descriptor } = profile;
  const url = pinnedUrl(issuer, descriptor.oauthMetadataUrl, allowLoopbackHttp);
  const response = await exchangeHttp(transport, { url: url.href, method: "GET", headers: { accept: "application/json" }, ...controlLimits, signal });
  if (!successful(response.status)) throw responseError(response);
  const metadata = record(json(response));
  if (metadata.issuer !== descriptor.issuer) throw new ConnectionError("issuer_mismatch");
  const endpoint = (value: unknown) => {
    if (typeof value !== "string") throw new ConnectionError("malformed");
    return pinnedUrl(issuer, value, allowLoopbackHttp).href;
  };
  return {
    authorizeUrl: endpoint(metadata.authorization_endpoint),
    tokenUrl: endpoint(metadata.token_endpoint),
    revokeUrl: metadata.revocation_endpoint === undefined ? undefined : endpoint(metadata.revocation_endpoint),
  };
}
