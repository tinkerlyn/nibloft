type PendingCallback = { redirect: string; state: string; receive: (url: string) => void };

let pending: PendingCallback | undefined;

export function watchSecurityCallback(callback: PendingCallback) {
  pending = callback;
  return () => {
    if (pending === callback) pending = undefined;
  };
}

export function securityCallbackQuery(url: string, redirect: string): URLSearchParams | undefined {
  if (url.length > 8192 || !url.startsWith(redirect + "?") || url.includes("#")) return;
  return new URLSearchParams(url.slice(redirect.length + 1));
}

export function oneParam(query: URLSearchParams, name: string) {
  const values = query.getAll(name);
  return values.length === 1 ? values[0] : undefined;
}

export function receiveSecurityCallback(url: string): boolean {
  if (!pending) return false;
  const query = securityCallbackQuery(url, pending.redirect);
  if (!query || oneParam(query, "state") !== pending.state) return false;
  pending.receive(url);
  return true;
}
