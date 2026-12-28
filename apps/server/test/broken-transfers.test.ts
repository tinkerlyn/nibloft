import { type ChildProcess, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import http2 from "node:http2";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import sharp from "sharp";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ADMIN } from "./helpers.js";
import { breakOff, fakeS3Env, fetchOffersHttp2, startFakeS3, type FakeS3 } from "./s3-fake.js";
import { selfSignedLocalhost } from "./self-signed.js";

/**
 * Transfers that break off, against the server in a process of its own: an error nobody handles would end it, which a
 * test inside the same process can't show.
 */

// Longer limits: this file is known to stop at the usual ones when several test suites run on the machine at once.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const FILENAME = "confidential-plan.bin";
const DATA = randomBytes(16 * 1024 * 1024);
const FIRST = DATA.subarray(0, 200_000);
/** Larger than what waits in memory for a reader: a copy of it is sent for a width, and the rest would stay with the bucket. */
const PHOTO = sharp({ create: { width: 2400, height: 1600, channels: 3, background: "#888", noise: { type: "gaussian", mean: 128, sigma: 40 } } })
  .jpeg({ quality: 95 })
  .toBuffer();
/** What the 30 minutes a bucket request may take become here. */
const LIMIT = 2500;

// Loaded before the server. It shortens that limit, says when files of the store are opened and closed, and makes reading
// them fail after a first part while the data folder holds "break-reads".
const PRELOAD = `
import fs from "node:fs";
import path from "node:path";
const timeout = AbortSignal.timeout.bind(AbortSignal);
AbortSignal.timeout = (ms) => timeout(ms === 30 * 60_000 ? ${LIMIT} : ms);
const read = fs.createReadStream;
fs.createReadStream = (file, options) => {
  const stream = read(file, options);
  if (!String(file).startsWith(path.join(process.env.DATA_DIR, "uploads") + path.sep)) return stream;
  console.log("stored file opened");
  stream.once("close", () => console.log("stored file closed"));
  if (fs.existsSync(path.join(process.env.DATA_DIR, "break-reads")))
    stream.once("data", () => setImmediate(() => stream.destroy(Object.assign(new Error("EIO: i/o error, read"), { code: "EIO" }))));
  return stream;
};
`;

const stops: (() => Promise<unknown>)[] = [];

