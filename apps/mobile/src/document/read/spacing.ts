import { space } from "../../design/tokens";

/**
 * Space above a block that follows another one, for the read view and the editor alike, so that a page does not jump
 * when it changes between them.
 */

/** Above a heading, after the web's `.nibloft-content h1 { mt-8 }`, `h2 { mt-6 }`, `h3 { mt-4 }`. */
export const headingGap: Record<1 | 2 | 3, number> = { 1: space[8], 2: space[6], 3: space[4] };
/** Above any other block: the web's `> * + * { mt-2 }`. */
export const blockSpace = space[2];
/** Between the items of a list. */
export const itemSpace = space[0.5];
