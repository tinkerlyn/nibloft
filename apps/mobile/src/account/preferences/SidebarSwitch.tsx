import { useState } from "react";
import type { SidebarItem } from "../../reuse/account";
import type { PreferenceSession } from "./runtime";
import { SettingsSwitch } from "./SettingsUI";

export function SidebarSwitch({
  item,
  label,
  value,
  session,
  save,
}: {
  item: SidebarItem;
  label: string;
  value: boolean;
  session?: Pick<PreferenceSession, "setSidebar">;
  save: (work: Promise<void>) => void;
}) {
  // React Native reconciles a controlled switch in the tap's layout effect.
  // Keep the tap local to this row until the account publishes the SQLite edit.
  const [pending, setPending] = useState<{ show: boolean }>();
  function change(show: boolean) {
    if (!session) return;
    const edit = { show };
    setPending(edit);
    save(session.setSidebar(item, show).finally(() => setPending((current) => (current === edit ? undefined : current))));
  }
  return <SettingsSwitch label={label} value={pending?.show ?? value} disabled={!session} onChange={change} />;
}
