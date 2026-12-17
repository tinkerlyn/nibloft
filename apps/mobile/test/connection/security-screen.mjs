import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";
import { openMyAccount } from "./account-entry.mjs";
import { httpsTransport } from "./fixture-transport.mjs";

const unavailable = "Connect to the server to use these controls. Any details shown are from the last connection.";
const signOut = "Sign out of this iPad";
const recoveryTitle = "Keep your unsent work?";
const discardTitle = "Discard unsent work";
const discardQuestion = "Permanently discard unsent work?";
const draftTitle = "Unsent security check edit";
const tokenName = "Simulator token";
const tokenField = 'id="security-new-api-token"';
const keyField = 'id="security-two-step-key"';
const recoveryField = 'id="security-recovery-codes"';
const label = (name) => `label=${JSON.stringify(name)}`;
const button = (name) => `role="button" ${label(name)}`;
// My account keeps its settings in sections: sessions, passkeys and two-step codes are under Security, tokens and agents under AI agents.
const security = "Sign-in and security";
const agents = "AI agents and API";

export async function checkSecurityScreen({ device, issuer, caPath, buildDir, runPhase }) {
  const folder = join(buildDir, "security-r02");
  mkdirSync(folder, { recursive: true });
  const appearances = ["light", "dark"];
  const requestedAppearance = process.env.NIBLOFT_IOS_SECURITY_APPEARANCE;
  assert(!requestedAppearance || appearances.includes(requestedAppearance), "Choose light or dark for NIBLOFT_IOS_SECURITY_APPEARANCE.");
  const modes = requestedAppearance ? [requestedAppearance] : appearances;
  const sessionsOnly = process.argv.includes("--sessions-only");
  const transport = httpsTransport(readFileSync(caPath));
  const read = async (path, method = "GET") => {
    const response = await transport({ url: `${issuer}/__connection_check/${path}`, method, headers: {} });
    assert.equal(response.status, 200);
    return JSON.parse(response.body);
  };
  const state = (offline) => (offline === undefined ? read("security-state") : read(`security-state?offline=${offline}`, "POST"));
  const names = [];
  const digests = new Set();
  const captures = {};
  const snapshot = () => device("snapshot", "-i", "--force-full");
  const wait = (name) => device("wait", label(name), "10000");
  const waitField = (field) => device("wait", field, "15000");
  const press = (name) => device("press", button(name));
  const pressAlert = (name, title = name) => {
    const tree = snapshot().split("\n");
    const heading = JSON.stringify(title);
    const start = tree.findIndex((line) => line.includes(`[group] ${heading}`) || line.includes(`[alert] ${heading}`));
    assert(start >= 0, `Missing the ${title} alert`);
    const ref = tree
      .slice(start + 1)
      .findLast((line) => line.includes(`[button] ${JSON.stringify(name)}`) || (name === title && line.includes("[button] [same label as parent]")))
      ?.match(/@e\d+(?:~s\d+)?/u)?.[0];
    assert(ref, `Missing accessibility label for ${name} in the alert`);
    device("press", ref);
  };
  const tap = (name) => device("press", label(name), "--settle");
  // The section list and the section are two scroll views side by side (or one after the other): scroll the section, the last one.
  const detailArea = () => {
    const areas = JSON.parse(device("snapshot", "--json")).data.nodes.filter((node) => node.kind === "scroll-area");
    assert(areas.length, "Missing the section's scroll view");
    return areas.at(-1).rect;
  };
  const fling = (direction, count = 1) => {
    const { x, y, width, height } = detailArea();
    const at = Math.round(x + width / 2);
    const near = Math.round(y + height * 0.8);
    const far = Math.round(y + height * 0.2);
    device("swipe", String(at), String(direction === "down" ? near : far), String(at), String(direction === "down" ? far : near), "--count", String(count));
  };
  const scrollTo = (name) => {
    for (let pass = 0; pass < 20 && !snapshot().includes(`"${name}"`); pass++) fling("down");
    const screen = snapshot();
    assert(screen.includes(`"${name}"`), `Could not scroll to ${name}. The screen shows:\n${screen}`);
  };
  const goTo = (name) => {
    fling("up", 6);
    scrollTo(name);
  };
  const capture = (name) => {
    const path = join(folder, name + ".png");
    device("screenshot", path);
    const digest = createHash("sha256").update(readFileSync(path)).digest("hex");
    if (digests.has(digest)) {
      rmSync(path);
      throw new Error(`The screenshot for ${name} duplicates another capture.`);
    }
    digests.add(digest);
    names.push(path);
  };
  const fill = (name, value) => {
    const field = snapshot()
      .split("\n")
      .find((line) => line.includes(`[text-field] "${name}"`))
      ?.match(/@e\d+(?:~s\d+)?/u)?.[0];
    assert(field, `Missing accessibility label for the ${name} field`);
    device("fill", field, value, "--settle");
  };
  // A narrow window or a very large text size shows the section list first: go back to it from an open section.
  const openSection = async (name) => {
    if (!snapshot().includes(`[button] ${JSON.stringify(name)}`)) press("Back");
    press(name);
    await setTimeout(500);
  };
  const start = async (expanded, section = security) => {
    const result = await runPhase({ phase: "security-settings", issuer, expanded });
    if (expanded === false) assert.equal(result.width, 580);
    captures[expanded === false ? "narrow" : "fullScreen"] = result.width;
    openMyAccount(device, { name: "Admin 0" });
    await openSection(section);
  };

  const queueDraft = async () => {
    const { recoveryPage: page } = await state();
    assert.equal(typeof page, "string");
    await read("preferences-mode?mode=hold", "POST");
    assert.equal((await runPhase({ phase: "security-queue", issuer, page, title: draftTitle })).queued, true);
    return page;
  };

  const browserResults = [];
  async function createToken(appearance) {
    const fillToken = () => {
      goTo("New token");
      tap("New token");
      wait("Name");
      fill("Name", tokenName);
      scrollTo("Personal space");
      tap("Personal space");
      scrollTo("Create the token");
      press("Create the token");
    };
    const before = await state();
    await openSection(agents);
    fillToken();
    let browserMode = "system-browser";
    async function confirmInBrowser() {
      const browser = snapshot();
      if (browser.includes("[alert]") && browser.includes('"Continue"')) press("Continue");
      wait("Confirm test account");
      device("press", label("Confirm test account"));
    }
    try {
      await setTimeout(1300);
      try {
        await confirmInBrowser();
      } catch (error) {
        const description = String(error.stderr || error.stdout || error.message);
        if (!description.includes("execution watchdog")) throw error;
        await setTimeout(2600);
        if ((await state()).browserApprovals === before.browserApprovals) await confirmInBrowser();
      }
      waitField(tokenField);
    } catch (error) {
      const reached = await state();
      const reason = String(error.stderr || error.stdout || error.message)
        .trim()
        .split("\n")[0];
      if (reached.tokens.includes(tokenName)) throw new Error(`The browser created the token but the value sheet could not be verified. ${reason}`);
      browserMode = "test-entry";
      console.log(`Simulator browser blocked at: ${reason}`);
      await read("expire-step-up", "POST");
      await runPhase({ phase: "security-step-up", issuer });
      await start(undefined, agents);
      fillToken();
      waitField(tokenField);
    }
    const created = await state();
    assert(created.tokens.includes(tokenName));
    if (browserMode === "system-browser") assert.equal(created.browserApprovals, before.browserApprovals + 1);
    browserResults.push(browserMode);
    wait("Copy Token");
    capture(`${appearance}-token-sheet`);
    if (appearance === "light") {
      await state(true);
      await setTimeout(2200);
      device("is", "visible", tokenField);
      await state(false);
    }
    press("Copy Token");
    wait("Copied");
    press("Done");
    device("wait", "absent", tokenField, "10000");
    goTo(`Revoke ${tokenName}`);
    tap(`Revoke ${tokenName}`);
    const alert = device("alert", "get");
    assert(alert.includes(tokenName) && alert.includes("This can't be undone"), "Revoke should name the token and explain the consequence");
    capture(`${appearance}-destructive-alert`);
    press("Revoke");
    device("wait", "absent", label(`Revoke ${tokenName}`), "10000");
    assert(!(await state()).tokens.includes(tokenName));
  }

  async function twoStep(appearance) {
    await openSection(security);
    goTo("Set up two-factor authentication");
    tap("Set up two-factor authentication");
    wait("Set up two-factor authentication");
    press("Set up two-factor authentication");
    waitField(keyField);
    wait("Copy Key");
    capture(`${appearance}-two-step-setup`);
    press("Copy Key");
    wait("Copied");
    const { code } = await read("totp-code");
    fill("Code", code);
    scrollTo("Turn on");
    press("Turn on");
    waitField(recoveryField);
    wait("Copy Codes");
    device("is", "absent", button("Done"));
    capture(`${appearance}-recovery-codes`);
    press("Copy Codes");
    wait("Copied");
    press("I saved them");
    device("wait", "absent", recoveryField, "10000");
    goTo("New recovery codes");
    tap("New recovery codes");
    pressAlert("New recovery codes");
    waitField(recoveryField);
    press("I saved them");
    device("wait", "absent", recoveryField, "10000");
    goTo("Turn off two-factor authentication");
    tap("Turn off two-factor authentication");
    pressAlert("Turn off two-factor authentication");
    wait("Set up two-factor authentication");
  }

  try {
    for (const [index, appearance] of modes.entries()) {
      if (index > 0) assert.equal((await runPhase({ phase: "security-store", issuer })).signedIn, true);
      device("settings", "appearance", appearance);
      device("settings", "text-size", "large");
      await start();
      if (!sessionsOnly) {
        await createToken(appearance);
        await twoStep(appearance);
        if ((await state()).devices.includes("Library iPad")) {
          await openSection(security);
          goTo("End session on Library iPad");
          tap("End session on Library iPad");
          assert(device("alert", "get").includes("Library iPad"));
          press("End Session");
          device("wait", "absent", label("End session on Library iPad"), "10000");
          assert(!(await state()).devices.includes("Library iPad"));
        }
        console.log(`Verified ${appearance} token and two-step controls.`);

        device("settings", "text-size", "accessibility-extra-extra-extra-large");
        await start(false, agents);
        scrollTo("New token");
        capture(`${appearance}-largest-text`);
        device("settings", "text-size", "large");
      }
      await queueDraft();
      await start();
      // A section loads when it is first opened. Open both while online, so that going offline keeps what they showed.
      await openSection(agents);
      await openSection(security);
      goTo("SESSIONS");
      const online = await state(true);
      wait(unavailable);
      assert.equal(snapshot().split(unavailable).length - 1, 1, "The offline notice should appear once");
      capture(`${appearance}-offline`);
      scrollTo(signOut);
      device("is", "exists", `enabled=true ${button(signOut)}`);
      if (online.devices.includes("Library iPad")) {
        scrollTo("End session on Library iPad");
        device("is", "exists", `enabled=false ${button("End session on Library iPad")}`);
      }
      for (const action of [
        "Open security settings in browser",
        "Remove Fixture passkey",
        "Set up two-factor authentication",
        "New token",
        "Disconnect Library agent",
      ]) {
        await openSection(["New token", "Disconnect Library agent"].includes(action) ? agents : security);
        goTo(action);
        device("is", "exists", `enabled=false ${button(action)}`);
      }
      assert.equal((await state()).securityWrites, online.securityWrites);
      await openSection(security);
      if (appearance === "dark") {
        goTo("SESSIONS");
        await state(false);
        device("wait", "absent", label(unavailable), "10000");
      }
      goTo(signOut);
      tap(signOut);
      assert(snapshot().includes("You'll need to sign in again to use this account here."));
      capture(`${appearance}-sign-out-alert`);
      pressAlert(signOut, "Sign out of this iPad?");
      wait(recoveryTitle);
      for (const choice of ["Export unsent work", discardTitle, "Decide later"]) wait(choice);
      capture(`${appearance}-unsent-work-choice`);
      if (appearance === "light") {
        press("Decide later");
        wait("This iPad was signed out.");
        press(recoveryTitle);
        wait("Export unsent work");
      }
      press(discardTitle);
      wait(discardQuestion);
      press(discardTitle);
      device("wait", "absent", label(discardQuestion), "10000");
      wait("This iPad was signed out.");
      wait("Sign in");
      capture(`${appearance}-signed-out`);
      await state(false);
      const ended = await runPhase({ phase: "security-end", issuer });
      assert.equal(ended.credentialRemoved, true);
      const afterSignOut = await state();
      assert(!afterSignOut.devices.includes("Simulator iPad"));
      assert.equal(afterSignOut.securityWrites, online.securityWrites + (appearance === "dark" ? 1 : 0));
      console.log(`Verified ${appearance} offline controls and local sign-out.`);
    }
    if (modes.includes("dark")) {
      device("settings", "appearance", "dark");
      assert.equal((await runPhase({ phase: "security-store", issuer })).signedIn, true);
      const page = await queueDraft();
      await start(undefined, agents);
      goTo("New token");
      await read("security-state?expire=true", "POST");
      wait("This iPad was signed out.");
      device("wait", button("Sign in again"), "15000");
      device("is", "absent", button("New token"));
      device("is", "absent", button("Set up two-factor authentication"));
      capture("dark-session-expired");
      const locked = await runPhase({ phase: "security-locked", issuer, page, title: draftTitle });
      assert.equal(locked.replicaRetained, true);
      assert.equal(locked.credentialRemoved, true);
      console.log("Verified session expiry kept the replica locked and offered sign-in.");
    }
    const result = {
      screenshots: names,
      widths: captures,
      browserResults,
      masksCredentials: true,
      unsentWorkChoice: modes,
      expiredSessionSignIn: modes.includes("dark"),
      offlineSignOut: modes.includes("light"),
      onlineSignOut: modes.includes("dark"),
    };
    const manifest = requestedAppearance ? `screenshots-${requestedAppearance}.json` : "screenshots.json";
    writeFileSync(join(folder, manifest), JSON.stringify(result, null, 2) + "\n");
    return result;
  } finally {
    await state(false);
    device("settings", "appearance", "light");
    device("settings", "text-size", "large");
  }
}
