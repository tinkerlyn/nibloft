import { useEffect, useRef, useState } from "react";
import { useAccountPresentation } from "../account/preferences/AccountProvider";
import { SettingsButton, SettingsGroup, SettingsSwitch, SettingsText } from "../account/preferences/SettingsUI";
import type { AccountIdentity } from "../connection/types";
import { spaceFailure, useAnnounce } from "../spaces/useSpaceAdmin";
import type { SyncEngine } from "../sync";
import { OpenInBrowser } from "./OpenInBrowser";
import { inBrowser } from "./places";
import { isNotFound, readFeatures, switchFeature, type SwitchedFeature } from "./remote";

type Props = { identity: AccountIdentity; spaceId: string; engine: SyncEngine; online: boolean };

/**
 * The features of a space with their switches, for its owners, as in the browser (apps/web/src/components/SpaceFeatures.tsx).
 * Switching needs a connection, as the server decides who may and what the rules of a team allow. Offline, those that were on at
 * the last sync are listed.
 */
export function FeatureSettings({ identity, spaceId, engine, online }: Props) {
  const { t } = useAccountPresentation();
  const [features, setFeatures] = useState<SwitchedFeature[]>();
  const [kept, setKept] = useState<{ id: string; name: string }[]>([]);
  const [problem, setProblem] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const lifetime = useRef<AbortSignal>(undefined);
  useAnnounce(problem);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    lifetime.current = signal;
    setProblem(undefined);
    setBusy(false);
    if (online)
      void readFeatures(identity, spaceId, signal).then(
        (list) => !signal.aborted && setFeatures(list),
        (error: unknown) => {
          if (signal.aborted) return;
          // No longer an owner: there is nothing here for them.
          if (isNotFound(error)) return setFeatures([]);
          setProblem(t(spaceFailure(error, "mobileFeatures.loadFailed").message));
        },
      );
    else
      void engine.featureSpaces
        .read()
        .catch(() => [])
        .then((spaces) => !signal.aborted && setKept(spaces.find(({ id }) => id === spaceId)?.features ?? []));
    return () => controller.abort();
  }, [identity, spaceId, engine, online, attempt, t]);

  async function change(id: string, enabled: boolean) {
    const signal = lifetime.current;
    if (!signal || signal.aborted || busy) return;
    setBusy(true);
    setProblem(undefined);
    try {
      const list = await switchFeature(identity, spaceId, id, enabled, signal);
      if (!signal.aborted) setFeatures(list);
    } catch (error) {
      // What the server has now, whether the switch arrived or not, is what the list then says.
      const list = await readFeatures(identity, spaceId, signal).catch(() => undefined);
      if (signal.aborted) return;
      if (list) setFeatures(list);
      if (list?.find((feature) => feature.id === id)?.enabled !== enabled) setProblem(t(spaceFailure(error, "mobileSpaces.refused").message));
    } finally {
      if (!signal.aborted) setBusy(false);
      // Its places show, or go, with what this brings.
      void engine.syncTaskChanges().catch(() => undefined);
    }
  }

  const list = features ?? (online ? [] : kept.map((one): SwitchedFeature => ({ ...one, description: "", enabled: true, allowed: true, settings: 0 })));
  // What an administrator made available is nothing: no heading over nothing, as on the web.
  if (!list.length && !problem) return null;
  return (
    <SettingsGroup title={t("workspace.features")} footer={t("workspace.featuresHelp")}>
      {problem && <SettingsText>{problem}</SettingsText>}
      {problem && !features && <SettingsButton label={t("mobileAuth.tryAgain")} disabled={!online} onPress={() => setAttempt((value) => value + 1)} />}
      {!online && <SettingsText kind="detail">{t("mobileFeatures.switchNeedsConnection")}</SettingsText>}
      {list.flatMap((feature) => {
        const { id, name, description, enabled, allowed } = feature;
        const elsewhere = enabled && allowed ? (inBrowser[id] ?? (feature.settings > 0 ? ("mobileFeatures.settingsInBrowser" as const) : undefined)) : undefined;
        return [
          <SettingsSwitch
            key={id}
            label={name}
            value={enabled}
            disabled={!online || busy || (!allowed && !enabled)}
            onChange={(value) => void change(id, value)}
          />,
          !!description && (
            <SettingsText key={id + ":text"} kind="detail">
              {description}
            </SettingsText>
          ),
          !allowed && <SettingsText key={id + ":allowed"}>{t("workspace.featureNotAllowed")}</SettingsText>,
          elsewhere && (
            <SettingsText key={id + ":browser"} kind="detail">
              {t(elsewhere)}
            </SettingsText>
          ),
          elsewhere && <OpenInBrowser key={id + ":open"} issuer={identity.issuer} path={`/workspace/${encodeURIComponent(spaceId)}`} />,
        ];
      })}
    </SettingsGroup>
  );
}
