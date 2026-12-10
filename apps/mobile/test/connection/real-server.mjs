import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:https";
import { httpsTransport } from "./fixture-transport.mjs";
export { httpsTransport } from "./fixture-transport.mjs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { loadConfig } from "../../../server/src/config.ts";
import { buildApp } from "../../../server/src/app.ts";
import { mobileApiPrefix } from "../../src/connection/client.ts";
import { openDb } from "../../../server/src/db/index.ts";

export const currentSession = `${mobileApiPrefix}/sessions/current`;
export const checkPath = "/__connection_check";

function certificate(directory) {
  const run = (...args) => execFileSync("openssl", args, { cwd: directory, stdio: "ignore" });
  writeFileSync(join(directory, "leaf.ext"), "subjectAltName=IP:127.0.0.1\nextendedKeyUsage=serverAuth\n");
  run(
    "req",
    "-x509",
    "-newkey",
    "rsa:2048",
    "-nodes",
    "-days",
    "1",
    "-subj",
    `/CN=Nibloft connection check ${randomBytes(6).toString("hex")}`,
    "-keyout",
    "ca.key",
    "-out",
    "ca.pem",
  );
  run("req", "-new", "-newkey", "rsa:2048", "-nodes", "-subj", "/CN=127.0.0.1", "-keyout", "leaf.key", "-out", "leaf.csr");
  run("x509", "-req", "-in", "leaf.csr", "-CA", "ca.pem", "-CAkey", "ca.key", "-CAcreateserial", "-days", "1", "-extfile", "leaf.ext", "-out", "leaf.pem");
  return {
    caPath: join(directory, "ca.pem"),
    ca: readFileSync(join(directory, "ca.pem")),
    cert: readFileSync(join(directory, "leaf.pem")),
    key: readFileSync(join(directory, "leaf.key")),
  };
}

