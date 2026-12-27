import { Suspense, type ComponentType } from "react";
import { renderToReadableStream, renderToString } from "react-dom/server.browser";
import { afterEach, describe, expect, it, vi } from "vitest";
import { code, screen, useCode } from "../src/lib/screens";

const Tasks = ({ name }: { name: string }) => <p>{name}</p>;
const inFrame = (Place: ComponentType<{ name: string }>) => (
  <Suspense fallback="waiting">
    <Place name="Tasks" />
  </Suspense>
);

afterEach(() => vi.useRealTimers());

describe("screens loaded on demand", () => {
  it("wait for their code when it isn't there yet", async () => {
    const load = vi.fn(async () => ({ Tasks }));
    const Place = screen(code(load), (m) => m.Tasks);
    const stream = await renderToReadableStream(inFrame(Place));
    await stream.allReady;
    expect(await new Response(stream).text()).toContain("<p>Tasks</p>");
    expect(load).toHaveBeenCalledOnce();
  });

  it("are drawn at once, without the loading state, when loaded ahead with any screen of the same part", async () => {
    const load = vi.fn(async () => ({ Tasks }));
    const part = code(load);
    const Place = screen(part, (m) => m.Tasks);
    expect(renderToString(inFrame(Place))).toContain("waiting");
    await Promise.all([part.preload(), part.preload()]);
    const html = renderToString(inFrame(Place));
    expect(html).toContain("<p>Tasks</p>");
    expect(html).not.toContain("waiting");
    expect(load).toHaveBeenCalledOnce();
  });

  it("that failed to load ahead are asked for again when opened, and only then reported", async () => {
    const load = vi.fn(async () => ({ Tasks })).mockRejectedValueOnce(new TypeError("Failed to fetch dynamically imported module"));
    const part = code(load);
    await expect(part.preload()).resolves.toBeUndefined();
    expect(part.loaded()).toBeUndefined();
    const stream = await renderToReadableStream(inFrame(screen(part, (m) => m.Tasks)));
    await stream.allReady;
    expect(await new Response(stream).text()).toContain("<p>Tasks</p>");
  });

  it("that failed when opened report it, and are asked for again when opened later", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    const failure = new TypeError("Failed to fetch dynamically imported module");
    const load = vi.fn(async () => ({ Tasks })).mockRejectedValueOnce(failure);
    const Place = screen(code(load), (m) => m.Tasks);
    await expect(renderToReadableStream(<Place name="Tasks" />)).rejects.toBe(failure);
    // Drawn again to report the failure: not a new request each time.
    await expect(renderToReadableStream(<Place name="Tasks" />)).rejects.toBe(failure);
    expect(load).toHaveBeenCalledOnce();
    vi.advanceTimersByTime(1_000);
    const stream = await renderToReadableStream(<Place name="Tasks" />);
    expect(await new Response(stream).text()).toContain("<p>Tasks</p>");
  });
});

describe("code whose loading state its user shows", () => {
  it("is there at once when loaded ahead, and doesn't suspend while it isn't", async () => {
    const part = code(async () => ({ Tasks }));
    const Place = ({ name }: { name: string }) => {
      const Tasks = useCode(part)?.Tasks;
      return Tasks ? <Tasks name={name} /> : <p>own state</p>;
    };
    expect(renderToString(inFrame(Place))).toContain("own state");
    await part.preload();
    expect(renderToString(inFrame(Place))).toContain("<p>Tasks</p>");
  });
});
