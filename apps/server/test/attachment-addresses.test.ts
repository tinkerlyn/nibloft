import { describe, expect, it } from "vitest";
import { attachmentAddresses } from "../src/attachment-addresses.js";

const id = "0f8b5a52-3c1d-4e7a-9b26-5d8e1f0a7c34";
const find = (value: unknown) => attachmentAddresses(value, "https://notes.example.org")[0] ?? null;

describe("addresses that name an uploaded file", () => {
  it.each([
    `/api/attachments/${id}`,
    `/api/attachments/${id}/`,
    `https://notes.example.org/api/attachments/${id}`,
    `HTTPS://Notes.Example.ORG./api/attachments/${id}`,
    `https://notes.example.org:8443/api/attachments/${id}`,
    // A server reached under another name: a network address, another domain.
    `http://192.0.2.10:3000/api/attachments/${id}`,
    `https://files.example.net/api/attachments/${id}`,
    `http://[2001:db8::1]/api/attachments/${id}`,
    `https://someone:secret@notes.example.org/api/attachments/${id}`,
    `//198.51.100.7/api/attachments/${id}`,
    `\\\\notes.example.org\\api\\attachments\\${id}`,
    `/api/%61ttachments/${id}`,
    `/api/x/%2e%2e/attachments/${id}`,
    `/api/./attachments/${id}`,
    `/API/Attachments/${id}`,
    `//notes.example.org//api//attachments/${id}`,
    ` \t/api/attach\nments/${id} `,
    `https:/api/attachments/${id}`,
    // Relative: opened from a page ("/p/<token>/<page>", "/page/<page>"), they climb to the server's own routes.
    `../api/attachments/${id}`,
    `../../api/attachments/${id}`,
    `../../../../../api/attachments/${id}`,
    `./../../api/attachments/${id}`,
    `%2e%2e/%2e%2e/api/attachments/${id}`,
    `.%2E/%2e./api/attachments/${id}`,
    `..\\..\\api\\attachments\\${id}`,
    `/../api/attachments/${id}`,
    // Or are already there, from the server's root.
    `api/attachments/${id}`,
    `./api/attachments/${id}`,
  ])("finds the file in %s", (value) => {
    expect(find(value)).toMatchObject({ id, exact: true });
  });

  it.each([
    `/api/attachments/${id}/thumbnail?w=200`,
    `/api/attachments/${id}/info`,
    `/api/attachments/${id}%3Fx`,
    `/api/attachments/${id};x`,
    `https://notes.example.org/file/${id}?page=2#annotation=x`,
    `/api/public/other-token/attachments/${id}?w=800`,
    `/api/mobile/v1/assets/download?id=${id}&incarnation=1`,
    `/api/mobile/v2/assets/download/?incarnation=1&i%64=${id}`,
    `/api/mobile/v1/assets/download?id=&id=${id}`,
    `../file/${id}`,
    `../../file/${id}`,
    `../../../../../file/${id}?page=2`,
    `%2e%2e/%2E%2E/file/${id}`,
    `file/${id}`,
    `../../api/attachments/${id}/thumbnail`,
    `../../api/mobile/v1/assets/download?id=${id}`,
    // A line break, or an escape that isn't UTF-8, after the id.
    `/api/attachments/${id}%0A`,
    `/api/attachments/${id}/x%0Ay%0D%0Az`,
    `/api/attachments/${id}/%E0%A4%A`,
    `/api/attachments/${id}/%FF%FE`,
  ])("finds the file behind another of its routes, without the rest: %s", (value) => {
    expect(find(value)).toEqual({ id, exact: false, search: "", hash: "" });
  });

  it("keeps the query and fragment of the file's own address, which mean something there", () => {
    expect(find(`https://notes.example.org/api/attachments/${id}?w=480#top`)).toEqual({ id, exact: true, search: "?w=480", hash: "#top" });
  });

  it("gives whatever stands where an id would, for the caller to look up", () => {
    expect(find("/file/notes")?.id).toBe("notes");
    expect(find("https://example.com/file/readme")?.id).toBe("readme");
  });

  it("reads a long address in one pass, whatever follows the id", () => {
    const pad = (unit: string) => unit.repeat(Math.ceil(5_000_000 / unit.length));
    const cases: [string, string | null][] = [
      [`/api/attachments/${id}/${pad("a")}%0A`, id],
      [`/api/attachments/${id}/${pad("%0A")}x`, id],
      [`/api/attachments/${id}${pad("%0A")}/`, id],
      [`/api/attachments/${id}/${pad("%E0%A4")}%`, id],
      [`/api/mobile/v1/assets/download?${pad("a=1&")}id=${id}`, id],
      [`/api/mobile/v1/assets/download?${pad("a=1&")}`, null],
      [`/notes/${pad("%E0%A4")}%`, null],
    ];
    for (const [value, found] of cases) {
      const started = performance.now();
      expect(find(value)?.id ?? null).toBe(found);
      expect(performance.now() - started).toBeLessThan(2_000);
    }
  });

  it.each([
    `ftp://notes.example.org/api/attachments/${id}`,
    `ws://notes.example.org/api/attachments/${id}`,
    `ftp:../../api/attachments/${id}`,
    `javascript:../../api/attachments/${id}`,
    "../notes",
    "../../file",
    "../../api/attachments",
    `../../page/${id}`,
    `../../p/token/${id}`,
    `see /api/attachments/${id}`,
    `\u00a0/api/attachments/${id}`,
    `/page/${id}`,
    `/files/${id}`,
    `/api/attachmentsX/${id}`,
    "/api/attachments",
    "/api/attachments/",
    "mailto:someone@example.org?subject=/api/attachments/x",
    "\\frac{1}{2}",
    "Wi-Fi password: on the fridge",
    "",
    null,
    42,
  ])("leaves anything else alone: %s", (value) => {
    expect(find(value)).toBeNull();
  });

  it.each(["https://notes.example.org", "http://localhost:3000"])("reads an address under either scheme, configured as %s", (base) => {
    // "http:x" is relative on an "http:" page and names host "x" on an "https:" one, and the other way round.
    for (const value of [
      `http:/api/attachments/${id}`,
      `https:/api/attachments/${id}`,
      `http:../../api/attachments/${id}`,
      `HTTPS:../../file/${id}`,
      `http:%zz/../../../api/attachments/${id}`,
      `http:[/../../../api/attachments/${id}`,
      `http:a b/../../../file/${id}`,
      `https:%zz/../../../api/attachments/${id}`,
      `https:[/../../../api/attachments/${id}`,
      `HTTPS:[/../../../api/attachments/${id}`,
    ]) {
      expect(
        attachmentAddresses(value, base).map((a) => a.id),
        value,
      ).toContain(id);
    }
  });

  it("gives every file a value names when the two schemes read it differently", () => {
    const other = "6d1c0e2b-8a4f-4b71-9e35-2f7a9c4d1b80";
    // On an "http:" page: "/file/api/…" (id "api"); on an "https:" one: host "file", "/api/attachments/<other>".
    expect(
      attachmentAddresses(`http:/file/api/attachments/${other}`, "https://notes.example.org")
        .map((a) => a.id)
        .sort(),
    ).toEqual([other, "api"].sort());
    expect(attachmentAddresses(`https:/api/attachments/${id}`, "http://localhost:3000").map((a) => a.id)).toEqual([id]);
  });
});

