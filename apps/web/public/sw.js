// Nibloft service worker: makes the app installable and usable offline.
// The app's code is cached as it loads. Eligible API answers are kept so the pages already seen
// still open without network.
// Live editing (/collab) always goes to the server: page contents are kept by the editor itself.

const CACHE = "nibloft-shell-v1";
const API_CACHE = "nibloft-api";
const SESSION_CACHE = "nibloft-session";
const HELD_SESSION = "/.nibloft/session-held";
const PENDING_SIGN_OUT = "/.nibloft/sign-out-pending";
const ME = "/api/auth/me";
// Machine credentials and metadata, policies, and public content must be checked live. A public
// link that was cacheable before a policy was set may have since been disabled.
const LIVE_API_ROOT = /^\/api\/(?:machine|admin\/machine-keys|public|forms)(?:\/|$)/;
const LIVE_POLICY = /^\/api\/(?:auth\/(?:me|workspaces\/[^/]+)|mobile\/v1\/(?:account|workspaces\/[^/]+))\/policy\/?$/;
const LIVE_PUBLIC_LINK = /^\/api\/pages\/[^/]+\/public-link\/?$/;
const LIVE_TEAM_INVITATIONS = /^\/api\/auth\/team-invitations(?:\/|$)/;
// Downloads, answers that depend on what is typed, and the live event stream are never kept.
// Nor are files of comments: nothing here would notice that the comment is gone.
const NOT_KEPT = /^\/api\/(comments\/files\/|health|events|search|items\/|covers\/search|auth\/(?!me$)|admin\/backup|import\/)|\/export(\/|$|\?)/;
// Files the server names by version (ETag). Asked for anew each time, so the server checks who may have them, but one the
// browser already holds is not sent again.
const VERSIONED_FILE = /^\/api\/(?:(?:public\/[^/]+\/)?attachments\/[^/]+|users\/[^/]+\/avatar|icons\/[^/]+\/image|plugins\/[^/]+\/(?:client\.js|assets\/.+))$/;
const SHELL = "/index.html";
// Says that the cache may still hold files only older versions use.
const OLD_FILES = "/.nibloft/old-files";
// What a request is for: the "destination" of the browser's request, or the file's extension for a request read back
// from the cache, which no longer knows it.
const SCRIPTS = ["script", "worker", "sharedworker", "serviceworker"];
const FILES = [...SCRIPTS, "style", "font", "image", "manifest", "audio", "video", "track"];

const isHtml = (res) => /^\s*(text\/html|application\/xhtml\+xml)\b/i.test(res.headers.get("content-type") || "");
const noStore = (res) => /(?:^|,)\s*no-store\s*(?:,|$)/i.test(res.headers.get("cache-control") || "");

function liveApi({ pathname }) {
  try {
    pathname = decodeURI(pathname);
  } catch {}
  return LIVE_API_ROOT.test(pathname) || LIVE_POLICY.test(pathname) || LIVE_PUBLIC_LINK.test(pathname) || LIVE_TEAM_INVITATIONS.test(pathname);
}

function kindOf(req, pathname) {
  if (req.destination) return req.destination;
  if (/\.m?js$/.test(pathname)) return "script";
  if (/\.css$/.test(pathname)) return "style";
  return "";
}

/**
 * Whether a response is a proper answer to a request and may be kept and served again. After a redeploy a tab may ask
 * for a built file that is gone, and the server (or a proxy) can answer with the app's page instead: that page must
 * never be kept under the address of a script. Only the shell, asked for by a navigation, is a page.
 */
function fits(req, res) {
  if (!res || !res.ok || res.status === 206 || res.redirected || ["opaque", "opaqueredirect", "error"].includes(res.type)) return false;
  const pathname = new URL(req.url).pathname;
  if (req.mode === "navigate" || pathname === SHELL) return isHtml(res);
  if (isHtml(res)) return false;
  const type = res.headers.get("content-type") || "";
  const kind = kindOf(req, pathname);
  if (SCRIPTS.includes(kind)) return /(java|ecma)script/i.test(type);
  if (kind === "style") return /^\s*text\/css\b/i.test(type);
  if (kind === "image") return /^\s*image\//i.test(type);
  return true;
}

