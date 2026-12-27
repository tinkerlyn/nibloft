/** A fixed operator-configured destination, on a separate host from the app's session cookie. */
export function accountManagementDestination(value: unknown, appUrl: string): string | undefined {
  if (typeof value !== "string" || !/^https:\/\/[^/@]+(?:\/|$)/i.test(value) || /[\s\p{Cc}\\?#]/u.test(value)) return;
  try {
    const destination = new URL(value);
    const host = ({ hostname }: URL) => {
      let end = hostname.length;
      while (hostname[end - 1] === ".") end--;
      return hostname.slice(0, end);
    };
    if (!host(destination) || host(destination) === host(new URL(appUrl))) return;
    return destination.href;
  } catch {
    return undefined;
  }
}
