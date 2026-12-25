/** A tiny stand-in for Nextcloud: Login Flow v2, the user API, WebDAV (PROPFIND, SEARCH, GET), previews. */
export interface FakeNextcloud {
  url: string;
  /** Requests received, as "METHOD path". */
  calls: string[];
  /** Makes the next login polls succeed (as if the user allowed access in Nextcloud). */
  allowLogin: () => void;
  /** App passwords that still work. */
  passwords: Set<string>;
  fetch: typeof fetch;
  onDownload?: (path: string) => Promise<Response | undefined>;
}

const PNG = Buffer.from("89504e470d0a1a0a0000000d4948445200000001000000010806000000", "hex");

interface Item {
  path: string;
  folder?: boolean;
  type?: string;
  content?: Buffer;
  id: number;
}

const FILES: Item[] = [
  { path: "/", folder: true, id: 1 },
  { path: "/Photos", folder: true, id: 2 },
  { path: "/Photos/Chat gris.png", type: "image/png", content: PNG, id: 3 },
  { path: "/Factures", folder: true, id: 4 },
  { path: "/Factures/EDF & co.pdf", type: "application/pdf", content: Buffer.from("%PDF-1.4 facture"), id: 5 },
  { path: "/Notes.md", type: "text/markdown", content: Buffer.from("# Notes"), id: 6 },
];

export function fakeNextcloud(): FakeNextcloud {
  const calls: string[] = [];
  const passwords = new Set<string>(["app-pw-manual"]);
  let allowed = false;
  const url = "https://nextcloud.example.test";

  const authed = (authorization: string) => {
    const [login, password] = Buffer.from(authorization.replace(/^Basic /, ""), "base64")
      .toString()
      .split(":");
    return login === "boris@example.com" && passwords.has(password ?? "");
  };

  const response = (f: Item) => {
    const href = `/remote.php/dav/files/boris${f.path.split("/").map(encodeURIComponent).join("/")}${f.folder && f.path !== "/" ? "/" : ""}`;
    const props = f.folder
      ? `<d:resourcetype><d:collection/></d:resourcetype><oc:size>${FILES.filter((x) => x.path.startsWith(f.path) && x.content).reduce((n, x) => n + x.content!.length, 0)}</oc:size>`
      : `<d:resourcetype/><d:getcontentlength>${f.content!.length}</d:getcontentlength><d:getcontenttype>${f.type}</d:getcontenttype><nc:has-preview>${f.type!.startsWith("image/")}</nc:has-preview>`;
    return `<d:response><d:href>${href.replace(/&/g, "&amp;")}</d:href><d:propstat><d:prop><d:getlastmodified>Mon, 02 Nov 2026 08:30:00 GMT</d:getlastmodified><oc:fileid>${f.id}</oc:fileid>${props}</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat><d:propstat><d:prop><d:getetag/></d:prop><d:status>HTTP/1.1 404 Not Found</d:status></d:propstat></d:response>`;
  };
  const multistatus = (items: Item[]) =>
    `<?xml version="1.0"?><d:multistatus xmlns:d="DAV:" xmlns:oc="http://owncloud.org/ns" xmlns:nc="http://nextcloud.org/ns">${items.map(response).join("")}</d:multistatus>`;

  const fake: FakeNextcloud = {
    url,
    calls,
    passwords,
    allowLogin: () => {
      allowed = true;
    },
    fetch: async (input, init) => {
      const request = new Request(input, init);
      const u = new URL(request.url);
      if (u.origin !== url) throw new Error("Unexpected request outside the Nextcloud fixture");
      const method = request.method;
      const authorization = request.headers.get("authorization") ?? "";
      const body = await request.text();
      calls.push(`${method} ${u.pathname}`);
      const json = (status: number, data: unknown) => Response.json(data, { status });
      if (method === "POST" && u.pathname === "/index.php/login/v2") {
        return json(200, { poll: { token: "poll-token", endpoint: `${url}/index.php/login/v2/poll` }, login: `${url}/index.php/login/v2/flow/abc` });
      }
      if (method === "POST" && u.pathname === "/index.php/login/v2/poll") {
        if (!allowed || new URLSearchParams(body).get("token") !== "poll-token") return json(404, []);
        passwords.add("app-pw-flow");
        return json(200, { server: url, loginName: "boris@example.com", appPassword: "app-pw-flow" });
      }
      if (!authed(authorization)) return json(401, { message: "Unauthorized" });
      if (u.pathname === "/ocs/v1.php/cloud/user") return json(200, { ocs: { data: { id: "boris", "display-name": "Boris T." } } });
      if (method === "DELETE" && u.pathname === "/ocs/v2.php/core/apppassword") {
        passwords.delete(Buffer.from(authorization.slice(6), "base64").toString().split(":")[1]!);
        return json(200, {});
      }
      if (u.pathname === "/index.php/core/preview") {
        return new Response(new Uint8Array(PNG), { headers: { "content-type": "image/png" } });
      }
      if (method === "SEARCH" && u.pathname === "/remote.php/dav/") {
        const like = body.match(/<d:literal>%(.*?)%<\/d:literal>/)?.[1]?.toLowerCase() ?? "";
        const found = FILES.filter((f) => f.path !== "/" && f.path.split("/").pop()!.toLowerCase().includes(like.replace(/&amp;/g, "&")));
        return new Response(multistatus(found), { status: 207, headers: { "content-type": "application/xml" } });
      }
      const prefix = "/remote.php/dav/files/boris";
      if (u.pathname.startsWith(prefix)) {
        const path = decodeURIComponent(u.pathname.slice(prefix.length)).replace(/(.)\/$/, "$1") || "/";
        const item = FILES.find((f) => f.path === path);
        if (!item) return json(404, {});
        if (method === "PROPFIND") {
          const pre = path === "/" ? "/" : `${path}/`;
          const inside = item.folder ? FILES.filter((f) => f !== item && f.path.startsWith(pre) && !f.path.slice(pre.length).includes("/")) : [];
          return new Response(multistatus([item, ...inside]), { status: 207, headers: { "content-type": "application/xml" } });
        }
        if (method === "GET" && !item.folder) {
          const override = await fake.onDownload?.(item.path);
          return (
            override ?? new Response(new Uint8Array(item.content!), { headers: { "content-type": item.type!, "content-length": String(item.content!.length) } })
          );
        }
      }
      return json(405, {});
    },
  };
  return fake;
}
