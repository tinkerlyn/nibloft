import { expect, it } from "vitest";
import type { ProseMirrorNode } from "../src/collab.js";
import { writeWithButtonVersions } from "../src/mobile/parity/actions/block-versions.js";
import { makeApp, setupAdmin } from "./helpers.js";

function doc(paragraphs: number, buttons: number, edit: number): ProseMirrorNode {
  const content: ProseMirrorNode[] = [];
  for (let i = 0; i < paragraphs; i++) {
    content.push({ type: "paragraph", content: [{ type: "text", text: `Paragraph ${i} ${"lorem ipsum ".repeat(8)}` }] });
  }
  for (let i = 0; i < buttons; i++) {
    content.splice(Math.floor((i * paragraphs) / buttons), 0, {
      type: "buttonBlock",
      attrs: { id: `btn-${i}`, config: { label: `B${i}`, steps: [{ type: "open", url: "/x" }] } },
    });
  }
  content.push({ type: "paragraph", content: [{ type: "text", text: `edit ${edit}` }] });
  return { type: "doc", content };
}

it.each([
  [2000, 0],
  [2000, 1],
  [2000, 20],
  [2000, 100],
  [8000, 100],
])(
  "bounds button revision overhead for %i paragraphs and %i buttons",
  async (paragraphs, buttons) => {
    const app = await makeApp();
    try {
      const admin = await setupAdmin(app);
      const pageId = await admin.createPage(await admin.personalWorkspace(), "Big");
      const update = app.db.$client.prepare("UPDATE pages SET content_json = ? WHERE id = ?");
      const trigger = app.db.$client.prepare("SELECT sql FROM sqlite_master WHERE name = 'mobile_action_clear_block_hashes'").pluck().get() as string;
      const docs = Array.from({ length: 21 }, (_, edit) => {
        const document = doc(paragraphs, buttons, edit);
        return { document, json: JSON.stringify(document) };
      });
      function save({ document, json }: (typeof docs)[number], track: boolean) {
        if (track) {
          writeWithButtonVersions(app.db, pageId, document, () => {
            update.run(json, pageId);
          });
        } else update.run(json, pageId);
      }
      function measure(track: boolean) {
        const [initial, ...updates] = docs;
        if (!track) app.db.$client.exec("DROP TRIGGER mobile_action_clear_block_hashes");
        try {
          if (!track) app.db.$client.prepare("DELETE FROM mobile_action_block_hashes WHERE page_id = ?").run(pageId);
          save(initial!, track);
          const start = performance.now();
          for (const next of updates) save(next, track);
          return performance.now() - start;
        } finally {
          if (!track) app.db.$client.exec(trigger);
        }
      }
      measure(true);
      measure(false);
      const samples = Array.from({ length: 7 }, (_, index) => {
        if (index % 2 === 0) {
          const tracked = measure(true);
          return { tracked, bare: measure(false) };
        }
        const bare = measure(false);
        return { tracked: measure(true), bare };
      });
      const median = (values: number[]) => values.sort((a, b) => a - b)[3]!;
      const tracked = median(samples.map((sample) => sample.tracked));
      const bare = median(samples.map((sample) => sample.bare));
      const ratio = median(samples.map((sample) => sample.tracked / sample.bare));
      console.log(
        `ACTION-SAVE-COST bytes=${Buffer.byteLength(docs[0]!.json)} buttons=${buttons} tracked=${tracked.toFixed(2)}ms bare=${bare.toFixed(2)}ms pairedRatio=${ratio.toFixed(2)}`,
      );
      if (paragraphs === 2000 && buttons === 100) expect(ratio).toBeLessThanOrEqual(3);
    } finally {
      await app.close();
      app.db.$client.close();
    }
  },
  120_000,
);
