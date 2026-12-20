// The search parity fixture: one corpus and its queries with the results expected, in order. The same data runs
// against the real server's /api/search (parity-real-server.test.mjs), the iPad's offline search under Node
// (test/runtime/runtime.test.ts) and on the device's SQLite in the portable runtime corpus (parity.corpus.ts). Pure
// data: no Node or Vitest imports.

/** A page of the corpus. Pages are created in this order; `text` is one paragraph per entry. */
export type ParityPage = { key: string; title: string; text?: readonly string[]; parent?: string };
/** A query and the pages expected, best first. */
export type ParityCase = { name: string; query: string; expected: readonly string[] };

const tomato = (n: number, filler: number) => ["Tomato ".repeat(n).trim(), "Notes from the greenhouse. ".repeat(filler).trim()];

export const parityPages: readonly ParityPage[] = [
  { key: "art", title: "Art history", text: ["Painting and sculpture through the ages."] },
  { key: "started", title: "Getting started", text: ["Read this first, then open the guide."] },
  { key: "smart", title: "Smartphone tips", text: ["Battery and screen settings."] },
  { key: "artists", title: "Artists I like", text: ["Monet and Hokusai."], parent: "art" },
  { key: "dampf", title: "Dampfmaschine", text: ["Die Dampfmaschine nutzt Wasserdampf."] },
  { key: "wasser", title: "Wasserdampf", text: ["Kondensiert an kalten Flächen."] },
  { key: "cafe", title: "Café crème", text: ["Résumé of the École visit, NAÏVE but fun."] },
  { key: "strasse", title: "Straße", text: ["Hauptstraße 5, İstanbul."] },
  { key: "tokyo", title: "東京国立博物館", text: ["京都の博物館に行った。"] },
  { key: "mixed", title: "Notes on 日本語 and English", text: ["mixedスクリプトtext and Ελληνικά."] },
  { key: "planning", title: "Quarterly planning meeting", text: ["Budget review and hiring plan."] },
  { key: "hyphen", title: "Re-use and e-mail", text: ["C++, x-ray; well-known (rules)."] },
  { key: "orchid", title: "Orchid care", text: ["Water weekly."] },
  { key: "watering", title: "Watering schedule", text: ["Every orchid needs water in summer."] },
  { key: "party", title: "🎉 Party plan", text: ["Bring 🍰 cake and 🎈 balloons."] },
  { key: "tomato1", title: "Greenhouse log", text: tomato(1, 12) },
  { key: "tomato2", title: "Kitchen garden", text: tomato(2, 3) },
  { key: "tomato3", title: "Sauce recipe", text: tomato(3, 1) },
  { key: "tomato4", title: "Tomato", text: ["Seeds."] },
  { key: "tomato5", title: "Harvest", text: tomato(1, 1) },
  { key: "tomato6", title: "Market list", text: tomato(5, 20) },
  { key: "twinA", title: "Twin page", text: ["Same words."] },
  { key: "twinB", title: "Twin page", text: ["Same words."] },
  { key: "empty", title: "Untitled thoughts" },
];

export const parityCases: readonly ParityCase[] = [
  { name: "a word is a prefix of a word, never inside one", query: "art", expected: ["artists", "art"] },
  { name: "German compound: only from its start", query: "dampf", expected: ["dampf"] },
  { name: "German compound: the whole word", query: "wasserdampf", expected: ["wasser", "dampf"] },
  { name: "accents and case are folded", query: "ECOLE", expected: ["cafe"] },
  { name: "accents folded in the title", query: "cafe creme", expected: ["cafe"] },
  { name: "ß is not ss", query: "strasse", expected: [] },
  { name: "ß itself", query: "straße", expected: ["strasse"] },
  { name: "dotted capital I", query: "istanbul", expected: ["strasse"] },
  { name: "a short CJK term is not found inside a longer run", query: "博物", expected: [] },
  { name: "a CJK run is found from its start", query: "東京", expected: ["tokyo"] },
  { name: "mixed scripts form one word", query: "mixed", expected: ["mixed"] },
  { name: "inside a mixed-script word: no match", query: "スクリプト", expected: [] },
  { name: "Greek: case is folded", query: "ΕΛΛΗΝΙΚΆ", expected: ["mixed"] },
  { name: "Greek: the tonos is not removed", query: "ελληνικα", expected: [] },
  { name: "every word, in the title or the body", query: "planning budget", expected: ["planning"] },
  { name: "only the last word may be unfinished", query: "budget planning meet", expected: ["planning"] },
  { name: "an earlier word must be whole", query: "meet budget", expected: [] },
  { name: "hyphens separate words", query: "re-use", expected: ["hyphen"] },
  { name: "hyphenated words do not join", query: "reuse", expected: [] },
  { name: "punctuation is ignored", query: "x-ray (well", expected: ["hyphen"] },
  { name: "a title hit ranks above a body hit", query: "orchid", expected: ["orchid", "watering"] },
  { name: "emoji alone is no word", query: "🎉", expected: [] },
  { name: "emoji next to a word", query: "🎉party", expected: ["party"] },
  { name: "many results: relevance, not recency or favorites", query: "tomato", expected: ["tomato4", "tomato3", "tomato5", "tomato2", "tomato6", "tomato1"] },
  { name: "equal scores keep the order pages were created in", query: "twin", expected: ["twinA", "twinB"] },
  { name: "a one-letter query is a prefix", query: "w", expected: ["wasser", "watering", "orchid", "twinA", "twinB", "dampf", "hyphen"] },
  { name: "an empty query finds nothing", query: "", expected: [] },
  { name: "spaces and punctuation only", query: " -- ", expected: [] },
];

