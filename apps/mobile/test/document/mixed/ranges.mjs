import { paragraph } from "./harness.mjs";
import { family, onePage, rangeNames } from "./together.mjs";

/**
 * Shared by the scenarios in which the iPad edits a selection of several blocks (`together.ranges`, `together.formats`): a
 * page with a group of two and of four blocks of every family for each edit, each group under a key of its own.
 */

export const SIZES = [2, 4];
export const NAMES = ["alpha", "beta", "gamma", "delta"];
/** A group's key: the number of its lines, the edit's name, the family. */
export const size = (k) => Number(k[0]);
export const texts = (k) => NAMES.slice(0, size(k)).map((name) => `${name}-${k} ${name}mid-${k} ${name}end-${k}`);
export const last = (k) => NAMES[size(k) - 1];
/** The words of a group, those of `gone` left out. */
export const wordsOf = (k, gone = []) => [...texts(k).flatMap((line) => line.split(" ")), `after-${k}`].filter((word) => !gone.includes(word));
export const keysOf = (edits, sizes = SIZES) => sizes.flatMap((count) => edits.flatMap((edit) => rangeNames.map((name) => `${count}${edit}${name}`)));

export const pageOf = (keys) => onePage(keys.flatMap((k) => [...family(k).group(texts(k), k), paragraph(`after-${k}`)]));
/** The web's typing in the line below each group. */
export const typeBelow = async (tab, keys, typed) => {
  for (const k of keys) await tab.typeAt(`after-${k}`, ` ${typed(k)}`);
};
export const withBelow = (all, typed) =>
  all.map((line) => {
    const k = line.match(/^paragraph: after-(\S*)$/)?.[1];
    return k ? line + typed(k) : line;
  });

/** From right after the first word of a group's first line to right before the last word of its last. */
export const inside = (pane, k) => {
  const [from, to] = [pane.find(`alpha-${k}`), pane.find(`${last(k)}end-${k}`, true)];
  return { from: { block: from.block.ref, offset: from.offset }, to: { block: to.block.ref, offset: to.offset } };
};
