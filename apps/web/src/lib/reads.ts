import { hashKey, type QueryKey } from "@tanstack/react-query";

/**
 * When something new last came from the server for a query, on a count of its own. The answer to a change holds what the
 * server had when it was made: once a read arrived meanwhile, it may be older than what is shown, and nothing in it
 * tells. So it must not replace that, and the query is read once more.
 */
const reads = new Map<string, number>();
let count = 0;

export const noteRead = (key: QueryKey) => void reads.set(hashKey(key), ++count);
/** Taken when a change is sent, for `readSince`. */
export const readMark = () => count;
export const readSince = (key: QueryKey, mark: number) => (reads.get(hashKey(key)) ?? 0) > mark;
