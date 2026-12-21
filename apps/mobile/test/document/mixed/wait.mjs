/**
 * Waits on observable state, never on time alone: `check` is polled until it returns something truthy, which is
 * returned. A failure names what it waited for and the last value or error it saw.
 */
export async function waitUntil(check, { what = "a condition", timeout = 20_000, interval = 20 } = {}) {
  const end = performance.now() + timeout;
  let last;
  for (;;) {
    try {
      const value = await check();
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
