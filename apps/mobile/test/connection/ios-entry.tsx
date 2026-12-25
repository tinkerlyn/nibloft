import "../../src/runtime/install";
import { registerRootComponent } from "expo";
import { useEffect, useState } from "react";
import { Text, View } from "react-native";
import { SafeAreaProvider, SafeAreaView } from "react-native-safe-area-context";
import { connectionKeychain } from "../../modules/connection-keychain";
import { nibloftCore } from "../../modules/nibloft-core";
import {
  accountKey,
  beginAuthorization,
  completeAuthorization,
  connection,
  ConnectionError,
  connectServer,
  type AuthorizationOptions,
  type ServerProfile,
} from "../../src/connection";
import { mobileApiPrefix } from "../../src/connection/client";
import { decodeCatalog } from "../../src/connection/catalog";
import { authFrame, readFrame } from "../../src/document/live/protocol";
import { createNativeConnection, nativeConnectionCrypto, partitionId } from "../../src/connection/runtime";
import { preferenceApi, preferenceCommandId } from "../../src/account/preferences/sync";
import { MobileAppRoot } from "../../src/navigation/MobileApp";
import { normalizeServerUrl } from "../../src/connection/urls";
import { connectionsApi } from "../../src/connections/api";
import { MaskSecurityEvidence } from "../../src/security/SecurityUI";
import { withStepUp } from "../../src/security/stepUp";
import { fileJournal } from "../../src/account/recovery/native";
import { expoReplicaFiles, replicaStorage } from "../../src/storage/expo";
import { child } from "../../src/storage/layout";
import { openAccountSync } from "../../src/sync/native";

const fixtureScheme = "nibloft-connection-check://";
const current = `${mobileApiPrefix}/sessions/current`;
const checkPath = "/__connection_check";

type SecuritySettings = { phase: "security-settings"; issuer: string; expanded?: boolean };
type Input =
  | { phase: "settings" }
  | { phase: "store"; issuers: readonly string[]; refusedOrigin: string }
  | { phase: "socket"; issuer: string }
  | { phase: "relaunch" }
  | { phase: "stale"; key: string }
  | SecuritySettings
  | { phase: "security-store" | "security-end" | "security-step-up"; issuer: string }
  | { phase: "security-queue" | "security-locked"; issuer: string; page: string; title: string };

async function checkFailure(operation: Promise<unknown>, code: string, context = code) {
  try {
    await operation;
  } catch (error) {
    if (error instanceof ConnectionError && error.code === code) return;
    throw new Error(`${context}: expected ${code}, got ${error instanceof ConnectionError ? error.code : "unexpected error"}`, { cause: error });
  }
  throw new Error(`Expected ${code}`);
}

async function approve(profile: ServerProfile, options?: AuthorizationOptions) {
  const { authorizeUrl, handle } = await beginAuthorization(profile, { redirectUri: "https://nibloft.com/ipad/callback", ...options });
  const route = `${profile.issuer}${checkPath}/approve?${new URLSearchParams({ authorizeUrl })}`;
  const reply = await connectionKeychain.request("approve", route, "GET", {}, null, 8_000);
  if ("error" in reply) throw new Error(`TLS approval request failed (${reply.error})`);
  if (reply.status !== 200) throw new Error(`TLS approval request returned ${reply.status}`);
  return completeAuthorization(handle, JSON.parse(reply.body).callbackUrl);
}

/**
 * The socket of a page's live room, with the browser session's cookie in the store the app shares with React Native's
 * own networking. React Native's `WebSocket` takes it along, and the server refuses such a connection; the app's does not.
 */
