import { ProfileSection } from "../../profile/ProfileSection";
import { useSignedInSettings } from "../SettingsModel";

/** Profile: the picture and the display name. */
export function ProfilePane() {
  const { identity, online, focused, authorization, setProfile } = useSignedInSettings();
  return <ProfileSection key={authorization} identity={identity} online={online && focused} onProfile={setProfile} />;
}
