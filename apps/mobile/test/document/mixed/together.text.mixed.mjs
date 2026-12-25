import { expect, it } from "vitest";
import {
  applied,
  atOnce,
  everyFamily,
  expectSame,
  first,
  isHeading,
  isList,
  lines,
  names,
  needs,
  onIpad,
  ORDERS,
  onWeb,
  plainLine,
  sameEdit,
  second,
  typedOnIpad,
  typedOnWeb,
  whileOtherTypes,
  whole,
  words,
} from "./together.mjs";

// The browser and the iPad edit the text of the same block at the same moment, in every block family the iPad edits:
// typing, deleting, Enter, paste, undo and redo. Each edit is made on each side while the other types in the same block,
// in both orders of arrival (`atOnce`). Edits that move a block's text are in together.moves.mixed.mjs.

for (const order of ORDERS) {
  it(`typing and deleting in the same block of every family: ${order}`, async () => {
    const typing = {
      ipad: {
        edit: (pane, k) => [...pane.typeAt(`one-${k}`, ` iown${k}`), ...pane.typeAt(`four-${k}`, ` iend${k}`)],
        typing: (k) => `alpha-${k}`,
        lines: (k, typed) => lines(k, `alpha-${k} ${typed} one-${k} iown${k} two-${k}`, `${second(k)} iend${k}`),
      },
      web: {
        edit: async (tab, k) => {
          await tab.typeAt(`one-${k}`, ` wown${k}`);
          await tab.typeAt(`four-${k}`, ` wend${k}`);
        },
        typing: (k) => `alpha-${k}`,
        lines: (k, typed) => lines(k, `alpha-${k} ${typed} one-${k} wown${k} two-${k}`, `${second(k)} wend${k}`),
      },
    };
    // The deleted word is typed first, so that the words the page began with all stay.
    const deleting = {
      ipad: {
        edit: (pane, k) => [...pane.typeAt(`one-${k}`, ` gone${k}`), ...onIpad.delete(pane, ` gone${k}`)],
        typing: (k) => `two-${k}`,
        lines: (k, typed) => lines(k, `${first(k)} ${typed}`, second(k)),
      },
      web: {
        edit: async (tab, k) => {
          await tab.typeAt(`one-${k}`, ` gone${k}`);
          await onWeb.delete(tab, ` gone${k}`);
        },
        typing: (k) => `two-${k}`,
        lines: (k, typed) => lines(k, `${first(k)} ${typed}`, second(k)),
      },
    };
    expect(await whileOtherTypes(order, typing, deleting)).toEqual([]);
  });

  // The word is deleted without the spaces around it: which of two equal characters goes differs between the two sides
  // (README, "Known differences from the web").
  it(`both sides delete the same word, or one deletes a word the other types beside, in every family: ${order}`, async () => {
    const world = await everyFamily();
    const { pane, tab } = world;
    await atOnce(world, order, {
      onIpad: () => {
        for (const k of names) {
          applied(onIpad.delete(pane, `one-${k}`));
          applied(onIpad.delete(pane, ` three-${k}`));
          applied(pane.typeAt(`beta-${k}`, ` ${typedOnIpad(k)}`));
        }
      },
      onWeb: async () => {
        for (const k of names) {
          await onWeb.delete(tab, `one-${k}`);
          await onWeb.delete(tab, ` four-${k}`);
          await tab.typeAt(`alpha-${k}`, ` ${typedOnWeb(k)}`);
        }
      },
    });
    const gone = names.flatMap((k) => [`one-${k}`, `three-${k}`, `four-${k}`]);
    await expectSame(
      world,
      whole(names, (k) => lines(k, `alpha-${k} ${typedOnWeb(k)}  two-${k}`, `beta-${k} ${typedOnIpad(k)}`)),
      { once: [...words(names).filter((word) => !gone.includes(word)), ...names.flatMap((k) => [typedOnIpad(k), typedOnWeb(k)])] },
    );
  });

  // Where the other side's typing at the end of the line ends up is the model's rule for Enter (packages/document-model,
  // README, the concurrency table: `splitBlock`): in prose the longer half stays in place, and in a list the left one,
  // and typing stays with the half that stayed. The line below a heading is a paragraph on both sides (in a list item, one
  // more of the item).
  it(`Enter in the middle and at the end of a line of every family while the other side types in it: ${order}`, async () => {
    const middle = {
      ipad: {
        edit: (pane, k) => pane.splitAt(`alpha-${k}`),
        typing: (k) => `two-${k}`,
        lines: (k, typed) =>
          isList(k) ? lines(k, `alpha-${k} ${typed}`, ` one-${k} two-${k}`, second(k)) : lines(k, `alpha-${k}`, ` one-${k} two-${k} ${typed}`, second(k)),
      },
      web: {
        edit: (tab, k) => onWeb.press(tab, "Enter", `one-${k}`),
        typing: (k) => `alpha-${k}`,
        lines: (k, typed) => lines(k, `alpha-${k} ${typed} one-${k}`, ` two-${k}`, second(k)),
      },
    };
    const below = (k, text) => (isHeading(k) ? `${plainLine(k)}: ${text}` : lines(k, "", text)[1]);
    const end = {
      ipad: {
        edit: (pane, k) => {
          const split = pane.splitAt(`two-${k}`);
          const { ref } = pane.blocks()[pane.find(`two-${k}`).index + 1];
          return [...split, ...pane.typeInto({ ref, offset: 0 }, `inew${k}`)];
        },
        typing: (k) => `two-${k}`,
        lines: (k, typed) => [lines(k, `${first(k)} ${typed}`)[0], below(k, `inew${k}`), lines(k, "", "", second(k)).at(-1)],
      },
      web: {
        edit: async (tab, k) => {
          await onWeb.press(tab, "Enter", `two-${k}`);
          await tab.page.keyboard.type(`wnew${k}`);
        },
        typing: (k) => `two-${k}`,
        lines: (k, typed) => [lines(k, `${first(k)} ${typed}`)[0], below(k, `wnew${k}`), lines(k, "", "", second(k)).at(-1)],
      },
    };
    expect(await whileOtherTypes(order, middle, end)).toEqual([]);
  });

  // The iPad pastes plain text, each further line as if Enter had been pressed (README, "Paste"). The browser keeps the
  // pasted lines inside the list item, as further paragraphs of it, and the formatting of rich text. Below a heading in a
  // list item the iPad's first further line is a paragraph of the item, and the second, after that paragraph, a new item.
  it(`paste in every family while the other side types in the same block: ${order}`, async () => {
    const inItem = (k, text) => `paragraph @${k.endsWith("nes") ? 1 : 0} +: ${text}`;
    const below = (k, n, text) => (isHeading(k) ? `${plainLine(k)}: ${text}` : lines(k, "", "", "")[n].replace(/: $/, `: ${text}`));
    const threeLines = {
      ipad: {
        edit: (pane, k) => onIpad.paste(pane, `two-${k}`, ` ipaste${k}\nisecond${k}\nithird${k}`),
        typing: (k) => `alpha-${k}`,
        lines: (k, typed) => [
          lines(k, `alpha-${k} ${typed} one-${k} two-${k} ipaste${k}`)[0],
          below(k, 1, `isecond${k}`),
          k.endsWith("hli") ? `bullet @0 •: ithird${k}` : below(k, 2, `ithird${k}`),
          lines(k, "", "", "", second(k))[3],
        ],
      },
      web: {
        edit: (tab, k) => onWeb.paste(tab, `two-${k}`, ` wpaste${k}\nwsecond${k}\nwthird${k}`),
        typing: (k) => `alpha-${k}`,
        lines: (k, typed) => [
          lines(k, `alpha-${k} ${typed} one-${k} two-${k} wpaste${k}`)[0],
          ...(isList(k) ? [inItem(k, `wsecond${k}`), inItem(k, `wthird${k}`)] : [below(k, 1, `wsecond${k}`), below(k, 2, `wthird${k}`)]),
          lines(k, "", second(k))[1],
        ],
      },
    };
    const intoTheLine = {
      ipad: {
        edit: (pane, k) => onIpad.paste(pane, `alpha-${k}`, ` ione${k}`),
        typing: (k) => `two-${k}`,
        lines: (k, typed) => lines(k, `alpha-${k} ione${k} one-${k} two-${k} ${typed}`, second(k)),
      },
      web: {
        edit: (tab, k) => onWeb.paste(tab, `alpha-${k}`, `wbold${k} wital${k}`, `<p><strong>wbold${k}</strong> <em>wital${k}</em></p>`),
        typing: (k) => `two-${k}`,
        lines: (k, typed) => lines(k, `alpha-${k}[wbold${k}]{bold} [wital${k}]{italic} one-${k} two-${k} ${typed}`, second(k)),
      },
    };
    expect(await whileOtherTypes(order, threeLines, intoTheLine)).toEqual([]);
  });

  // Lines of the group's own family, copied on the iPad, as either editor pastes them: with their formatting, and in a
  // list as items of it.
  it(`copied lines pasted in every family while the other side types in the same block: ${order}`, async () => {
    const copies = (k) => [`from${k} cone${k}`, `bold${k}`, `cthree${k} to${k}`];
    const pastedLines = (k, typed) => lines(k, `alpha-${k} ${typed} one-${k} two-${k} cone${k}`, `[bold${k}]{bold}`, `cthree${k} `, second(k));
    const side = { copies, typing: (k) => `alpha-${k}`, lines: pastedLines };
    const pasted = {
      ipad: { ...side, edit: (pane, k, { text, ...forms }) => onIpad.paste(pane, `two-${k}`, text, forms) },
      web: { ...side, edit: (tab, k, { text, html }) => onWeb.paste(tab, `two-${k}`, text, html) },
    };
    expect(await whileOtherTypes(order, pasted)).toEqual([]);
  });

  // Undo takes back the iPad's own edits alone, in the block beside the one the browser types in. (After the browser
  // typed in the same block the undo is refused and changes nothing: `online`.)
  it(`undo and redo on the iPad while the browser types in the next block of every family: ${order}`, async () => {
    const world = await everyFamily();
    const { w, ipad, pageId, pane, tab } = world;
    for (const k of names) applied(pane.typeAt(`alpha-${k}`, ` ${typedOnIpad(k)}`));
    await w.converge(pageId, ipad, tab);
    await atOnce(world, order, {
      onIpad: () => applied(onIpad.undo(pane)),
      onWeb: async () => {
        for (const k of names) await tab.typeAt(`beta-${k}`, ` ${typedOnWeb(k)}`);
      },
    });
    const beside = (k) => `beta-${k} ${typedOnWeb(k)} three-${k} four-${k}`;
    await expectSame(
      world,
      whole(names, (k) => lines(k, first(k), beside(k))),
      { once: [...words(names), ...names.map(typedOnWeb)] },
    );
    await atOnce(world, order, {
      onIpad: () => applied(onIpad.redo(pane)),
      onWeb: async () => {
        for (const k of names) await tab.typeAt(`four-${k}`, ` wmore${k}`);
      },
    });
    await expectSame(
      world,
      whole(names, (k) => lines(k, `alpha-${k} ${typedOnIpad(k)} one-${k} two-${k}`, `${beside(k)} wmore${k}`)),
      { once: [...words(names), ...names.flatMap((k) => [typedOnIpad(k), typedOnWeb(k), `wmore${k}`])] },
    );
  });

  it(`undo and redo in the browser while the iPad types in the next block of every family: ${order}`, async () => {
    const world = await everyFamily();
    const { w, ipad, pageId, pane, tab } = world;
    // Loaded again, so that the browser's history does not begin with the page it wrote for this scenario.
    await tab.reload();
    for (const k of names) await tab.typeAt(`alpha-${k}`, ` ${typedOnWeb(k)}`);
    await w.converge(pageId, ipad, tab);
    await atOnce(world, order, {
      onIpad: () => {
        for (const k of names) applied(pane.typeAt(`beta-${k}`, ` ${typedOnIpad(k)}`));
      },
      onWeb: () => onWeb.history(tab, "undo"),
    });
    const beside = (k) => `beta-${k} ${typedOnIpad(k)} three-${k} four-${k}`;
    await expectSame(
      world,
      whole(names, (k) => lines(k, first(k), beside(k))),
      { once: [...words(names), ...names.map(typedOnIpad)] },
    );
    await atOnce(world, order, {
      onIpad: () => {
        for (const k of names) applied(pane.typeAt(`four-${k}`, ` imore${k}`));
      },
      onWeb: () => onWeb.history(tab, "redo"),
    });
    await expectSame(
      world,
      whole(names, (k) => lines(k, `alpha-${k} ${typedOnWeb(k)} one-${k} two-${k}`, `${beside(k)} imore${k}`)),
      { once: [...words(names), ...names.flatMap((k) => [typedOnIpad(k), typedOnWeb(k), `imore${k}`])] },
    );
  });

  it(`undo and redo of the iPad's Enter while the browser types after it, in every family: ${order}`, async () => {
    const world = await everyFamily();
    const { w, ipad, pageId, pane, tab } = world;
    for (const k of names) applied(pane.splitAt(`alpha-${k}`));
    await w.converge(pageId, ipad, tab);
    await atOnce(world, order, {
      onIpad: () => applied(onIpad.undo(pane)),
      onWeb: async () => {
        for (const k of names) await tab.typeAt(`after-${k}`, ` ${typedOnWeb(k)}`);
      },
    });
    const typedAfter = (more) => (line) => line.replace(/after-(\w+)$/, (all, k) => `${all} ${typedOnWeb(k)}${more ? ` wmore${k}` : ""}`);
    await expectSame(world, whole(names, (k) => lines(k, first(k), second(k))).map(typedAfter(false)), { once: [...words(names), ...names.map(typedOnWeb)] });
    await atOnce(world, order, {
      onIpad: () => applied(onIpad.redo(pane)),
      onWeb: async () => {
        for (const k of names) await tab.typeAt(typedOnWeb(k), ` wmore${k}`);
      },
    });
    await expectSame(world, whole(names, (k) => lines(k, `alpha-${k}`, ` one-${k} two-${k}`, second(k))).map(typedAfter(true)), {
      once: [...words(names), ...names.flatMap((k) => [typedOnWeb(k), `wmore${k}`])],
    });
  });
}

// In a list the iPad's own Enter keeps the left half, so with the browser's Enter unseen both sides copy the right half:
// that order is in together.moves.mixed.mjs, pinned.
for (const order of ORDERS) {
  const families = order === ORDERS[0] ? names : names.filter((k) => !isList(k));
  it(`both sides press Enter at the same place, the text stays once: ${order}`, needs(families), async () => {
    const enter = {
      families,
      ipad: (pane, k) => pane.splitAt(`alpha-${k}`),
      web: (tab, k) => onWeb.press(tab, "Enter", `alpha-${k}`),
      lines: (k) => lines(k, `alpha-${k}`, ` one-${k} two-${k}`, second(k)),
    };
    expect((await sameEdit(order, enter)).wrong).toEqual([]);
  });
}
