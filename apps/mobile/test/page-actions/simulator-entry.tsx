import "../../src/runtime/install";
import { connectionKeychain } from "../../modules/connection-keychain";
import { replicaStorage } from "../../src/storage/expo";
import { registerRootComponent } from "expo";
import { useState } from "react";
import { Pressable, ScrollView, Text, useColorScheme } from "react-native";
import { SafeAreaProvider, SafeAreaView } from "react-native-safe-area-context";
import { CoverSheet } from "../../src/page-actions/CoverSheet";
import { TrashView } from "../../src/page-actions/TrashView";
import { colors, hitTarget, space } from "../../src/design/tokens";
import { tIn } from "../../src/reuse/i18n";
import type { MobileCatalogTrashedPage } from "../../src/reuse/contracts";
import type { Translate } from "../../src/sidebar/model";

const page: MobileCatalogTrashedPage = {
  id: "tree",
  title: "Field notes and photographs",
  workspaceId: "study",
  deletedAt: "2026-12-10T00:00:00.000Z",
  icon: null,
  pageType: null,
};
const t: Translate = (key, vars) => tIn("en", key, vars);
const gallery = { sources: async () => [], search: async () => ({ photos: [], more: false }) };

function SimulatorPageActions() {
  const scheme = useColorScheme() === "dark" ? "dark" : "light";
  const [deleting, setDeleting] = useState(false);
  const [cover, setCover] = useState(false);
  const [selection, setSelection] = useState<string>();
  const label = { color: colors.labelPrimary[scheme] };

  return (
    <SafeAreaProvider>
      <SafeAreaView style={{ flex: 1, backgroundColor: colors.background[scheme] }}>
        <ScrollView contentContainerStyle={{ padding: space[5], gap: space[4] }}>
          <TrashView
            stamp="fixture"
            trash={{ pages: [page], more: false }}
            pending={[]}
            restoring={new Set()}
            deleting={deleting ? [page] : []}
            cancellable={deleting ? [page.id] : []}
            cancelDelete={() => setDeleting(false)}
            spaces={new Map([["study", { name: "Study" }]])}
            online={false}
            locale="en"
            t={t}
            scheme={scheme}
            load={async () => undefined}
            restore={() => undefined}
            deletePermanently={() => setDeleting(true)}
          />
          <Pressable accessibilityRole="button" onPress={() => setCover(true)} style={{ minHeight: hitTarget.min }}>
            <Text style={label}>{t("cover.change")}</Text>
          </Pressable>
          {selection && <Text style={label}>{selection}</Text>}
        </ScrollView>
        {cover && (
          <CoverSheet
            t={t}
            scheme={scheme}
            online={false}
            canUpload
            gallery={gallery}
            setCover={async (value) => {
              setSelection(value ?? t("cover.remove"));
              return "queued";
            }}
            choosePhoto={async () => "queued"}
            pickUpload={async () => {
              const replica = await replicaStorage.open({ canonicalOrigin: "https://example.test", instanceId: "a".repeat(32), accountId: "fixture" });
              const stage = await replica.createAuthoredFile();
              try {
                const file = await connectionKeychain.pickCoverImage(stage.path, 50 * 1024 * 1024);
                if (!file || "error" in file) return;
                setSelection(`${file.filename} · ${file.size} bytes staged`);
                return "queued";
              } finally {
                await replica.discardStaging(stage.id);
                await replica.close();
              }
            }}
            close={() => setCover(false)}
          />
        )}
      </SafeAreaView>
    </SafeAreaProvider>
  );
}

registerRootComponent(SimulatorPageActions);
