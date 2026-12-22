import { useAccountPresentation } from "../account/preferences/AccountProvider";
import { Choices, SettingsButton, SettingsGroup, SettingsText } from "../account/preferences/SettingsUI";
import type { AccountIdentity } from "../connection/types";
import { useRetryWait } from "../spaces/useSpaceAdmin";
import { teamLabel } from "./client";
import { refreshTeams, useTeamDiscovery, type TeamContext } from "./discovery";
import { teamText } from "./messages";

export function TeamContextPicker({ identity, online, visible }: { identity: AccountIdentity; online: boolean; visible: boolean }) {
  const { locale } = useAccountPresentation();
  const text = teamText(locale);
  const { teams = [], context, status, retryAt, select } = useTeamDiscovery(identity, true, online && visible);
  const wait = useRetryWait(retryAt);
  if (!visible || (!teams.length && status !== "failed")) return null;
  return (
    <SettingsGroup>
      {teams.length > 0 && (
        <Choices<TeamContext>
          label={text("context")}
          value={context}
          choices={[
            { value: "all", label: text("all") },
            { value: "personal", label: text("personal") },
            ...teams.map((team) => ({ value: `team:${team.id}` as const, label: text("teamChoice", { name: teamLabel(team, teams) }) })),
          ]}
          onChange={select}
        />
      )}
      {status === "failed" && <SettingsText kind="detail">{text("unavailable")}</SettingsText>}
      {status === "failed" && <SettingsButton label={text("refreshTeams")} disabled={!online || wait > 0} onPress={() => void refreshTeams(identity)} />}
    </SettingsGroup>
  );
}
