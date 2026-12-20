import type { MobileDeviceSession, PasskeysStatus, TwoFactorStatus } from "../reuse/security";
import { mobileApiPrefix } from "../connection/client";
import { ConnectionError } from "../connection/errors";
import { credentialValue, readSecurityJson, type AccountRequest } from "./request";

const sessionsPath = `${mobileApiPrefix}/sessions`;
const browserSessionsPath = `${mobileApiPrefix}/account/browser-sessions`;
const endOthersPath = `${mobileApiPrefix}/account/end-other-sessions`;
const passkeysPath = "/api/auth/passkeys";
const codesPath = "/api/auth/2fa";

export function supportsSecurity(operations: { accountAdmin?: { security?: boolean } } | undefined): boolean {
  return operations?.accountAdmin?.security === true;
}

/** The server lists and ends browser sessions for this iPad, and ends every other session while keeping this one. */
export function supportsOtherSessions(operations: { accountAdmin?: { otherSessions?: boolean } } | undefined): boolean {
  return operations?.accountAdmin?.otherSessions === true;
}

export type BrowserSession = { id: string; createdAt: string; expiresAt: string };

function recoveryValues(recoveryCodes: unknown): string[] {
  if (!Array.isArray(recoveryCodes) || !recoveryCodes.length) throw new ConnectionError("malformed");
  return recoveryCodes.map(credentialValue);
}

export function securityApi(request: AccountRequest) {
  return {
    sessions: async (signal: AbortSignal) => {
      const [{ sessions }, { session }] = await Promise.all([
        readSecurityJson<{ sessions: MobileDeviceSession[] }>(request, sessionsPath, { signal }),
        readSecurityJson<{ session: MobileDeviceSession }>(request, sessionsPath + "/current", { signal }),
      ]);
      if (!sessions.some(({ id }) => id === session.id)) throw new ConnectionError("malformed");
      return sessions.map(({ id, deviceName, lastUsedAt }) => ({ id, deviceName, lastUsedAt, current: session.id === id }));
    },
    endSession: async (id: string, signal: AbortSignal) => {
      await request(`${sessionsPath}/${encodeURIComponent(id)}`, { method: "DELETE", signal });
    },
    browserSessions: async (signal: AbortSignal): Promise<BrowserSession[]> => {
      const { browserSessions } = await readSecurityJson<{ browserSessions: BrowserSession[] }>(request, browserSessionsPath, { signal });
      if (!Array.isArray(browserSessions)) throw new ConnectionError("malformed");
      return browserSessions.map(({ id, createdAt, expiresAt }) => {
        if (typeof createdAt !== "string" || typeof expiresAt !== "string") throw new ConnectionError("malformed");
        return { id: credentialValue(id), createdAt, expiresAt };
      });
    },
    endBrowserSession: async (id: string, signal: AbortSignal) => {
      await request(`${browserSessionsPath}/${encodeURIComponent(id)}`, { method: "DELETE", signal });
    },
    endOtherSessions: async (signal: AbortSignal) => {
      await request(endOthersPath, { method: "POST", body: {}, signal });
    },
    passkeys: async (signal: AbortSignal): Promise<PasskeysStatus> => {
      const { available, origin, passkeys } = await readSecurityJson<PasskeysStatus>(request, passkeysPath, { signal });
      return { available, origin, passkeys: passkeys.map(({ id, name, createdAt, lastUsedAt, backedUp }) => ({ id, name, createdAt, lastUsedAt, backedUp })) };
    },
    renamePasskey: (id: string, name: string, signal: AbortSignal) =>
      request(`${passkeysPath}/${encodeURIComponent(id)}`, { method: "PATCH", body: { name }, signal }),
    removePasskey: (id: string, signal: AbortSignal) => request(`${passkeysPath}/${encodeURIComponent(id)}`, { method: "DELETE", signal }),
    codes: async (signal: AbortSignal): Promise<TwoFactorStatus> => {
      const { enabled, recoveryCodesLeft } = await readSecurityJson<TwoFactorStatus>(request, codesPath, { signal });
      return { enabled, recoveryCodesLeft };
    },
    setupCodes: async (signal: AbortSignal) => {
      const { secret } = await readSecurityJson<{ secret: string }>(request, codesPath + "/setup", { method: "POST", body: {}, signal });
      return credentialValue(secret);
    },
    enableCodes: async (code: string, signal: AbortSignal) => {
      const { recoveryCodes } = await readSecurityJson<{ recoveryCodes: string[] }>(request, codesPath + "/enable", {
        method: "POST",
        body: { code },
        signal,
      });
      return recoveryValues(recoveryCodes);
    },
    renewCodes: async (signal: AbortSignal) => {
      const { recoveryCodes } = await readSecurityJson<{ recoveryCodes: string[] }>(request, codesPath + "/recovery-codes", {
        method: "POST",
        body: {},
        signal,
      });
      return recoveryValues(recoveryCodes);
    },
    disableCodes: (signal: AbortSignal) => request(codesPath + "/disable", { method: "POST", body: {}, signal }),
  };
}

export type SecurityApi = ReturnType<typeof securityApi>;
