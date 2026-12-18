/**
 * Addresses that name an uploaded file by the shape of their path: "/api/attachments/<id>" (and the routes under it,
 * such as its thumbnail), the reader "/file/<id>", a public link's copy "/api/public/<token>/attachments/<id>", and
 * the iPad download "/api/mobile/v1/assets/download?id=<id>". Short, relative or full, on any host: a server is often
 * reached under several names (a domain, a network address, an old name), so the host decides nothing. Whoever uses
 * this looks the id up: an id that names no file of this server leaves the value alone.
 *
 * The rule is deliberately at least as broad as the server's router (which is case-sensitive, for one): it errs
 * towards finding an address, never towards missing one that works.
 */

/** The path percent-decoded once, as the router reads it; an escape that isn't UTF-8 is read as a byte. */
function decodedPath(path: string) {
  let decoded: string;
  try {
    decoded = decodeURIComponent(path);
  } catch {
    // Native and linear, unlike decoding escape by escape; only the shape of the path matters here.
    decoded = unescape(path);
  }
  return decoded.replace(/[\\/]+/g, "/");
}

/** The first non-empty `id` of a query (its name in any letter case or encoding), without reading every pair. */
function queryId(search: string) {
  for (const [, name, value] of search.matchAll(/(?:^\?|&)([^&=]*)=([^&]+)/g)) {
    if (name!.length <= 32 && decodedPath(name!.replace(/\+/g, " ")).toLowerCase() === "id") return decodedPath(value!.replace(/\+/g, " "));
  }
  return undefined;
}

// `s`: whatever follows the id, line breaks included, is matched in one pass.
const FILE_ROUTE = /^\/(?:api\/(?:public\/[^/]+\/)?attachments|file)\/([A-Za-z0-9-]{1,64})([^/]*)(\/.*)?$/is;
const DEVICE_DOWNLOAD = /^\/api\/mobile\/v\d+\/assets\/download\/?$/i;
/** A cheap first look: a value that can't be one of those addresses is never parsed (tabs and line breaks may hide one). */
const MAYBE = /attachments|file|assets|%/i;
const HIDDEN = /[\t\n\r]/;

export interface AttachmentAddress {
  /** The id as written; look it up without regard to letter case. */
  id: string;
  /** The file itself ("/api/attachments/<id>", nothing after it): its query and fragment mean something there. */
  exact: boolean;
  search: string;
  hash: string;
}

/**
 * The files a value would name if it is one of those addresses, as a browser reads it on a page of this server: none
 * for anything else, other schemes included. Mostly one; two when the two readings below name different files.
 *
 * Published content is shown at "/p/<token>", "/p/<token>/<page>" and "/page/<page>", under "http:" or "https:" (a
 * server is often reached both ways) and on any host. The value is read against the root under each scheme:
 * - None of those page addresses' segments starts a file route, so a relative value reaches a file route from one of
 *   them only by climbing out of all of their segments, and then it reaches the same path as from the root (where
 *   extra "../" stop). The host plays no part in where a relative value leads.
 * - "http:x" is relative on an "http:" page and an absolute address (host "x") on an "https:" one, and the other way
 *   round: so both schemes.
 * A file address in either reading counts.
 */
export function attachmentAddresses(value: unknown, base: string): AttachmentAddress[] {
  if (typeof value !== "string" || (!MAYBE.test(value) && !HIDDEN.test(value))) return [];
  // As a browser reads an address: tabs and line breaks dropped, leading spaces and control characters ignored.
  const text = value.replace(/[\t\n\r]/g, "").replace(/^[\u0000-\u0020]+/, "");
  if (!MAYBE.test(text)) return [];
  const { host, protocol } = new URL(base);
  const found: AttachmentAddress[] = [];
  for (const scheme of protocol === "https:" ? ["https:", "http:"] : ["http:", "https:"]) {
    const address = read(URL.parse(text, `${scheme}//${host}/`));
    if (address && !found.some((other) => other.id === address.id)) found.push(address);
  }
  return found;
}

function read(url: URL | null): AttachmentAddress | null {
  if (!url || (url.protocol !== "http:" && url.protocol !== "https:")) return null;
  const path = decodedPath(url.pathname);
  if (DEVICE_DOWNLOAD.test(path)) {
    const id = queryId(url.search);
    return id ? { id, exact: false, search: "", hash: "" } : null;
  }
  const match = FILE_ROUTE.exec(path);
  if (!match) return null;
  const exact = /^\/api\/attachments\//i.test(path) && !match[2] && (!match[3] || match[3] === "/");
  return { id: match[1]!, exact, search: exact ? url.search : "", hash: exact ? url.hash : "" };
}
