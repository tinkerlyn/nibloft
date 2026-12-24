/**
 * How long one call to the browser, the server or the iPad's code may take before the harness gives up on it: far
 * longer than any takes on a busy machine, and well under a test's own timeout, whose message names nothing.
 */
export const CALL_LIMIT = 60_000;

/**
 * What `promise` settles to, or an error naming `what` once `limit` milliseconds have passed without an answer. The
 * harness awaits nothing of the browser, the server or the iPad's code without it: a hang then names itself.
 */
export async function within(promise, what, limit = CALL_LIMIT) {
  let timer;
  const late = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`No answer within ${limit} ms: ${what}`)), limit);
  });
  try {
    return await Promise.race([promise, late]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Stops everything a test started, in this order: `{ stop, what }` each. One that fails or does not answer keeps none of
 * the others from being stopped; the errors come at the end.
 */
export async function stopAll(started, limit = 30_000) {
  const errors = [];
  for (const { stop, what } of started) await within((async () => stop())(), `${what} to stop, after the test`, limit).catch((error) => errors.push(error));
  if (errors.length > 1) throw new AggregateError(errors, errors.map(({ message }) => message).join("; "));
  if (errors.length) throw errors[0];
}

const thenable = (value) => typeof value?.then === "function";

/**
 * `target` for a test to call: each of its methods that returns a promise answers `within` the limit, named
 * `<name>.<method>()`. `deep` names properties holding objects to limit too (a page's `keyboard`); with `chained`, the
 * objects its methods return are limited as well (a page's locators). The object itself is unchanged: the product
 * code that holds it awaits it as in the app.
 */
export function limited(target, name, { deep = [], chained = false, limit = CALL_LIMIT } = {}) {
  return new Proxy(target, {
    get(object, key) {
      const value = Reflect.get(object, key, object);
      if (typeof value === "function") {
        return (...args) => {
          const result = value.apply(object, args);
          const what = `${name}.${String(key)}()`;
          if (thenable(result)) return within(result, what, limit);
          return chained && result !== null && typeof result === "object" ? limited(result, what, { chained, limit }) : result;
        };
      }
      return deep.includes(key) && value ? limited(value, `${name}.${String(key)}`, { limit }) : value;
    },
    set: (object, key, value) => Reflect.set(object, key, value, object),
  });
}

/**
 * Waits on observable state, never on time alone: `check` is polled until it returns something truthy, which is
 * returned. A failure names what it waited for and the last value or error it saw. A check that never answers counts
 * against the same limit (it has at least `least` milliseconds of its own).
 */
export async function waitUntil(check, { what = "a condition", timeout = 20_000, interval = 20, least = 5_000 } = {}) {
  const end = performance.now() + timeout;
  let last;
  for (;;) {
    try {
      const value = await within((async () => check())(), `one check of ${what}`, Math.max(Math.ceil(end - performance.now()), least));
      if (value) return value;
      last = value;
    } catch (error) {
      last = error;
    }
    if (performance.now() > end) {
      const detail = last instanceof Error ? last.stack : JSON.stringify(last);
      throw new Error(`Timed out after ${timeout} ms waiting for ${what}. Last: ${detail}`);
    }
    await new Promise((resolve) => setTimeout(resolve, interval));
  }
}
