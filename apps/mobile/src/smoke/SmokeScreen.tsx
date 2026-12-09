import { openDatabaseAsync } from "expo-sqlite";
import { useEffect, useState } from "react";
import { StyleSheet, Text, View } from "react-native";
import { Doc } from "yjs";
import { nibloftCore } from "../../modules/nibloft-core";
import { windowSizeClass, type WindowSizeClass } from "../navigation/windowSize";
import { PAGE_TYPES } from "../reuse/contracts";
import { KNOWN_ITEM_TYPES } from "../reuse/surface";

type SceneSize = { width: number; height: number };
type WindowSizes = Partial<Record<WindowSizeClass, SceneSize>>;

async function runChecks() {
  const sqlite = await openDatabaseAsync(":memory:");
  let hits: number | undefined;
  try {
    await sqlite.execAsync("CREATE VIRTUAL TABLE notes USING fts5(body)");
    await sqlite.runAsync("INSERT INTO notes(body) VALUES (?), (?)", "pencil notebook", "whiteboard");
    const result = await sqlite.getFirstAsync<{ hits: number }>("SELECT count(*) AS hits FROM notes WHERE body MATCH ?", "pencil");
    hits = result?.hits;
  } finally {
    await sqlite.closeAsync();
  }

  const doc = new Doc();
  doc.getText("note").insert(0, "Nibloft");
  const yjs = doc.getText("note").toString();
  doc.destroy();

  const hermesInternal = (
    globalThis as {
      HermesInternal?: { getRuntimeProperties?: () => Record<string, unknown> };
    }
  ).HermesInternal;

  return {
    ping: nibloftCore.ping(),
    fts5Hits: hits,
    fileProtection: await nibloftCore.checkFileProtection(),
    hermes: hermesInternal != null,
    hermesRuntime: hermesInternal?.getRuntimeProperties?.(),
    developmentBundle: __DEV__,
    shared: PAGE_TYPES[0],
    surface: KNOWN_ITEM_TYPES[0],
    yjs,
  };
}

export function SmokeScreen() {
  const [sizes, setSizes] = useState<WindowSizes>({});
  const { narrow, expanded } = sizes;

  useEffect(() => {
    if (!narrow && !expanded) return;
    if (!narrow || !expanded) {
      // Let the native app window resize before reading its root view's next layout.
      void nibloftCore.resizeSmokeWindow(narrow != null).catch(reportError);
      return;
    }
    void runChecks()
      .then((checks) =>
        nibloftCore.writeSmokeResult(
          JSON.stringify({
            checks,
            windows: { narrow, expanded },
          }),
        ),
      )
      .catch(reportError);
  }, [narrow, expanded]);

  return (
    <View
      style={styles.content}
      onLayout={({
        nativeEvent: {
          layout: { width, height },
        },
      }) => {
        if (width <= 0 || height <= 0) return;
        const sizeClass = windowSizeClass(width);
        setSizes((previous) =>
          previous[sizeClass]
            ? previous
            : {
                ...previous,
                [sizeClass]: { width, height },
              },
        );
      }}
    >
      <Text>Nibloft simulator checks</Text>
      {Object.entries(sizes).map(([sizeClass, { width, height }]) => (
        <Text key={sizeClass}>
          {sizeClass} · {width} × {height}
        </Text>
      ))}
    </View>
  );
}

function reportError(error: unknown) {
  void nibloftCore.writeSmokeResult(JSON.stringify({ error: String(error) }));
}

const styles = StyleSheet.create({
  content: { flex: 1, alignItems: "center", justifyContent: "center", gap: 8 },
});
