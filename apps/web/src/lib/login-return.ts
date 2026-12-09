/**
 * Where to go once a visitor has signed in: the page they were headed to when they were sent to the login page
 * (a consent page, a shared link), kept in the router state as `from`. Only a path inside this app is accepted.
 */
export function returnAfterLogin(state: unknown): string {
  const from = (state as { from?: unknown } | null)?.from;
  return typeof from === "string" && /^\/(?![/\\])/.test(from) && from !== "/login" ? from : "/";
}
