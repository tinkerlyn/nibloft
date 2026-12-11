import type { DatabaseSchema, DatabaseSelection } from "../../database/model/types";
import { canConfigureProperties } from "../../database/schema/choices";

export function canConfigureForms(selection: DatabaseSelection, schema: DatabaseSchema) {
  return !!schema.database && canConfigureProperties(selection, schema);
}
