import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { t } from "@nibloft/shared";
import { InferenceDialog } from "../src/text-inference/InferenceDialog";
import { createInferenceController } from "../src/text-inference/controller";
import type { InferenceClient, Model, Quote } from "../src/text-inference/client";

vi.mock("../src/lib/branding", () => ({ BrandLogo: () => null, useBranding: () => ({ name: "Nibloft", customName: false, logoUrl: null }) }));

it("requires a separate confirmation with the quoted cap, rate, mode and input and shows escaped provider text", async () => {
  const model: Model = { id: "fixture-model", mode: "hosted", contextTokens: 200, outputTokens: 50, availability: "available" };
  const quote: Quote = {
    quoteId: "fixture-quote",
    confirmation: "opaque-confirmation",
    model: model.id,
    expiresAt: Date.now() + 30_000,
    inputTokenUpperBound: 12,
    outputTokenLimit: 24,
    maxCredits: 0,
    customerRate: { id: "fixture-rate", perMillion: { input: 4, cachedInput: 0, output: 5 } },
  };
  const usage = { inputTokens: 2, cachedInputTokens: 1, outputTokens: 3 };
  const answer = '<img src="x" onerror="alert(1)">';
  const client: InferenceClient = {
    models: vi.fn(async () => [model]),
    quote: vi.fn(async () => quote),
    confirm: vi.fn(async () => ({ status: "settled", usage, answer }) as const),
    status: vi.fn(),
  };
  const controller = createInferenceController({ client, current: () => true, onAbsent: () => {} });
  const html = () => renderToStaticMarkup(<InferenceDialog state={controller.getState()} controller={controller} />);
  await controller.discover();
  controller.open("  exact fixture text\n  ");
  const composing = html();
  expect(composing).toContain('aria-modal="true"');
  expect(composing).not.toContain(t("inference.confirm"));
  expect(composing).toContain(`disabled="">${t("inference.requestQuote")}</button>`);
  controller.edit({ mode: "hosted", model });
  await controller.quote();
  expect(client.confirm).not.toHaveBeenCalled();
  const review = html();
  expect(review).toContain(quote.model);
  expect(review).toContain(t("inference.hosted"));
  expect(review).toContain(t("inference.maxCredits", { max: "0" }));
  expect(review).toContain("fixture-rate");
  expect(review).toContain("exact fixture text");
  expect(review).not.toContain(quote.confirmation);
  expect(review).toContain(t("inference.confirm"));
  controller.revise();
  controller.edit({ input: "  reviewed edit\n  " });
  await controller.confirm();
  expect(client.confirm).not.toHaveBeenCalled();
  await controller.quote();
  expect(html()).toContain("reviewed edit");
  await controller.confirm();
  expect(client.confirm).toHaveBeenCalledExactlyOnceWith(quote.quoteId, quote.confirmation, "  reviewed edit\n  ", expect.any(AbortSignal));
  const result = html();
  expect(result).not.toContain("<img");
  expect(result).toContain("&lt;img");
  expect(client.status).not.toHaveBeenCalled();
});
