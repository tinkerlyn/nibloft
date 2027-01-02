import { createContext } from "react";
import type { CellLimits } from "@nibloft/shared";

export * from "@nibloft/shared/row-rights";

/** What can't be done with the cells below, by an editor of single rows. */
export const CellLimitsContext = createContext<CellLimits | undefined>(undefined);
