import { ProfileSection } from "../../profile/ProfileSection";
import { useSignedInSettings } from "../SettingsModel";
import { TeamContextPicker } from "../../../teams/TeamContextPicker";
import { TeamInkRecovery } from "../../../teams/recovery/TeamInkRecovery";
import { TeamInvitations } from "../../../teams/TeamInvitations";

/** Profile: the picture and the display name. */
export function ProfilePane({ visible }: { visible: boolean }) {
  const { identity, online, focused, authorization, guest, profile, setProfile } = useSignedInSettings();
  return (
    <>
      <ProfileSection key={authorization} identity={identity} online={online && focused} onProfile={setProfile} />
      {profile && !guest && (
        <>
          <TeamContextPicker key={`context:${authorization}`} identity={identity} online={online} visible={visible && focused} />
          <TeamInvitations key={`inbox:${authorization}`} identity={identity} online={online} visible={visible && focused} />
          <TeamInkRecovery key={`recovery:${authorization}`} identity={identity} online={online} visible={visible && focused} />
        </>
      )}
    </>
  );
}
