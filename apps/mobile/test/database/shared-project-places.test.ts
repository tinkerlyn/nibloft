// Every file of the app that asks what somebody may do with a database, or takes one as a place, and what it does for somebody
// who has one project of it, or edits one project of a database that they may read. A file that starts to ask must be put in here.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";

const src = new URL("../../src/", import.meta.url).pathname;
const asks = /canEditCells|canCreate\b|canConfigure|writeReason|createReason|schema\.role|writableParent\(|pageWritable\(|canWriteProperties|kind *(?:===|!==|=|<>) *["']database["']|->>'kind' (?:=|<>) 'database'/;

const places = {
  /** The role of the item decides, and where a new one goes its project: `model/rights.ts` and `policy/copies.ts`. */
  item: [
    "database/model/rights.ts", "database/model/types.ts", "database/model/view.ts", "database/model/index.ts", "database/model/relationChoices.ts",
    "database/DatabasePage.tsx", "database/DatabaseRowPage.tsx", "database/rowActions.ts", "database/writes.ts", "database/groupMenu.ts", "database/ordering.ts",
    "database/drag/useRowDrag.tsx", "database/table/TableView.tsx", "database/board/BoardView.tsx", "database/list/ListView.tsx", "database/calendar/CalendarView.tsx",
    "database/cells/index.tsx", "database/cells/core/value.ts", "database/cells/advanced/RelationFields.tsx", "database/cells/popover/content.ts", "database/cells/popover/PopoverCellEditor.tsx",
    "document/read/DocumentReader.tsx", "document/drafts.ts", "document/edit/gate.ts", "document/edit/pageAccess.ts", "document/live/access.ts", "policy/pending.ts", "policy/document-access.ts", "sidebar/creationAccess.ts",
  ],
  /** Columns, views, forms and how item pages are arranged: for those who may edit the whole database, and hidden from others. */
  whole: [
    "database/schema/choices.ts", "database/schema/notSent.ts", "database/schema/PropertySettings.tsx", "database/view-config/projection.ts", "database/view-config/writes.ts",
    "database/presentation/document.ts", "database/presentation/arrangement.ts", "forms/admin/projection.ts", "sync/outbox.ts",
  ],
  /** Chooses a place for something new, or to move to, among those that can be written: one of which somebody has a part is none. */
  place: ["capture/CaptureDestination.tsx", "file/create.ts", "import/destinations.ts", "sidebar/model.ts", "plugins/timer/tracking/destination.ts", "plugins/timer/tracking/journal.ts"],
  /** Shows or keeps what the catalog has of a page. One of which somebody has a part is left out, or opens with "not available". */
  listed: ["shell/AppShell.tsx", "home/useHomeData.ts", "home/widgets.tsx", "library/DiscoveryViews.tsx", "page-actions/model.ts", "downloads/hierarchy.ts", "document/edit/MentionList.tsx"],
  /** What is kept: the same for a part as for the whole, as far as the copy goes. */
  kept: [
    "database/model/replica.ts", "database/model/purge.ts", "sync/catalog.ts", "downloads/model.ts", "downloads/queue.ts", "downloads/store.ts", "shell/pageDownload.ts",
    "policy/copies.ts", "ink/sync/cache.ts", "sync/personal/foreground.ts",
  ],
  /** Only names a page or draws its mark. Whether it may be changed comes from the page or item that shows it. */
  drawn: ["pageLinks/LinkGroups.tsx"],
  /** Something else of the same name. */
  other: [
    "database/presentation/ArrangeSheet.tsx", "gallery/TemplateGallery.tsx", "discussion/DiscussionScreen.tsx", "forms/admin/FormControls.tsx",
    "plugins/timer/tracking/remote.ts", "plugins/timer/tracking/TrackerRun.tsx",
  ],
};

const files = readdirSync(src, { recursive: true, encoding: "utf8" }).filter((path) => /\.tsx?$/.test(path) && !/\.test\./.test(path));

it("knows each place that takes a database", () => {
  const asking = files.filter((path) => asks.test(readFileSync(join(src, path), "utf8")));
  expect(asking.sort()).toEqual(Object.values(places).flat().sort());
});

/**
 * The same for features of a space (`src/features/places.ts`). Somebody with one project isn't in the space, and the server tells
 * them nothing of its features: `test/features/real-server.test.mjs` has such a person.
 */
const features = /\b(?:isOn|placesIn|placeAt|drawsSection|useFeatures|readFeatures|switchFeature|readProgress)\(|admin\.features/;
const ofFeatures = {
  /** Only for spaces that they are in: somebody with one project has neither "Trackers" nor its page. */
  places: ["features/context.ts", "features/places.ts", "features/FeaturePlacePage.tsx", "sidebar/model.ts", "commands/actions.ts", "shell/AppShell.tsx"],
  /** The switches: for owners of the space. */
  switches: ["spaces/SpaceSettingsSheet.tsx", "features/FeatureSettings.tsx"],
  /** On the page of their project: the server is asked, and counts the items that they may read. */
  sections: ["features/PluginSection.tsx", "features/trackers/Progress.tsx", "database/DatabaseRowPage.tsx"],
  /** The requests themselves. */
  asks: ["features/remote.ts"],
};

it("knows each place that asks for a feature of a space", () => {
  const named = ["database/ordering.ts"]; // A `placeAt` of its own, for a row among others.
  const asking = files.filter((path) => !named.includes(path) && features.test(readFileSync(join(src, path), "utf8")));
  expect(asking.sort()).toEqual(Object.values(ofFeatures).flat().sort());
});