async function startServer(env: Record<string, string>) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "nibloft-transfers-"));
  const { PATH = "", HOME = "", TMPDIR = os.tmpdir() } = process.env;
  const child: ChildProcess = spawn(process.execPath, ["--import", "tsx", "--import", `data:text/javascript,${encodeURIComponent(PRELOAD)}`, "src/index.ts"], {
    cwd: fileURLToPath(new URL("..", import.meta.url)),
    env: {
      ...{ PATH, HOME, TMPDIR, HOST: "127.0.0.1", PORT: "0", APP_SECRET: "test-secret-0123456789", APP_URL: "http://localhost:3000" },
      ...{ DATA_DIR: dataDir, DEMO_PAGE: "false", UPDATE_CHECK: "false", ...env },
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const exited = once(child, "exit");
  const up = () => child.exitCode === null && child.signalCode === null;
  stops.push(async () => {
    if (up()) child.kill("SIGTERM");
    await exited;
  });
  let output = "";
  for (const stream of [child.stdout!, child.stderr!]) stream.on("data", (chunk) => (output += String(chunk)));
  const address = await vi.waitFor(
    () => {
      const found = /Server listening at (http:\/\/127\.0\.0\.1:\d+)/.exec(output)?.[1];
      if (!found && up()) throw new Error(`Not listening yet: ${output}`);
      return found;
    },
    { timeout: 60_000, interval: 50 },
  );
  if (!address) throw new Error(output);

  let cookie = "";
  const call = async (url: string, body?: unknown) => {
    const headers = { cookie, ...(body ? { "content-type": "application/json" } : {}) };
    const res = await fetch(address + url, { method: body ? "POST" : "GET", headers, body: body ? JSON.stringify(body) : undefined });
    expect(res.status).toBe(200);
    cookie ||= res.headers.getSetCookie()[0]!.split(";")[0]!;
    return res.json();
  };
  await call("/api/setup", ADMIN);
  const { workspaces } = await call("/api/workspaces");
  const { page } = await call("/api/pages", { workspaceId: workspaces.find((w: { role: string }) => w.role === "owner").id, title: "Plan", parentId: null });
  const upload = (data: Buffer = DATA, type = "application/x-plan") => {
    const form = new FormData();
    form.set("file", new Blob([new Uint8Array(data)], { type }), FILENAME);
    return fetch(`${address}/api/pages/${page.id}/attachments`, { method: "POST", headers: { cookie }, body: form });
  };
  const idOf = async (res: Response) => (await res.json()).attachment.id as string;
  const id = await idOf(await upload());
  const share = async () => {
    const res = await fetch(`${address}/api/pages/${page.id}/public-link`, {
      method: "PUT",
      headers: { cookie, "content-type": "application/json" },
      body: "{}",
    });
    return (await res.json()).link.token as string;
  };

  /** A request read to its end, however it ends, or left at the first bytes for which `leave` says so. */
  const get = (url: string, { method = "GET", leave }: { method?: string; leave?: () => boolean } = {}) =>
    new Promise<{ status: number; complete: boolean; body: Buffer; headers: http.IncomingHttpHeaders }>((resolve, reject) => {
      const req = http.request(address + url, { method, headers: { cookie }, agent: false }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => {
          chunks.push(chunk);
          if (leave?.()) req.destroy();
        });
        res.on("error", () => {});
        res.on("close", () => resolve({ status: res.statusCode!, complete: res.complete, body: Buffer.concat(chunks), headers: res.headers }));
      });
      req.on("error", reject);
      req.end();
    });
  /** An upload whose sender leaves after its first part. */
  const abandonUpload = async () => {
    const headers = { cookie, "content-type": "multipart/form-data; boundary=b", "content-length": String(DATA.length) };
    const req = http.request(`${address}/api/pages/${page.id}/attachments`, { method: "POST", headers, agent: false });
    req.on("error", () => {});
    req.write(`--b\r\nContent-Disposition: form-data; name="file"; filename="${FILENAME}"\r\nContent-Type: application/x-plan\r\n\r\n`);
    await new Promise((sent) => req.write(FIRST, sent));
    await vi.waitFor(() => expect(parts()).toHaveLength(1));
    req.destroy();
  };
  const parts = () => fs.readdirSync(path.join(dataDir, "uploads"), { recursive: true }).filter((name) => String(name).endsWith(".part"));

  return {
    dataDir,
    up,
    upload,
    uploadImage: async (image: Buffer) => idOf(await upload(image, "image/jpeg")),
    share,
    get,
    abandonUpload,
    parts,
    urls: { download: `/api/attachments/${id}`, export: `/api/pages/${page.id}/export` },
    output: () => output,
    openFiles: () => output.split("stored file opened").length - output.split("stored file closed").length,
  };
}
type Server = Awaited<ReturnType<typeof startServer>>;

const buckets: Record<string, { s3: FakeS3; env: Record<string, string> }> = {};
let s3: FakeS3;
let server: Server;
let mark = 0;

/** The problems the server wrote about requests since the test began. */
const problems = () =>
  server
    .output()
    .slice(mark)
    .split("\n")
    .filter((line) => line.startsWith("{"))
    .map((line) => JSON.parse(line) as { level: number; reqId?: string })
    .filter((line) => line.reqId && line.level >= 40);