async function checkSocket(issuer: string) {
  const account = connection.getSnapshot().accounts.find(({ identity }) => identity.issuer === issuer);
  if (!account) throw new Error("Simulator account missing");
  const path = "/collab?device=1";
  const headers = async (): Promise<string[]> => (await (await fetch(`${issuer}${checkPath}/handshake`)).json()).headers;
  await fetch(`${issuer}${checkPath}/set-session-cookie`);
  const stored = await (await fetch(`${issuer}${checkPath}/cookie`)).json();
  if (stored.cookie !== true) throw new Error("The shared store did not keep the session cookie");
  const control = await new Promise<{ code?: number; reason?: string }>((resolve) => {
    new WebSocket(issuer.replace("https", "wss") + path).onclose = ({ code, reason }) => resolve({ code, reason });
  });
  if (control.code !== 4401 || control.reason !== "mixed_credentials" || !(await headers()).includes("cookie"))
    throw new Error(`React Native's socket was expected to carry the cookie, got ${JSON.stringify(control)}`);

  // The server reads the token in the first frame, accepts it, and then refuses the restore generation, which is none.
  const { openSocket } = await connection.pinAccount(account.identity);
  const { descriptor } = connection.getSnapshot().profiles.find(({ profile }) => profile.issuer === issuer)!.profile;
  if (descriptor.operations.documents?.livePath !== path) throw new Error("The server does not advertise its live rooms");
  const answers: ReturnType<typeof readFrame>[] = [];
  const closed = await new Promise<object>((resolve, reject) => {
    openSocket(path, {
      hello: async (token) => authFrame("missing", `${token}.${"0".repeat(32)}.${"0".repeat(32)}`),
      message: (bytes) => void answers.push(readFrame("missing", bytes)),
      closed: resolve,
    }).catch(reject);
  });
  const sent = await headers();
  const unwanted = ["cookie", "authorization", "origin"].filter((name) => sent.includes(name));
  if (unwanted.length) throw new Error(`The app's socket sent ${unwanted.join(", ")}`);
  const [answer] = answers;
  if (answer?.type !== "denied" || answer.reason !== "mobile_generation_changed")
    throw new Error(`Unexpected answer to the first frame: ${JSON.stringify({ answers, closed })}`);
  return { phase: "socket", controlCarriedCookie: true, control, handshakeHeaders: sent, answers, closed };
}

