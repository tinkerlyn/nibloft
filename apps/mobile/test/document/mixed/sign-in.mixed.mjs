import { once } from "node:events";
import { expect, inject, it, onTestFinished } from "vitest";
import { ADMIN, makeApp, setupAdmin } from "../../../../server/test/helpers.ts";
import { removeTestTempDir } from "../../../../../scripts/test-temp.mjs";
import { stopAll, within } from "./wait.mjs";
import { launchBrowser } from "./web.mjs";

/** A server with the web app, and a browser. The server is on plain HTTP at localhost, where a browser allows a service worker without a certificate. */
async function startApp() {
  const stack = [];
  onTestFinished(() => stopAll(stack.splice(0).reverse()));
  const app = await within(makeApp(undefined, { WEB_DIR: inject("mixedWebDir") }), "the server to start");
  stack.push({
    what: "the server",
    stop: async () => {
      app.server.closeAllConnections();
      await app.close();
      app.db.$client.close();
      await removeTestTempDir(app.config.dataDir);
    },
  });
  await setupAdmin(app);
  app.server.listen(0, "127.0.0.1");
  await once(app.server, "listening");
  const launched = await launchBrowser();
  stack.push({ what: "the browser", stop: () => launched.close() });
  return async (options) => {
    const context = await within(launched.browser.newContext({ baseURL: `http://localhost:${app.server.address().port}`, ...options }), "a new browser profile");
    context.setDefaultTimeout(20_000);
    return context;
  };
}

/**
 * Not about the Document editor: the web app's sign-in with its real service worker, which only a browser runs. It
 * lives here because this harness has the repository's only real browser and web build. Every other test here blocks
 * the worker.
 */
it("opens the app after signing in, in a browser whose service worker has just been installed", async () => {
  const profile = await startApp();
  for (const path of ["/", "/no/such/place"]) {
    const context = await profile();
    const page = await context.newPage();
    await page.goto(path);
    const password = page.locator("input[type=password]");
    await password.waitFor();
    // As the app does once it has loaded (main.tsx). This harness's build, made under Vitest, leaves that out.
    await page.evaluate(() => navigator.serviceWorker.register("/sw.js").then(() => undefined));
    await page.waitForFunction(() => navigator.serviceWorker.controller);

    await page.locator("input[type=email]").fill(ADMIN.email);
    await password.fill(ADMIN.password);
    await page.locator("form button[type=submit]").click();
    await password.waitFor({ state: "detached" });
    await page.locator("aside").first().waitFor();
    expect(new URL(page.url()).pathname, path).not.toBe("/login");
    await context.close();
  }
});

it("goes to the start page once after signing in at an address that does not exist", async () => {
  const profile = await startApp();
  // A second redirect to the address asked for, crossing the one to the start page, left the window blank now and then.
  // Whether it did is a matter of milliseconds, so the way there is looked at too.
  const ways = await Promise.all(
    [1, 2, 4, 8].map(async (slow) => {
      const context = await profile({ serviceWorkers: "block" });
      const page = await context.newPage();
      await page.goto("/no/such/place");
      await page.locator("input[type=password]").waitFor();
      await page.evaluate(() => {
        window.way = [];
        const replace = history.replaceState;
        history.replaceState = function (state, title, url) {
          // Development runs each effect twice.
          if (window.way.at(-1) !== url) window.way.push(url);
          return replace.call(this, state, title, url);
        };
      });
      await (await context.newCDPSession(page)).send("Emulation.setCPUThrottlingRate", { rate: slow });
      await page.locator("input[type=email]").fill(ADMIN.email);
      await page.locator("input[type=password]").fill(ADMIN.password);
      await page.locator("form button[type=submit]").click();
      const opened = await page.locator("aside").first().waitFor().then(() => true, () => false);
      // Time for a redirect that comes late.
      await page.waitForTimeout(1_000);
      const way = await page.evaluate(() => window.way);
      await context.close();
      return { slow, opened, way };
    }),
  );
  expect(ways).toEqual([1, 2, 4, 8].map((slow) => ({ slow, opened: true, way: ["/no/such/place", "/"] })));
});
