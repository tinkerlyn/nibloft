import { TinyNode } from "./tinyDom";

type Listener = (event: object) => void;
const listeners = new WeakMap<object, [type: string, capture: boolean, run: Listener][]>();
/** Which boxes are ticked. */
const checked = new WeakMap<object, boolean>();
const isBox = (node: TinyNode) => /^(checkbox|radio)$/.test(String((node as unknown as { type?: string }).type));

/**
 * Events for the tiny DOM, for tests of what somebody does with the mouse or a key: React's own listeners hear them. Call it in
 * `vi.hoisted`, after `tinyDom()`, with its document.
 */
export function tinyEvents(document: TinyNode) {
  const listens = {
    addEventListener(this: object, type: string, run: Listener, options?: boolean | { capture?: boolean }) {
      const capture = typeof options === "object" ? !!options.capture : !!options;
      listeners.set(this, [...(listeners.get(this) ?? []), [type, capture, run]]);
    },
    removeEventListener(this: object, type: string, run: Listener) {
      listeners.set(
        this,
        (listeners.get(this) ?? []).filter((one) => one[0] !== type || one[2] !== run),
      );
    },
  };
  Object.assign(TinyNode.prototype, listens, {
    matches(this: TinyNode, selector: string) {
      return selector.split(", ").some((one) => one === this.nodeName.toLowerCase() || one === `[type=${(this as unknown as { type?: string }).type}]`);
    },
  });
  // React puts a property of its own before this one, to know which value it has written, and tells a change by the difference.
  Object.defineProperty(TinyNode.prototype, "checked", {
    configurable: true,
    get(this: object) {
      return checked.get(this) ?? false;
    },
    set(this: object, on: boolean) {
      checked.set(this, on);
    },
  });
  Object.assign(document, { isConnected: true });
}

/**
 * One event as a browser sends it, on its way down to the target and up again. After each listener the browser does what waits to be
 * done at once, which is where React draws what a listener has changed.
 */
export async function send(type: string, target: TinyNode, more: object = {}) {
  let stopped = false;
  const event = {
    ...{ type, target, bubbles: true, cancelable: true, defaultPrevented: false, timeStamp: performance.now(), ...more },
    preventDefault() {},
    stopPropagation: () => void (stopped = true),
  };
  const path: TinyNode[] = [];
  for (let at: TinyNode | null = target; at; at = at.parentNode) path.push(at);
  if (!path.includes(target.ownerDocument as TinyNode)) path.push(target.ownerDocument as TinyNode);
  const page = globalThis.window as unknown as { event?: object };
  for (const [capture, nodes] of [
    [true, path.toReversed()],
    [false, path],
  ] as const)
    for (const node of nodes)
      for (const [heard, down, run] of listeners.get(node) ?? []) {
        if (stopped || heard !== type || down !== capture) continue;
        page.event = event;
        run(event);
        page.event = undefined;
        for (let i = 0; i < 20; i++) await null;
      }
}

/** A click. The browser ticks a box before anybody hears of it, and not through the property that scripts write. */
export async function click(target: TinyNode) {
  if (isBox(target)) checked.set(target, !checked.get(target));
  await send("click", target, { button: 0, detail: 1 });
}
const later = () => new Promise((done) => setTimeout(done, 5));
export async function pressMouse(target: TinyNode) {
  await send("pointerdown", target, { button: 0, pointerType: "mouse" });
  await later();
  await send("pointerup", target, { button: 0, pointerType: "mouse" });
  await click(target);
  await later();
}
export async function pressSpace(target: TinyNode) {
  await send("focusin", target);
  await send("keydown", target, { key: " " });
  await later();
  await send("keyup", target, { key: " " });
  await click(target);
  await later();
}