async function check(input: Input) {
  if (__DEV__ || !("HermesInternal" in globalThis)) throw new Error("Expected embedded Release Hermes");
  if (input.phase === "security-end" || input.phase === "security-locked") {
    const { accounts } = decodeCatalog(await connectionKeychain.loadCatalog());
    const account = accounts.find(({ identity }) => identity.issuer === input.issuer);
    const locked = input.phase === "security-locked";
    if (!account || account.status !== (locked ? "needs_sign_in" : "signed_out") || (await connectionKeychain.readCredential(accountKey(account.identity))) !== null)
      throw new Error("Ending the current device did not remove the simulator credential");
    const partition = await partitionId(account.identity);
    const directory = child(child(await expoReplicaFiles.root(), "accounts"), partition);
    if (locked) {
      if (!(await expoReplicaFiles.exists(directory)) || (await fileJournal(partition).load())?.phase !== "reauth")
        throw new Error("Expiry did not lock and retain the replica");
      const replica = await replicaStorage.open({ canonicalOrigin: account.identity.issuer, instanceId: account.identity.instanceId, accountId: account.identity.userId });
      const entries = await replica.read<{ command: string }>("SELECT command FROM sync_outbox");
      if (!entries.some(({ command }) => JSON.parse(command).payload.title === input.title)) throw new Error("Expiry removed the unsent edit");
      return { needsSignIn: true, credentialRemoved: true, replicaRetained: true };
    }
    if ((await expoReplicaFiles.exists(directory)) || (await fileJournal(partition).load())) throw new Error("Sign-out recovery did not purge the replica after confirmation");
    await connection.initialize();
    await connection.retryPendingRevocations();
    return { signedOut: true, credentialRemoved: true };
  }
  if (input.phase === "relaunch") {
    await checkFailure(connection.initialize(), "catalog_corrupt");
    if (connection.getSnapshot().startupError !== "catalog_corrupt") throw new Error("Damaged catalog left startup unreported");
    await connection.recoverCatalog();
  }
  await connection.initialize();
  if (input.phase === "security-store") {
    const identity = await approve(await connectServer(input.issuer), { deviceName: "Simulator iPad" });
    if (!(await connectionKeychain.readCredential(accountKey(identity)))) throw new Error("Missing simulator credential");
    return { signedIn: true };
  }
  if (input.phase === "socket") return checkSocket(input.issuer);
  if (input.phase === "security-queue") {
    const account = connection.getSnapshot().accounts.find(({ identity }) => identity.issuer === input.issuer);
    if (!account) throw new Error("Simulator account missing");
    const engine = await openAccountSync(account.identity);
    if ((await engine.sync()).phase !== "idle") throw new Error("Could not load the fixture replica");
    const seen = await engine.revisions(input.page);
    await engine.enqueue(
      { type: "page.rename", payload: { id: input.page, title: input.title }, base: { title: seen.target.fields.title!.revision }, dependsOn: [] },
      {},
      seen,
    );
    return { queued: true };
  }
  if (input.phase === "security-step-up") {
    const account = connection.getSnapshot().accounts.find(({ identity }) => identity.issuer === input.issuer);
    if (!account) throw new Error("Simulator account missing");
    const { request } = await connection.pinAccount(account.identity);
    const api = connectionsApi(request);
    const signal = new AbortController().signal;
    const scopes = await api.spaces(signal);
    const available = scopes[0];
    if (!available) throw new Error("Missing fixture token space");
    const redirect = "nibloft://oauth/callback";
    const name = "Test Entry Step-Up";
    let confirmed = false;
    await withStepUp(
      {
        issuer: input.issuer,
        request,
        redirect,
        crypto: nativeConnectionCrypto,
        elapsed: () => performance.now(),
        withBrowser: (_signal, work) =>
          work({
            open: async (url) => {
              const path = `${input.issuer}${checkPath}/step-up?${new URLSearchParams({ authorizeUrl: url })}`;
              const reply = await connectionKeychain.request("step-up", path, "GET", {}, null, 8_000);
              if ("error" in reply || reply.status !== 200) throw new Error("Could not approve the fixture step-up");
              confirmed = true;
              return JSON.parse(reply.body).callbackUrl as string;
            },
            beginExchange: async () => true,
          }),
      },
      signal,
      (signal) => api.create({ name, readOnly: true, workspaceIds: [available.id], expiresInDays: null }, signal),
    );
    const token = (await api.list(signal)).find((entry) => entry.name === name);
    if (!confirmed || !token) throw new Error("The fixture token did not go through step-up");
    await api.revoke(token.id, signal);
    return { confirmed: true, createdAndRevoked: true };
  }
  if (input.phase === "settings" || input.phase === "security-settings") return { phase: input.phase };
  if (input.phase === "store") {
    if (normalizeServerUrl("bücher.example") !== "https://xn--bcher-kva.example") throw new Error("IDN normalization");
    const profiles = [];
    const identities = [];
    for (const issuer of input.issuers) {
      const profile = await connectServer(issuer);
      profiles.push(profile);
      const identity = await approve(profile);
      if (!(await connectionKeychain.readCredential(accountKey(identity)))) throw new Error("Keychain item missing after sign-in");
      const response = await connection.forAccount(identity).request<{ user: { id: string } }>(current);
      if (response.notModified || response.data?.user.id !== identity.userId) throw new Error("Wrong bearer account");
      identities.push(identity);
    }
    const [a, b] = identities;
    if (a.issuer === b.issuer || a.instanceId === b.instanceId || a.userId === b.userId) throw new Error("Fixture identities overlap");
    const keys = identities.map(accountKey);
    const original = await Promise.all(keys.map((key) => connectionKeychain.readCredential(key)));
    await checkFailure(approve(profiles[1], { expectedAccount: a }), "identity_mismatch");
    for (const [index, key] of keys.entries()) {
      if ((await connectionKeychain.readCredential(key)) !== original[index]) throw new Error("Rejected sign-in changed a Keychain item");
    }
    const sessions = await connection.forAccount(b).request<{ sessions: unknown[] }>(`${mobileApiPrefix}/sessions`);
    if (sessions.notModified || sessions.data?.sessions.length !== 1) throw new Error("Rejected sign-in left an additional server session");

    const bound = connection.forAccount(a);
    const file = {
      filename: "avatar.png",
      contentType: "image/png",
      base64: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLttAAAAABJRU5ErkJggg==",
    };
    const avatarRoute = "/api/auth/me/avatar";
    const upload = await bound.postSmallAsset<{ user: { avatarUrl: string } }>(avatarRoute, { file, fields: { purpose: "profile" } });
    if (upload.notModified || !upload.data?.user.avatarUrl) throw new Error("Avatar upload did not return a URL");
    const avatar = await bound.getSmallAsset(upload.data.user.avatarUrl);
    if (avatar.base64 !== file.base64 || avatar.contentType !== file.contentType) throw new Error("Authenticated avatar returned different bytes");
    await checkFailure(bound.getSmallAsset(checkPath + "/large-asset"), "response_too_large", "Oversized account asset");
    await checkFailure(bound.getSmallAsset(checkPath + "/redirect"), "redirect_blocked", "Account asset redirect");
    await checkFailure(bound.postSmallAsset(`${b.issuer}${avatarRoute}`, { file }), "outside_issuer", "Multipart sent to a different account origin");
    const cancelled = new AbortController();
    const slow = bound.getSmallAsset(checkPath + "/slow-asset", { signal: cancelled.signal });
    setTimeout(() => cancelled.abort(), 150);
    await checkFailure(slow, "cancelled", "Account asset cancellation");
    await checkFailure(bound.postSmallAsset(avatarRoute, { file: { ...file, base64: "cGxhaW4=" } }), "api_error", "Invalid avatar upload");
    await bound.request(avatarRoute, { method: "DELETE" });
    await checkFailure(bound.getSmallAsset(upload.data.user.avatarUrl), "api_error", "Deleted avatar");

    const prefs = preferenceApi(bound.request);
    const beforePrefs = await prefs.read();
    const locale = beforePrefs.target.fields.locale;
    if (!locale) throw new Error("Preference revision missing");
    const command = {
      id: preferenceCommandId(
        Date.now(),
        Uint8Array.from({ length: 16 }, (_, index) => index),
      ),
      type: "preferences.set" as const,
      payload: { id: "preferences" as const, locale: "fr" as const },
      dependsOn: [],
      base: { locale: locale.revision },
    };
    const queued = { field: "locale" as const, command, lineage: beforePrefs.lineage, incarnation: beforePrefs.incarnation };
    const receipt = await prefs.send(queued);
    const replay = await prefs.send(queued);
    if (receipt.outcome !== "applied" || JSON.stringify(receipt) !== JSON.stringify(replay))
      throw new Error("Preference command replay did not return the same receipt");
    if ((await prefs.read()).target.fields.locale?.value !== "fr") throw new Error("The new preference did not reach the server");
    if ((await preferenceApi(connection.forAccount(b).request).read()).target.fields.locale?.value === "fr")
      throw new Error("Changed another server's language");

    const afterPrefs = await prefs.read();
    const resetLocale = {
      ...queued,
      command: {
        ...queued.command,
        id: preferenceCommandId(
          Date.now(),
          Uint8Array.from({ length: 16 }, (_, index) => index + 16),
        ),
        payload: { id: "preferences" as const, locale: "en" as const },
        base: { locale: afterPrefs.target.fields.locale!.revision },
      },
    };
    if ((await prefs.send(resetLocale)).outcome !== "applied") throw new Error("Could not reset the simulator locale");

    const partition = await partitionId(a);
    if (!/^[a-f0-9]{64}$/.test(partition) || partition === (await partitionId(b))) throw new Error("Partition hash was invalid");
    await checkFailure(bound.request(checkPath + "/large-fixed", { maxResponseBytes: 64 * 1024, timeoutMs: 2_000 }), "response_too_large", "Fixed length");
    await checkFailure(bound.request(checkPath + "/large-chunked", { maxResponseBytes: 64 * 1024 }), "response_too_large", "Chunked");
    const refused = await connectionKeychain.request("refused", input.refusedOrigin, "POST", {}, "unsent", 2_000);
    if (!("error" in refused) || refused.error !== "offline" || refused.delivery !== "unsent") throw new Error("A refused connection must be unsent");
    const mismatchedHost = a.issuer.replace("127.0.0.1", "localhost");
    const invalidTLS = await connectionKeychain.request("invalid-tls", mismatchedHost, "POST", {}, "unsent", 2_000);
    if (!("error" in invalidTLS) || invalidTLS.error !== "tls" || invalidTLS.delivery !== "unsent") throw new Error("A rejected TLS handshake must be unsent");
    const drop = await connectionKeychain.request("drop", `${a.issuer}${checkPath}/drop-response`, "POST", {}, "sent", 2_000);
    if (!("error" in drop) || drop.delivery !== "unknown") throw new Error("A dropped response must have an unknown delivery outcome");
    await checkFailure(bound.request(`${b.issuer}${current}`), "outside_issuer");
    await checkFailure(bound.request(checkPath + "/redirect"), "redirect_blocked");
    await bound.request(checkPath + "/set-cookie");
    const cookie = await bound.request<{ cookie: boolean }>(checkPath + "/cookie");
    if (cookie.notModified || cookie.data?.cookie !== false) throw new Error("Unexpected cookie on native request");
    const credentialKey = accountKey(a);
    const before = await connectionKeychain.readCredential(credentialKey);
    const expiry = await connectionKeychain.request("expire", `${a.issuer}${checkPath}/expire-access`, "POST", {}, null, 8_000);
    if ("error" in expiry || expiry.status !== 200 || !before) throw new Error("Could not expire the fixture's access token");
    const peer = createNativeConnection();
    const [refreshed, peerResponse] = await Promise.all([bound.request(current), peer.forAccount(a).request(current)]);
    const rotations = await bound.request<{ count: number }>(checkPath + "/rotations");
    if (peerResponse.status !== 200 || rotations.notModified || rotations.data?.count !== 1)
      throw new Error("Two clients did not share the native refresh lock");
    const after = await connectionKeychain.readCredential(credentialKey);
    if (refreshed.status !== 200 || !after || JSON.parse(before).refreshToken === JSON.parse(after).refreshToken)
      throw new Error("Refresh did not persist its successor");

    const changeUpgrade = async (required: boolean) => {
      const response = await connectionKeychain.request("upgrade", `${a.issuer}${checkPath}/upgrade?required=${required}`, "POST", {}, null, 8_000);
      if ("error" in response || response.status !== 200) throw new Error("Could not change the fixture's minimum contract");
    };
    await changeUpgrade(true);
    await checkFailure(bound.request(current), "upgrade_required");
    const account = connection.getSnapshot().accounts.find(({ identity }) => accountKey(identity) === accountKey(a));
    if (account?.state !== "upgrade_required") throw new Error("Minimum contract did not update connection state");
    await changeUpgrade(false);
    return {
      smallAccountAssets: true,
      preferenceReplayAcrossTwoInstances: true,
      limitedFixedAndChunkedResponses: true,
      droppedResponseAmbiguous: true,
      preconnectFailuresUnsent: true,
      sharedNativeRefresh: true,
      partitionIdsHashed: true,
      phase: input.phase,
      upgradeRequired: true,
      refreshRotated: true,
      wrongAccountSessionRevoked: true,
      authenticatedOrigins: identities.length,
      keychainItems: identities.length,
      blockedForeignRedirect: true,
      cookiesDisabled: true,
    };
  }
  if (input.phase === "relaunch") {
    const { accounts } = connection.getSnapshot();
    if (accounts.length !== 2) throw new Error("Account catalog did not survive relaunch");
    for (const { identity } of accounts) {
      if (!(await connectionKeychain.readCredential(accountKey(identity)))) throw new Error("Credential did not survive relaunch");
      const response = await connection.forAccount(identity).request(current);
      if (response.status !== 200) throw new Error("Restored credential was rejected");
    }
    await connection.signOut(accounts[0].identity);
    if ((await connectionKeychain.readCredential(accountKey(accounts[0].identity))) !== null) throw new Error("Sign-out failed to delete credentials");
    const key = accountKey(accounts[1].identity);
    if (!(await connectionKeychain.readCredential(key))) throw new Error("Sign-out touched the other account");
    return { phase: input.phase, recoveredCatalog: true, credentialsAfterRelaunch: accounts.length, deletedOnSignOut: true, untouchedAccountKey: key };
  }
  if (input.phase !== "stale") throw new Error("Unknown connection check phase");
  if (connection.getSnapshot().accounts.length || (await connectionKeychain.readCredential(input.key)) !== null)
    throw new Error("Stale-install credential survived initialization");
  return { phase: input.phase, staleCredentialDiscarded: true };
}

