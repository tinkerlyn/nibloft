import { expect, it } from "vitest";
import { elementsNamed, plainText } from "./model.mjs";
import { applied, onePage, onIpad, onWeb } from "./together.mjs";
import { waitUntil } from "./wait.mjs";

// Repeating to-dos. Whoever checks one writes the day it unchecks by itself, and a browser with the page open unchecks it
// on that day.

/** The day `days` after today, here and in the browser, which has the same clock. */
const day = (days) => {
  const at = new Date();
  at.setDate(at.getDate() + days);
  return [at.getFullYear(), at.getMonth() + 1, at.getDate()].map((part) => String(part).padStart(2, "0")).join("-");
};

const repeating = (name, date, attrs) => ({
  type: "taskItem",
  attrs: { checked: false, repeat: "1w", ...attrs },
  content: [
    {
      type: "paragraph",
      content: [
        { type: "text", text: `${name}-start ` },
        { type: "dateMention", attrs: { id: `due-${name}`, date } },
        { type: "text", text: ` ${name}-end` },
      ],
    },
  ],
});

it("a to-do checked on the iPad unchecks in the browser on the day it is due again, as one checked in the browser does", async () => {
  // Due in three days, so the week counts from there, also when midnight passes during the test.
  const [earlier, date, next] = [day(2), day(3), day(10)];
  const again = repeating("again", date, { checked: true, repeatAt: earlier });
  const world = await onePage([{ type: "taskList", content: [repeating("ipad", date), repeating("web", date), again] }]);
  const { w, ipad, pageId, pane, tab } = world;
  const todos = () =>
    elementsNamed(w.serverDoc(pageId), "taskItem").map((item) => {
      const { checked, repeat, repeatAt = null } = item.getAttributes();
      const [due] = elementsNamed(w.serverDoc(pageId), "dateMention").filter((mention) => mention.parent.parent === item);
      return [plainText(item).split("-")[0], { checked, repeat, repeatAt, date: due.getAttribute("date") }];
    });
  const all = (state) => ["ipad", "web", "again"].map((name) => [name, { repeat: "1w", ...state }]);

  applied(onIpad.item(pane, "ipad-start", "toggleTask"));
  // Checked in a browser for an earlier day, unchecked and checked again here.
  applied(onIpad.item(pane, "again-start", "toggleTask"));
  applied(onIpad.item(pane, "again-start", "toggleTask"));
  await onWeb.toggle(tab, "web-start");
  await w.converge(pageId, ipad, tab);
  expect(todos()).toEqual(all({ checked: true, repeatAt: next, date }));

  await tab.page.clock.setSystemTime(new Date(`${next}T08:00`));
  // The editor looks for to-dos that are due as the page changes, and every minute.
  await tab.typeAt("web-end", "!");
  const due = all({ checked: false, repeatAt: null, date: next });
  await waitUntil(() => JSON.stringify(todos()) === JSON.stringify(due), { what: "the browser to uncheck the to-dos" }).catch(() => {});
  expect(todos()).toEqual(due);
  await w.converge(pageId, ipad, tab);
  expect(pane.blocks().flatMap(({ checked }) => checked ?? [])).toEqual([false, false, false]);
  expect(w.web.errors).toEqual([]);
});