/**
 * The property: wherever a browser would take a value on a page that shows published content (under either scheme, on
 * any host, at any of those page addresses), if it lands on a file route, the file's id is found. Node's URL is the
 * WHATWG parser browsers use. A seeded sample of a few thousand generated values.
 */
describe("addresses as a browser reads them on a page", () => {
  const pages = ["/p/TOKEN", "/p/TOKEN/PAGE", "/page/PAGE"].flatMap((path) =>
    ["http://192.0.2.5:8080", "https://notes.example.org"].map((origin) => origin + path),
  );
  /** Where the browser lands, as the server's router reads the path (decoded once), if on a file route. */
  const lands = (value: string, page: string) => {
    const url = URL.parse(value, page);
    if (!url || (url.protocol !== "http:" && url.protocol !== "https:")) return false;
    let path = url.pathname;
    try {
      path = decodeURIComponent(path);
    } catch {
      // Left as it is.
    }
    path = path.replace(/\/+/g, "/");
    if (path === "/api/mobile/v1/assets/download") return url.searchParams.get("id") === id;
    return new RegExp(`^/(?:api/attachments|file)/${id}(?:/|$)`).test(path);
  };

  let seed = 20261219;
  const random = () => {
    seed = (seed * 1103515245 + 12345) % 2 ** 31;
    return seed / 2 ** 31;
  };
  const pick = <T>(list: T[]) => list[Math.floor(random() * list.length)]!;
  const climbs = (n: number) => {
    const form = pick(["plain", "encoded", "mixed", "backslash"]);
    return Array.from({ length: n }, () =>
      form === "plain" ? "../" : form === "encoded" ? "%2e%2e/" : form === "backslash" ? "..\\" : pick(["../", ".%2E/", "%2e./", "%2E%2E/"]),
    ).join("");
  };
  const generate = () => {
    const route = pick([`api/attachments/${id}`, `file/${id}`, `api/mobile/v1/assets/download?id=${id}`]);
    const hidden = pick([false, false, true]) ? route.replace("attachments", "attach\tments").replace("file", "fi\nle").replace("assets", "as\rsets") : route;
    return (
      pick(["", "", " ", "\u0001", "\t\n ", "\u001f "]) +
      pick(["", "", "http:", "https:", "HTTP:", "hTtPs:"]) +
      pick(["", "/", "\\", "//", "\\\\", "/\\", "///", "\\/\\"]) +
      pick(["", "", "%zz/", "[/", "a b/", "x/"]) +
      climbs(Math.floor(random() * 6)) +
      pick(["", "./"]) +
      hidden +
      pick(["", "", "?w=1", "#x", "/thumbnail", "/"])
    );
  };

  it.each(["https://notes.example.org", "http://localhost:3000"])("finds every file a browser would reach, configured as %s", (base) => {
    let reached = 0;
    const missed: string[] = [];
    for (let i = 0; i < 4000; i++) {
      const value = generate();
      if (!pages.some((page) => lands(value, page))) continue;
      reached++;
      if (!attachmentAddresses(value, base).some((address) => address.id === id)) missed.push(JSON.stringify(value));
    }
    expect(missed).toEqual([]);
    // The sample does reach files: under each scheme, with and without climbing.
    expect(reached).toBeGreaterThan(1000);
  });
});
