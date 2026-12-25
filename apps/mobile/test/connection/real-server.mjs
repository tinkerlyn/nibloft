import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:https";
import { httpsTransport } from "./fixture-transport.mjs";
export { httpsTransport } from "./fixture-transport.mjs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { makeTestTempDir, removeTestTempDir } from "../../../../scripts/test-temp.mjs";
import { loadConfig } from "../../../server/src/config.ts";
import { buildApp } from "../../../server/src/app.ts";
import { mobileApiPrefix } from "../../src/connection/client.ts";
import { openDb } from "../../../server/src/db/index.ts";
import { currentStep, totpCode } from "../../../server/src/auth/totp.ts";
import { decryptSecret, secretKey } from "../../../server/src/secrets.ts";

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

export async function startConnectionServers({
  browserConsent = false,
  securityCheck = false,
  allowCustomScheme = browserConsent || securityCheck,
  webDir,
  fresh = false,
  // Forward WebSocket upgrades to the app, so that browsers can join collaboration rooms.
  collab = false,
} = {}) {
  const directory = makeTestTempDir("nibloft-connection-");
  const cleanups = [];
  const close = async () => {
    try {
      await Promise.all(cleanups.reverse().map((cleanup) => cleanup()));
    } finally {
      await removeTestTempDir(directory);
    }
  };
  try {
    const { caPath, ca, cert, key } = certificate(directory);
    const transport = httpsTransport(ca);
    const instances = [];
    for (const index of [0, 1]) {
      const server = createServer({ cert, key });
      let db, app;
      cleanups.push(async () => {
        server.closeAllConnections();
        await new Promise((resolve) => server.close(resolve));
        try {
          await app?.close();
        } finally {
          db?.$client.close();
        }
      });
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      const issuer = `https://127.0.0.1:${server.address().port}`;
      const dataDir = join(directory, `server-${index}`);
      mkdirSync(dataDir);
      db = openDb(join(dataDir, "nibloft.db"));
      const config = loadConfig({
        APP_URL: issuer,
        WEB_DIR: webDir,
        APP_SECRET: randomBytes(32).toString("hex"),
        DATA_DIR: dataDir,
        DEMO_PAGE: "false",
        UPDATE_CHECK: "false",
        MOBILE_OAUTH_ALLOW_CUSTOM_SCHEME: allowCustomScheme ? "true" : "false",
      });
      app = await buildApp({ db, config });
      await app.ready();
      /** The names of the headers of the last WebSocket handshake. */
      let handshake;
      if (collab)
        server.on("upgrade", (req, socket, head) => {
          handshake = Object.keys(req.headers);
          app.server.emit("upgrade", req, socket, head);
        });
      const expireAccess = () => db.$client.prepare("UPDATE mobile_device_sessions SET access_expires_at = 0").run();
      let approve;
      let upgradeRequired = false;
      let preferenceMode;
      let offline = false;
      let securityWrites = 0;
      let browserApprovals = 0;
      let browserPages = 0;
      let recoveryPage;
      let expiredSession = false;
      server.on("request", (req, res) => {
        const url = new URL(req.url, issuer);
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
        if (securityCheck && url.pathname === "/oauth/mobile-step-up") {
          if (req.method === "GET") {
            browserPages++;
            res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
            res.end(
              '<!doctype html><meta name="viewport" content="width=device-width"><title>Nibloft simulator confirmation</title><form method="post"><button>Confirm test account</button></form>',
            );
          } else if (req.method === "POST" && req.headers.origin === issuer) {
            req.resume();
            void approveStepUp(url.href).then(
              (callback) => {
                browserApprovals++;
                res.writeHead(303, { location: callback, "cache-control": "no-store" });
                res.end();
              },
              () => {
                res.writeHead(400);
                res.end("Could not confirm the simulator account");
              },
            );
          } else {
            res.writeHead(405);
            res.end();
          }
          return;
        }
        if (!url.pathname.startsWith(checkPath + "/")) {
          if (
            securityCheck &&
            (url.pathname === "/api/tokens" || url.pathname.startsWith("/api/tokens/") || url.pathname.startsWith(`${mobileApiPrefix}/sessions/`)) &&
            ["POST", "DELETE"].includes(req.method)
          )
            securityWrites++;
          if (offline && (securityCheck || url.pathname.startsWith(mobileApiPrefix) || url.pathname === "/api/mobile/discovery")) {
            req.resume();
            req.socket.destroy();
            return;
          }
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
          if (mode === "hold") {
            req.resume();
            res.writeHead(503, { "content-type": "application/json" });
            res.end(JSON.stringify({ error: "server_error" }));
            return;
          }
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
        } else if (securityCheck && url.pathname === checkPath + "/security-state") {
          if (req.method === "POST") {
            if (url.searchParams.has("offline")) offline = url.searchParams.get("offline") === "true";
            if (url.searchParams.get("expire") === "true") {
              db.$client.prepare("UPDATE mobile_device_sessions SET expires_at = 0").run();
              expiredSession = true;
            }
          }
          const tokens = db.$client
            .prepare("SELECT name FROM api_tokens")
            .all()
            .map(({ name }) => name);
          const devices = db.$client
            .prepare("SELECT device_name AS name FROM mobile_device_sessions WHERE revoked_at IS NULL")
            .all()
            .map(({ name }) => name);
          send(200, { offline, expiredSession, recoveryPage, securityWrites, browserApprovals, browserPages, tokens, devices });
        } else if (securityCheck && url.pathname === checkPath + "/expire-step-up" && req.method === "POST") {
          expireStepUp();
          send(200, {});
        } else if (securityCheck && url.pathname === checkPath + "/totp-code") {
          const pending = db.$client.prepare("SELECT totp_pending AS secret FROM users LIMIT 1").get()?.secret;
          const secret = pending && decryptSecret(secretKey(config.appSecret, "nibloft-totp"), pending);
          if (!secret) send(409, {});
          else send(200, { code: totpCode(secret, currentStep()) }, { "cache-control": "no-store" });
        } else if (securityCheck && url.pathname === checkPath + "/step-up" && req.method === "GET") {
          void approveStepUp(url.searchParams.get("authorizeUrl")).then(
            (callbackUrl) => send(200, { callbackUrl }, { "cache-control": "no-store" }),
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
        } else if (url.pathname === checkPath + "/set-session-cookie") {
          send(200, {}, { "set-cookie": "nibloft_session=connection-check; Path=/; Secure; HttpOnly; SameSite=Lax" });
        } else if (url.pathname === checkPath + "/handshake") {
          send(200, { headers: handshake });
        } else {
          send(200, { cookie: Boolean(req.headers.cookie) });
        }
      });
      const credentials = { email: `admin${index}@example.test`, password: randomBytes(20).toString("hex") };
      const setup = fresh
        ? undefined
        : await transport({
            url: `${issuer}/api/setup`,
            method: "POST",
            headers: { "content-type": "application/json", origin: issuer },
            body: JSON.stringify({ ...credentials, name: `Admin ${index}`, locale: "en" }),
          });
      if (setup) assert.equal(setup.status, 200, "Set up a fresh Nibloft database");
      const cookie = setup?.headers["set-cookie"].find((item) => item.startsWith("nibloft_session=")).split(";", 1)[0];
      function browser(initialCookie) {
        const cookies = new Map(initialCookie ? [initialCookie.split(/=(.*)/s, 2)] : []);
        return async (method, path, body) => {
          const response = await transport({
            url: issuer + path,
            method,
            headers: {
              origin: issuer,
              ...(body !== undefined && { "content-type": "application/json" }),
              cookie: Array.from(cookies, ([key, value]) => `${key}=${value}`).join("; "),
            },
            body: body === undefined ? undefined : JSON.stringify(body),
          });
          for (const header of response.headers["set-cookie"] ?? []) {
            const [key, value] = header.split(";", 1)[0].split(/=(.*)/s, 2);
            if (value) cookies.set(key, value);
            else cookies.delete(key);
          }
          return response;
        };
      }

      async function approveStepUp(authorizationUrl) {
        const url = new URL(authorizationUrl);
        assert.equal(url.origin, issuer);
        assert.equal(url.pathname, "/oauth/mobile-step-up");
        const flow = url.searchParams.get("flow");
        const send = browser();
        const path = `${mobileApiPrefix}/account/step-up/browser`;
        assert.equal((await send("POST", path, { flow, action: "sign-in" })).status, 200);
        assert.equal((await send("POST", "/api/auth/login", credentials)).status, 200);
        const approved = await send("POST", path, { flow, action: "approve" });
        assert.equal(approved.status, 200);
        return JSON.parse(approved.body).redirectUrl;
      }

      function seedPasskey(userId) {
        const id = randomBytes(16).toString("hex");
        db.$client
          .prepare("INSERT INTO passkeys (id, user_id, credential_id, public_key, name, created_at) VALUES (?, ?, ?, ?, ?, ?)")
          .run(id, userId, id, Buffer.alloc(1), "Fixture passkey", Date.now());
        return id;
      }

      function expireStepUp() {
        db.$client.prepare("UPDATE mobile_step_up_grants SET expires_at = 0").run();
      }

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
      if (securityCheck && index === 0) {
        const owner = browser(cookie);
        const user = JSON.parse((await owner("GET", "/api/auth/me")).body).user;
        seedPasskey(user.id);
        const workspaces = JSON.parse((await owner("GET", "/api/workspaces")).body).workspaces;
        const spaceIds = workspaces.map(({ id }) => id);
        const page = await owner("POST", "/api/pages", {
          workspaceId: workspaces.find(({ role }) => role === "owner").id,
          title: "Security recovery fixture",
          parentId: null,
        });
        assert.equal(page.status, 200);
        recoveryPage = JSON.parse(page.body).page.id;
        const appRedirect = "https://agent.example/oauth/return";
        const verifier = randomBytes(32).toString("base64url");
        const challenge = createHash("sha256").update(verifier).digest("base64url");
        const registered = await owner("POST", "/api/oauth/register", { client_name: "Library agent", redirect_uris: [appRedirect] });
        assert.equal(registered.status, 201);
        const { client_id: clientId } = JSON.parse(registered.body);
        const authorization = await owner("POST", "/api/oauth/authorize", {
          clientId,
          redirectUri: appRedirect,
          codeChallenge: challenge,
          workspaceIds: spaceIds,
          readOnly: true,
        });
        assert.equal(authorization.status, 200);
        const agentCode = new URL(JSON.parse(authorization.body).redirectUrl).searchParams.get("code");
        assert.equal(
          (
            await owner("POST", "/api/oauth/token", {
              grant_type: "authorization_code",
              client_id: clientId,
              redirect_uri: appRedirect,
              code: agentCode,
              code_verifier: verifier,
            })
          ).status,
          200,
        );

        const redirect = "https://nibloft.com/ipad/callback";
        const authorize = new URL("/oauth/authorize", issuer);
        authorize.search = new URLSearchParams({
          client_id: "nibloft-ipad",
          redirect_uri: redirect,
          response_type: "code",
          code_challenge_method: "S256",
          code_challenge: challenge,
          state: randomBytes(32).toString("base64url"),
          device_name: "Library iPad",
          platform: "iPadOS",
        }).toString();
        const callback = new URL(await approve(authorize.href));
        const other = await owner("POST", "/api/oauth/token", {
          grant_type: "authorization_code",
          client_id: "nibloft-ipad",
          redirect_uri: redirect,
          code: callback.searchParams.get("code"),
          code_verifier: verifier,
        });
        assert.equal(other.status, 200);
      }
      instances.push({
        issuer,
        approve,
        expireAccess,
        approveStepUp,
        browser: browser(cookie),
        seedPasskey,
        expireStepUp,
        app,
        cookie,
        dataDir,
        setOffline: (value) => {
          offline = value;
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
  const servers = await startConnectionServers({
    browserConsent: process.argv.includes("--browser-consent"),
    securityCheck: process.argv.includes("--security"),
    collab: true,
  });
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