/** The server is still there, and sends the whole file to the next person. */
async function stillServes() {
  expect(server.up(), server.output().slice(mark)).toBe(true);
  s3.fault = null;
  fs.rmSync(path.join(server.dataDir, "break-reads"), { force: true });
  const next = await server.get(server.urls.download);
  expect(next).toMatchObject({ status: 200, complete: true });
  expect(next.body.equals(DATA)).toBe(true);
  expect(server.output().slice(mark)).not.toContain(FILENAME);
}

beforeAll(async () => {
  const plain = await startFakeS3();
  buckets["HTTP/1.1"] = { s3: plain, env: fakeS3Env(plain) };
  const tls = selfSignedLocalhost();
  const ca = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "nibloft-ca-")), "ca.pem");
  fs.writeFileSync(ca, tls.cert);
  const second = await startFakeS3("nibloft-files", tls);
  buckets["HTTP/2"] = { s3: second, env: fakeS3Env(second, { NODE_EXTRA_CA_CERTS: ca }) };
});
afterAll(async () => {
  await Promise.all(stops.map((stop) => stop()));
  await Promise.all(Object.values(buckets).map((bucket) => bucket.s3.close()));
});

const protocols = ["HTTP/1.1", "HTTP/2"];
if (!(await fetchOffersHttp2())) {
  protocols.pop();
  describe.skip("files in a bucket over HTTP/2: the fetch of this Node doesn't offer it, so the server never uses it either", () => {
    it("runs where fetch offers HTTP/2", () => {});
  });
}

function withServer(protocol?: string) {
  let mine: Server | undefined;
  beforeEach(async () => {
    s3 = buckets[protocol ?? "HTTP/1.1"]!.s3;
    s3.fault = null;
    // A test that ended the server doesn't fail the next ones.
    if (!mine?.up()) mine = await startServer(protocol ? buckets[protocol]!.env : {});
    server = mine;
    // The new file is read once for search.
    await vi.waitFor(() => expect(s3.sending.size + server.openFiles()).toBe(0), { timeout: 10_000 });
    mark = server.output().length;
  }, 60_000);
}

describe.each(protocols)("files in a bucket over %s", (protocol) => {
  withServer(protocol);

  const start = (res: http.ServerResponse, data: Buffer) => {
    res.writeHead(200, { "content-length": String(data.length) });
    res.write(FIRST);
  };
  const faults: Record<string, NonNullable<FakeS3["fault"]>> = {
    "closes the connection": (_req, res, data) => {
      start(res, data);
      setTimeout(() => breakOff(res), 50);
      return true;
    },
    stalls: (_req, res, data) => {
      start(res, data);
      return true;
    },
    "answers an error after the headers": (_req, res, data) => {
      start(res, data);
      res.write("<Error><Code>InternalError</Code></Error>");
      setTimeout(() => (protocol === "HTTP/2" ? res.end() : res.socket?.end()), 50);
      return true;
    },
  };

  for (const what of ["download", "export"] as const) {
    it.each(Object.keys(faults))(`ends one ${what} when the bucket %s`, async (fault) => {
      s3.fault = faults[fault]!;
      const cut = await server.get(server.urls[what]);
      expect(cut).toMatchObject({ status: 200, complete: false });
      expect(cut.body.length).toBeGreaterThan(0);
      await vi.waitFor(() => expect(problems()).toHaveLength(1));
      expect(problems()[0]).toMatchObject({ level: 40 });
      await vi.waitFor(() => expect(s3.sending.size).toBe(0));
      await stillServes();
    });

    it(`stops the bucket when the client leaves in the middle of one ${what}`, async () => {
      s3.fault = faults.stalls!;
      await server.get(server.urls[what], { leave: () => true });
      // At once, not when the request to the bucket runs out of time.
      await vi.waitFor(() => expect(s3.sending.size).toBe(0), { timeout: LIMIT / 2 });
      await new Promise((r) => setTimeout(r, LIMIT));
      expect(problems()).toEqual([]);
      await stillServes();
    });
  }

  it("answers an error, not a file to keep, when the bucket gives up before the first byte", async () => {
    s3.fault = (_req, res, data) => {
      res.writeHead(200, { "content-length": String(data.length) }).flushHeaders();
      setTimeout(() => breakOff(res), 50);
      return true;
    };
    const failed = await server.get(server.urls.download);
    expect(failed).toMatchObject({ status: 500, complete: true });
    expect(failed.headers["content-type"]).toContain("application/json");
    expect(failed.headers["cache-control"]).toBe("no-store");
    expect(failed.headers["content-disposition"]).toBeUndefined();
    expect(JSON.parse(failed.body.toString())).toMatchObject({ error: "internal" });
    await vi.waitFor(() => expect(problems()).toHaveLength(1));
    await stillServes();
  });

  it("doesn't transfer the file for its headers alone", async () => {
    s3.fault = faults.stalls!;
    const head = await server.get(server.urls.download, { method: "HEAD" });
    expect(head).toMatchObject({ status: 200, headers: { "content-length": String(DATA.length) } });
    await vi.waitFor(() => expect(s3.sending.size).toBe(0), { timeout: LIMIT / 2 });
    await stillServes();
  });

  it("refuses one upload when the bucket closes the connection, and takes the next", async () => {
    s3.fault = (req, res) => {
      if (req.method !== "PUT") return false;
      req.once("data", () => breakOff(res));
      return true;
    };
    expect((await server.upload()).status).toBe(500);
    await vi.waitFor(() => expect(problems()).toHaveLength(1));
    expect(server.parts()).toEqual([]);
    s3.fault = null;
    expect((await server.upload()).status).toBe(200);
    await stillServes();
  });

  it("forgets an upload whose sender leaves", async () => {
    await server.abandonUpload();
    await vi.waitFor(() => expect(server.parts()).toEqual([]));
    expect(problems()).toEqual([]);
    await stillServes();
  });
});

