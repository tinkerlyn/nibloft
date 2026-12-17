import { useEffect, useMemo, useRef, useState } from "react";
import { StyleSheet, TextInput, View } from "react-native";
import { useAccountPreferences, useAccountPresentation } from "../account/preferences/AccountProvider";
import { SettingsButton, SettingsGroup, SettingsText } from "../account/preferences/SettingsUI";
import { accountJson } from "../account/preferences/sync";
import { connection } from "../connection/runtime";
import type { AccountIdentity } from "../connection/types";
import { mobileApiPrefix } from "../connection/client";
import { colors, hitTarget, radius, space, typography } from "../design/tokens";
import { mobileCaptureTargetInfoSchema } from "../reuse/capture";
import { hasDocumentBody } from "../reuse/sidebar";
import { breadcrumb, indexCatalog } from "../sidebar/model";
import { useReplicaSidebar } from "../sidebar/useReplicaSidebar";
import type { PageTree } from "../sync/view";

export type CaptureDestinationOptions = {
  identity: AccountIdentity;
  tree: PageTree;
  online: boolean;
  supported: boolean;
  refresh(): void;
};

const path = mobileApiPrefix + "/account/capture-target";

export function useCaptureDestination({ identity, tree, online, supported, refresh }: CaptureDestinationOptions) {
  const localId = tree.sidebar?.captureTargetPageId;
  const [info, setInfo] = useState<ReturnType<typeof mobileCaptureTargetInfoSchema.parse>>();
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);
  const writing = useRef(false);
  const saveVersion = useRef(0);

  useEffect(() => {
    if (!online || !supported) return;
    const controller = new AbortController();
    const version = saveVersion.current;
    const { request } = connection.forAccount(identity);
    void accountJson(request, path, { signal: controller.signal }).then(
      (data) => {
        const parsed = mobileCaptureTargetInfoSchema.safeParse(data);
        if (!controller.signal.aborted && !writing.current && version === saveVersion.current && parsed.success) setInfo(parsed.data);
      },
      () => undefined,
    );
    return () => controller.abort();
  }, [identity, localId, online, supported]);

  const catalog = useMemo(() => indexCatalog(tree), [tree]);
  const pages = tree.grantsPending ? [] : [...catalog.pages.values()];
  const local = pages.find((page) => page.id === localId);
  const page = online && info ? info.page : local;
  const unavailable = !!(online && info?.target && !info.page);
  const candidates = pages.filter(
    (candidate) =>
      (candidate.role === "full" || candidate.role === "editor") &&
      (candidate.kind === "database" || (candidate.kind === "page" && hasDocumentBody(candidate))),
  );
  const canChange = online && supported && !tree.grantsPending;

  async function save(id: string) {
    if (!canChange || writing.current) return false;
    writing.current = true;
    saveVersion.current++;
    setPending(true);
    setFailed(false);
    try {
      const { request } = connection.forAccount(identity);
      const data = await accountJson(request, path, { method: "PUT", body: { target: { pageId: id } } });
      setInfo(mobileCaptureTargetInfoSchema.parse(data));
      refresh();
      return true;
    } catch {
      setFailed(true);
      return false;
    } finally {
      writing.current = false;
      setPending(false);
    }
  }

  return { page, unavailable, candidates, catalog, canChange, online, supported, pending, failed, save, presets: online ? info?.presets : undefined };
}

type Destination = ReturnType<typeof useCaptureDestination>;

export function CaptureDestinationPicker({ destination, offlineDraft = false }: { destination: Destination; offlineDraft?: boolean }) {
  const { t, locale, scheme } = useAccountPresentation();
  const [choosing, setChoosing] = useState(false);
  const [query, setQuery] = useState("");
  const page = destination.page;
  const title = page?.title.trim() || t("common.untitled");
  const needle = query.trim().toLocaleLowerCase(locale);
  const candidates = destination.candidates.filter((p) => p.title.toLocaleLowerCase(locale).includes(needle)).slice(0, 10);

  return (
    <View style={{ gap: space[2] }}>
      {page && <SettingsText>{t("capture.goesTo", { title })}</SettingsText>}
      {destination.unavailable && <SettingsText kind="detail">{t("capture.unreachable")}</SettingsText>}
      {!destination.online && <SettingsText kind="detail">{t(offlineDraft && !page ? "capture.offlineDraft" : "capture.offlineDestination")}</SettingsText>}
      {destination.online && !destination.supported && <SettingsText kind="detail">{t("capture.settingsUnavailable")}</SettingsText>}
      {page && destination.canChange && <SettingsButton label={t(choosing ? "common.cancel" : "capture.choose")} onPress={() => setChoosing(!choosing)} />}
      {destination.canChange && (choosing || !page) && (
        <>
          <SettingsText kind="detail">{t("capture.choose")}</SettingsText>
          <TextInput
            value={query}
            onChangeText={setQuery}
            placeholder={t("button.searchPage")}
            accessibilityLabel={t("button.searchPage")}
            placeholderTextColor={colors.labelSecondary[scheme]}
            style={[styles.search, { color: colors.labelPrimary[scheme], backgroundColor: colors.fillSecondary[scheme] }]}
          />
          {!candidates.length && <SettingsText kind="detail">{t("capture.noDestinations")}</SettingsText>}
          {candidates.map((candidate) => {
            const path = breadcrumb(destination.catalog, candidate, t);
            const title = [path.space, ...path.ancestors.map((part) => part.title), candidate.title.trim() || t("common.untitled")].join(" / ");
            return (
              <SettingsButton
                key={candidate.id}
                label={t(candidate.kind === "database" ? "capture.databaseOption" : "capture.pageOption", { title })}
                disabled={destination.pending}
                onPress={() =>
                  void destination.save(candidate.id).then((saved) => {
                    if (saved) {
                      setQuery("");
                      setChoosing(false);
                    }
                  })
                }
              />
            );
          })}
        </>
      )}
      {destination.failed && <SettingsText kind="detail">{t("mobileAccount.requestFailed")}</SettingsText>}
    </View>
  );
}

export function CaptureSettings() {
  const { account, profile } = useAccountPreferences();
  return account && <SignedInCaptureSettings account={account} supported={profile?.profile.descriptor.operations.accountAdmin?.captureTarget === true} />;
}

function SignedInCaptureSettings({ account, supported }: { account: NonNullable<ReturnType<typeof useAccountPreferences>["account"]>; supported: boolean }) {
  const { t } = useAccountPresentation();
  const replica = useReplicaSidebar(account, false);
  const destination = useCaptureDestination({
    identity: account.identity,
    tree: replica.tree,
    online: !replica.offline,
    supported,
    refresh: replica.send,
  });
  return (
    <SettingsGroup title={t("capture.capture")} footer={t("capture.elsewhereHelp")}>
      <CaptureDestinationPicker destination={destination} />
      {destination.page?.kind === "database" && (
        <>
          {destination.presets?.map(({ id, column, value }) => (
            <SettingsText key={id}>{t("capture.presetDisplay", { column, value })}</SettingsText>
          ))}
          <SettingsText kind="detail">{t("capture.presetsWeb")}</SettingsText>
        </>
      )}
    </SettingsGroup>
  );
}

const styles = StyleSheet.create({
  search: { minHeight: hitTarget.min, paddingHorizontal: space[3], borderRadius: radius.row, fontSize: typography.button.size },
});
