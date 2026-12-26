/**
 * Whether the event stream (lib/live.ts) is up, and since when. Apart from it, so that queries can ask without loading
 * what it refreshes.
 */
export const liveStream = { connected: false, since: 0 };
