import { Children, isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { setAppName, t, type DesktopUpdateState, type DesktopUpdateStatus, type NibloftDesktopBridge } from "@nibloft/shared";
import { DesktopUpdateNoticeView, desktopUpdateNotice } from "../src/components/DesktopUpdateNotice";
import { installDesktopUpdate, isDesktopApp, watchDesktopUpdate } from "../src/lib/desktop";

function state(status: DesktopUpdateStatus, extra: Partial<DesktopUpdateState> = {}): DesktopUpdateState {
  return { status, channel: "latest", currentVersion: "0.2.0", availableVersion: "0.3.0", downloadPercent: null, message: null, downloadUrl: null, checkedAt: null, ...extra };
}

describe("what the desktop update notice shows", () => {
  it("shows the download, with its percentage while downloading", () => {
    expect(desktopUpdateNotice(state("downloading", { downloadPercent: 42 }), false)).toEqual({ kind: "downloading", version: "0.3.0", percent: 42 });
    expect(desktopUpdateNotice(state("available"), false)).toEqual({ kind: "downloading", version: "0.3.0", percent: null });
  });

  it("offers the restart once downloaded, even for a notice dismissed before", () => {
    expect(desktopUpdateNotice(state("downloaded"), false)).toEqual({ kind: "downloaded", version: "0.3.0" });
    expect(desktopUpdateNotice(state("downloaded"), true)).toEqual({ kind: "downloaded", version: "0.3.0" });
  });

  it("offers the manual download, unless dismissed or without a link", () => {
    const manual = state("manual", { downloadUrl: "https://example.com/nibloft.dmg" });
    expect(desktopUpdateNotice(manual, false)).toEqual({ kind: "manual", version: "0.3.0", downloadUrl: "https://example.com/nibloft.dmg" });
    expect(desktopUpdateNotice(manual, true)).toBeNull();
    expect(desktopUpdateNotice(state("manual"), false)).toBeNull();
  });

  it.each(["disabled", "idle", "checking", "up-to-date", "error"] as const)("shows nothing for %s", (status) => {
    expect(desktopUpdateNotice(state(status, { message: "Something", downloadUrl: "https://example.com" }), false)).toBeNull();
  });

  it("shows nothing outside the desktop app, or without a version", () => {
    expect(desktopUpdateNotice(undefined, false)).toBeNull();
    expect(desktopUpdateNotice(state("downloaded", { availableVersion: null }), false)).toBeNull();
  });
});

function bridge(initial: DesktopUpdateState) {
  let listener: ((next: DesktopUpdateState) => void) | undefined;
  const stop = vi.fn();
  const fake = {
    platform: "linux",
    appVersion: "0.2.0",
    getUpdateState: vi.fn(async () => initial),
    onUpdateState: vi.fn((next: (state: DesktopUpdateState) => void) => {
      listener = next;
      return stop;
    }),
    checkForUpdate: vi.fn(),
    downloadUpdate: vi.fn(),
    installUpdate: vi.fn(async () => {}),
  } as unknown as NibloftDesktopBridge;
  return { fake, stop, push: (next: DesktopUpdateState) => listener?.(next) };
}

describe("the desktop app's bridge", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("is not there in a plain browser", () => {
    vi.stubGlobal("window", {});
    const seen = vi.fn();
    expect(isDesktopApp()).toBe(false);
    watchDesktopUpdate(seen)();
    expect(seen).not.toHaveBeenCalled();
  });

  it("gives the initial state, then every pushed one, and stops listening", async () => {
    const { fake, stop, push } = bridge(state("idle"));
    vi.stubGlobal("window", { nibloftDesktop: fake });
    const seen: DesktopUpdateStatus[] = [];
    const unwatch = watchDesktopUpdate((next) => seen.push(next.status));
    expect(isDesktopApp()).toBe(true);
    expect(fake.onUpdateState).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(seen).toEqual(["idle"]));
    push(state("downloaded"));
    expect(seen).toEqual(["idle", "downloaded"]);
    unwatch();
    expect(stop).toHaveBeenCalledTimes(1);
    push(state("error"));
    expect(seen).toEqual(["idle", "downloaded"]);
  });

  it("prefers a pushed state to a late answer, and ignores one after unmounting", async () => {
    const { fake, push } = bridge(state("idle"));
    vi.stubGlobal("window", { nibloftDesktop: fake });
    const seen: DesktopUpdateStatus[] = [];
    watchDesktopUpdate((next) => seen.push(next.status));
    push(state("downloading"));
    await Promise.resolve();
    expect(seen).toEqual(["downloading"]);
    const late: DesktopUpdateStatus[] = [];
    watchDesktopUpdate((next) => late.push(next.status))();
    await Promise.resolve();
    expect(late).toEqual([]);
  });

  it("installs through the bridge", async () => {
    const { fake } = bridge(state("downloaded"));
    vi.stubGlobal("window", { nibloftDesktop: fake });
    await installDesktopUpdate();
    expect(fake.installUpdate).toHaveBeenCalledTimes(1);
  });
});

