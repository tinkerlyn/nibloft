import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { expect, it } from "vitest";
import { commentFileMaking, pickedFiles } from "../../fixtures/upload-chunk.mjs";
import { Field } from "../../discussion/field";
import { CommentDrafts } from "../../../src/discussion/writing/drafts";
import { projectDiscussion, queueDiscussion } from "../../../src/discussion/model";
import { keepCommentFiles } from "../../../src/discussion/uploads";
import { parseComment } from "../../../src/reuse/personal";
import { paragraph } from "./harness.mjs";
import { onePage } from "./together.mjs";

const sharp = createRequire(new URL("../../../../server/package.json", import.meta.url))("sharp");
const sha = (value) => createHash("sha256").update(value).digest();

/** What is written on the iPad for this page, as the discussion keeps it, and a field on it. */
function writing(engine, pageId, pageOfKey = async () => null) {
  const drafts = new CommentDrafts({
    issuer: "https://notes.example",
    pageId,
    formatting: engine.supportsCommentFormats,
    files: engine.supportsCommentFileWrites,
    forget: () => undefined,
    pageOfKey,
  });
  drafts.name({ t: (key) => key, locale: "en", title: () => undefined, item: () => undefined });
  const record = drafts.open("new");
  const field = new Field(record.draft.snapshot, (event) => record.draft.receive(event));
  record.draft.attach((delivery) => field.deliver(delivery));
  return { drafts, record, draft: record.draft, field };
}

/** The words of blocks with their marks, as `parseComment` reads them. */
const inline = (blocks) => blocks.flatMap(({ content = [] }) => content).map(({ type, text, bold, href }) => ({ type, text, bold, href }));

it("a comment written with formatting in the browser reaches the iPad as it is, and a reaction given on either is seen on both", async () => {
  const { w, tab, pageId, ipad } = await onePage([paragraph("The quick brown fox")]);
  const { engine } = ipad;
  const { page } = tab;
  // Written in the browser's own editor, whose rules make formatting of what is typed.
  await tab.selectText("quick", "brown");
  await page.locator("[data-comment-button]").click();
  const box = page.locator('[data-comment-draft] [data-comment-input][contenteditable="true"]');
  await box.click();
  await page.keyboard.type("**Look** at https://a.example/plan ");
  await page.keyboard.press("Enter");
  await page.locator("[data-comment-draft]").waitFor({ state: "detached" });

  const leave = engine.personal.watchPage(pageId);
  // The iPad is the writer's, the browser the owner's.
  const accountId = w.writerId;
  await engine.refreshDiscussion(pageId);
  const read = async () => projectDiscussion(await engine.readDiscussion(pageId), accountId).threads;
  const [thread] = await read();
  const [comment] = thread.comments;
  expect(comment.format).toBe("markdown");
  expect(inline(parseComment(comment.body))).toEqual([
    { type: "text", text: "Look", bold: true },
    { type: "text", text: " at " },
    { type: "text", text: "https://a.example/plan", href: "https://a.example/plan" },
  ]);

  // Given on the iPad: the open browser shows it by itself.
  await queueDiscussion(engine, pageId, thread.id, "Writer", { type: "comment.react", commentId: comment.id, sign: "rocket", given: true }, accountId);
  expect(await engine.sync()).toEqual({ phase: "idle" });
  const chip = page.locator("[data-reactions] button[aria-pressed]");
  await expect.poll(() => chip.allTextContents(), { timeout: 15_000 }).toEqual([expect.stringContaining("🚀")]);
  // The browser's person joins in: the iPad shows both, in the order they came.
  await chip.click();
  await expect.poll(() => chip.getAttribute("aria-pressed")).toBe("true");
  const people = async () => {
    await engine.refreshDiscussion(pageId);
    return (await read())[0].comments[0].reactions?.map(({ sign, people }) => [sign, people.length, people[0].name]);
  };
  await expect.poll(people).toEqual([["rocket", 2, "Writer"]]);
  await chip.click();
  await expect.poll(people).toEqual([["rocket", 1, "Writer"]]);
  leave?.();
});

it("a comment written with formatting offline on the iPad looks in the browser as if it had been written there", async () => {
  const { w, tab, pageId, ipad } = await onePage([paragraph("The quick brown fox")]);
  const { engine } = ipad;
  const accountId = w.writerId;
  const linked = await w.page([]);
  const leave = engine.personal.watchPage(pageId);
  await engine.refreshDiscussion(pageId);
  // Typed on both, letter by letter: on the iPad in the field of a comment, in the browser in its editor.
  const lines = ["**Look** at *this* `code` https://a.example/plan now", "- one", "two"];
  const { draft, field } = writing(engine, pageId, async (key) => (key === "WEB-12" ? linked : null));
  field.type(`${lines[0]}\u2028${lines[1]}\n${lines[2]}`);
  const written = await draft.finish();
  const thread = await queueDiscussion(engine, pageId, "", "Writer", { type: "comment.create", ...written }, accountId);
  const shown = projectDiscussion(await engine.readDiscussion(pageId), accountId).threads.find(({ id }) => id === thread);
  expect(shown.comments).toMatchObject([{ ...written, pending: true }]);
  expect(await engine.sync()).toEqual({ phase: "idle" });

  const { page } = tab;
  const comments = page.locator("[data-comment-formatted]");
  await tab.selectText("quick", "brown");
  await page.locator("[data-comment-button]").click();
  const box = page.locator('[data-comment-draft] [data-comment-input][contenteditable="true"]');
  await box.click();
  await page.keyboard.type(lines[0]);
  await page.keyboard.press("Shift+Enter");
  await page.keyboard.type(lines[1]);
  await page.keyboard.press("Enter");
  await page.keyboard.type(lines[2]);
  await page.keyboard.press("ControlOrMeta+Enter");
  await page.locator("[data-comment-draft]").waitFor({ state: "detached" });
  const stored = w.sqlite.prepare("SELECT body, format FROM comments WHERE thread_id IN (SELECT id FROM comment_threads WHERE page_id = ?)").all(pageId);
  expect(stored).toEqual([written, written]);
  await expect.poll(async () => new Set(await comments.evaluateAll((all) => all.map((one) => one.innerHTML))).size).toBe(1);
  expect(await comments.count()).toBe(2);
  leave?.();
});

