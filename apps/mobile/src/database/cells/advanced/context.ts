import { createContext } from "react";
import type { DatabaseModel, DatabaseSelection } from "../../model";

export const AdvancedCellContext = createContext<{
  model: DatabaseModel | undefined;
  selection: DatabaseSelection;
  weekStartsOn: 0 | 1;
  online: boolean;
} | null>(null);
