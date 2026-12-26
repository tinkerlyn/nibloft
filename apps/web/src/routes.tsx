import { Suspense } from "react";
import { Outlet, Route } from "react-router-dom";
import type { PublicUser } from "@nibloft/shared";
import { PageSkeleton } from "./components/Skeleton";
import {
  AccountPage,
  AdminPage,
  CapturePage,
  FilePage,
  GraphPage,
  GuestHomePage,
  HomePage,
  LibraryPage,
  PagePage,
  RemindersPage,
  TasksPage,
  TrashPage,
  WorkspacePage,
} from "./lib/screens";

/** Around all the places, so that the one shown stays until the code of the next one is there. */
const PLACE = (
  <Suspense fallback={<PageSkeleton />}>
    <Outlet />
  </Suspense>
);

/**
 * The places of the app, inside its frame. Drawn by the main pane (under the app shell) and by the side pane of the
 * split view (components/SplitView.tsx), so that a new place can be shown in either.
 */
export function placeRoutes(user: Pick<PublicUser, "role">) {
  return (
    <Route element={PLACE}>
      <Route index element={user.role === "guest" ? <GuestHomePage /> : <HomePage />} />
      <Route path="/page/:id" element={<PagePage />} />
      <Route path="/file/:attachmentId" element={<FilePage />} />
      <Route path="/workspace/:id" element={<WorkspacePage />} />
      <Route path="/trash" element={<TrashPage />} />
      <Route path="/pages" element={<LibraryPage />} />
      <Route path="/graph" element={<GraphPage />} />
      <Route path="/reminders" element={<RemindersPage />} />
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
