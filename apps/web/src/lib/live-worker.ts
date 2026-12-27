/*
 * The event stream that all tabs of one account in this browser share, a SharedWorker (its other end: live-share.ts).
 * Without HTTP/2 a browser opens six connections to a server at most: with a stream per tab, six tabs left none for
 * anything else. A shared worker, not a tab that listens for the others: it belongs to none of them, so closing,
 * freezing or slowing down a tab costs the others nothing, and browsers have it on plain http addresses, where Web Locks
 * are missing.
 *
 * Each tab hears what its own stream would tell it, with "open" and "hello" said again to one that comes later. A stream
 * that ends or falls silent ends for every tab: each then reconnects and catches up by itself (live.ts), as with its own.
 */

/** As in live.ts. */
const SILENCE = 60_000;
/** A tab says something at each sign of life of the server (live-share.ts). One that crashed or was discarded doesn't. */
const GONE = 300_000;

/** The tabs that listen: the id each gives itself (`liveTab`), and when it last said something. */
const tabs = new Map<MessagePort, { id: string; seen: number }>();
let source: EventSource | undefined;
let hello = "";
/** When the server last gave a sign of life; 0 before the first. */
let heard = 0;

const tell = (type: string, data?: string, except?: string) => {
  for (const [port, { id }] of tabs) if (id !== except) port.postMessage({ type, data });
};

function stop() {
  source?.close();
  source = undefined;
  hello = "";
  heard = 0;
  tabs.clear();
}

function lost() {
  tell("error");
  stop();
}

function leave(port: MessagePort) {
  if (tabs.delete(port) && !tabs.size) stop();
}

function listen() {
  source = new EventSource("/api/events?tab=*");
  source.onopen = () => tell("open");
  source.onerror = lost;
  // `tab`: the one that made the change and shows it already.
  source.onmessage = ({ data }: MessageEvent<string>) => tell("message", data, (JSON.parse(data) as { tab?: string }).tab);
  source.addEventListener("hello", ({ data }: MessageEvent<string>) => {
    heard = Date.now();
    hello = data;
    tell("hello", data);
  });
  source.addEventListener("ping", ({ data }: MessageEvent<string>) => {
    heard = Date.now();
    tell("ping", data);
  });
}

const checkSilence = () => {
  if (heard && Date.now() - heard > SILENCE) lost();
};
// Not slowed down in the background, as a hidden tab's timers are.
setInterval(() => {
  checkSilence();
  for (const [port, { seen }] of tabs) {
    if (Date.now() - seen < GONE) continue;
    // Only asleep: it reconnects when it reads this.
    port.postMessage({ type: "error" });
    leave(port);
  }
}, 10_000);

self.addEventListener("connect", (event) => {
  const port = (event as MessageEvent).ports[0]!;
  port.onmessage = ({ data }: MessageEvent<{ join?: string; leave?: true }>) => {
    if (data.leave) return leave(port);
    port.postMessage({ type: "here" });
    const tab = tabs.get(port);
    if (tab) tab.seen = Date.now();
    if (!data.join) return;
    checkSilence();
    tabs.set(port, { id: data.join, seen: Date.now() });
    if (!source) return listen();
    if (source.readyState === EventSource.OPEN) port.postMessage({ type: "open" });
    if (hello) port.postMessage({ type: "hello", data: hello });
  };
});

export {};