/** What the page gets for a file it asked for: the answer, unless that is the app's page, which is no file. */
function answerFor(req, res) {
  if (res.ok && isHtml(res) && req.mode !== "navigate" && FILES.includes(kindOf(req, new URL(req.url).pathname))) {
    return new Response(null, { status: 404, statusText: "Not Found" });
  }
  return res;
}

// Keeps a copy of a built or static file, if it is the file that was asked for.
function keep(event, req, res) {
  if (fits(req, res)) {
    const copy = res.clone();
    event.waitUntil(
      caches
        .open(CACHE)
        .then((c) => c.put(req, copy))
        .catch(() => {}),
    );
  }
}

// A copy made by an earlier version of this worker may be of the wrong kind: not used, and removed.
async function usable(req) {
  const hit = await caches.match(req, { cacheName: CACHE });
  if (!hit) return undefined;
  if (fits(req, hit)) return hit;
  await caches
    .open(CACHE)
    .then((c) => c.delete(req))
    .catch(() => {});
  return undefined;
}

// Removes the wrong copies a tab that missed a redeploy has left in the cache, without losing the good ones.
async function dropMisfits() {
  if (!(await caches.has(CACHE))) return;
  const cache = await caches.open(CACHE);
  for (const req of await cache.keys()) {
    if (liveApi(new URL(req.url))) {
      await cache.delete(req, { ignoreVary: true });
      continue;
    }
    const res = await cache.match(req);
    if (!fits(req, res)) await cache.delete(req);
  }
}

/** The built files a page starts with, by the name under /assets/. They tell one version of the app from another. */
const startFiles = (html) => [...html.matchAll(/\/assets\/([\w.-]+)/g)].map((m) => m[1]);

/**
 * Removes the built files that none of these pages uses, directly or through its scripts and styles: names carry a
 * hash, so a file whose name is found nowhere in a version is not part of it. Does nothing, and says so, while a file
 * the first page starts with is missing: what that one uses can't be told then.
 */
async function dropUnusedFiles(...texts) {
  const cache = await caches.open(CACHE);
  const unused = new Map();
  for (const req of await cache.keys()) {
    // The files of PDF.js are in a folder that has the version in its name.
    const [, root, name] = new URL(req.url).pathname.split("/");
    if (root === "assets") unused.set(name, [...(unused.get(name) || []), req]);
  }
  const needed = startFiles(texts[0]);
  if (!needed.length || !needed.every((name) => unused.has(name))) return false;
  while (texts.length) {
    for (const name of new Set(texts.pop().match(/[\w.-]+/g))) {
      const [req] = unused.get(name) || [];
      unused.delete(name);
      if (req && /\.(m?js|css)$/.test(name)) texts.push((await (await cache.match(req))?.text()) || "");
    }
  }
  await Promise.all([...unused.values()].flat().map((req) => cache.delete(req)));
  return true;
}

/**
 * Keeps the app's page for use offline. The files of older versions go at the first start after an update with no other
 * tab open: by then the new version has loaded its own, and no tab runs the old one. If tabs stay open over several
 * updates, the last two versions are kept. `clientId` is the tab being opened, which counts as open by then.
 */
async function keepShell(res, clientId) {
  const cache = await caches.open(CACHE);
  const html = await res.clone().text();
  const before = await (await cache.match(SHELL))?.text();
  const oldFiles = await cache.match(OLD_FILES);
  const updated = !!before && startFiles(before).join() !== startFiles(html).join();
  if (updated) await cache.put(OLD_FILES, new Response());
  await cache.put(SHELL, res);
  if (!oldFiles) return;
  if (updated) await dropUnusedFiles(before, html);
  else {
    const tabs = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    if (tabs.every((tab) => tab.id === clientId) && (await dropUnusedFiles(html))) await cache.delete(OLD_FILES);
  }
}

