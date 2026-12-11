import { useEffect, useState } from "react";
import { AppState } from "react-native";
import { profileApi } from "../account/profile/api";
import { accountKey, connection, profileKey, useConnectionSnapshot, type AccountIdentity } from "../connection";
import { onConnectionPathChanged } from "../connection/runtime";
import { BrowserTourRow } from "./BrowserSetup";
import { readPendingTour, tourPresentation } from "./browser";

export function FirstSignInTour({ identity }: { identity: AccountIdentity }) {
  const { accounts, profiles } = useConnectionSnapshot();
  const key = accountKey(identity);
  const state = accounts.find((account) => accountKey(account.identity) === key)?.state;
  const advertised = profiles.find(({ profile }) => profileKey(profile) === profileKey(identity))?.profile.spaceTour === true;
  const [path, setPath] = useState(true);
  const [foreground, setForeground] = useState(AppState.currentState === "active");
  const [pending, setPending] = useState<{ account: string; value: boolean }>();
  useEffect(() => {
    const network = onConnectionPathChanged(setPath);
    const app = AppState.addEventListener("change", (status) => {
      if (status === "active") setPending(undefined);
      setForeground(status === "active");
    });
    return () => {
      network.remove();
      app.remove();
    };
  }, []);

  useEffect(() => {
    if (!foreground || !path || state !== "online") return;
    const controller = new AbortController();
    const { signal } = controller;
    const remote = connection.forAccount(identity);
    void readPendingTour(
      advertised,
      async () => (await profileApi(remote, identity).read(signal)).role,
      async () => {
        const reply = await remote.request("/api/onboarding", { signal });
        return reply.notModified ? undefined : reply.data;
      },
    ).then(
      (value) => {
        if (!signal.aborted) setPending({ account: key, value });
      },
      () => {
        if (!signal.aborted) setPending({ account: key, value: false });
      },
    );
    return () => controller.abort();
  }, [advertised, foreground, identity, key, path, state]);

  const presentation = tourPresentation(advertised, pending?.account === key ? pending.value : undefined, state, path);
  return presentation ? <BrowserTourRow issuer={identity.issuer} online={presentation.online} /> : null;
}
