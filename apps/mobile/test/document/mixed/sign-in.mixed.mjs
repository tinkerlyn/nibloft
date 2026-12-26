import { once } from "node:events";
import { expect, inject, it, onTestFinished } from "vitest";
import { ADMIN, makeApp, setupAdmin } from "../../../../server/test/helpers.ts";
import { removeTestTempDir } from "../../../../../scripts/test-temp.mjs";
import { stopAll, within } from "./wait.mjs";
import { launchBrowser } from "./web.mjs";

/**
 * Not about the Document editor: the web app's sign-in with its real service worker, which only a browser runs. It
 * lives here because this harness has the repository's only real browser and web build. Every other test here blocks
 * the worker. The server is on plain HTTP at localhost, where a browser allows a worker without a certificate.
 */
it("opens the app after signing in, in a browser whose service worker has just been installed", async () => {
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
  for (const path of ["/", "/no/such/place"]) {
    const context = await within(launched.browser.newContext({ baseURL: `http://localhost:${app.server.address().port}` }), "a new browser profile");
    context.setDefaultTimeout(20_000);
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
