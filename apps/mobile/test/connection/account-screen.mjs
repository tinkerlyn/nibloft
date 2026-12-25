import assert from "node:assert/strict";
import { readFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";
import { openMyAccount, openSidebar } from "./account-entry.mjs";
import { httpsTransport } from "./fixture-transport.mjs";

export async function checkAccountScreen({ device, bundleId, issuers, caPath, buildDir, fixtureScheme }) {
  const screenshots = join(buildDir, "account-screen");
  mkdirSync(screenshots, { recursive: true });
  const image = (name) => device("screenshot", join(screenshots, name));
  const snapshot = () => device("snapshot", "-i", "--force-full");
  const find = (label) =>
    snapshot()
      .split("\n")
      .find((line) => line.includes(`"${label}"`))
      ?.match(/@e\d+(?:~s\d+)?/)?.[0];
  const tap = (label) => {
    let ref = find(label);
    if (!ref) {
      device("scroll", "down", "--until", `label=${JSON.stringify(label)}`, "--max-passes", "6");
      ref = find(label);
    }
    assert(ref, `Could not find ${label}`);
    device("press", ref, "--settle");
  };
  // The choices of an open picker are a menu: the interactive snapshot leaves them out, the full one lists them.
  const choose = async (label) => {
    // The menu is still opening for a moment: its items have no resting position yet.
    for (let attempt = 1; ; attempt++) {
      await setTimeout(500);
      const ref = device("snapshot")
        .split("\n")
        .find((entry) => entry.includes(`[button] ${JSON.stringify(label)}`))
        ?.match(/@e\d+(?:~s\d+)?/)?.[0];
      assert(ref, `Could not find the ${label} choice`);
      try {
        return device("press", ref, "--settle");
      } catch (error) {
        if (attempt === 4) throw error;
      }
    }
  };
  // A picker is a button that shows its current value; its choices appear when it is pressed.
  const openPicker = (label = undefined) => {
    const line = snapshot()
      .split("\n")
      .find((entry) => (label ? entry.includes(`[button] ${JSON.stringify(label)} [value:`) : /\[button\] "[^"]*" \[value:"Admin \d · /.test(entry)));
    const ref = line?.match(/@e\d+(?:~s\d+)?/)?.[0];
    assert(ref, `Could not find the ${label ?? "account"} picker`);
    device("press", ref, "--settle");
  };
  const requireText = (pattern) => assert.match(snapshot(), pattern);
  const settingsArgs = ["--relaunch", '--launch-args=--nibloft-connection-check={"phase":"settings"}'];
  const request = httpsTransport(readFileSync(caPath));
  const readServer = async (issuer, path) => {
    const response = await request({ url: `${issuer}${path}`, method: "GET" });
    assert.equal(response.status, 200);
    return JSON.parse(response.body);
  };
  const mode = async (value) => {
    const response = await request({
      url: `${issuers[0]}/__connection_check/preferences-mode?mode=${value}`,
      method: "POST",
    });
    assert.equal(response.status, 200);
  };
  const resetSettings = () => {
    device("settings", "appearance", "light");
    device("settings", "text-size", "large");
  };

  assert.equal((await readServer(issuers[0], "/api/mobile/discovery")).contractVersion, 2);
  resetSettings();
  // In landscape the device tool takes the sidebar's footer for covered and refuses to press the account button.
  device("orientation", "portrait");
  try {
    device("open", bundleId, ...settingsArgs);
    // A previous interrupted run can leave the simulator's URL confirmation in front.
    if (snapshot().includes('[alert] "Open in')) {
      device("alert", "dismiss");
      device("open", bundleId, ...settingsArgs);
    }
    openSidebar(device, { name: "Admin 0" });
    requireText(/Admin 0, My account/);
    image("01-home-account.png");
    openMyAccount(device, { name: "Admin 0" });
    // My account lists its sections beside the chosen one; Language is not the first.
    tap("Language");
    openPicker("Language");
    await choose("Deutsch");
    requireText(/Mein Konto/);
    const cutoff = Date.now() + 8_000;
    const remoteLocale = async (issuer) => (await readServer(issuer, "/__connection_check/preferences-state")).locale;
    let locale = await remoteLocale(issuers[0]);
    while (locale !== "de" && Date.now() < cutoff) {
      await setTimeout(100);
      locale = await remoteLocale(issuers[0]);
    }
    assert.equal(locale, "de", "A's language change reached the contract v2 server");
    assert.equal(await remoteLocale(issuers[1]), "en");
    // The account picker sits above the section list and shows the active account as its value.
    openPicker();
    await choose(`Admin 1 · ${issuers[1]}`);
    requireText(/My account/);
    openPicker();
    await choose(`Admin 0 · ${issuers[0]}`);
    requireText(/Mein Konto/);

    device("open", bundleId, ...settingsArgs);
    openSidebar(device, { name: "Admin 0", myAccount: "Mein Konto" });
    requireText(/Admin 0, Mein Konto/);
    device("open", bundleId, `${fixtureScheme}account`);
    const linked = snapshot();
    if (linked.includes('[alert] "Open in')) device("alert", "accept");
    device("wait", 'label="Mein Konto"', "8000");
    requireText(/\[text\] "Mein Konto"/);
    image("02-account-deep-link.png");

    tap("Darstellung");
    tap("Dunkel");
    requireText(/Dunkel/);
    image("03-manual-dark-status-bar.png");

    device("settings", "text-size", "accessibility-extra-extra-extra-large");
    device("open", bundleId, ...settingsArgs);
    openMyAccount(device, { name: "Admin 0", myAccount: "Mein Konto" });
    requireText(/\[text\] "Mein Konto"/);
    image("04-largest-text-size.png");
    device("settings", "text-size", "large");
    device("open", bundleId, ...settingsArgs);
    openMyAccount(device, { name: "Admin 0", myAccount: "Mein Konto" });

    await mode("conflict");
    tap("Sprache");
    openPicker("Sprache");
    await choose("Español");
    device("scroll", "down", "--until", 'label="„Sprache“ wurde auf dem Server geändert."', "--max-passes", "6");
    requireText(/Sprache.*wurde auf dem Server geändert/);
    image("05-field-conflict.png");
    await mode("park");
    openPicker("Sprache");
    await choose("English");
    device("scroll", "down", "--until", 'label="Retry Language"', "--max-passes", "6");
    requireText(/Language was not saved on this server/);
    image("06-parked-command.png");
    return { localeSwitchAndIsolation: true, serverLocalePersisted: true, relaunch: true, accountDeepLink: true, screenshots };
  } finally {
    resetSettings();
    await mode("");
  }
}
