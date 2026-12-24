import { FILE_IMPORT_PAGE_EXTENSIONS } from "../reuse/fileImport";

const surfaceSuffix = ".nibloft-surface.json";

// Files exposes the JSON type by its final extension. Check the full name
// before keeping the selected copies or sending them to a server.
export const fileExtensions = [...FILE_IMPORT_PAGE_EXTENSIONS.map((extension) => extension.slice(1)), "csv", "zip", "pdf", "json"];

export function fileSelectionError(files: readonly { name: string }[]) {
  const names = files.map(({ name }) => name.toLowerCase());
  if (names.some((name) => name.endsWith(".json") && !name.endsWith(surfaceSuffix))) return "fileImport.error.json";
  if (names.length > 1 && names.some((name) => name.endsWith(surfaceSuffix))) return "fileImport.error.surfaceBatch";
}
