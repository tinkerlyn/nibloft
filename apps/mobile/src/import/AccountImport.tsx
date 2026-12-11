import { useState } from "react";
import { useAccountPreferences, useAccountPresentation } from "../account/preferences/AccountProvider";
import { SettingsButton, SettingsGroup, SettingsText } from "../account/preferences/SettingsUI";
import type { AccountConnection, ServerProfile } from "../connection/types";
import { useReplicaSidebar } from "../sidebar/useReplicaSidebar";
import { ImportSheet } from "./ImportSheet";
import { useImports } from "./useImports";

export function AccountImport() {
  const { account, profile } = useAccountPreferences();
  if (!account || profile?.profile.descriptor.operations.contentAdmin?.import !== true) return null;
  return <Entry account={account} server={profile.profile} />;
}

function Entry({ account, server }: { account: AccountConnection; server: ServerProfile }) {
  const { t } = useAccountPresentation();
  const replica = useReplicaSidebar(account);
  const imports = useImports(account, server, replica);
  const [open, setOpen] = useState(false);
  if (!imports.files.length) return null;
  return (
    <SettingsGroup title={t("fileImport.title")}>
      {!imports.online && <SettingsText kind="detail">{t("mobileImport.online")}</SettingsText>}
      <SettingsButton label={t("fileImport.menu")} disabled={!imports.online} onPress={() => setOpen(true)} />
      {open && <ImportSheet entry={{ mode: "files" }} identity={account.identity} imports={imports} close={() => setOpen(false)} />}
    </SettingsGroup>
  );
}
