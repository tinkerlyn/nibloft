import { randomBytes } from "node:crypto";
import fs from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import https from "node:https";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../../src/app.js";
import { loadConfig } from "../../src/config.js";
import { openDb } from "../../src/db/index.js";
import type { MailSender } from "../../src/mail.js";
import { makeCertificates } from "./certificates.js";
import { checkHosts, type InteropHosts } from "./hosts.js";
import { confineOutbound } from "./outbound.js";

export const APP_ORIGIN = "https://shared.signup.test";
export const ISSUER_ORIGIN = "https://id.console.example.test";
/** What discovery reports. Simulated: the code under test is this checkout, not that release. */
export const SIMULATED_VERSION = "0.2.0";

const DEFAULT_HOSTS: InteropHosts = { appHost: new URL(APP_ORIGIN).hostname, issuerHost: new URL(ISSUER_ORIGIN).hostname };
const REPOSITORY = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
/** The longest path a Unix socket can have on macOS (Linux allows 107). */
const MAX_SOCKET_PATH = 103;
const MAX_BODY_BYTES = 64 * 1024 * 1024;
const ANSWER_MS = 30_000;
const CLOSE_MS = 5_000;
/** Describe one connection, not the message, or are set again by the bridge. */
const HOP_HEADERS = ["connection", "keep-alive", "proxy-connection", "te", "trailer", "transfer-encoding", "upgrade"];
const PROXY_HEADERS = ["forwarded", "x-forwarded-for", "x-forwarded-host", "x-forwarded-port", "x-forwarded-proto"];
/** Names nobody can own (RFC 2606 and 6761). */
const SYNTHETIC_ADDRESS = /^[^@\s]+@(?:[a-z0-9-]+\.)*(?:test|example|invalid|example\.(?:com|net|org))$/i;

export interface InteropPaths {
  appSocket: string;
  issuerSocket: string;
  ca: string;
  issuerCertificate: string;
  issuerKey: string;
  mail: string;
}

export interface Interop {
  paths: InteropPaths;
  /** Stops the server and deletes everything it made in the folder. */
  close: () => Promise<void>;
}

/** The folder everything goes in: ours alone, outside the checkout, with a path short enough for the sockets. */
function checkFolder(dir: string): string {
  const root = path.resolve(dir);
  const stat = fs.lstatSync(root);
  if (!stat.isDirectory() || stat.uid !== process.getuid!() || (stat.mode & 0o077) !== 0) {
    throw new Error("The folder must be a real folder that you own, with mode 0700 (mktemp -d makes one).");
  }
  const inCheckout = path.relative(fs.realpathSync(REPOSITORY), fs.realpathSync(root));
  if (!inCheckout.startsWith("..") && !path.isAbsolute(inCheckout)) throw new Error("The folder must be outside the checkout.");
  if (Buffer.byteLength(path.join(root, "app.sock")) > MAX_SOCKET_PATH) throw new Error("The folder's path is too long for a Unix socket.");
  for (const name of ["app.sock", "data", "mail", "ready.json", "tls"]) {
    if (fs.existsSync(path.join(root, name))) throw new Error(`The folder already holds "${name}". Use a new one for each run.`);
  }
  return root;
}

/** Appears whole or not at all, readable by its owner only. */
function writeWhole(file: string, content: unknown) {
  const partial = path.join(path.dirname(file), `.${path.basename(file)}.partial`);
  fs.writeFileSync(partial, `${JSON.stringify(content, null, 2)}\n`, { mode: 0o600, flag: "wx" });
  fs.renameSync(partial, file);
}

/** Keeps each message as `000001.json`, `000002.json`… Written before the request that sent it is answered. */
function captureMail(dir: string): MailSender {
  let count = 0;
  return async ({ from, to, subject, text, html }) => {
    if (!SYNTHETIC_ADDRESS.test(to)) throw new Error("only reserved test addresses receive mail here");
    writeWhole(path.join(dir, `${String(++count).padStart(6, "0")}.json`), { from, to, subject, text, html });
  };
}

async function readBody(req: IncomingMessage): Promise<Buffer | null> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) return null;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

