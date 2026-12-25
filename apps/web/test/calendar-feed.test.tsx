import { IsRestoringProvider, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { t, type CalendarFeedInfo } from "@nibloft/shared";
import { type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { FeedPanel } from "../src/database/CalendarBlockView";

vi.mock("../src/lib/session", () => ({ useSession: () => ({ user: { id: "alice", role: "member" } }) }));
vi.mock("../src/lib/branding", () => ({ useBranding: () => ({ name: "Nibloft" }) }));
vi.mock("../src/database/Popover", () => ({ Popover: ({ children }: { children: ReactNode }) => <>{children}</> }));

function render(info: CalendarFeedInfo) {
  const client = new QueryClient();
  client.setQueryData(["calendar-feed", "page", "block"], info);
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <IsRestoringProvider value>
        <FeedPanel anchor={{} as HTMLElement} pageId="page" blockId="block" onClose={() => {}} />
      </IsRestoringProvider>
    </QueryClientProvider>,
  );
}

it("names the databases a calendar feed leaves out, before and after the link is made", () => {
  const feed = { url: "https://notes.example/api/ical/token.ics" };
  const notice = t("calendarBlock.feedLeftOut", { names: `Projects, ${t("common.untitled")}` });
  for (const made of [null, feed]) expect(render({ feed: made, leftOut: ["Projects", ""] })).toContain(notice);
  // Nothing is said where no space has turned public links off.
  const plain = render({ feed, leftOut: [] });
  expect(plain).toContain(feed.url);
  expect(plain).not.toContain(t("calendarBlock.feedLeftOut", { names: "" }).slice(0, 20));
});
