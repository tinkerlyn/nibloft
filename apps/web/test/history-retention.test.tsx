import { auditActionLabel, auditCategoryOf, LOCALES, setLocaleResolver, t, tIn } from "@nibloft/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HistoryRetentionBatch, HistoryRetentionSettings } from "../src/pages/HistoryRetentionSettings";
import { api } from "../src/lib/api";

vi.mock("../src/lib/api", () => ({ api: vi.fn(), ApiError: Error }));
vi.mock("../src/lib/branding", () => ({ useBranding: () => ({ name: "Nibloft" }) }));

const policy = vi.hoisted(() => ({ limits: {} as { historyDays?: number } }));
vi.mock("../src/lib/client-policy", () => ({ useWorkspacePolicy: () => policy }));

const now = Date.UTC(2026, 9, 20, 12);
const preview = {
  id: "batch",
  historyDays: 2,
  cutoff: now - 172_800_000,
  eligibleAt: now,
  expiresAt: now + 60_000,
  versions: [{ id: "snapshot-fixture", pageId: "page-fixture", createdAt: now - 259_200_000 }],
  hasMore: true,
};
const onApprove = vi.fn();

afterEach(() => {
  policy.limits = {};
  vi.useRealTimers();
  setLocaleResolver(() => "en");
});

describe("history retention settings", () => {
  const render = () =>
    renderToStaticMarkup(
      <QueryClientProvider client={new QueryClient()}>
        <HistoryRetentionSettings workspaceId="workspace-fixture" />
      </QueryClientProvider>,
    );

  it("says nothing while the history of the space has no limit", () => {
    expect(render()).toBe("");
  });

  it("offers an explicit first step and makes no request when settings render", () => {
    policy.limits = { historyDays: 30 };
    const html = render();
    expect(html).toContain(t("historyRetention.begin"));
    expect(html).not.toContain(t("historyRetention.apply"));
    expect(api).not.toHaveBeenCalled();
  });

  it("shows exact version IDs and requires a fresh, initially unchecked consent for the displayed batch", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(now);
    const html = renderToStaticMarkup(<HistoryRetentionBatch preview={preview} onApprove={onApprove} />);
    expect(html).toContain("snapshot-fixture");
    expect(html).toContain("page-fixture");
    expect(html).toContain(t("historyRetention.more"));
    expect(html).toContain(t("historyRetention.confirm"));
    expect(html).toContain('type="checkbox"');
    expect(html).not.toContain('checked=""');
    expect(html).toMatch(/<button[^>]+disabled=""[^>]*>Remove approved versions<\/button>/);
    expect(onApprove).not.toHaveBeenCalled();
  });

  it.each([
    ["grace", { ...preview, eligibleAt: now + 1 }, "historyRetention.gracePeriod"],
    ["expired", { ...preview, expiresAt: now }, "historyRetention.expired"],
    ["empty", { ...preview, versions: [], hasMore: false }, "historyRetention.batch"],
  ] as const)("offers no approval while the batch is %s", (_state, batch, key) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(now);
    const html = renderToStaticMarkup(<HistoryRetentionBatch preview={{ ...batch, versions: [...batch.versions] }} onApprove={onApprove} />);
    expect(html).toContain(t(key, { count: 0, total: 0 }));
    expect(html).not.toContain(t("historyRetention.apply"));
  });

  it.each(LOCALES)("localizes the retention activity actions in %s", (locale) => {
    setLocaleResolver(() => locale);
    for (const action of ["workspace.history_retention_started", "workspace.history_retention_applied"] as const) {
      expect(auditCategoryOf(action)).toBe("content");
      expect(auditActionLabel(action)).toBe(tIn(locale, `audit.action.${action}`));
      expect(auditActionLabel(action)).not.toContain(action);
    }
  });
});