/** Hands a request received over TLS to the app, as a reverse proxy on the same machine would, and sends back its answer. */
async function bridge(app: FastifyInstance, appHost: string, req: IncomingMessage, res: ServerResponse) {
  const refuse = (status: number, error: string) => {
    if (!res.headersSent) res.writeHead(status, { "content-type": "application/json", connection: "close" });
    res.end(JSON.stringify({ error }));
  };
  if (![appHost, `${appHost}:443`].includes(req.headers.host?.toLowerCase() ?? "")) return refuse(421, "fixture_wrong_host");
  const payload = await readBody(req);
  if (!payload) return refuse(413, "fixture_body_too_large");
  const headers = { ...req.headers };
  for (const name of [...HOP_HEADERS, ...PROXY_HEADERS]) delete headers[name];
  headers["x-forwarded-proto"] = "https";
  if (payload.length) headers["content-length"] = String(payload.length);
  const signal = AbortSignal.timeout(ANSWER_MS);
  let answer;
  try {
    answer = await app.inject({ method: req.method as "GET", url: req.url!, headers, payload: payload.length ? payload : undefined, signal });
  } catch {
    // Live streams (GET /api/events) never end: an injected answer is only known once complete.
    return signal.aborted ? refuse(504, "fixture_no_complete_answer") : refuse(502, "fixture_failed");
  }
  for (const [name, value] of Object.entries(answer.headers)) if (value !== undefined && !HOP_HEADERS.includes(name)) res.setHeader(name, value);
  const bodyless = req.method === "HEAD" || answer.statusCode === 204 || answer.statusCode === 304;
  if (!bodyless) res.setHeader("content-length", answer.rawPayload.length);
  res.writeHead(answer.statusCode);
  res.end(bodyless ? undefined : answer.rawPayload);
}

let running = false;

/**
 * The real server on a new, empty database, behind HTTPS on a private Unix socket. See README.md. It changes this
 * process (fetch, connections, NIBLOFT_VERSION) until closed, so there is one at a time. `hosts` replaces both names.
 */
export async function startInterop(dir: string, hosts: InteropHosts = DEFAULT_HOSTS): Promise<Interop> {
  if (running) throw new Error("One interoperability fixture at a time in a process.");
  const { appHost, issuerHost } = checkHosts(hosts);
  const [appOrigin, issuerOrigin] = [`https://${appHost}`, `https://${issuerHost}`];
  const root = checkFolder(dir);
  running = true;
  const undo: (() => unknown)[] = [() => (running = false)];
  // Every step runs, whatever the others do.
  const close = async () => {
    const errors: unknown[] = [];
    for (let step = undo.pop(); step; step = undo.pop()) {
      try {
        await step();
      } catch (err) {
        errors.push(err);
      }
    }
    if (errors.length) throw errors[0];
  };
  const own = (name: string) => {
    const target = path.join(root, name);
    undo.push(() => fs.rmSync(target, { recursive: true, force: true, maxRetries: 3 }));
    return target;
  };
  try {
    const tls = own("tls");
    makeCertificates(tls, { app: appHost, issuer: issuerHost });
    const dataDir = own("data");
    const paths: InteropPaths = {
      appSocket: own("app.sock"),
      issuerSocket: path.join(root, "idp.sock"),
      ca: path.join(tls, "ca.crt"),
      issuerCertificate: path.join(tls, "issuer.crt"),
      issuerKey: path.join(tls, "issuer.key"),
      mail: own("mail"),
    };
    for (const folder of [dataDir, paths.mail]) fs.mkdirSync(folder, { mode: 0o700 });

    const version = process.env.NIBLOFT_VERSION;
    process.env.NIBLOFT_VERSION = SIMULATED_VERSION;
    undo.push(() => {
      if (version === undefined) delete process.env.NIBLOFT_VERSION;
      else process.env.NIBLOFT_VERSION = version;
    });
    const ca = fs.readFileSync(paths.ca, "utf8");
    undo.push(confineOutbound({ issuerOrigin, issuerSocket: paths.issuerSocket, ownSocket: paths.appSocket, ca }));

    const db = openDb(path.join(dataDir, "nibloft.db"));
    undo.push(() => db.$client.close());
    // Only these settings: nothing comes from the environment of whoever runs it.
    const config = loadConfig({
      APP_SECRET: randomBytes(32).toString("hex"),
      APP_URL: appOrigin,
      DATA_DIR: dataDir,
      NODE_ENV: "production",
      SSO_STRICT_LINKING: "true",
      DEMO_PAGE: "false",
      UPDATE_CHECK: "false",
    });
    const app = await buildApp({ db, config, mailSender: captureMail(paths.mail) });
    undo.push(() => app.close());
    await app.ready();

    const server = https.createServer(
      { cert: fs.readFileSync(path.join(tls, "app.crt")), key: fs.readFileSync(path.join(tls, "app.key")), minVersion: "TLSv1.2" },
      (req, res) => void bridge(app, appHost, req, res).catch(() => res.destroy()),
    );
    server.on("upgrade", (_req, socket) => socket.destroy());
    await new Promise<void>((resolve, reject) => server.once("error", reject).listen(paths.appSocket, resolve));
    undo.push(async () => {
      const force = setTimeout(() => server.closeAllConnections(), CLOSE_MS);
      await new Promise((resolve) => server.close(resolve));
      clearTimeout(force);
    });
    fs.chmodSync(paths.appSocket, 0o600);

    const ready = { pid: process.pid, appOrigin, issuerOrigin, simulatedVersion: SIMULATED_VERSION, ...paths };
    writeWhole(own("ready.json"), ready);
    return { paths, close };
  } catch (err) {
    await close().catch(() => undefined);
    throw err;
  }
}