// Versions from before this worker removed old files have left theirs.
async function expectOldFiles() {
  if (await caches.has(CACHE)) await (await caches.open(CACHE)).put(OLD_FILES, new Response());
}

// Keep the signed-in offline pages and session, but discard old copies of live-only API reads.
async function dropLiveApiCopies() {
  if (!(await caches.has(API_CACHE))) return;
  const cache = await caches.open(API_CACHE);
  for (const req of await cache.keys()) {
    if (liveApi(new URL(req.url))) await cache.delete(req, { ignoreVary: true });
  }
}

self.addEventListener("install", () => self.skipWaiting());

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((names) =>
        Promise.all(names.filter((n) => n.startsWith("nibloft-") && ![CACHE, API_CACHE, SESSION_CACHE].includes(n)).map((n) => caches.delete(n))),
      )
      .then(() => Promise.allSettled([dropMisfits(), dropLiveApiCopies(), expectOldFiles()]))
      .then(() => self.clients.claim()),
  );
});

// Only a live, successful session check can create the API cache. A deleted cache stays closed
// even if the worker is stopped and then restarted.
let apiVersion = 0;
// How often the session ended or was held, and the account the last change of account led to.
let sessionEnds = 0;
let account;
let sessionUpdates = Promise.resolve();

function updateSession(update) {
  const task = sessionUpdates.then(update);
  sessionUpdates = task.catch(() => {});
  return task;
}

function endSession() {
  apiVersion++;
  sessionEnds++;
  forgetReadAhead();
  return updateSession(() => caches.delete(API_CACHE));
}

function holdSession() {
  apiVersion++;
  sessionEnds++;
  forgetReadAhead();
  return updateSession(async () => (await caches.open(SESSION_CACHE)).put(HELD_SESSION, new Response()));
}

self.addEventListener("message", (event) => {
  if (event.data?.type === "nibloft:session-held") event.waitUntil(holdSession());
  if (event.data?.type === "nibloft:session-ended") event.waitUntil(endSession());
});

const signOutPending = () => caches.match(PENDING_SIGN_OUT, { cacheName: SESSION_CACHE });

/**
 * Keeps who is signed in, and says whether the page may have this answer. Signing in makes the page ask twice at once.
 * The first answer names a new account, which outdates every request under way; the second one still stands when it
 * names that same account. Refusing it would leave the page on the sign-in form.
 */
async function rememberSession(copy, version, ends) {
  const user = (
    await copy
      .clone()
      .json()
      .catch(() => null)
  )?.user;
  // Not a session, for example a proxy's own page: nothing to keep, and nothing that can still stand once outdated.
  if (!user?.id) return version === apiVersion;
  const stands = () => ends === sessionEnds && (version === apiVersion || user.id === account);
  return updateSession(async () => {
    if (!stands() || (await signOutPending())) return false;
    const previous = await caches.match(ME, { cacheName: API_CACHE });
    const lastUser = (await previous?.json().catch(() => null))?.user;
    if (!stands()) return false;
    if (lastUser?.id !== user.id) {
      account = user.id;
      version = ++apiVersion;
      forgetReadAhead();
      await caches.delete(API_CACHE);
    }
    await (await caches.open(API_CACHE)).put(ME, copy);
    if (await caches.has(SESSION_CACHE)) await (await caches.open(SESSION_CACHE)).delete(HELD_SESSION);
    return stands();
  });
}

/**
 * What the app read ahead (lib/prefetch.ts), for a page the person only pointed at: in memory, by address, a few at a
 * time. It is kept for offline use once they open that page.
 */
const readAhead = new Map();
const READ_AHEAD = 20;
// The pages, databases and files opened since the worker started.
const opened = new Set();
// Only opening it asks for one of these, and always does: a link that shows a page's title reads the page itself.
const OPENING = /^\/api\/(?:pages\/([^/]+)\/(?:visit|backlinks)|(?:databases|attachments)\/([^/]+))$/;
const isAhead = (req) => req.headers?.get("x-nibloft-ahead") === "1";
const resourceOf = (url) => /^\/api\/(?:databases\/[^/]+\/rows|pages|databases|attachments)\/([^/]+)/.exec(new URL(url).pathname)?.[1];

