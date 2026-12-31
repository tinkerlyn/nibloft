import "../../src/runtime/install";
import { registerRootComponent } from "expo";
import { useEffect, useState } from "react";
import { LogBox, Text } from "react-native";
import { notifications } from "../../modules/notifications";
import { ConnectionError } from "../../src/connection/errors";
import { connection, partitionId } from "../../src/connection/runtime";
import type { AccountIdentity, ConnectionSnapshot, ServerProfile } from "../../src/connection/types";
import { MobileAppRoot } from "../../src/navigation/MobileApp";
import { bindSender, reserveBinding } from "../../src/notifications/cleanup";
import { pushConfig } from "../../src/notifications/config";
import { buildApnsAlert } from "../../src/notifications/contract";
import { readRemoteAlert } from "../../src/notifications/delivery";
import { pushStore } from "../../src/notifications/store";
import { replicaStorage } from "../../src/storage/expo";
import { frameKey } from "../../src/sync/catalog";
import type { MobileCatalogEntry } from "../../src/reuse/contracts";
import fixtures from "../../../../packages/mobile-push-contract/test/fixtures/messages.json";
import { nibloftCore } from "../../modules/nibloft-core";

const identity: AccountIdentity = {
  issuer: "https://127.0.0.1",
  instanceId: fixtures.messages.intent.instanceId,
  userId: "notification-review",
};
const sessionId = "notification-review-session";
const pageId = "notification-review-page";
const eventHandle = fixtures.messages.alert.eventHandle;
const frames: MobileCatalogEntry[] = [
  { type: "space", id: "review", name: "Review", kind: "shared", icon: null, role: "owner", order: 0 },
  { type: "sidebar", hidden: [], homePageId: null, inboxPageId: null, captureTargetPageId: null },
  {
    type: "page",
    id: pageId,
    workspaceId: "review",
    parentId: null,
    kind: "page",
    pageType: "document",
    title: "Notification review page",
    icon: null,
    position: 0,
    role: "viewer",
    tree: { section: "space", parentId: null, createdAt: 0, spaceRow: null, sharedGrant: null },
  },
];

async function prepareFixture() {
  const native = notifications;
  if (!native || (pushConfig && pushConfig.relayOrigin !== identity.issuer)) throw new Error("Invalid simulator notification configuration");
  const config = pushConfig;
  const partition = await partitionId(identity);
  const replica = await replicaStorage.open({ canonicalOrigin: identity.issuer, instanceId: identity.instanceId, accountId: identity.userId });
  await replica.write(function* (tx) {
    yield* tx.run({ table: "sync_catalog" }, "INSERT OR REPLACE INTO sync_catalog VALUES(1, ?, NULL, ?, NULL)", [
      JSON.stringify({ incarnation: identity.instanceId, seq: "0", frameCount: frames.length, proof: "0".repeat(43) }),
      sessionId,
    ]);
    for (const frame of frames) {
      yield* tx.run({ table: "sync_frames" }, "INSERT OR REPLACE INTO sync_frames VALUES (?, ?)", [frameKey(frame), JSON.stringify(frame)]);
    }
  });

  const profile = {
    issuer: identity.issuer,
    instanceId: identity.instanceId,
    contractVersion: 4,
    descriptor: {
      operations: { push: config && { registration: true, contractVersion: 1, relayOrigin: config.relayOrigin } },
      pageTypes: { creatable: [] },
      version: "Simulator",
    },
  } as unknown as ServerProfile;
  const snapshot: ConnectionSnapshot = {
    ready: true,
    profiles: [{ profile, state: "online" }],
    accounts: [{ identity, state: "offline", displayName: "Notification review" }],
  };
  connection.getSnapshot = () => snapshot;
  connection.initialize = async () => undefined;
  connection.checkServerProfile = async () => profile;
  const offline = async () => {
    throw new ConnectionError("offline");
  };
  const time = () => Math.floor(Date.now() / 1000);
  let installationId: string | undefined;
  let receivedAt: number | undefined;
  const store = pushStore(replica);
  const register = async () => {
    if (!config) return;
    await reserveBinding(partition, config.relayOrigin);
    installationId = await native.ensureKey(partition);
    const sender = fixtures.messages.intent.instanceHandle;
    await bindSender(partition, sender, installationId);
    await store.write({
      ...(await store.read()),
      installationId,
      sender,
      sessionId,
      status: "active",
      receipt: { installationId, instanceHandle: sender, expiresAt: time() + 6 * 86400, capabilityId: fixtures.messages.capability.capabilityId },
    });
    const target = { environment: config.environment, topic: config.topic, installationId };
    const acceptedAt = time();
    const collapseId = fixtures.messages.revoke.nonce;
    await nibloftCore.writeSmokeResult(
      JSON.stringify({
        good: buildApnsAlert("mention", { eventHandle, acceptedAt, collapseId }, target).payload,
        wrong: buildApnsAlert("mention", { eventHandle, acceptedAt, collapseId }, { ...target, installationId: fixtures.messages.intent.installationId })
          .payload,
      }),
    );
  };

  const prompt = native.requestAuthorization.bind(native);
  native.requestAuthorization = async () => {
    await prompt();
    if ((await native.authorization()) === "authorized") await register();
  };
  if ((await native.authorization()) === "authorized") await register();

  const drain = native.drain.bind(native);
  native.drain = async () => {
    const work = await drain();
    if (
      work.some((event) => {
        if (event.kind !== "remote") return false;
        const hint = readRemoteAlert(event.payload);
        return hint && hint.installationId === installationId && hint.eventHandle === eventHandle;
      })
    )
      receivedAt ??= time();
    return work;
  };

  connection.pinAccount = async () => ({
    request: async <T,>(path: string) => {
      if (!path.endsWith("/sessions/current")) return offline();
      return { status: 200, notModified: false, data: { session: { id: sessionId }, user: { id: identity.userId } } as T };
    },
    openSocket: offline,
    isCurrent: () => true,
    readAssetChunk: offline,
    readCommentFile: offline,
    sendUploadChunk: offline,
    postFilePage: offline,
    postCoverImage: offline,
    postStagedImport: offline,
    requestPush: async (_method, path, body) => {
      const expected = body && (JSON.parse(body) as { installationId?: string; eventHandle?: string });
      const related = expected && expected.installationId === installationId;
      const event =
        receivedAt === undefined
          ? undefined
          : {
              kind: "mention",
              eventHandle,
              occurredAt: receivedAt - 500,
              destination: { pageId, mentionId: "review-mention" },
            };
      if (related && path === "/pending") return { status: 200, body: JSON.stringify({ events: event ? [event] : [] }), headers: {} };
      if (related && path === "/resolve" && expected.eventHandle === eventHandle && event) return { status: 200, body: JSON.stringify(event), headers: {} };
      return { status: 404, body: "{}", headers: {} };
    },
  });
}

function SimulatorNotifications() {
  const [stage, setStage] = useState<"opening" | "ready" | "failed">("opening");
  useEffect(() => {
    void prepareFixture().then(
      () => setStage("ready"),
      () => setStage("failed"),
    );
  }, []);
  return stage === "ready" ? (
    <MobileAppRoot fixtureScheme="nibloft-p03-review://" />
  ) : (
    <Text>{stage === "opening" ? "Opening notification review" : "Notification review setup failed"}</Text>
  );
}

LogBox.ignoreAllLogs(true);
registerRootComponent(SimulatorNotifications);