function SecuritySettingsCheck({ issuer, expanded }: SecuritySettings) {
  const [laidOut, setLaidOut] = useState(false);
  useEffect(() => {
    if (!laidOut || expanded === undefined) return;
    void nibloftCore.resizeSmokeWindow(expanded).catch(() => nibloftCore.writeSmokeResult(JSON.stringify({ error: "The fixture window could not resize" })));
  }, [laidOut, expanded]);
  useEffect(() => {
    let closed = false;
    let timer: ReturnType<typeof setTimeout>;
    let previous = { offline: false, expiredSession: false };
    const poll = async () => {
      const result = await connectionKeychain.request("check-path", issuer + checkPath + "/security-state", "GET", {}, null, 2_000);
      if (closed) return;
      if (!("error" in result) && result.status === 200) {
        const { offline, expiredSession } = JSON.parse(result.body);
        if (previous.offline !== offline || previous.expiredSession !== expiredSession) {
          previous = { offline, expiredSession };
          const account = connection.getSnapshot().accounts.find(({ identity }) => identity.issuer === issuer);
          if (account && account.state !== "signed_out") void connection.checkAccount(account.identity).catch(() => undefined);
        }
      }
      timer = setTimeout(() => void poll(), 500);
    };
    void poll();
    return () => {
      closed = true;
      clearTimeout(timer);
    };
  }, [issuer]);

  return (
    <View
      style={{ flex: 1 }}
      onLayout={({ nativeEvent: { layout } }) => {
        setLaidOut(true);
        if (expanded === undefined || (expanded ? layout.width >= 840 : layout.width === 580)) {
          void nibloftCore.writeSmokeResult(JSON.stringify({ width: layout.width }));
        }
      }}
    >
      <MaskSecurityEvidence.Provider value={true}>
        <MobileAppRoot fixtureScheme={fixtureScheme} />
      </MaskSecurityEvidence.Provider>
    </View>
  );
}