describe.each([...protocols.map((protocol) => [`a bucket over ${protocol}`, protocol] as const), ["the data folder", undefined] as const])(
  "smaller copies of images in %s",
  (_where, protocol) => {
    withServer(protocol);

    /** How often the original was opened: from the bucket, or on the disk. */
    const originals = (id: string) =>
      protocol
        ? s3.requests.filter((r) => r.method === "GET" && r.path.endsWith(id)).length
        : server.output().slice(mark).split("stored file opened").length - 1;
    /** Its text is read once for search, when its turn comes: that isn't what these tests count. */
    const newImage = async (image: Buffer) => {
      const id = await server.uploadImage(image);
      if (protocol) await vi.waitFor(() => expect([originals(id), s3.sending.size]).toEqual([1, 0]), { timeout: 20_000, interval: 50 });
      return id;
    };
    const copy = { status: 200, complete: true, headers: { "content-type": "image/webp" } };
    /** The bucket closes a transfer nobody reads after a while. */
    const closesIdle: FakeS3["fault"] = (_req, res, data) => {
      res.writeHead(200, { "content-length": String(data.length) });
      res.write(FIRST);
      setTimeout(() => breakOff(res, http2.constants.NGHTTP2_CANCEL), 300);
      return true;
    };
    const settle = () => new Promise((r) => setTimeout(r, 700));

    it.each(["person", "public link"])("sends a kept copy to a %s without opening the original", async (who) => {
      const id = await newImage(await PHOTO);
      const base = who === "person" ? "/api/attachments/" : `/api/public/${await server.share()}/attachments/`;
      expect(await server.get(`${base}${id}?w=640`)).toMatchObject(copy);
      await settle();
      s3.requests.length = 0;
      mark = server.output().length;
      s3.fault = closesIdle;
      expect(await server.get(`${base}${id}?w=640`)).toMatchObject(copy);
      await settle();
      expect(server.up(), server.output().slice(mark)).toBe(true);
      expect(problems()).toEqual([]);
      expect(originals(id)).toBe(0);
      await stillServes();
    });

    it("opens each original once when several copies are asked for together", async () => {
      const ids = [await newImage(await PHOTO), await newImage(await PHOTO)];
      s3.requests.length = 0;
      mark = server.output().length;
      const asked = ids.flatMap((id) => [id, id, id]).map((id) => server.get(`/api/attachments/${id}?w=640`));
      for (const answer of await Promise.all(asked)) expect(answer).toMatchObject(copy);
      await settle();
      expect(problems()).toEqual([]);
      // On the disk, the copy is made from the file itself.
      for (const id of ids) expect(originals(id)).toBe(protocol ? 1 : 0);
      expect(s3.sending.size + server.openFiles()).toBe(0);
      await stillServes();
    });

    it("opens nothing more for a client that leaves before the end of its copy", async () => {
      const id = await newImage(await PHOTO);
      await server.get(`/api/attachments/${id}?w=1920`);
      await settle();
      s3.requests.length = 0;
      mark = server.output().length;
      s3.fault = closesIdle;
      await server.get(`/api/attachments/${id}?w=1920`, { leave: () => true });
      await settle();
      expect(problems()).toEqual([]);
      expect(originals(id)).toBe(0);
      await stillServes();
    });

    it("sends the original once when a copy would be no smaller", async () => {
      const light = await sharp({ create: { width: 200, height: 200, channels: 3, background: "#888", noise: { type: "gaussian", mean: 128, sigma: 40 } } })
        .jpeg({ quality: 20 })
        .toBuffer();
      const id = await newImage(light);
      await server.get(`/api/attachments/${id}?w=320`);
      await settle();
      s3.requests.length = 0;
      mark = server.output().length;
      const sent = await server.get(`/api/attachments/${id}?w=320`);
      expect(sent).toMatchObject({ status: 200, complete: true, headers: { "content-type": "image/jpeg" } });
      expect(sent.body.equals(light)).toBe(true);
      await settle();
      expect(problems()).toEqual([]);
      expect(originals(id)).toBe(1);
      await stillServes();
    });
  },
);