export async function startConnectionServers({ browserConsent = false } = {}) {
  const directory = mkdtempSync(join(tmpdir(), "nibloft-connection-"));
  const cleanups = [];
  const close = async () => {
    try {
      await Promise.all(cleanups.reverse().map((cleanup) => cleanup()));
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  };
  try {
    const { caPath, ca, cert, key } = certificate(directory);
    const transport = httpsTransport(ca);
    const instances = [];
    for (const index of [0, 1]) {
      const server = createServer({ cert, key });
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      const issuer = `https://127.0.0.1:${server.address().port}`;
      const dataDir = join(directory, `server-${index}`);
      mkdirSync(dataDir);
      const db = openDb(join(dataDir, "nibloft.db"));
      let app;
      cleanups.push(async () => {
        server.closeAllConnections();
        await new Promise((resolve) => server.close(resolve));
        await app?.close();
        db.$client.close();
      });
      const config = loadConfig({
        APP_URL: issuer,
        APP_SECRET: randomBytes(32).toString("hex"),
        DATA_DIR: dataDir,
        DEMO_PAGE: "false",
        UPDATE_CHECK: "false",
        MOBILE_OAUTH_ALLOW_CUSTOM_SCHEME: browserConsent ? "true" : "false",
      });
      app = await buildApp({ db, config });
      await app.ready();
      const expireAccess = () => db.$client.prepare("UPDATE mobile_device_sessions SET access_expires_at = 0").run();
      let deviceOffline = false;
      let approve;
      let upgradeRequired = false;
      let preferenceMode;
      server.on("request", (req, res) => {
        const url = new URL(req.url, issuer);
        if (deviceOffline && (url.pathname.startsWith(mobileApiPrefix) || url.pathname === "/api/mobile/discovery")) {
          req.resume();
          req.socket.destroy();
          return;
        }
        if (browserConsent && url.pathname === "/oauth/authorize") {
          if (req.method === "GET") {
            res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
            res.end(
              '<!doctype html><meta name="viewport" content="width=device-width"><title>Nibloft simulator consent</title><form method="post"><button>Approve iPad sample</button></form>',
            );
          } else if (req.method === "POST" && req.headers.origin === issuer) {
            void approve(url.href).then(
              (callback) => {
                res.writeHead(303, { location: callback, "cache-control": "no-store" });
                res.end();
              },
              () => {
                res.writeHead(400);
                res.end("Could not approve the simulator session");
              },
            );
          } else {
            res.writeHead(405);
            res.end();
          }
          return;
        }
        if (upgradeRequired && url.pathname.startsWith(`${mobileApiPrefix}/`)) {
          res.writeHead(426, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "mobile_upgrade_required" }));
          return;
        }
        if (upgradeRequired && url.pathname === "/api/mobile/discovery") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ contractVersion: 3, minContractVersion: 3 }));
          return;
        }
        if (preferenceMode && url.pathname === `${mobileApiPrefix}/commands` && req.method === "POST") {
          const mode = preferenceMode;
          if (mode === "park") {
            req.resume();
            res.writeHead(400, { "content-type": "application/json" });
            res.end(JSON.stringify({ error: "invalid_input" }));
            return;
          }
          preferenceMode = undefined;
          const chunks = [];
          req.on("data", (chunk) => chunks.push(chunk));
          req.on("end", () => {
            const { commands } = JSON.parse(Buffer.concat(chunks).toString());
            void transport({
              url: `${issuer}${mobileApiPrefix}/account/preferences`,
              method: "GET",
              headers: { authorization: req.headers.authorization },
            })
              .then(({ status, body }) => {
                assert.equal(status, 200);
                const { incarnation, ...current } = JSON.parse(body);
                res.writeHead(200, { "content-type": "application/json" });
                res.end(
                  JSON.stringify({
                    incarnation,
                    outcomes: commands.map(({ id }) => ({ id, outcome: "conflicted", current })),
                  }),
                );
              })
              .catch(() => {
                res.writeHead(500);
                res.end();
              });
          });
          return;
        }
        if (!url.pathname.startsWith(checkPath + "/")) {
          app.server.emit("request", req, res);
          return;
        }
        const send = (status, data, headers = {}) => {
          res.writeHead(status, { ...headers, "content-type": "application/json" });
          res.end(JSON.stringify(data));
        };
        if (url.pathname === checkPath + "/approve") {
          const query = url.searchParams.get("authorizeUrl");
          void approve(query).then(
            (callbackUrl) => send(200, { callbackUrl }),
            () => send(400, {}),
          );
        } else if (url.pathname === checkPath + "/large-fixed") {
          res.writeHead(200, { "content-length": "1048576", "content-type": "application/json" });
          res.write(" ");
          // Leave the declared body unfinished. The client must reject before its request deadline.
        } else if (url.pathname === checkPath + "/large-chunked") {
          res.writeHead(200, { "content-type": "application/json" });
          res.write(Buffer.alloc(48 * 1024, 32));
          res.end(Buffer.alloc(48 * 1024, 32));
        } else if (url.pathname === checkPath + "/large-asset") {
          res.writeHead(200, { "content-length": String(2 * 1024 * 1024 + 1), "content-type": "application/octet-stream" });
          res.write(" ");
        } else if (url.pathname === checkPath + "/slow-asset") {
          req.resume();
          // Keep the transfer pending until the native cancellation closes it.
        } else if (url.pathname === checkPath + "/rotations") {
          send(200, db.$client.prepare("SELECT sum(generation) AS count FROM mobile_device_sessions").get());
        } else if (url.pathname === checkPath + "/drop-response") {
          req.on("end", () => req.socket.destroy());
          req.resume();
        } else if (url.pathname === checkPath + "/redirect") {
          const destination = instances[1 - index].issuer + checkPath + "/target";
          send(307, {}, { location: destination });
        } else if (url.pathname === checkPath + "/preferences-state") {
          send(200, db.$client.prepare("SELECT locale FROM users LIMIT 1").get());
        } else if (url.pathname === checkPath + "/preferences-mode" && req.method === "POST") {
          preferenceMode = url.searchParams.get("mode");
          send(200, {});
        } else if (url.pathname === checkPath + "/expire-access" && req.method === "POST") {
          expireAccess();
          send(200, {});
        } else if (url.pathname === checkPath + "/upgrade" && req.method === "POST") {
          upgradeRequired = url.searchParams.get("required") === "true";
          send(200, {});
        } else if (url.pathname === checkPath + "/set-cookie") {
          send(200, {}, { "set-cookie": "connection_check=1; Path=/; Secure" });
        } else {
          send(200, { cookie: Boolean(req.headers.cookie) });
        }
      });
      const setup = await transport({
        url: `${issuer}/api/setup`,
        method: "POST",
        headers: { "content-type": "application/json", origin: issuer },
        body: JSON.stringify({ email: `admin${index}@example.test`, name: `Admin ${index}`, password: randomBytes(20).toString("hex"), locale: "en" }),
      });
      assert.equal(setup.status, 200, "Set up a fresh Nibloft database");
      const cookie = setup.headers["set-cookie"].find((item) => item.startsWith("nibloft_session=")).split(";", 1)[0];
      approve = async (authorizeUrl, browserCookie = cookie) => {
        const url = new URL(authorizeUrl);
        assert.equal(url.origin, issuer);
        assert.equal(url.pathname, "/oauth/authorize");
        const params = url.searchParams;
        const body = Object.fromEntries(
          Object.entries({
            clientId: "client_id",
            redirectUri: "redirect_uri",
            responseType: "response_type",
            codeChallengeMethod: "code_challenge_method",
            codeChallenge: "code_challenge",
            state: "state",
            deviceName: "device_name",
            platform: "platform",
            appVersion: "app_version",
          }).flatMap(([key, param]) => (params.has(param) ? [[key, params.get(param)]] : [])),
        );
        const response = await transport({
          url: `${issuer}${mobileApiPrefix}/sessions/authorize`,
          method: "POST",
          headers: { "content-type": "application/json", origin: issuer, cookie: browserCookie },
          body: JSON.stringify({ ...body, decision: "allow" }),
        });
        assert.equal(response.status, 200, "Approve a real S02 device authorization");
        return JSON.parse(response.body).redirectUrl;
      };
      instances.push({
        issuer,
        approve,
        expireAccess,
        app,
        cookie,
        dataDir,
        setOffline: (offline) => {
          deviceOffline = offline;
        },
      });
    }
    const unused = createServer({ cert, key });
    unused.listen(0, "127.0.0.1");
    await once(unused, "listening");
    const refusedOrigin = `https://127.0.0.1:${unused.address().port}`;
    await new Promise((resolve) => unused.close(resolve));
    return { instances, caPath, refusedOrigin, transport, close };
  } catch (error) {
    await close();
    throw error;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const servers = await startConnectionServers({ browserConsent: process.argv.includes("--browser-consent") });
  const stop = () => {
    void servers.close().then(
      () => process.exit(0),
      () => process.exit(1),
    );
  };
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
  process.stdout.write(
    JSON.stringify({ issuers: servers.instances.map(({ issuer }) => issuer), caPath: servers.caPath, refusedOrigin: servers.refusedOrigin }) + "\n",
  );
}
