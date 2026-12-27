import { liveTab } from "./live-stream";
import LiveWorker from "./live-worker?sharedworker";

/** How often (ms) a tab asks whether the worker is still there. Browsers slow this down in a hidden tab. */
const ASK = 5_000;

/** The stream this account's tabs share (live-worker.ts), with what live.ts uses of an EventSource. */
class SharedStream {
  readyState = 0;
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: ((e: MessageEvent<string>) => void) | null = null;
  private named = new Map<string, (e: MessageEvent<string>) => void>();
  private port: MessagePort;
  private unanswered = 0;
  private answered = false;

  constructor(
    worker: SharedWorker,
    private unusable: () => void,
  ) {
    this.port = worker.port;
    worker.onerror = this.fail;
    this.port.onmessage = ({ data: { type, data } }: MessageEvent<{ type: string; data: string }>) => {
      if (this.readyState === 2) return;
      this.unanswered = 0;
      this.answered = true;
      // An answer in turn: a hidden tab's own questions can be minutes apart.
      if (type === "ping") this.port.postMessage({});
      const event = new MessageEvent(type, { data });
      if (type === "error") this.lose();
      else if (type === "message") this.onmessage?.(event);
      else if (type === "open") {
        this.readyState = 1;
        this.onopen?.();
      } else this.named.get(type)?.(event);
    };
    // A tab the browser puts away hears nothing until it is back: it leaves, and catches up then.
    window.addEventListener("pagehide", this.lose);
    document.addEventListener("freeze", this.lose);
    this.port.postMessage({ join: liveTab() });
  }

  addEventListener(name: string, listener: (e: MessageEvent<string>) => void) {
    this.named.set(name, listener);
  }

  /**
   * Lost when two questions have no answer: after the page was busy for long, one is only waiting to be read. Before the
   * first answer the worker's code may still be waiting for a connection; after a minute it is one that is stuck.
   */
  private asking = setInterval(() => {
    if (this.unanswered++ < (this.answered ? 2 : 60_000 / ASK)) this.port.postMessage({});
    else this.fail();
  }, ASK);

  private fail = () => {
    if (this.answered) return this.lose();
    if (this.readyState === 2) return;
    this.close();
    this.unusable();
  };

  private lose = () => {
    if (this.readyState === 2) return;
    this.close();
    this.onerror?.();
  };

  close() {
    if (this.readyState === 2) return;
    this.readyState = 2;
    clearInterval(this.asking);
    window.removeEventListener("pagehide", this.lose);
    document.removeEventListener("freeze", this.lose);
    this.port.postMessage({ leave: true });
    this.port.close();
  }
}

/**
 * Joins the event stream of this account's tabs, or opens it. Undefined where the browser has no shared workers;
 * `unusable` is called if this one doesn't start or answer. A worker per account: tabs of two accounts never share one.
 */
export function joinStream(accountId: string, unusable: () => void) {
  if (typeof SharedWorker === "undefined") return;
  try {
    return new SharedStream(new LiveWorker({ name: accountId }), unusable);
  } catch {
    // Not allowed here.
  }
}
