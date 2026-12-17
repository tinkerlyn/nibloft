import { describe, expect, it } from "vitest";

import { isExternalUrl, LAUNCHER_ORIGIN, LAUNCHER_URL, originOf, pageKind } from "../src/origins.js";
import { decideNavigation, decideNewWindow, decideRedirect, loadFailureCode } from "../src/security/navigation.js";

const server = "https://notes.example.org";
const idp = "https://login.microsoftonline.com/tenant/oauth2/v2.0/authorize?client_id=x";

describe("origins", () => {
  it("knows the launcher, the server, other sites and the rest", () => {
    expect(originOf(LAUNCHER_URL)).toBe(LAUNCHER_ORIGIN);
    expect(originOf("nibloft-desktop://elsewhere/index.html")).toBeNull();
    expect(originOf("https://notes.example.org:443/page/1")).toBe(server);
    expect(originOf("file:///etc/passwd")).toBeNull();
    expect(originOf("not a url")).toBeNull();
    expect(pageKind(`${LAUNCHER_URL}?choose=1`, server)).toBe("launcher");
    expect(pageKind(`${server}/page/abc`, server)).toBe("server");
    expect(pageKind("http://notes.example.org/page/abc", server)).toBe("web");
    expect(pageKind("https://notes.example.org.evil.test/", server)).toBe("web");
    expect(pageKind("mailto:someone@example.org", server)).toBe("mail");
    expect(pageKind("javascript:alert(1)", server)).toBe("other");
    expect(pageKind("about:blank", server)).toBe("other");
    expect(pageKind(`${server}/`, null)).toBe("web");
  });

  it("hands only web and mail links to the system", () => {
    expect(isExternalUrl("https://example.org")).toBe(true);
    expect(isExternalUrl("http://example.org")).toBe(true);
    expect(isExternalUrl("mailto:a@example.org")).toBe(true);
    for (const url of ["file:///etc/passwd", "javascript:alert(1)", "smb://share/x", "tel:+3312345678", "vscode://x", "data:text/html,x", ""]) {
      expect(isExternalUrl(url)).toBe(false);
    }
  });
});

describe("navigations a page starts", () => {
  const from = `${server}/page/1`;

  it("stays within the server", () => {
    expect(decideNavigation({ from, to: `${server}/page/2`, server })).toEqual({ action: "allow" });
    expect(decideNavigation({ from, to: `${server}/api/auth/sso/start?next=%2F`, server })).toEqual({ action: "allow" });
  });

  it("opens links to other sites in the browser and leaves the app where it is", () => {
    expect(decideNavigation({ from, to: "https://example.org/article", server })).toEqual({ action: "external", url: "https://example.org/article" });
    // Same host, other scheme or port: another origin.
    expect(decideNavigation({ from, to: "http://notes.example.org/", server }).action).toBe("external");
    expect(decideNavigation({ from, to: "https://notes.example.org:8443/", server }).action).toBe("external");
    expect(decideNavigation({ from, to: "mailto:a@example.org", server })).toEqual({ action: "external", url: "mailto:a@example.org" });
  });

  it("lets a sign-in move between the identity provider's pages and come back", () => {
    expect(decideNavigation({ from: idp, to: "https://login.live.com/ppsecure/post.srf", server })).toEqual({ action: "allow" });
    expect(decideNavigation({ from: "https://login.live.com/x", to: "https://adfs.contoso.example/adfs/ls", server })).toEqual({ action: "allow" });
    expect(decideNavigation({ from: idp, to: `${server}/api/auth/sso/callback?code=x&state=y`, server })).toEqual({ action: "allow" });
  });

  it("refuses files, scripts and other apps' schemes, from anywhere", () => {
    for (const source of [from, idp, LAUNCHER_URL]) {
      for (const to of [
        "file:///Users/me/notes.md",
        "javascript:alert(1)",
        "data:text/html,<script>1</script>",
        "ms-settings:privacy",
        "blob:https://notes.example.org/x",
      ]) {
        expect(decideNavigation({ from: source, to, server })).toEqual({ action: "deny" });
      }
    }
  });

  it("keeps the picker for the main process: no page navigates to it", () => {
    expect(decideNavigation({ from, to: LAUNCHER_URL, server })).toEqual({ action: "deny" });
    expect(decideNavigation({ from: idp, to: LAUNCHER_URL, server })).toEqual({ action: "deny" });
    expect(decideNavigation({ from: LAUNCHER_URL, to: `${LAUNCHER_URL}?choose=1`, server: null })).toEqual({ action: "allow" });
  });

  it("sends links from the picker to the browser, never into the window", () => {
    expect(decideNavigation({ from: LAUNCHER_URL, to: "https://nibloft.com", server: null }).action).toBe("external");
  });
});

describe("server redirects", () => {
  it("follows the server to its identity provider and the provider back", () => {
    expect(decideRedirect({ to: idp, server })).toEqual({ action: "allow" });
    expect(decideRedirect({ to: `${server}/login?sso_error=denied`, server })).toEqual({ action: "allow" });
  });

  it("refuses redirects out of the web", () => {
    for (const to of [LAUNCHER_URL, "file:///etc/passwd", "msauth://x", "javascript:alert(1)"]) {
      expect(decideRedirect({ to, server })).toEqual({ action: "deny" });
    }
  });
});

describe("new windows", () => {
  const opener = `${server}/page/1`;

  it("opens the server's own pages in an app window, signed in", () => {
    for (const url of [`${server}/page/2`, `${server}/api/attachments/abc`, `${server}/LICENSE.txt`]) {
      expect(decideNewWindow({ opener, url, server })).toEqual({ action: "child" });
    }
  });

  it("sends other sites and mail to the system", () => {
    expect(decideNewWindow({ opener, url: "https://example.org/x", server })).toEqual({ action: "external", url: "https://example.org/x" });
    expect(decideNewWindow({ opener, url: "mailto:a@example.org", server })).toEqual({ action: "external", url: "mailto:a@example.org" });
    expect(decideNewWindow({ opener: idp, url: "https://example.org/help", server }).action).toBe("external");
  });

  it("doesn't let another site open the server in an app window", () => {
    expect(decideNewWindow({ opener: idp, url: `${server}/page/2`, server })).toEqual({ action: "external", url: `${server}/page/2` });
  });

  it("refuses blank, local and script windows, and anything from the picker", () => {
    for (const url of ["about:blank", "blob:https://notes.example.org/1", "data:text/html,x", "file:///etc/passwd", "javascript:1"]) {
      expect(decideNewWindow({ opener, url, server })).toEqual({ action: "deny" });
    }
    expect(decideNewWindow({ opener: LAUNCHER_URL, url: "https://example.org", server: null })).toEqual({ action: "deny" });
    expect(decideNewWindow({ opener: "about:blank", url: "https://example.org", server })).toEqual({ action: "deny" });
  });
});

describe("load failures", () => {
  it("words network errors as the picker does", () => {
    expect(loadFailureCode(-202)).toBe("tls"); // ERR_CERT_AUTHORITY_INVALID
    expect(loadFailureCode(-200)).toBe("tls");
    expect(loadFailureCode(-118)).toBe("timeout");
    expect(loadFailureCode(-7)).toBe("timeout");
    expect(loadFailureCode(-102)).toBe("unreachable"); // ERR_CONNECTION_REFUSED
    expect(loadFailureCode(-105)).toBe("unreachable"); // ERR_NAME_NOT_RESOLVED
    expect(loadFailureCode(-106)).toBe("unreachable"); // ERR_INTERNET_DISCONNECTED
  });
});