describe("files in the data folder", () => {
  withServer();

  it("doesn't read the file for its headers alone", async () => {
    fs.writeFileSync(path.join(server.dataDir, "break-reads"), "");
    const head = await server.get(server.urls.download, { method: "HEAD" });
    expect(head).toMatchObject({ status: 200, headers: { "content-length": String(DATA.length) } });
    await vi.waitFor(() => expect(server.output().slice(mark)).toContain("stored file closed"));
    expect(problems()).toEqual([]);
    await stillServes();
  });

  it.each(["download", "export"] as const)("ends one %s when the disk fails", async (what) => {
    fs.writeFileSync(path.join(server.dataDir, "break-reads"), "");
    expect(await server.get(server.urls[what])).toMatchObject({ status: 200, complete: false });
    await vi.waitFor(() => expect(problems()).toHaveLength(1));
    await vi.waitFor(() => expect(server.openFiles()).toBe(0));
    await stillServes();
  });

  it.each(["download", "export"] as const)("closes the file when the client leaves in the middle of one %s", async (what) => {
    await server.get(server.urls[what], { leave: () => true });
    await vi.waitFor(() => expect(server.output().slice(mark)).toContain("stored file closed"));
    expect(server.openFiles()).toBe(0);
    expect(problems()).toEqual([]);
    await stillServes();
  });

  it("closes the file when the client leaves in the middle of a backup", async () => {
    // The database goes first.
    const leave = () => server.output().slice(mark).includes("stored file opened");
    expect(await server.get("/api/admin/backup", { leave })).toMatchObject({ status: 200, complete: false });
    await vi.waitFor(() => expect(server.output().slice(mark)).toContain("stored file closed"));
    await stillServes();
  });

  it("forgets an upload whose sender leaves", async () => {
    await server.abandonUpload();
    await vi.waitFor(() => expect(server.parts()).toEqual([]));
    expect(problems()).toEqual([]);
    await stillServes();
  });
});
