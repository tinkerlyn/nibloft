import { calcFunctionsFor, createPropertyInput, type DatabaseProperty } from "../../reuse/database";

export const schemaTypes = ["formula", "relation", "rollup"] as const;
export type SchemaType = (typeof schemaTypes)[number];
export type PropertyInput = ReturnType<typeof createPropertyInput.parse>;
export type SchemaChoices = {
  databases: { id: string; title: string; twoWay: boolean }[];
  relations: { property: DatabaseProperty; targets: DatabaseProperty[] }[];
};

export function propertyDefinition(property: DatabaseProperty) {
  const { id, name, type, config } = property;
  return { id, name, type, config };
}

export function parsePropertyInput(value: unknown, type: SchemaType, existing?: DatabaseProperty): PropertyInput | undefined {
  const parsed = createPropertyInput.safeParse(value);
  if (!parsed.success || parsed.data.type !== type) return;
  const { config, twoWay } = parsed.data;
  if (type === "relation") {
    if (!config.databaseId) return;
    if (existing && (twoWay || config.databaseId !== existing.config.databaseId || config.twinPropertyId !== existing.config.twinPropertyId)) return;
    if (twoWay && config.twinPropertyId) return;
  }
  if (type === "rollup" && (!config.relationPropertyId || !config.targetPropertyId || !config.rollupFunction)) return;
  return parsed.data;
}

export function rollupFunctions(target: DatabaseProperty) {
  return ["show_original", ...calcFunctionsFor(target.type)] as const;
}

export function propertyChoicesPermit(input: PropertyInput, choices: SchemaChoices, existing?: DatabaseProperty) {
  const { config } = input;
  if (input.type === "relation") {
    if (existing) return true; // Renaming uses the existing relation, including its server-owned twin.
    return choices.databases.some((database) => database.id === config.databaseId && (!input.twoWay || database.twoWay));
  }
  if (input.type === "rollup") {
    const relation = choices.relations.find(({ property }) => property.id === config.relationPropertyId);
    const target = relation?.targets.find((property) => property.id === config.targetPropertyId);
    return !!target && rollupFunctions(target).some((fn) => fn === config.rollupFunction);
  }
  return input.type === "formula";
}
