import { dateTimeFormat, LOCALES, setLocaleResolver, t, type FailingLinkProvider, type GivenUpDelivery } from "@nibloft/shared";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { api } from "../src/lib/api";
import { EventDeliveriesAdmin } from "../src/pages/EventDeliveriesAdmin";
import { button, expand, text } from "./machineKeysTree";

const list = vi.hoisted(() => ({ deliveries: [] as unknown[], linkProviders: [] as unknown[] }));
vi.mock("@tanstack/react-query", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tanstack/react-query")>()),
  useQuery: () => ({ data: list, error: null }),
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
beforeEach(() => {
  list.linkProviders = [];
  setLocaleResolver(() => "en");
});
afterEach(() => setLocaleResolver(() => "en"));

it("shows nothing while nothing was given up", () => {
  list.deliveries = [];
  expect(expand(<EventDeliveriesAdmin />)).toEqual([]);
});

it("says what didn't happen and why, in every language", () => {
  list.deliveries = [given(1, "restored"), given(2, "TypeError"), given(3, null)];
  for (const locale of LOCALES) {
    setLocaleResolver(() => locale);
    const shown = text(expand(<EventDeliveriesAdmin />));
    for (const part of [t("deliveries.title"), "Handler 1", t("deliveries.reason.restored"), "TypeError", t("deliveries.attempts", { count: 10 })])
      expect(shown).toContain(part);
  }
});

it("tries one again, and dismisses one", () => {
  list.deliveries = [given(7, "timeout")];
  const ui = expand(<EventDeliveriesAdmin />);
  button(ui, "Try again").props.onClick();
  button(ui, "Dismiss").props.onClick();
  expect(vi.mocked(api).mock.calls).toEqual([
    ["/admin/event-deliveries/7/retry", { method: "POST" }],
    ["/admin/event-deliveries/7", { method: "DELETE" }],
  ]);
});

it("says which provider of web links doesn't answer, since when and why", () => {
  list.deliveries = [];
  const provider: FailingLinkProvider = {
    id: "github",
    name: "GitHub",
    since: "2026-12-29T10:00:00.000Z",
    nextAt: "2026-12-30T10:00:00.000Z",
    attempts: 4,
    error: "slow_down",
  };
  list.linkProviders = [provider, { ...provider, id: "other", error: "The token expired." }];
  for (const locale of LOCALES) {
    setLocaleResolver(() => locale);
    const shown = text(expand(<EventDeliveriesAdmin />));
    const time = (iso: string) => dateTimeFormat({ dateStyle: "short", timeStyle: "short" }).format(new Date(iso));
    for (const part of [
      t("deliveries.links", { name: "GitHub" }),
      t("deliveries.linksSince", { time: time(provider.since), next: time(provider.nextAt) }),
      t("deliveries.reason.slow_down"),
      "The token expired.",
      t("deliveries.attempts", { count: 4 }),
    ])
      expect(shown).toContain(part);
    expect(shown).not.toContain(t("deliveries.help"));
  }
});
