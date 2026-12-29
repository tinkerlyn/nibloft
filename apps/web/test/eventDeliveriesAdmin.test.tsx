import { LOCALES, setLocaleResolver, t, type GivenUpDelivery } from "@nibloft/shared";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { api } from "../src/lib/api";
import { EventDeliveriesAdmin } from "../src/pages/EventDeliveriesAdmin";
import { button, expand, text } from "./machineKeysTree";

const list = vi.hoisted(() => ({ data: [] as unknown[] }));
vi.mock("@tanstack/react-query", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tanstack/react-query")>()),
  useQuery: () => ({ data: list.data, error: null }),
  useMutation: ({ mutationFn }: { mutationFn: (input: unknown) => unknown }) => ({ mutate: mutationFn, error: null, isPending: false }),
  useQueryClient: () => ({ invalidateQueries: async () => {} }),
}));
vi.mock("../src/lib/api", async (importOriginal) => ({ ...(await importOriginal<typeof import("../src/lib/api")>()), api: vi.fn() }));
// The editor needs a document as soon as it is loaded.
vi.mock("../src/editor/nodes", () => ({ formatSize: String }));
vi.mock("../src/lib/branding", () => ({ BrandLogo: () => null, useBranding: () => ({ name: "Nibloft" }) }));

const given = (id: number, error: string | null): GivenUpDelivery => ({
  id,
  handler: `Handler ${id}`,
  at: "2026-12-29T10:00:00.000Z",
  givenUpAt: "2026-12-30T10:00:00.000Z",
  attempts: 10,
  error,
});
beforeEach(() => setLocaleResolver(() => "en"));
afterEach(() => setLocaleResolver(() => "en"));

it("shows nothing while nothing was given up", () => {
  list.data = [];
  expect(expand(<EventDeliveriesAdmin />)).toEqual([]);
});

it("says what didn't happen and why, in every language", () => {
  list.data = [given(1, "restored"), given(2, "TypeError"), given(3, null)];
  for (const locale of LOCALES) {
    setLocaleResolver(() => locale);
    const shown = text(expand(<EventDeliveriesAdmin />));
    for (const part of [t("deliveries.title"), "Handler 1", t("deliveries.reason.restored"), "TypeError", t("deliveries.attempts", { count: 10 })])
      expect(shown).toContain(part);
  }
});

it("tries one again, and dismisses one", () => {
  list.data = [given(7, "timeout")];
  const ui = expand(<EventDeliveriesAdmin />);
  button(ui, "Try again").props.onClick();
  button(ui, "Dismiss").props.onClick();
  expect(vi.mocked(api).mock.calls).toEqual([
    ["/admin/event-deliveries/7/retry", { method: "POST" }],
    ["/admin/event-deliveries/7", { method: "DELETE" }],
  ]);
});
