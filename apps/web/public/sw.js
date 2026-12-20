// Nibloft service worker: makes the app installable and usable offline.
// The app's code is cached as it loads. Answers of the API are always asked to the server first;
// the last one of each address is kept so the pages already seen still open without network.
// Live editing (/collab) always goes to the server: page contents are kept by the editor itself.

const CACHE = "nibloft-shell-v1";
const API_CACHE = "nibloft-api";
const SESSION_CACHE = "nibloft-session";
const PENDING_SIGN_OUT = "/.nibloft/sign-out-pending";
const ME = "/api/auth/me";
// Downloads, answers that depend on what is typed, and the live event stream are never kept.
const NOT_KEPT = /^\/api\/(health|events|search|feedback(?:\/|$)|covers\/search|auth\/(?!me$)|admin\/backup|import\/)|\/export(\/|$|\?)/;
const SHELL = "/index.html";
// What a request is for: the "destination" of the browser's request, or the file's extension for a request read back
// from the cache, which no longer knows it.
const SCRIPTS = ["script", "worker", "sharedworker", "serviceworker"];
const FILES = [...SCRIPTS, "style", "font", "image", "manifest", "audio", "video", "track"];

const isHtml = (res) => /^\s*(text\/html|application\/xhtml\+xml)\b/i.test(res.headers.get("content-type") || "");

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
    const res = await cache.match(req);
    if (!fits(req, res)) await cache.delete(req);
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
      .then(() => dropMisfits().catch(() => {}))
      .then(() => self.clients.claim()),
  );
});

// Only a live, successful session check can create the API cache. A deleted cache stays closed
// even if the worker is stopped and then restarted.
let apiVersion = 0;
let sessionUpdates = Promise.resolve();

function updateSession(update) {
  const task = sessionUpdates.then(update);
  sessionUpdates = task.catch(() => {});
  return task;
}

function endSession() {
  apiVersion++;
  return updateSession(() => caches.delete(API_CACHE));
}

self.addEventListener("message", (event) => {
  if (event.data?.type === "nibloft:session-ended") event.waitUntil(endSession());
});

const signOutPending = () => caches.match(PENDING_SIGN_OUT, { cacheName: SESSION_CACHE });

async function rememberSession(copy, version) {
  const { user } = await copy.clone().json();
  return updateSession(async () => {
    if ((await signOutPending()) || version !== apiVersion) return false;
    const previous = await caches.match(ME, { cacheName: API_CACHE });
    const lastUser = (await previous?.json().catch(() => null))?.user;
    if (version !== apiVersion) return false;
    if (lastUser?.id !== user.id) {
      version = ++apiVersion;
      await caches.delete(API_CACHE);
    }
    await (await caches.open(API_CACHE)).put(ME, copy);
    return version === apiVersion;
  });
}

async function rememberApiResponse(req, res, version) {
  // Don't keep answers marked no-store or partial responses such as PDF ranges.
  const keep = !(res.headers.get("cache-control") || "").includes("no-store");
  const copy = res.ok && keep && res.status !== 206 ? res.clone() : null;
  if (!copy && keep && ![401, 403, 404, 410].includes(res.status)) return;
  const cache = await updateSession(async () => ((await caches.has(API_CACHE)) ? caches.open(API_CACHE) : null));
  // If the session ends during put(), this handle points to the deleted cache.
  if (!cache || (await signOutPending()) || version !== apiVersion) return;
  if (copy) await cache.put(req, copy);
  else await cache.delete(req);
}

async function cachedApiResponse(req, version) {
  await sessionUpdates;
  const hit = await caches.match(req, { cacheName: API_CACHE });
  if (!hit || (await signOutPending()) || version !== apiVersion) return Response.error();
  // Tells the app this answer comes from the offline copy.
  const headers = new Headers(hit.headers);
  headers.set("x-nibloft-offline", "1");
  return new Response(hit.body, { status: hit.status, statusText: hit.statusText, headers });
}

self.addEventListener("fetch", (event) => {
  const req = event.request;
  const url = new URL(req.url);
  if (req.method !== "GET" || url.origin !== self.location.origin) return;
  if (url.pathname.startsWith("/collab")) return;

  if (url.pathname.startsWith("/api/")) {
    if (NOT_KEPT.test(url.pathname) || /^\/api\/(?:public\/[^/]+\/)?pages\/[^/]+\/surface(?:\/|$)/.test(url.pathname)) return;
    const version = apiVersion;
    // Keep API copies under the worker's control, including files opened in a new tab.
    const network = fetch(req, { cache: "no-store" });
    const offline = () => cachedApiResponse(req, version).catch(() => Response.error());
    if (url.pathname === ME) {
      event.respondWith(
        network.then(async (res) => {
          if (version !== apiVersion) return Response.error();
          if (res.status === 401) await endSession().catch(() => {});
          if (res.ok && !(await rememberSession(res.clone(), version).catch(() => true))) return Response.error();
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
            event.waitUntil(
              caches
                .open(CACHE)
                .then((c) => c.put(SHELL, copy))
                .catch(() => {}),
            );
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
