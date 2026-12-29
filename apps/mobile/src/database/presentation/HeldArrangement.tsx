import { useMemo } from "react";
import type { AccountIdentity } from "../../connection/types";
import { useDatabase } from "../useDatabase";
import { ArrangeSheet } from "./ArrangeSheet";

/** An arrangement in "Not sent", opened from there: the database needn't be open. */
export function HeldArrangement({
  identity,
  databaseId,
  ...props
}: {
  identity: AccountIdentity;
  databaseId: string;
  heldId: string;
  online: boolean;
  send: () => void;
  close: () => void;
}) {
  const selection = useMemo(() => ({ databaseId }), [databaseId]);
  const { model } = useDatabase(identity, selection);
  return model ? <ArrangeSheet model={model} databaseId={databaseId} {...props} /> : null;
}