function ConnectionCheck() {
  const [message, setMessage] = useState("Checking Nibloft connections…");
  const [showSettings, setShowSettings] = useState(false);
  const [securitySettings, setSecuritySettings] = useState<SecuritySettings>();
  useEffect(() => {
    const raw = connectionKeychain.checkInput?.();
    if (!raw) {
      setMessage("Missing simulator check input");
      return;
    }
    const input = JSON.parse(raw) as Input;
    if (input.phase === "security-settings") {
      setSecuritySettings(input);
      return;
    }
    if (input.phase === "settings") {
      setShowSettings(true);
      return;
    }
    void check(input)
      .then(async (report) => {
        await nibloftCore.writeSmokeResult(JSON.stringify(report));
        setMessage("Nibloft connection check passed");
      })
      .catch(async (error: unknown) => {
        const message = error instanceof Error ? error.message : "Unexpected connection check error";
        await nibloftCore.writeSmokeResult(JSON.stringify({ error: message }));
        setMessage(message);
      });
  }, []);
  return (
    <SafeAreaProvider>
      {securitySettings ? (
        <SecuritySettingsCheck {...securitySettings} />
      ) : showSettings ? (
        <MobileAppRoot fixtureScheme={fixtureScheme} />
      ) : (
        <SafeAreaView>
          <Text>{message}</Text>
        </SafeAreaView>
      )}
    </SafeAreaProvider>
  );
}

registerRootComponent(ConnectionCheck);
