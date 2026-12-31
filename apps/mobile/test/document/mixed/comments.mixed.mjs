import { expect, it } from "vitest";
import { projectDiscussion, queueDiscussion } from "../../../src/discussion/model";
import { parseComment } from "../../../src/reuse/personal";
import { paragraph } from "./harness.mjs";
import { onePage } from "./together.mjs";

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
