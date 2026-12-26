import fs from "node:fs";
import { beforeEach, expect, it, vi } from "vitest";
import { embedFor, type EmbedProvider } from "../src/plugins/embeds";

vi.mock("../src/lib/session", () => ({}));
vi.mock("../src/lib/branding", () => ({ brandingNow: () => ({ peertubeOrigins: ["https://framatube.org"] }) }));

const builtin = JSON.parse(fs.readFileSync(new URL("../../server/plugins/embed/manifest.json", import.meta.url), "utf8")).embeds as EmbedProvider[];
let providers = builtin;
const find = (url: string) => embedFor(url, providers);

beforeEach(() => {
  vi.stubGlobal("location", new URL("https://notes.example.org/page/1"));
  providers = builtin;
});

const tube = "https://www.youtube-nocookie.com/embed";
const spotify = "https://open.spotify.com/embed";
const id = "4uLU6hMCjMI75M1A2tKUQC";
const figma = "https://www.figma.com/design/AbC123/My-file?node-id=1";

// What the plugin's former list of regular expressions gave for each address (null: a link card), and what is given now when it differs.
it.each<[string, string | null, number?, string?]>([
  ["https://www.youtube.com/watch?v=dQw4w9WgXcQ", `${tube}/dQw4w9WgXcQ`],
  ["https://youtu.be/dQw4w9WgXcQ?t=90", `${tube}/dQw4w9WgXcQ`, undefined, `${tube}/dQw4w9WgXcQ?start=90`],
  ["https://m.youtube.com/shorts/abcDEF12345", `${tube}/abcDEF12345`],
  ["https://www.youtube.com/live/abcDEF12345", `${tube}/abcDEF12345`],
  ["https://vimeo.com/76979871", "https://player.vimeo.com/video/76979871"],
  ["https://vimeo.com/76979871/abcdef1234", "https://player.vimeo.com/video/76979871", undefined, "https://player.vimeo.com/video/76979871?h=abcdef1234"],
  ["https://vimeo.com/channels/staffpicks/76979871", null, undefined, "https://player.vimeo.com/video/76979871"],
  ["https://player.vimeo.com/video/76979871", "https://player.vimeo.com/video/76979871"],
  ["https://www.dailymotion.com/video/x8abc12", "https://www.dailymotion.com/embed/video/x8abc12"],
  ["https://dai.ly/x8abc12", "https://www.dailymotion.com/embed/video/x8abc12"],
  [`https://open.spotify.com/track/${id}?si=x`, `${spotify}/track/${id}`, 152],
  [`https://open.spotify.com/intl-fr/album/${id}`, `${spotify}/album/${id}`, 352],
  ["https://dai.ly/x8abc12/", "https://www.dailymotion.com/embed/video/x8abc12"],
  ["https://youtu.be/dQw4w9WgXcQ&feature=share", `${tube}/dQw4w9WgXcQ`],
  ["https://www.youtube.com/watch?v=dQw4w9WgXcQ?t=90", `${tube}/dQw4w9WgXcQ`, undefined, `${tube}/dQw4w9WgXcQ?start=90`],
  ["https://www.loom.com/share/0123abcd4567ef", "https://www.loom.com/embed/0123abcd4567ef"],
  [figma, `https://www.figma.com/embed?embed_host=nibloft&url=${encodeURIComponent(figma)}`],
  ["https://www.google.com/maps/embed?pb=map", "https://www.google.com/maps/embed?pb=map", 400],
  ["https://maps.google.com/maps/embed?pb=map", "https://maps.google.com/maps/embed?pb=map", 400],
  ["http://www.google.com/maps/embed?pb=map", null],
  ["https://www.google.com:8443/maps/embed?pb=map", null],
  ["https://www.google.com/maps/embedded?x=1", null],
  ["https://codepen.io/team/pen/abcDEF", "https://codepen.io/team/embed/abcDEF?default-tab=result", 400],
  ["https://maps.example.org/?source=https://www.google.com/maps/embed", null],
  ["https://example.org/a", null],
  ["https://www.twitch.tv/videos/123456", null, undefined, "https://player.twitch.tv/?parent=notes.example.org&video=v123456"],
  ["https://drive.google.com/file/d/abc_1/view", null, undefined, "https://drive.google.com/file/d/abc_1/preview"],
  ["https://framatube.org/w/abcdefgh1", null, undefined, "https://framatube.org/videos/embed/abcdefgh1"],
])("shows %s as the former list did, or better", (url, former, height, now) => {
  const embed = find(url);
  expect(embed?.src ?? null).toBe(now ?? former);
  expect(embed?.height).toBe(height);
});

it("reads parts of the path and of the query, whole and in their place", () => {
  providers = [
    {
      name: "Demo",
      match: ["demo.example/watch?v={id}", "demo.example/*/{kind:a|b}/{id}"],
      src: "https://play.demo.example/{id}",
      origins: ["https://play.demo.example"],
    },
  ];
  expect(find("https://demo.example/watch?x=1&v=abc")?.src).toBe("https://play.demo.example/abc");
  expect(find("https://demo.example/u/b/abc/more#there")?.src).toBe("https://play.demo.example/abc");
  for (const url of [
    "https://demo.example/watch",
    "https://demo.example/u/c/abc",
    "https://demo.example/u/a",
    "https://demo.example/u/a/x%2F..%2Fy",
    "https://demo.example/watch?v=..",
    "https://demo.example/watch?v=x%22%20onload",
    "https://demo.example:444/watch?v=abc",
    "https://demo.example.evil.example/watch?v=abc",
    "https://me@demo.example/watch?v=abc",
    "javascript:demo.example/watch?v=abc",
    "demo",
  ])
    expect(find(url), url).toBeNull();
});

it("never frames this site, nor an origin the provider didn't declare", () => {
  const site = (host: string, origin: string): EmbedProvider => ({ name: host, match: [host], origins: [origin] });
  providers = [site("notes.example.org", "https://notes.example.org"), site("a.example", "https://b.example"), site("ok.example", "https://ok.example")];
  expect(find("https://notes.example.org/page/2")).toBeNull();
  expect(find("https://a.example/x")).toBeNull();
  expect(find("https://ok.example/d/1?from=now")?.src).toBe("https://ok.example/d/1?from=now");
});

it("checks again what goes in the frame, whatever the server sent", () => {
  const provider = { name: "x", match: ["a.example"], origins: ["https://a.example", "null", "http://a.example"] };
  for (const src of ["javascript:alert(1)", "data:text/html,x", "http://a.example/", "blob:https://a.example/1", "https://b.example/"]) {
    providers = [{ ...provider, src }];
    expect(find("https://a.example/"), src).toBeNull();
  }
  providers = [{ ...provider, permissions: ["camera", "geolocation", "camera; geolocation"] }];
  expect(find("https://a.example/")?.permissions).toEqual(["camera"]);
});