/** The first element of a rendered tree (the function components are called, not rendered) matching `test`. */
function find(node: ReactNode, test: (element: ReactElement<Record<string, unknown>>) => boolean): ReactElement<Record<string, unknown>> | undefined {
  if (!isValidElement<Record<string, unknown>>(node)) return undefined;
  if (test(node)) return node;
  for (const child of Children.toArray(node.props.children as ReactNode)) {
    const found = find(child, test);
    if (found) return found;
  }
  return undefined;
}

describe("the desktop update notice", () => {
  it("restarts through its button, which is off while it runs", () => {
    const restart = vi.fn();
    const tree = DesktopUpdateNoticeView({ notice: { kind: "downloaded", version: "0.3.0" }, restart, dismiss: vi.fn() });
    const button = find(tree, (e) => e.type === "button");
    (button?.props.onClick as () => void)();
    expect(restart).toHaveBeenCalledTimes(1);
    const html = (props: { busy?: boolean; failed?: boolean }) =>
      renderToStaticMarkup(<DesktopUpdateNoticeView notice={{ kind: "downloaded", version: "0.3.0" }} restart={restart} dismiss={vi.fn()} {...props} />);
    expect(html({})).toContain("Nibloft 0.3.0 is ready");
    expect(html({})).toContain("Restart to update");
    expect(html({})).not.toContain(" disabled=");
    expect(html({ busy: true })).toContain(" disabled=");
    expect(html({ failed: true })).toContain("Try again.");
  });

  it("links to the download and can be dismissed", () => {
    const dismiss = vi.fn();
    const notice = { kind: "manual", version: "0.3.0", downloadUrl: "https://example.com/nibloft.dmg" } as const;
    const html = renderToStaticMarkup(<DesktopUpdateNoticeView notice={notice} restart={vi.fn()} dismiss={dismiss} />);
    expect(html).toContain('href="https://example.com/nibloft.dmg"');
    expect(html).toContain('target="_blank"');
    expect(html).toContain('rel="noreferrer"');
    expect(html).toContain("Nibloft 0.3.0 is available");
    const close = find(DesktopUpdateNoticeView({ notice, restart: vi.fn(), dismiss }), (e) => e.type === "button");
    (close?.props.onClick as () => void)();
    expect(dismiss).toHaveBeenCalledTimes(1);
  });

  it("shows the progress, without a button", () => {
    const html = renderToStaticMarkup(<DesktopUpdateNoticeView notice={{ kind: "downloading", version: "0.3.0", percent: 42 }} restart={vi.fn()} dismiss={vi.fn()} />);
    expect(html).toContain("Downloading Nibloft 0.3.0…");
    expect(html).toContain("42%");
    expect(html).not.toContain("<button");
  });

  it("keeps the software's name on an instance renamed by its administrator", () => {
    setAppName("Acme Notes");
    try {
      for (const key of ["update.desktopDownloading", "update.desktopReady", "update.available"] as const) expect(t(key, { version: "0.3.0" })).toContain("Nibloft");
    } finally {
      setAppName(null);
    }
  });
});
