import { useQuery } from "@tanstack/react-query";
import { api } from "./api";

export interface Health {
  version: string;
  /** Where the running version's source code is (SOURCE_CODE_URL), for the "Source code" link. */
  sourceCodeUrl?: string;
  /** The desktop app's own server, on the computer. */
  desktop?: boolean;
}

/** The server's public facts (GET /api/health): version and source code, for everyone. */
export const useHealth = () =>
  useQuery({
    queryKey: ["health"],
    queryFn: () => api<Health>("/health"),
    staleTime: Infinity,
  });

export function useSourceCodeUrl(): string | null {
  return useHealth().data?.sourceCodeUrl ?? null;
}
