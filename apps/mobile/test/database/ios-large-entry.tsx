import "../../src/runtime/install";
import { registerRootComponent } from "expo";
import { CryptoDigestAlgorithm, digest, getRandomValues, randomUUID } from "expo-crypto";
import { useEffect, useMemo, useState } from "react";
import { Text } from "react-native";
import { SafeAreaProvider, SafeAreaView } from "react-native-safe-area-context";
import { DatabaseModel } from "../../src/database/model";
import type { RowFrame } from "../../src/database/model/types";
import { TableView } from "../../src/database/table/TableView";
import { useViewport } from "../../src/database/useDatabase";
import { DATABASE_EVALUATOR_REVISION, mobileDatabaseFrameKey, type DatabaseProperty, type DatabaseRow, type MobileDatabaseFrame } from "../../src/reuse/database";
import { replicaStorage } from "../../src/storage/expo";
import { SyncEngine } from "../../src/sync";
import { replaceCatalog } from "../../src/sync/catalog";

const selection = { databaseId: "large-fixture" };
const count = 10_000;
const width = 40;
const generation = "c".repeat(32);
const session = "dense-grid-simulator";
const timestamp = Date.UTC(2026, 2, 28);
const iso = new Date(timestamp).toISOString();
const properties: DatabaseProperty[] = Array.from({ length: width }, (_, index) => ({
  id: index ? "p" + index : "title",
  name: index ? "Value " + index : "Name",
  type: index ? "number" : "title",
  config: {},
  position: index,
}));
const schema: MobileDatabaseFrame = { type: "schema", ...selection, properties, role: "full", database: { title: "10,000 rows", icon: null, locked: false } };
const view: MobileDatabaseFrame = { type: "view", view: { id: "table", name: "Table", type: "table", position: 0, config: {} } };
const watermark = { incarnation: generation, seq: "0" };
const options = {};
const folds = new Set<string>();

function makeRow(index: number): RowFrame {
  return {
    type: "row",
    after: index ? String(index - 1) : null,
    computed: {},
    row: {
      id: String(index),
      title: "Observation " + (index + 1),
      pageType: "document",
      values: Object.fromEntries(properties.slice(1).map(({ id }, column) => [id, index + column + 1])),
      icon: null,
      cover: null,
      coverPosition: 0,
      createdAt: iso,
      updatedAt: iso,
      createdBy: null,
    },
  };
}

async function makeModel() {
  const identity = { canonicalOrigin: "https://fixture.invalid", instanceId: generation, accountId: "dense-grid" };
  const replica = await replicaStorage.open(identity);
  await replaceCatalog(
    replica,
    session,
    { ...watermark, proof: "0".repeat(43), frameCount: 1 },
    [{ type: "sidebar", hidden: [], homePageId: null, inboxPageId: null, captureTargetPageId: null }],
    timestamp,
  );
  const offline = async () => {
    throw new Error("Offline fixture");
  };
  const sync = SyncEngine.open(replica, {
    transport: { session: offline, snapshot: offline, changes: offline, commands: offline, revisions: offline },
    digest: async (bytes) => new Uint8Array(await digest(CryptoDigestAlgorithm.SHA256, new TextEncoder().encode(bytes))),
    randomBytes: (length) => getRandomValues(new Uint8Array(length)),
  });
  const result = new DatabaseModel(replica, {
    accountId: identity.accountId,
    sync,
    now: () => timestamp,
    transport: {
      session: async () => session,
      async page(_selection, _mode, _session, cursor) {
        const offset = Number(cursor?.position ?? "0");
        const end = Math.min(count, offset + 240);
        const frames = Array.from({ length: end - offset }, (_, i): MobileDatabaseFrame => makeRow(offset + i));
        if (!offset) frames.unshift(schema, view);
        return {
          cursor: { stream: "database", generation, position: String(end) },
          locale: "en",
          timeZone: "UTC",
          evaluatedAt: timestamp,
          evaluatorRevision: DATABASE_EVALUATOR_REVISION,
          staleDependencies: [],
          changes: frames.map((frame) => ({ op: "upsert", key: mobileDatabaseFrameKey(frame), frame })),
          more: end < count,
          watermark,
        };
      },
    },
  });
  await result.follow(selection);
  await result.refresh(selection);
  return result;
}

function DenseGrid() {
  const [model, setModel] = useState<DatabaseModel>();
  const [failed, setFailed] = useState<string>();
  const { viewport, snapshot } = useViewport(model, selection, options);
  useEffect(() => {
    void makeModel().then(setModel, (error: unknown) => setFailed(String(error)));
  }, []);
  const rowActions = useMemo(
    () => ({
      canEdit: () => true,
      open: () => undefined,
      inspect: () => undefined,
      createBelow: async ({ id: after }: DatabaseRow) => {
        await model?.createRow(selection, { id: randomUUID(), after });
      },
      commit: async (id: string, prop: DatabaseProperty, value: import("../../src/reuse/database").CellValue) => {
        await model?.setCells(selection, id, { [prop.id]: value });
      },
    }),
    [model],
  );
  return (
    <SafeAreaProvider>
      <SafeAreaView style={{ flex: 1, backgroundColor: "white" }}>
        <Text accessibilityRole="header">{failed ?? "10,000 rows × 40 columns"}</Text>
        {viewport && snapshot.info && snapshot.layout && (
          <TableView
            info={snapshot.info}
            source={snapshot.layout}
            rows={snapshot.rows}
            range={snapshot.range}
            onRange={(range) => viewport.setRange(range)}
            groupFold={() => undefined}
            subItemFold={() => undefined}
            subItemFolded={folds}
            rowActions={rowActions}
            scale={1}
          />
        )}
      </SafeAreaView>
    </SafeAreaProvider>
  );
}

registerRootComponent(DenseGrid);
