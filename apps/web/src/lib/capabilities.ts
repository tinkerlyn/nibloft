import { useQuery } from "@tanstack/react-query";
import { apiWithSource, useOnline } from "./api";

interface PageTypes {
  supported: string[];
  creatable: string[];
}

export const capabilitiesKey = ["capabilities"] as const;
const documentOnly: PageTypes = { supported: ["document"], creatable: ["document"] };

/** The server's answer itself, for screens that wait for it (administration). */
export function useCapabilitiesQuery(enabled = true) {
  return useQuery({
    queryKey: capabilitiesKey,
    queryFn: async () => {
      const { data, fromOffline } = await apiWithSource<{ pageTypes: PageTypes }>("/capabilities");
      return fromOffline ? documentOnly : data.pageTypes;
    },
    enabled,
    refetchOnWindowFocus: "always",
    retry: false,
  });
}

/** What can be opened and created here. Offline or without an answer: Documents only. */
export function useCapabilities(enabled = true): PageTypes {
  const online = useOnline();
  const query = useCapabilitiesQuery(enabled);
  return online && !query.isError ? (query.data ?? documentOnly) : documentOnly;
}
