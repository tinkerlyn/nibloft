import fs from "node:fs";
import { describe, expect, it } from "vitest";
import { activate } from "../plugins/embed/client.js";
import { readEmbeds, readSites } from "../src/embeds.ts";

const miro = { id: "miro", name: "Miro", match: ["miro.com/app/board/{id}"], src: "https://miro.com/app/live-embed/{id}/", origins: ["https://miro.com"] };
const refusal = (entry) => {
  const warnings = [];
  expect(readEmbeds([entry, miro], (message) => warnings.push(message))).toEqual([miro]);
  return warnings.join("\n");
};

describe("embed providers of a manifest", () => {
  it("accepts the built-in ones", () => {
    const { embeds } = JSON.parse(fs.readFileSync(new URL("../plugins/embed/manifest.json", import.meta.url), "utf8"));
    expect(readEmbeds(embeds, (message) => expect.fail(message))).toEqual(embeds);
  });

  it.each([
    ["a player on an origin it doesn't declare", { src: "https://evil.example/{id}" }, "origins"],
    ["a host taken from the address", { src: "https://{id}.miro.com/" }, "src"],
    ["a player over http", { src: "http://miro.com/{id}" }, "src"],
    ["a script address", { src: "javascript:alert(1)" }, "src"],
    ["an attribute in the player's address", { src: 'https://miro.com/{id}" onload="alert(1)' }, "src"],
    ["credentials in the player's address", { src: "https://miro.com@evil.example/{id}" }, "src"],
    ["a name that isn't in every pattern", { match: ["miro.com/app/board/{id}", "miro.com/b/{board}"] }, "{id}"],
    ["a regular expression", { match: ["miro\\.com/(a+)+$"] }, "match.0"],
    ["a wildcard host", { match: ["*.miro.com/app/board/{id}"] }, "match.0"],
    ["a whole address as a pattern", { match: ["https://miro.com/app/board/{id}"] }, "match.0"],
    ["an address shown as it is, on another origin", { src: undefined, origins: ["https://www.miro.com"] }, "origins"],
    ["an origin with a wildcard", { origins: ["https://*.miro.com"] }, "origins.0"],
    ["no origin", { origins: [] }, "origins"],
    ["a permission outside the list", { permissions: ["geolocation"] }, "permissions.0"],
    ["a sandbox of its own", { sandbox: "allow-top-navigation" }, "sandbox"],
    ["a ratio with more in it", { ratio: "16/9;position:fixed" }, "ratio"],
  ])("refuses %s, and keeps the others", (_name, change, reason) => {
    const warning = refusal({ ...miro, ...change });
    expect(warning).toContain('embed provider "miro" refused');
    expect(warning).toContain(reason);
  });

  it("refuses what isn't a provider at all", () => {
    expect(refusal(null)).toContain("embed provider 0 refused");
    expect(readEmbeds({ miro }, () => {})).toEqual([]);
    expect(readEmbeds(undefined, () => expect.fail())).toEqual([]);
  });

  it("checks patterns and addresses in no time, whatever they hold", () => {
    const long = `miro.com/${"{a:b|".repeat(39)}`;
    const start = performance.now();
    expect(refusal({ ...miro, match: [long], src: `https://miro.com/${"{a".repeat(240)}` })).toContain("match.0");
    expect(performance.now() - start).toBeLessThan(200);
  });
});

it("allows exact https origins as sites, never this server", () => {
  const read = (text) => readSites(text, "https://notes.example.org");
  expect(read(" https://grafana.example.org\nhttps://tools.example.org:8443/ https://GRAFANA.example.org")).toEqual([
    "https://grafana.example.org",
    "https://tools.example.org:8443",
  ]);
  expect(read("")).toEqual([]);
  for (const bad of [
    "http://a.example",
    "a.example",
    "https://a.example/d",
    "https://a.example?x",
    "https://a.example#x",
    "https://*.a.example",
    "https://%2a.a.example",
    "https://u:p@a.example",
    "https://a.example;",
    "https://",
    "https://notes.example.org",
  ])
    expect(read(bad), bad).toEqual([null]);
});

describe("embed frames", () => {
  it("draws the frame of the saved link, and a card when no provider knows it", () => {
    let render;
    activate({
      locale: "en",
      React: { createElement: (type, props, ...children) => ({ type, props, children }) },
      registerBlock: (_name, component) => {
        render = component;
      },
    });
    const embed = { name: "Meet", src: "https://meet.example.org/a", ratio: "4/3", permissions: ["camera"] };
    const findEmbed = (url) => (url === "https://meet.example.org/a" ? embed : null);
    const data = (url) => ({ kind: "frame", url, src: "https://media.example.org/frame", height: 900 });
    const content = (url) => render({ data: data(url), editable: false, findEmbed }).children[0];
    expect(content("https://meet.example.org/a")).toMatchObject({
      type: "iframe",
      props: {
        src: embed.src,
        title: "Meet",
        allow: "autoplay; clipboard-write; encrypted-media; fullscreen; picture-in-picture; camera",
        sandbox: "allow-scripts allow-same-origin allow-popups allow-presentation allow-forms",
        style: { aspectRatio: "4/3" },
      },
    });
    expect(content("https://media.example.org/watch").type).not.toBe("iframe");
    expect(render({ data: data("https://meet.example.org/a"), editable: false }).children[0].type).not.toBe("iframe");
    expect(render({ data: { kind: "link", url: "javascript:alert(1)" }, editable: false, findEmbed })).toBeNull();
  });
});
