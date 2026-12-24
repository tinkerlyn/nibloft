import { expect, it } from "vitest";
import { limited, stopAll, waitUntil, within } from "./wait.mjs";

// The harness's own limits: a call that never answers ends in an error that names it.

const never = () => new Promise(() => undefined);

it("a call that never answers fails with its name, on a page, its keyboard, its locators and their locators", async () => {
  const locator = { first: () => locator, click: never, label: "a locator" };
  const page = limited({ evaluate: never, url: () => "about:blank", locator: () => locator, keyboard: { type: never } }, "the browser's page", {
    deep: ["keyboard"],
    chained: true,
    limit: 20,
  });
  await expect(page.evaluate()).rejects.toThrow("No answer within 20 ms: the browser's page.evaluate()");
  await expect(page.keyboard.type("x")).rejects.toThrow("No answer within 20 ms: the browser's page.keyboard.type()");
  await expect(page.locator("li").first().click()).rejects.toThrow("No answer within 20 ms: the browser's page.locator().first().click()");
  expect(page.url()).toBe("about:blank");
  expect(page.locator("li").label).toBe("a locator");
  expect(await within(Promise.resolve("answer"), "an answer", 20)).toBe("answer");
});

it("a wait whose check never answers fails with what it waited for", async () => {
  const waiting = waitUntil(never, { what: "the page", timeout: 20, least: 20 });
  await expect(waiting).rejects.toThrow("Timed out after 20 ms waiting for the page. Last: Error: No answer within 20 ms: one check of the page");
});

it("stops everything a test started, also behind what fails or never answers, and names those", async () => {
  const stopped = [];
  const started = [
    { stop: () => stopped.push("one"), what: "one" },
    { stop: never, what: "the browser" },
    {
      stop: () => {
        throw new Error("The server is gone");
      },
      what: "the server",
    },
    { stop: async () => stopped.push("four"), what: "four" },
  ];
  await expect(stopAll(started, 20)).rejects.toThrow("No answer within 20 ms: the browser to stop, after the test; The server is gone");
  expect(stopped).toEqual(["one", "four"]);
});
