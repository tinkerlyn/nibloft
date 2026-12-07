import { describe, expect, it } from "vitest";
import { activate, findProvider } from "../plugins/embed/client.js";

describe("embed frames", () => {
  it("embeds Google Maps from its HTTPS embed endpoint", () => {
    const url = "https://www.google.com/maps/embed?pb=map";
    expect(findProvider(url)).toMatchObject({ name: "Google Maps", src: url });
    expect(findProvider("http://www.google.com/maps/embed?pb=map")).toBeNull();
    expect(findProvider("https://www.google.com:8443/maps/embed?pb=map")).toBeNull();
    expect(findProvider("https://maps.example.org/?source=https://www.google.com/maps/embed")).toBeNull();
  });

  it("derives rendered frames from the saved link and uses a card for unsupported links", () => {
    let render;
    activate({
      locale: "en",
      React: { createElement: (type, props, ...children) => ({ type, props, children }) },
      registerBlock: (_name, component) => {
        render = component;
      },
    });
    const src = "https://media.example.org/frame";
    const content = (url) => render({ data: { kind: "frame", url, src, height: 900 }, editable: false }).children[0];
    expect(content("https://youtu.be/dQw4w9WgXcQ")).toMatchObject({
      type: "iframe",
      props: { src: "https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ", style: { aspectRatio: "16 / 9" } },
    });
    expect(content("https://media.example.org/watch").type).not.toBe("iframe");
    expect(render({ data: { kind: "link", url: "javascript:alert(1)" }, editable: false })).toBeNull();
  });
});
