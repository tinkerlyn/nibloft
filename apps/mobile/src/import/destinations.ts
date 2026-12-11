import { canOrganise, hasDocumentBody, resolvePageType } from "../reuse/sidebar";
import { pageTypeGlyph } from "../design/tokens";
import type { PageTree } from "../sync";

export type Destination = { workspaceId: string; parentId: string | null; databaseId?: string };
export type ImportOption = Destination & { title: string; space: string; path: string[]; symbol: string };

export function importOptions(tree: PageTree, role: string | undefined, capability: boolean) {
  const files: ImportOption[] = [];
  const csv: ImportOption[] = [];
  if (!capability || (role !== "member" && role !== "admin")) return { files, csv };
  const names = new Map(tree.spaces.map(({ space }) => [space.id, space.name]));
  for (const { space } of tree.spaces) {
    if (canOrganise(space))
      files.push({
        workspaceId: space.id,
        parentId: null,
        title: space.name,
        space: space.name,
        path: [],
        symbol: space.kind === "personal" ? "person" : "person.2",
      });
  }
  const pending = [...tree.spaces.flatMap(({ roots }) => roots), ...tree.shared].map((node) => ({ node, path: [] as string[] }));
  const seen = new Set<string>();
  const add = (page: PageTree["favorites"][number], path: string[]) => {
    if (seen.has(page.id)) return;
    seen.add(page.id);
    if (page.role !== "editor" && page.role !== "full") return;
    if (page.kind !== "database" && (page.kind !== "page" || !hasDocumentBody(page))) return;
    const type = page.kind === "database" ? "database" : resolvePageType(page.kind, page.pageType);
    const symbol = type && Object.hasOwn(pageTypeGlyph, type) ? pageTypeGlyph[type as keyof typeof pageTypeGlyph].sfSymbol : pageTypeGlyph.unknown.sfSymbol;
    const option = { workspaceId: page.workspaceId, parentId: page.id, title: page.title, space: names.get(page.workspaceId) ?? "", path, symbol };
    files.push(option);
    if (page.kind === "database") csv.push({ ...option, databaseId: page.id });
  };
  // Parents within each section stay ahead of their children.
  pending.reverse();
  while (pending.length) {
    const {
      node: { page, children },
      path,
    } = pending.pop()!;
    add(page, path);
    const childPath = [...path, page.title];
    for (let i = children.length - 1; i >= 0; i--) pending.push({ node: children[i]!, path: childPath });
  }
  for (const page of [...tree.favorites, ...tree.recents]) add(page, []);
  return { files, csv };
}

export function sameDestination(a: Destination, b: Destination) {
  return a.workspaceId === b.workspaceId && a.parentId === b.parentId && a.databaseId === b.databaseId;
}
