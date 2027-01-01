import { Suspense } from "react";
import { Navigate, Outlet, Route, useLocation, useParams } from "react-router-dom";
import type { PublicUser } from "@nibloft/shared";
import {
  AccountPage,
  AdminPage,
  CapturePage,
  FilePage,
  GraphPage,
  GuestHomePage,
  HomePage,
  ItemPage,
  LibraryPage,
  PagePage,
  PageSkeleton,
  InboxPage,
  TasksPage,
  TrashPage,
  UnavailablePage,
  WorkspacePage,
  featurePlaces,
  type FeaturePlace,
} from "./lib/screens";
import { useModuleOn } from "./lib/modules";
import { useWorkspaces } from "./lib/queries";

/**
 * Around all the places, so that the one shown stays until the code of the next one is there. One whose module is off is
 * like an address that doesn't exist: it goes to Home, without loading any code.
 */
function Place() {
  if (!useModuleOn(useLocation().pathname)) return <Navigate to="/" replace />;
  return (
    <Suspense fallback={<PageSkeleton />}>
      <Outlet />
    </Suspense>
  );
}

/**
 * A place of a feature, in a space where it is on. Elsewhere, or for somebody who isn't in the space, it says that there is
 * nothing here: the same as an address that no feature has.
 */
function OfFeature({ place: { feature, Screen } }: { place: FeaturePlace }) {
  const { id = "" } = useParams();
  const spaces = useWorkspaces();
  if (spaces.isLoading) return <PageSkeleton />;
  if (!spaces.data?.find((space) => space.id === id)?.features?.includes(feature)) return <UnavailablePage />;
  return <Screen key={id} workspaceId={id} />;
}

/**
 * The places of the app, inside its frame. Drawn by the main pane (under the app shell) and by the side pane of the
 * split view (components/SplitView.tsx), so that a new place can be shown in either.
 */
export function placeRoutes(user: Pick<PublicUser, "role">) {
  return (
    <Route element={<Place />}>
      <Route index element={user.role === "guest" ? <GuestHomePage /> : <HomePage />} />
      <Route path="/page/:id" element={<PagePage />} />
      <Route path="/item/:key" element={<ItemPage />} />
      <Route path="/file/:attachmentId" element={<FilePage />} />
      <Route path="/workspace/:id" element={<WorkspacePage />} />
      {featurePlaces.map((place) => (
        <Route key={place.path} path={`/workspace/:id/${place.path}`} element={<OfFeature place={place} />} />
      ))}
      <Route path="/workspace/:id/*" element={<UnavailablePage />} />
      <Route path="/trash" element={<TrashPage />} />
      <Route path="/pages" element={<LibraryPage />} />
      <Route path="/graph" element={<GraphPage />} />
      <Route path="/reminders" element={<InboxPage />} />
      <Route path="/tasks" element={<TasksPage />} />
      {user.role !== "guest" && <Route path="/capture" element={<CapturePage />} /> }
      {/* A settings area opens on its first section, each on its own page (components/SettingsLayout.tsx). */}
      <Route path="/account" element={<AccountPage />} />
      <Route path="/account/:section" element={<AccountPage />} />
      {user.role === "admin" && <Route path="/admin" element={<AdminPage />} />}
      {user.role === "admin" && <Route path="/admin/:section" element={<AdminPage />} />}
    </Route>
  );
}
