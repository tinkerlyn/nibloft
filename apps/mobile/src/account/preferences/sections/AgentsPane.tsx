import { AccountSecurity } from "../../../security/AccountSecurity";
import { supportsSecurity } from "../../../security/api";
import { useMember, useSignedInSettings } from "../SettingsModel";

/** AI agents and API: API tokens and the agent connections. Members only, as on the web. */
export function AgentsPane() {
  const { identity, online, discovered, onSignedOut } = useSignedInSettings();
  const member = useMember();
  if (!discovered || !supportsSecurity(discovered.profile.descriptor.operations)) return null;
  return (
    <AccountSecurity
      part="agents"
      identity={identity}
      profile={discovered.profile}
      online={online}
      member={member}
      appUpdate={discovered.state === "upgrade_required"}
      onSignedOut={onSignedOut}
    />
  );
}
