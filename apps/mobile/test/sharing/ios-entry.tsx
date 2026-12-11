import "../../src/runtime/install";
import { registerRootComponent } from "expo";
import { useState } from "react";
import { StyleSheet, View } from "react-native";
import { SafeAreaProvider, SafeAreaView } from "react-native-safe-area-context";
import { AccountProvider, useAccountPresentation } from "../../src/account/preferences/AccountProvider";
import { SettingsButton, SettingsText } from "../../src/account/preferences/SettingsUI";
import { colors, space } from "../../src/design/tokens";
import { SharingCache } from "../../src/sharing/cache";
import { sharingClient, type SharingClient } from "../../src/sharing/client";
import { SharingSheet } from "../../src/sharing/SharingSheet";
import { replicaStorage } from "../../src/storage/expo";
import { replaceCatalog } from "../../src/sync/catalog";
import { frame, groups, pageId, shareList, sidebar, title, watermark } from "./fixtures";

type Mode = "manager" | "changed" | "offline";
const sync = async () => undefined;

function mockClient(mode: Mode) {
  let reads = 0;
  const changed = { ...shareList, shares: shareList.shares.map((grant) => (grant.userId === "editor" ? { ...grant, role: "viewer" } : grant)) };
  return sharingClient(async <T,>(path: string) => ({
    status: 200,
    notModified: false,
    data: (path === "/api/groups" ? { groups } : mode === "changed" && ++reads > 1 ? changed : shareList) as T,
  }));
}

function Fixtures() {
  const { scheme } = useAccountPresentation();
  const [active, setActive] = useState<{ cache: SharingCache; mode: Mode; client: SharingClient }>();
  async function open(mode: Mode) {
    const replica = await replicaStorage.open({
      canonicalOrigin: "https://sharing.example.test",
      accountId: mode,
      instanceId: "a05a".repeat(8),
    });
    const frames = [frame("full"), sidebar];
    await replaceCatalog(replica, mode, watermark(frames), frames, Date.now());
    const cache = new SharingCache(replica);
    if (mode === "offline") {
      const context = await cache.context(pageId);
      if (context) await cache.save(pageId, context, { list: shareList, readAt: Date.now() - 3_600_000 });
    }
    setActive({ cache, mode, client: mockClient(mode) });
  }
  return (
    <SafeAreaView style={[styles.root, { backgroundColor: colors.background[scheme] }]}>
      <SettingsText kind="title">Private sharing fixtures</SettingsText>
      <View style={styles.actions}>
        <SettingsButton label="Manager" onPress={() => void open("manager")} />
        <SettingsButton label="Changed while open" onPress={() => void open("changed")} />
        <SettingsButton label="Offline" onPress={() => void open("offline")} />
      </View>
      {active && (
        <SharingSheet
          title={title}
          pageId={pageId}
          accountId="manager"
          client={active.client}
          cache={active.cache}
          permission={{ role: "full", guest: false, online: active.mode !== "offline" }}
          sync={sync}
          close={() => setActive(undefined)}
        />
      )}
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, padding: space[5], gap: space[4] },
  actions: { flexDirection: "row", flexWrap: "wrap", gap: space[2] },
});

function App() {
  return (
    <SafeAreaProvider>
      <AccountProvider>
        <Fixtures />
      </AccountProvider>
    </SafeAreaProvider>
  );
}
registerRootComponent(App);
