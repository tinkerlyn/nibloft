import { describe, expect, it } from "vitest";

import { isExternalUrl, LAUNCHER_ORIGIN, LAUNCHER_URL, originOf, pageKind, windowTitle } from "../src/origins.js";
import {
  decideNavigation,
  decideNewWindow,
  decideRedirect,
  EXTERNAL_INTERVAL_MS,
  externalGate,
  isLoopbackUrl,
  loadFailureCode,
  MAX_CHILD_WINDOWS,
  RECOVERY_INTERVAL_MS,
  recoveryGate,
} from "../src/security/navigation.js";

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

  it("in a window a page opened, sends every link off the server to the browser", () => {
    // An attachment the server redirected to its storage bucket: a link in it opens in the browser, not in the window.
    const bucket = "https://bucket.s3.example.net/attachments/abc.pdf?X-Amz-Signature=x";
    expect(decideNavigation({ from: bucket, to: "https://phishing.example/login", server, child: true })).toEqual({
      action: "external",
      url: "https://phishing.example/login",
    });
    expect(decideNavigation({ from: idp, to: "https://login.live.com/x", server, child: true }).action).toBe("external");
    expect(decideNavigation({ from: bucket, to: `${server}/page/1`, server, child: true })).toEqual({ action: "allow" });
    expect(decideNavigation({ from, to: "https://example.org/", server, child: true }).action).toBe("external");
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

describe("this computer (loopback)", () => {
  const loopback = [
    "http://localhost:53682/callback",
    "http://LOCALHOST:53682/callback",
    "http://localhost.:53682/callback",
    "http://localhost..:53682/callback",
    "http://app.localhost/",
    "https://app.localhost./",
    "http://127.0.0.1:53682/callback?code=x&state=y",
    "http://127.0.0.2/",
    "http://127.255.255.254/",
    "http://127.1:53682/callback",
    "http://0x7f.1:53682/callback",
    "http://2130706433:53682/callback",
    "http://017700000001:53682/callback",
    "http://127.0.0.1.:53682/callback",
    "http://127.0.0.1..:53682/callback",
    "http://0.0.0.0:53682/",
    "http://0:53682/",
    "http://[::1]:53682/callback",
    "http://[0:0:0:0:0:0:0:1]:53682/callback",
    "http://[::]:53682/",
    "http://[::ffff:127.0.0.1]:53682/callback",
    "http://[::ffff:0.0.0.0]:53682/",
    "http://[::127.0.0.1]:53682/callback",
    "http://user:pw@127.0.0.1:53682/callback",
  ];
  const elsewhere = [
    "https://localhost.example.org/",
    "https://127.0.0.1.example.org/",
    "https://notlocalhost/",
    "http://10.0.0.5:9000/bucket/file",
    "http://192.168.1.20/idp/authorize",
    "http://172.16.0.9/",
    "http://[fd00::1]/",
    "http://[::ffff:192.168.1.1]/",
    "https://login.microsoftonline.com/",
    "file:///etc/passwd",
    "nibloft-desktop://launcher/index.html",
    "not a url",
  ];

  it.each(loopback)("knows %s is this computer", (url) => expect(isLoopbackUrl(url)).toBe(true));
  it.each(elsewhere)("knows %s isn't", (url) => expect(isLoopbackUrl(url)).toBe(false));

  it("keeps redirects and sign-in hops away from it while the server is elsewhere", () => {
    for (const to of loopback) {
      expect(decideRedirect({ to, server }), to).toEqual({ action: "deny" });
      expect(decideNavigation({ from: idp, to, server }), to).toEqual({ action: "deny" });
    }
  });

  it("still opens a link to it from the server's pages in the browser", () => {
    const to = "http://localhost:8080/";
    expect(decideNavigation({ from: `${server}/page/1`, to, server })).toEqual({ action: "external", url: to });
  });

  it("leaves private networks alone: identity providers and buckets live there", () => {
    for (const to of ["http://10.0.0.5:9000/bucket/file", "http://192.168.1.20/idp/authorize", "http://[fd00::1]/"]) {
      expect(decideRedirect({ to, server }), to).toEqual({ action: "allow" });
      expect(decideNavigation({ from: idp, to, server }), to).toEqual({ action: "allow" });
    }
  });

  it("changes nothing for a server on this computer", () => {
    for (const local of ["http://127.0.0.1:3000", "http://localhost:3000", "http://[::1]:3000", "http://notes.localhost"]) {
      expect(decideRedirect({ to: "http://localhost:5556/authorize", server: local }), local).toEqual({ action: "allow" });
      expect(decideNavigation({ from: "http://localhost:5556/login", to: "http://127.0.0.1:9999/x", server: local }), local).toEqual({ action: "allow" });
    }
  });

  it("goes back to the server's start page after refusing, and to the picker if that happened moments ago", () => {
    const next = recoveryGate();
    expect(next(1000)).toBe("server");
    expect(next(1000 + RECOVERY_INTERVAL_MS - 1)).toBe("picker");
    expect(next(1000 + RECOVERY_INTERVAL_MS)).toBe("server");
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

  it("lets only the server's own frames open app windows, not an embed in a note", () => {
    const embed = "https://cdpn.example.io/pen/abc";
    expect(decideNewWindow({ opener, frame: embed, url: `${server}/page/2`, server })).toEqual({ action: "deny" });
    expect(decideNewWindow({ opener, frame: `${server}/page/1`, url: `${server}/page/2`, server })).toEqual({ action: "child" });
    // No referrer (the frame sends none): the page's own address decides.
    expect(decideNewWindow({ opener, frame: "", url: `${server}/page/2`, server })).toEqual({ action: "child" });
    // Links to other sites still open in the browser (at the gate's pace).
    expect(decideNewWindow({ opener, frame: embed, url: "https://example.org/", server }).action).toBe("external");
  });

  it("opens no more than a set number of app windows", () => {
    expect(decideNewWindow({ opener, url: `${server}/page/2`, server, children: MAX_CHILD_WINDOWS - 1 })).toEqual({ action: "child" });
    expect(decideNewWindow({ opener, url: `${server}/page/2`, server, children: MAX_CHILD_WINDOWS })).toEqual({ action: "deny" });
  });

  it("refuses blank, local and script windows, and anything from the picker", () => {
    for (const url of ["about:blank", "blob:https://notes.example.org/1", "data:text/html,x", "file:///etc/passwd", "javascript:1"]) {
      expect(decideNewWindow({ opener, url, server })).toEqual({ action: "deny" });
    }
    expect(decideNewWindow({ opener: LAUNCHER_URL, url: "https://example.org", server: null })).toEqual({ action: "deny" });
    expect(decideNewWindow({ opener: "about:blank", url: "https://example.org", server })).toEqual({ action: "deny" });
  });
});

describe("trying single sign-on from the settings", () => {
  const opener = `${server}/admin`;
  it.each([
    `${server}/api/auth/sso/start?next=/admin`,
    `${server}/api/auth/sso/start`,
    `${server}/api/auth/sso/start/`,
    `${server}/api/auth/%73so/start?next=/admin`,
  ])("goes to the browser: %s", (url) => {
    expect(decideNewWindow({ opener, url, server })).toEqual({ action: "external", url });
  });

  it("leaves other pages of the server in app windows", () => {
    expect(decideNewWindow({ opener, url: `${server}/api/auth/sso/callback`, server })).toEqual({ action: "child" });
    expect(decideNewWindow({ opener, url: `${server}/api/auth/sso/started`, server })).toEqual({ action: "child" });
    expect(decideNewWindow({ opener, url: `${server}/admin?x=/api/auth/sso/start`, server })).toEqual({ action: "child" });
  });

  it("is still refused to embeds", () => {
    expect(decideNewWindow({ opener, frame: "https://embed.example/", url: `${server}/api/auth/sso/start`, server })).toEqual({ action: "deny" });
  });
});

describe("links handed to the system", () => {
  it("go only while the window has the focus, at most once per interval", () => {
    const may = externalGate();
    expect(may(false, 0)).toBe(false);
    expect(may(true, 0)).toBe(true);
    expect(may(true, 1)).toBe(false);
    expect(may(true, EXTERNAL_INTERVAL_MS - 1)).toBe(false);
    expect(may(false, EXTERNAL_INTERVAL_MS)).toBe(false);
    expect(may(true, EXTERNAL_INTERVAL_MS)).toBe(true);
    // A refused attempt doesn't push the next allowed time back.
    expect(may(true, 2 * EXTERNAL_INTERVAL_MS)).toBe(true);
  });

  it("a page opening links in a loop gets one through per interval", () => {
    const may = externalGate();
    let opened = 0;
    for (let now = 0; now < 5 * EXTERNAL_INTERVAL_MS; now += 10) if (may(true, now)) opened++;
    expect(opened).toBe(5);
  });
});

describe("window titles", () => {
  it("name the server only on its own pages, and show any other site's address", () => {
    expect(windowTitle(`${server}/page/1`, server, "Home")).toBe("Home · Nibloft");
    expect(windowTitle(idp, server, "Home")).toBe("login.microsoftonline.com");
    expect(windowTitle("https://bucket.s3.example.net:8443/a.pdf", server, "Home")).toBe("bucket.s3.example.net:8443");
    expect(windowTitle(LAUNCHER_URL, null, null)).toBe("Nibloft");
    expect(windowTitle("about:blank", server, "Home")).toBe("Nibloft");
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
