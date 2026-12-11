import { useEffect, useRef, useState } from "react";
import { connectionKeychain } from "../../modules/connection-keychain";
import { accountKey, type AccountIdentity } from "../connection/types";

export function parseSavedViews(text: string | null | undefined): Record<string, string> {
  const value: unknown = JSON.parse(text ?? "{}");
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return Object.fromEntries(Object.entries(value).filter((entry): entry is [string, string] => typeof entry[1] === "string" && entry[1].length > 0));
}

export function useSavedViews(identity: AccountIdentity) {
  const key = "database-views:" + accountKey(identity);
  const [choices, setChoices] = useState<Record<string, string | undefined>>();
  const [ready, setReady] = useState(false);
  const saving = useRef(Promise.resolve());
  useEffect(() => {
    let current = true;
    void connectionKeychain
      .readCredential(key)
      .then(parseSavedViews)
      .catch(() => ({}))
      .then((choices) => {
        if (current) {
          setChoices((early) => ({ ...choices, ...early }));
          setReady(true);
        }
      });
    return () => {
      current = false;
    };
  }, [key]);
  useEffect(() => {
    if (!ready || !choices) return;
    saving.current = saving.current.then(() => connectionKeychain.writeCredential(key, JSON.stringify(choices))).catch(() => undefined);
  }, [key, choices, ready]);
  return [choices ?? {}, setChoices] as const;
}
