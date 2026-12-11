export type LibrarySort = "updated" | "created" | "title";
export type LibraryKind = "all" | "page" | "database";
export type LibraryFilters = { query: string; sort: LibrarySort; kind: LibraryKind; space: string };

type LibraryEntry = {
  title: string;
  kind: string;
  workspaceId: string;
  createdAt: string | null;
  updatedAt: string | null;
};

const fold = (s: string) =>
  s
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .toLocaleLowerCase();

export function librarySpaces<T extends { workspaceId: string; workspaceName: string | null }>(
  pages: readonly T[],
  unnamedSpace: (page: T) => string,
): [string, string][] {
  const seen = new Map<string, string>();
  for (const p of pages) seen.set(p.workspaceId, p.workspaceName ?? unnamedSpace(p));
  return [...seen];
}

export function selectLibraryPages<T extends LibraryEntry>(
  pages: readonly T[],
  { query, kind, space, sort }: LibraryFilters,
  pageTitle: (title: string) => string,
  locale: string,
): T[] {
  const q = fold(query.trim());
  const list = pages.filter(
    (p) => (kind === "all" || p.kind === kind) && (space === "all" || p.workspaceId === space) && (!q || fold(pageTitle(p.title)).includes(q)),
  );
  if (sort === "title") {
    const compare = new Intl.Collator(locale).compare;
    list.sort((a, b) => compare(pageTitle(a.title), pageTitle(b.title)));
  } else {
    const key = sort === "created" ? "createdAt" : "updatedAt";
    list.sort((a, b) => (b[key] ?? "").localeCompare(a[key] ?? ""));
  }
  return list;
}