function forgetReadAhead() {
  readAhead.clear();
  opened.clear();
}

function noteOpening(req, { pathname }) {
  const [, page, other] = (!isAhead(req) && OPENING.exec(pathname)) || [];
  const id = page || other;
  if (!id) return Promise.resolve();
  opened.add(id);
  const held = [...readAhead].filter(([url]) => resourceOf(url) === id);
  for (const [url] of held) readAhead.delete(url);
  return Promise.all(held.map(async ([, { req, copy, version }]) => (await openApiCache(version))?.put(req, copy)));
}

function holdReadAhead(req, copy, version) {
  readAhead.delete(req.url);
  readAhead.set(req.url, { req, copy, version });
  if (readAhead.size > READ_AHEAD) readAhead.delete(readAhead.keys().next().value);
}

async function openApiCache(version) {
  const cache = await updateSession(async () => ((await caches.has(API_CACHE)) ? caches.open(API_CACHE) : null));
  // If the session ends during put(), this handle points to the deleted cache.
  return !cache || (await signOutPending()) || version !== apiVersion ? null : cache;
}

async function rememberApiResponse(req, res, version) {
  // Don't keep answers marked no-store or partial responses such as PDF ranges.
  const keep = !noStore(res);
  const copy = res.ok && keep && res.status !== 206 ? res.clone() : null;
  if (!copy && keep && ![401, 403, 404, 410].includes(res.status)) return;
  const cache = await openApiCache(version);
  if (!cache) return;
  if (!copy) {
    readAhead.delete(req.url);
    await cache.delete(req);
  } else if (isAhead(req) && !(await cache.match(req)) && !opened.has(resourceOf(req.url))) holdReadAhead(req, copy, version);
  else await cache.put(req, copy);
}

async function cachedApiResponse(req, version) {
  await sessionUpdates;
  const hit = await caches.match(req, { cacheName: API_CACHE });
  if (!hit || noStore(hit) || (await signOutPending()) || (await caches.match(HELD_SESSION, { cacheName: SESSION_CACHE })) || version !== apiVersion)
    return Response.error();
  // Tells the app this answer comes from the offline copy.
  const headers = new Headers(hit.headers);
  headers.set("x-nibloft-offline", "1");
  return new Response(hit.body, { status: hit.status, statusText: hit.statusText, headers });
}

// Workers can stop while a page stays open. Ask the initiating tab about this cache owner on each asset fallback.
async function mayServeCachedAsset(clientId, pathname) {
  if (!clientId) return false;
  const client = await self.clients.get(clientId);
  const cachedSession = await caches.match(ME, { cacheName: API_CACHE });
  const accountId = (await cachedSession?.json())?.user?.id;
  if (!client || !accountId) return false;
  const { port1, port2 } = new MessageChannel();
  return new Promise((resolve) => {
    const finish = (allowed) => {
      clearTimeout(timer);
      port1.close();
      resolve(allowed);
    };
    const timer = setTimeout(() => finish(false), 1000);
    port1.onmessage = ({ data }) => finish(data === true);
    try {
      client.postMessage({ type: "nibloft:offline-asset", accountId, path: pathname.slice("/api".length) }, [port2]);
    } catch {
      port2.close();
      finish(false);
    }
  });
}

