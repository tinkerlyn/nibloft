import "../../src/runtime/install";
import { registerRootComponent } from "expo";
import { useEffect, useState } from "react";
import { LogBox, Text } from "react-native";
import { notifications } from "../../modules/notifications";
import { ConnectionError } from "../../src/connection/errors";
import { connection } from "../../src/connection/runtime";
import type { AccountIdentity, ConnectionSnapshot, ServerProfile } from "../../src/connection/types";
import { MobileAppRoot } from "../../src/navigation/MobileApp";
import { pushStore } from "../../src/notifications/store";
import type { ReminderFrame } from "../../src/notices/model";
import type { MobileCatalogEntry } from "../../src/reuse/contracts";
import { replicaStorage } from "../../src/storage/expo";
import { frameKey } from "../../src/sync/catalog";

const identity: AccountIdentity = { issuer: "https://127.0.0.1", instanceId: "a".repeat(32), userId: "reminder-review" };
const session = "reminder-review-session";
const pageId = "reminder-review-page";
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
    title: "Study plan",
    icon: null,
    position: 0,
    role: "viewer",
    tree: { section: "space", parentId: null, createdAt: 0, spaceRow: null, sharedGrant: null },
  },
];

async function prepare() {
  const { issuer, instanceId, userId } = identity;
  const replica = await replicaStorage.open({ canonicalOrigin: issuer, instanceId, accountId: userId });
  const now = Date.now();
  const installed = (await replica.read("SELECT 1 FROM personal_sync")).length > 0;
  const reminder = (id: string, text: string, at: number): ReminderFrame => ({
    kind: "reminder",
    id,
    pageId,
    fingerprint: "a".repeat(43),
    value: { id, pageId, pageTitle: "Study plan", pageIcon: null, date: "2026-12-11T09:30", text, remindAt: new Date(at).toISOString(), due: at <= now },
    target: { id, revision: "fixture", fields: { dismissed: { value: false, revision: "0.0." + "a".repeat(64) + "." + "b".repeat(64) } } },
  });
  const due = reminder("dismiss-fixture", "Dismiss this reminder and reopen the app", now - 60_000);
  const local = reminder("alert-fixture", "A local alert will appear after launch", now + 60_000);
  await replica.write(function* (tx) {
    yield* tx.run({ table: "sync_catalog" }, "INSERT OR REPLACE INTO sync_catalog VALUES(1, ?, NULL, ?, NULL)", [
      JSON.stringify({ incarnation: instanceId, seq: "0", frameCount: frames.length, proof: "0".repeat(43) }),
      session,
    ]);
    for (const frame of frames) {
      yield* tx.run({ table: "sync_frames" }, "INSERT OR REPLACE INTO sync_frames VALUES (?, ?)", [frameKey(frame), JSON.stringify(frame)]);
    }
    yield* tx.run({ table: "personal_sync" }, "INSERT OR REPLACE INTO personal_sync VALUES (1, ?, ?, '[]')", [
      session,
      JSON.stringify({ stream: "personal", generation: instanceId, position: "fixture" }),
    ]);
    for (const item of installed ? [local] : [due, local]) {
      yield* tx.run({ table: "personal_frames" }, "INSERT OR REPLACE INTO personal_frames VALUES (?, ?, ?, ?)", [
        item.kind,
        item.id,
        item.pageId,
        JSON.stringify(item),
      ]);
    }
    yield* tx.run({ table: "download_pins" }, "INSERT OR IGNORE INTO download_pins(kind, id) VALUES ('page', ?)", [pageId]);
    yield* tx.run(
      { table: "download_pages" },
      "INSERT OR IGNORE INTO download_pages(page_id, kind, generation, version, body, manifest, checked_at) VALUES (?, 'document', ?, '1', x'00', 1, ?)",
      [pageId, instanceId, now],
    );
  });

  const profile = {
    issuer,
    instanceId,
    contractVersion: 4,
    descriptor: { operations: { personal: { reminders: true, notifications: true } }, pageTypes: { creatable: [] }, version: "Simulator" },
  } as unknown as ServerProfile;
  const snapshot: ConnectionSnapshot = {
    ready: true,
    profiles: [{ profile, state: "online" }],
    accounts: [{ identity, state: "offline", displayName: "Reminder review" }],
  };
  connection.getSnapshot = () => snapshot;
  connection.initialize = async () => undefined;
  connection.checkServerProfile = async () => profile;
  const offline = async () => {
    throw new ConnectionError("offline");
  };
  connection.pinAccount = async () => ({ request: offline, openSocket: offline, isCurrent: () => true, postFilePage: offline, postCoverImage: offline, postStagedImport: offline, requestPush: offline, readAssetChunk: offline, readCommentFile: offline, sendUploadChunk: offline });

  if ((await notifications?.authorization()) === "undetermined") await notifications?.requestAuthorization();
  await pushStore(replica).write({ categories: ["reminder_due"] });
}

function SimulatorReminderInbox() {
  const [stage, setStage] = useState("Opening reminder fixture");
  useEffect(() => {
    void prepare().then(
      () => setStage("ready"),
      (error: unknown) => setStage(String(error)),
    );
  }, []);
  return stage === "ready" ? <MobileAppRoot fixtureScheme="nibloft-reminder-review://" /> : <Text>{stage}</Text>;
}

LogBox.ignoreAllLogs(true);
registerRootComponent(SimulatorReminderInbox);