it("a comment written offline on the iPad with a picture and a file looks in the browser as if it had been written there", async () => {
  const { w, tab, pageId, ipad } = await onePage([paragraph("The quick brown fox")]);
  const { engine } = ipad;
  const accountId = w.writerId;
  const leave = engine.personal.watchPage(pageId);
  await engine.refreshDiscussion(pageId);
  const image = await sharp({ create: { width: 640, height: 360, channels: 3, background: "#4080c0" } }).png().toBuffer();
  const files = [
    { name: "photo.png", mimeType: "image/png", buffer: image },
    { name: "plan.pdf", mimeType: "application/pdf", buffer: Buffer.from("%PDF-1.7\nThe plan") },
  ];

  const { drafts, record, draft, field } = writing(engine, pageId);
  field.type("**Look:** ");
  w.network.online = false;
  const picked = await pickedFiles(ipad.replica, files.map(({ name, mimeType, buffer }) => ({ filename: name, contentType: mimeType, bytes: buffer })), sha);
  drafts.addFiles(record, await keepCommentFiles(ipad.replica, pageId, picked, commentFileMaking(accountId, sha)));
  field.type("both");
  const written = await draft.finish();
  await queueDiscussion(engine, pageId, "", "Writer", { type: "comment.create", ...written, files: drafts.filesOf(record, written) }, accountId);
  await engine.sync();
  w.network.online = true;
  await expect
    .poll(async () => {
      await engine.sync();
      await engine.drainCoverPreparation();
      return w.sqlite.prepare("SELECT count(*) FROM comment_threads WHERE page_id = ?").pluck().get(pageId);
    }, { timeout: 30_000 })
    .toBe(1);

  const { page } = tab;
  await tab.selectText("quick", "brown");
  await page.locator("[data-comment-button]").click();
  const box = page.locator('[data-comment-draft] [data-comment-input][contenteditable="true"]');
  await box.click();
  await page.keyboard.type("**Look:** ");
  const chooser = page.waitForEvent("filechooser");
  await page.locator('[data-comment-draft] button[aria-label="Add a picture or a file"]').click();
  await (await chooser).setFiles(files);
  await expect.poll(() => box.locator('[data-comment-file="sent"]').count(), { timeout: 15_000 }).toBe(2);
  await page.keyboard.type("both");
  await page.keyboard.press("ControlOrMeta+Enter");
  await page.locator("[data-comment-draft]").waitFor({ state: "detached" });

  // Each has files of its own, in the same places of the same text.
  const stored = w.sqlite.prepare("SELECT id, body, format FROM comments WHERE thread_id IN (SELECT id FROM comment_threads WHERE page_id = ?)").all(pageId);
  const own = stored.map(({ id }) => w.sqlite.prepare("SELECT id, filename, mime_type AS type, size FROM comment_attachments WHERE comment_id = ? ORDER BY filename").all(id));
  const nameless = (text, index) => own[index].reduce((all, { id }, at) => all.replaceAll(id, `file-${at}`), text);
  expect(stored.map(({ body, format }, index) => ({ body: nameless(body, index), format }))).toEqual(Array(2).fill({ body: nameless(written.body, 0), format: "markdown" }));
  expect(own.map((list) => list.map(({ id: _id, ...file }) => file))).toEqual(Array(2).fill([{ filename: "photo.png", type: "image/png", size: image.length }, { filename: "plan.pdf", type: "application/pdf", size: 17 }]));

  const comments = page.locator("[data-comment-formatted]");
  await expect.poll(() => comments.count()).toBe(2);
  const looks = async () => {
    const drawn = await comments.evaluateAll((all) => all.map((one) => one.innerHTML));
    return new Set(drawn.map((html) => own.flat().reduce((all, { id, filename }) => all.replaceAll(id, filename), html))).size;
  };
  await expect.poll(looks).toBe(1);
  const pictures = comments.locator("img");
  await expect.poll(() => pictures.evaluateAll((all) => all.map((one) => one.complete && one.naturalWidth > 0))).toEqual([true, true]);
  // The iPad has the browser's in the same form.
  await engine.refreshDiscussion(pageId);
  const shown = projectDiscussion(await engine.readDiscussion(pageId), accountId).threads.map(({ comments: [first] }) => first);
  expect(shown.map(({ files }) => files.map(({ filename, mimeType, size }) => [filename, mimeType, size]))).toEqual(
    Array(2).fill(files.map(({ name, mimeType, buffer }) => [name, mimeType, buffer.length])),
  );
  leave?.();
});
