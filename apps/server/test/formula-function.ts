import { registerFormulaFunction } from "@nibloft/shared";

/** A formula function only the server knows, as a plugin adds one: device tests use it for values they cannot compute. */
export function registerServerFormula(name: string, run: (value: unknown) => unknown): () => void {
  return registerFormulaFunction(name, { min: 1, max: 1, help: "", run: ([value]) => run(value) as never });
}