self.addEventListener("fetch", (event) => {
  const req = event.request;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  // A part of a file (a video, a PDF) is not kept: "no-cache" asks the server whether the browser's copy still stands.
  const cache = VERSIONED_FILE.test(url.pathname) && !req.headers?.has("range") ? "no-cache" : "no-store";
  if (liveApi(url) || (url.pathname.startsWith("/api/") && (url.searchParams.get("upload-access") === "1" || url.searchParams.get("offline-access") === "1"))) {
    if (req.method === "GET" || req.method === "HEAD") event.respondWith(fetch(req, { cache }));
    return;
  }
  event.waitUntil(noteOpening(req, url).catch(() => {}));
  if (req.method !== "GET") return;
  if (url.pathname.startsWith("/collab")) return;

  if (url.pathname.startsWith("/api/")) {
    // Links written a moment ago: the page's own answer has them the next time.
    if (/^\/api\/pages\/[^/]+\/links$/.test(url.pathname) && url.searchParams.has("ids")) return;
    if (NOT_KEPT.test(url.pathname) || /^\/api\/pages\/[^/]+\/surface(?:\/|$)/.test(url.pathname)) return;
    const version = apiVersion;
    // Keep API copies under the worker's control, including files opened in a new tab.
    const network = fetch(req, { cache });
    const offline = async () => {
      // Only guarded JSON reads and a verified legacy tab can consume private cached API data.
      // Direct navigations, downloads and asset requests cannot use a managed tab's cached bytes.
      const guardedRead = req.headers?.get("x-nibloft-app-read") === "1" && req.mode !== "navigate";
      try {
        if (guardedRead || (await mayServeCachedAsset(event.clientId, url.pathname))) {
          return await cachedApiResponse(req, version);
        }
      } catch {
        // A missing session or client cannot authorize a private fallback.
      }
      return Response.error();
    };
    if (url.pathname === ME) {
      const ends = sessionEnds;
      event.respondWith(
        network.then(async (res) => {
          // After a change of account, only an answer that names an account can still stand (see rememberSession).
          if (ends !== sessionEnds || (!res.ok && version !== apiVersion)) return Response.error();
          if (res.status === 401) await holdSession().catch(() => {});
          if (res.ok && !(await rememberSession(res.clone(), version, ends).catch(() => true))) return Response.error();
          return res;
        }, offline),
      );
    } else {
      event.waitUntil(network.then((res) => rememberApiResponse(req, res, version)).catch(() => {}));
      event.respondWith(network.catch(offline));
    }
    return;
  }

  // Pages of the app: the latest version from the server, or the saved one without network.
  if (req.mode === "navigate") {
    event.respondWith(
      fetch(req)
        .then((res) => {
          // Only a page is the shell: not a file opened in the tab, not an error.
          if (fits(req, res)) {
            const copy = res.clone();
            event.waitUntil(keepShell(copy, event.resultingClientId).catch(() => {}));
          }
          return res;
        })
        .catch(() => caches.match(SHELL, { cacheName: CACHE }).then((r) => r || Response.error())),
    );
    return;
  }

  // Built files have a hash in their name and never change: the cached copy is enough.
  if (url.pathname.startsWith("/assets/")) {
    event.respondWith(
      usable(req).then(
        (hit) =>
          hit ||
          fetch(req).then((res) => {
            keep(event, req, res);
            return answerFor(req, res);
          }),
      ),
    );
    return;
  }

  // Icons and other static files: the server's version, the cached one when offline.
  event.respondWith(
    fetch(req)
      .then((res) => {
        keep(event, req, res);
        return answerFor(req, res);
      })
      .catch(() => usable(req).then((r) => r || Response.error())),
  );
});

// Reminders sent by the server (Web Push), shown even with the app closed.
self.addEventListener("push", (event) => {
  let data = {};
  try {
    data = event.data ? event.data.json() : {};
  } catch {
    // Not one of ours.
  }
  event.waitUntil(
    self.registration.showNotification(data.title || "Nibloft", {
      body: data.body || "",
      tag: data.tag,
      icon: "/icon-192.png",
      data: { url: data.url || "/" },
    }),
  );
});

// Opens the page of the reminder, in the app's window if one is open.
self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const url = new URL((event.notification.data && event.notification.data.url) || "/", self.location.origin).href;
  event.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((wins) => {
      const win = wins.find((w) => new URL(w.url).origin === self.location.origin);
      if (win) return win.focus().then(() => win.navigate(url).catch(() => self.clients.openWindow(url)));
      return self.clients.openWindow(url);
    }),
  );
});
