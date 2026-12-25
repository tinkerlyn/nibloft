import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { Modal } from "../src/components/ui";

vi.mock("../src/lib/branding", () => ({ useBranding: () => ({ name: "Nibloft" }) }));

it("lets a dialog taller than the screen scroll, so its buttons can be reached on a phone", () => {
  const html = renderToStaticMarkup(
    <Modal title="Share" onClose={() => {}}>
      <button>Close</button>
    </Modal>,
  );
  expect(html).toMatch(/^<div class="nt-backdrop [^"]*\boverflow-y-auto\b/);
});
