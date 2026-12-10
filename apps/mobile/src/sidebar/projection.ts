import { compareMobileCatalogSiblings } from "../reuse/sidebar";
import type { PageNode, PageTree } from "../sync";
import { containsPage, indexCatalog } from "./model";

/**
 * A queued cross-space move projects the moved page's location in R02 immediately.
 * Its descendants receive new workspace frames at replay. Until then their old
 * space's tree lists the detached branches at its root.
 */
export function projectSidebarTree(tree: PageTree): PageTree {
  const misplaced = tree.spaces.flatMap(({ roots }) => roots.filter(({ page }) => page.tree?.parentId));
  if (!misplaced.length) return tree;
  const { pages } = indexCatalog({ ...tree, shared: [], favorites: [], recents: [] });
  const links = new Map<string, string>();
  for (const { page } of misplaced) {
    const parentId = page.tree!.parentId!;
    const parent = pages.get(parentId);
    if (parent?.tree?.section === "space" && parent.workspaceId !== page.workspaceId && !containsPage(pages, page.id, parentId)) {
      links.set(page.id, parentId);
    }
  }
  if (!links.size) return tree;

  const copies = new Map<string, PageNode>();
  const pending = tree.spaces.flatMap(({ roots }) => roots);
  while (pending.length) {
    const node = pending.pop()!;
    copies.set(node.page.id, { page: node.page, children: [] });
    for (const child of node.children) pending.push(child);
  }
  for (const { roots } of tree.spaces) for (const root of roots) pending.push(root);
  while (pending.length) {
    const node = pending.pop()!;
    const copy = copies.get(node.page.id)!;
    for (const child of node.children) {
      copy.children.push(copies.get(child.page.id)!);
      pending.push(child);
    }
  }
  const affected = new Set(links.values());
  for (const [id, parentId] of links) copies.get(parentId)!.children.push(copies.get(id)!);
  for (const parentId of affected) copies.get(parentId)!.children.sort((a, b) => compareMobileCatalogSiblings(a.page, b.page));
  const spaces = tree.spaces.map(({ space, roots }) => ({
    space,
    roots: roots.filter(({ page }) => !links.has(page.id)).map(({ page }) => copies.get(page.id)!),
  }));
  for (const { space, roots } of spaces) {
    const stack = [...roots];
    while (stack.length) {
      const current = stack.pop()!;
      if (current.page.workspaceId !== space.id) current.page = { ...current.page, workspaceId: space.id };
      for (const child of current.children) stack.push(child);
    }
  }
  const refresh = (references: PageTree["favorites"]) => references.map((page) => copies.get(page.id)?.page ?? page);
  return { ...tree, spaces, favorites: refresh(tree.favorites), recents: refresh(tree.recents) };
}