/**
 * Where the iPad cannot return what the web returns, for a stated reason. Each one has its own small corpus, so that
 * its content does not change the BM25 statistics of the main one, and states both results.
 */
export type ParityException = {
  name: string;
  reason: string;
  pages: readonly (ParityPage & {
    cells?: string;
    downloaded?: false;
    pageType?: "file";
    /** A file attached to the page on the server: its name and the text read from it. */
    attachment?: { filename: string; text: string };
  })[];
  query: string;
  /** The saved-search filter, if any: `file` is the Files search. */
  kind?: "file";
  web: readonly string[];
  ipad: readonly string[];
};

export const parityExceptions: readonly ParityException[] = [
  {
    name: "database row values",
    reason: "The server indexes the values of a row's cells; the iPad's catalog carries no cell values to index.",
    pages: [
      { key: "row", title: "INV-12", cells: "Dupont et fils" },
      { key: "note", title: "Supplier notes", text: ["Ask Dupont about the invoice."] },
    ],
    query: "dupont",
    web: ["row", "note"],
    ipad: ["note"],
  },
  {
    name: "body not downloaded",
    reason: "The iPad holds bodies only for downloaded pages; a page whose body is not on the device matches by its title.",
    pages: [
      { key: "kept", title: "Field guide", text: ["Lichen on the north side."] },
      { key: "remote", title: "Survey", text: ["Lichen everywhere, lichen."], downloaded: false },
    ],
    query: "lichen",
    web: ["remote", "kept"],
    ipad: ["kept"],
  },
  {
    name: "Files search",
    reason:
      "The web's Files search matches a file's name, the text read from it and its annotations. None of them is on the iPad: it finds nothing and says so (filesNotOnDevice).",
    pages: [
      { key: "lease", title: "Lease agreement", pageType: "file", downloaded: false, attachment: { filename: "lease-agreement.pdf", text: "Monthly rent and deposit." } },
      { key: "notes", title: "Lease notes", text: ["Ask about the lease."] },
    ],
    query: "lease",
    kind: "file",
    web: ["lease"],
    ipad: [],
  },
  {
    name: "file names and file text in an ordinary search",
    reason: "The web also finds a page by the name of a file attached to it or the text read from the file; the iPad holds neither.",
    pages: [
      { key: "flat", title: "Flat", text: ["Moving in on Monday."], attachment: { filename: "inventory.pdf", text: "Deposit returned in full." } },
      { key: "budget", title: "Budget", text: ["The deposit is due."] },
    ],
    query: "deposit",
    web: ["budget", "flat"],
    ipad: ["budget"],
  },
];

/** Cases that need a corpus of their own (a File page and attachments), where the web and the iPad agree. */
export const paritySeparateCases: readonly ParityException[] = [
  {
    name: "a File page is found by its title",
    reason: "The title of a File page is in the catalog, and the web matches it in pages_fts like any title.",
    pages: [{ key: "lease", title: "Lease agreement", pageType: "file", downloaded: false, attachment: { filename: "scan-0042.pdf", text: "Rent." } }],
    query: "lease",
    web: ["lease"],
    ipad: ["lease"],
  },
];
