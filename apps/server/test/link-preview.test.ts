import { describe, expect, it } from "vitest";
import type { LinkPreview } from "@nibloft/shared";
import { extractLinkMeta, fetchLinkPreview } from "../src/link-preview.js";

const read = (html: string) => extractLinkMeta(html, new URL("https://www.example.com/blog/post"));
/** What a page with nothing to read gives. */
const NOTHING: LinkPreview = {
  url: "https://www.example.com/blog/post",
  title: "example.com",
  description: "",
  image: null,
  icon: "https://www.example.com/favicon.ico",
  site: "example.com",
};

describe("previews read from the markup of real sites", () => {
  it.each<[string, string, Partial<LinkPreview>]>([
    ["nothing", "", {}],
    ["a title alone", "<!doctype html><html><head><title>Hello</title></head>", { title: "Hello" }],
    [
      "a title with attributes, lines and entities",
      '<TITLE data-rh="true">\n  Tom &amp; Jerry&#39;s\n  day &#x2014; 1 &lt; 2\n</TITLE>',
      { title: "Tom & Jerry's day — 1 < 2" },
    ],
    ["property before content", '<meta property="og:title" content="A"><meta property="og:description" content="B">', { title: "A", description: "B" }],
    ["content before property", '<meta content="A" property="og:title"><meta content="B" name="description">', { title: "A", description: "B" }],
    ["single quotes", "<meta property='og:title' content='Say \"hi\"'>", { title: 'Say "hi"' }],
    ["double quotes around an apostrophe", `<meta property="og:title" content="It's here">`, { title: "It's here" }],
    ["no quotes", "<meta property=og:title content=Hello><meta name=description content=World>", { title: "Hello", description: "World" }],
    ["upper case", '<META NAME="Description" CONTENT="Text"><META PROPERTY="OG:TITLE" CONTENT="Title">', { title: "Title", description: "Text" }],
    ["spaces and lines inside a tag", '<meta\n   property = "og:title"\n\tcontent\n=\n "A\n   B"\n>', { title: "A B" }],
    [
      "self-closing",
      '<meta property="og:title" content="A"/><meta name="description" content="B" /><link rel="icon" href="/i.png"/>',
      {
        title: "A",
        description: "B",
        icon: "https://www.example.com/i.png",
      },
    ],
    ["attributes that touch", '<meta property="og:title"content="A"><meta name="description"  data-x content="B">', { title: "A", description: "B" }],
    ["other attributes", '<meta data-react-helmet="true" id="t" property="og:title" itemprop="name" content="A">', { title: "A" }],
    [
      "entities in values",
      '<meta property="og:title" content="A &quot;B&quot; &amp;amp; &#8217;&nbsp;C &unknown; &#x110000;">',
      {
        title: 'A "B" &amp; ’ C &unknown; &#x110000;',
      },
    ],
    [
      "Twitter tags",
      '<meta name="twitter:title" content="A"><meta name="twitter:description" content="B"><meta name="twitter:image" content="https://cdn.example/i.png">',
      {
        title: "A",
        description: "B",
        image: "https://cdn.example/i.png",
      },
    ],
    [
      "all three kinds: Open Graph first, then plain, then Twitter",
      '<title>T</title><meta name="twitter:title" content="tw"><meta name="twitter:description" content="tw"><meta name="description" content="plain"><meta property="og:title" content="og">',
      { title: "og", description: "plain" },
    ],
    ["the same tag twice: the first", '<meta property="og:title" content="A"><meta property="og:title" content="B">', { title: "A" }],
    ["an empty value", '<title>T</title><meta property="og:title" content=""><meta property="og:description" content>', { title: "T" }],
    ["the site's name", '<meta property="og:site_name" content="The Site">', { site: "The Site" }],
    [
      "several icons with sizes",
      '<link rel="apple-touch-icon" sizes="180x180" href="/touch.png"><link rel="icon" type="image/png" sizes="32x32" href="/32.png"><link rel="icon" sizes="16x16" href="/16.png">',
      {
        icon: "https://www.example.com/32.png",
      },
    ],
    ["a touch icon alone", "<link rel=apple-touch-icon-precomposed href=/touch.png>", { icon: "https://www.example.com/touch.png" }],
    ["an old shortcut icon", '<link REL="Shortcut Icon" HREF="favicon.gif">', { icon: "https://www.example.com/blog/favicon.gif" }],
    [
      "an icon held in the page, then a file",
      '<link rel="icon" href="data:image/svg+xml,&lt;svg&gt;"><link rel="icon" href="/i.png">',
      { icon: "https://www.example.com/i.png" },
    ],
    ["other links", '<link rel="stylesheet" href="/a.css"><link rel="mask-icon" href="/m.svg"><link rel="canonical" href="/c">', {}],
    ["a relative image", '<meta property="og:image" content="../img/a b.png?x=1&amp;y=2">', { image: "https://www.example.com/img/a%20b.png?x=1&y=2" }],
    ["an image without its scheme", '<meta property="og:image:url" content="//cdn.example/i.png">', { image: "https://cdn.example/i.png" }],
    ["an image that isn't an address of the web", '<meta property="og:image" content="javascript:alert(1)">', {}],
    // The address of the page is what relative ones start from, as it always was.
    ["a <base> tag", '<base href="https://other.example/"><link rel="icon" href="i.png">', { icon: "https://www.example.com/blog/i.png" }],
    ["tags in the body", '<body><p>Hi</p><meta property="og:title" content="A"></body>', { title: "A" }],
    ["names that only look alike", '<metadata name="description" content="no"><linked rel="icon" href="/no"><meta-x name="description" content="no">', {}],
    [
      "a script between the tags",
      '<title>T</title><script>if (a < b && c > d) document.write("x")</script><meta name="description" content="B">',
      { title: "T", description: "B" },
    ],
    [
      "CDATA of an XHTML page",
      '<title>T</title><script type="text/javascript">//<![CDATA[\nvar a = "<b>";\n//]]></script><meta name="description" content="B" />',
      { title: "T", description: "B" },
    ],
    [
      "scripts closed at once, in XHTML",
      '<script src="/a.js"/><title>T</title><style media="print"/><meta name="description" content="B" /><script>x</script>',
      { title: "T", description: "B" },
    ],
    ["a second title, in a drawing", "<title>Page</title><svg><title>Logo</title></svg>", { title: "Page" }],
    ["a title nothing closes", '<title>Half<meta property="og:title" content="A">', { title: "A" }],
    ["a comment, script and style nothing closes", '<!-- <script> <style> <meta property="og:title" content="A">', { title: "A" }],
    ["a last tag cut short", '<title>T</title><meta name="description" content="B', { title: "T" }],
    [
      "quotes left open",
      '<title>T</title><meta name="keywords" content="a, b><meta name="description" content="B"><p class="x">',
      { title: "T", description: "B" },
    ],
    ["a tag without its end, then a title", '<meta name="generator" content="X"\n<title>T</title>', { title: "T" }],
  ])("%s", (_name, html, expected) => {
    expect(read(html)).toEqual({ ...NOTHING, ...expected });
  });

  // The reader before this one gave less for these, or something else.
  it.each<[string, string, Partial<LinkPreview>]>([
    [
      'a ">" inside a value',
      '<meta property="og:title" content="a > b"><meta name="description" content="<b>Bold</b> text">',
      { title: "a > b", description: "<b>Bold</b> text" },
    ],
    ['a "<" inside the title', "<title>1 < 2, <b>really</b></title>", { title: "1 < 2, <b>really</b>" }],
    ["tags in a comment", '<!-- <title>Old</title><meta property="og:title" content="Old"> --><title>New</title>', { title: "New" }],
    [
      "an icon for old Internet Explorer",
      '<!--[if IE]><link rel="shortcut icon" href="/ie.ico"><![endif]--><link rel="icon" href="/i.png">',
      { icon: "https://www.example.com/i.png" },
    ],
    ["text of a script that looks like tags", '<script>const a = \'<meta property="og:title" content="No">\';</script><title>Yes</title>', { title: "Yes" }],
    ["quotes in a value without quotes", "<meta property=og:title content=It's>", { title: "It's" }],
    [
      "two tags, the first without its end",
      '<meta property="og:title" content="A"\n<meta property="og:description" content="B">',
      { title: "A", description: "B" },
    ],
  ])("%s, now read as browsers do", (_name, html, expected) => {
    expect(read(html)).toEqual({ ...NOTHING, ...expected });
  });

  it.each([
    ["utf-8 by default", "text/html", "<title>Café</title>", "utf8"],
    ["the header's character set", "text/html; charset=ISO-8859-1", "<title>Café</title>", "latin1"],
    ["a meta tag's", "text/html", '<meta charset="windows-1252"><title>Café</title>', "latin1"],
    ["an old meta tag's", "text/html", '<META http-equiv=Content-Type content="text/html; charset=iso-8859-1"><title>Café</title>', "latin1"],
    ["one that doesn't exist", "text/html; charset=nope", "<title>Café</title>", "utf8"],
  ] as const)("in %s", async (name, type, html, encoding) => {
    const url = new URL(`https://charset.example/${encodeURIComponent(name)}`);
    const request = async () => ({ status: 200, ok: true, url, headers: { "content-type": type }, body: Buffer.from(html, encoding), stream: null });
    expect((await fetchLinkPreview(url, { request: request as never })).title).toBe("Café");
  });
});
