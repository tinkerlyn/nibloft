import "../../src/runtime/install";
import { registerRootComponent } from "expo";
import { useEffect, useState } from "react";
import { Text } from "react-native";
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
import { createNativeConnection, partitionId } from "../../src/connection/runtime";
import { normalizeServerUrl } from "../../src/connection/urls";

const current = "/api/mobile/v1/sessions/current";
const checkPath = "/__connection_check";

type Input = { phase: "store"; issuers: readonly string[]; refusedOrigin: string } | { phase: "relaunch" } | { phase: "stale"; key: string };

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

async function check(input: Input) {
  if (__DEV__ || !("HermesInternal" in globalThis)) throw new Error("Expected embedded Release Hermes");
  if (input.phase === "relaunch") {
    await checkFailure(connection.initialize(), "catalog_corrupt");
    if (connection.getSnapshot().startupError !== "catalog_corrupt") throw new Error("Damaged catalog left startup unreported");
    await connection.recoverCatalog();
  }
  await connection.initialize();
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
    const sessions = await connection.forAccount(b).request<{ sessions: unknown[] }>("/api/mobile/v1/sessions");
    if (sessions.notModified || sessions.data?.sessions.length !== 1) throw new Error("Rejected sign-in left an additional server session");

    const bound = connection.forAccount(a);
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
  if (connection.getSnapshot().accounts.length || (await connectionKeychain.readCredential(input.key)) !== null)
    throw new Error("Stale-install credential survived initialization");
  return { phase: input.phase, staleCredentialDiscarded: true };
}

function ConnectionCheck() {
  const [message, setMessage] = useState("Checking Nibloft connections…");
  useEffect(() => {
    const raw = connectionKeychain.checkInput?.();
    if (!raw) {
      setMessage("Missing simulator check input");
      return;
    }
    void check(JSON.parse(raw) as Input)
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
      <SafeAreaView>
        <Text>{message}</Text>
      </SafeAreaView>
    </SafeAreaProvider>
  );
}

registerRootComponent(ConnectionCheck);
