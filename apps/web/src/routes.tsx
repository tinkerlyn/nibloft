import { lazy, Suspense } from "react";
import { Route } from "react-router-dom";
import type { PublicUser } from "@nibloft/shared";
import { GuestHomePage, HomePage, InboxPage } from "./pages/HomePage";
import { AdminPage } from "./pages/AdminPage";
import { PagePage } from "./pages/PagePage";
import { WorkspacePage } from "./pages/WorkspacePage";
import { TrashPage } from "./pages/TrashPage";
import { RemindersPage } from "./pages/RemindersPage";
import { CapturePage } from "./components/QuickCapture";
import { AccountPage } from "./pages/AccountPage";
import { LibraryPage } from "./pages/LibraryPage";
import { SyncPage } from "./pages/SyncPage";
import { TasksPage } from "./tasks/TasksPage";
import { FilePage } from "./pages/FilePage";

// The graph (and its layout code) loads only when opened.
const GraphPage = lazy(() => import("./pages/GraphPage").then((m) => ({ default: m.GraphPage })));

/**
 * The places of the app, inside its frame. Drawn by the main pane (under the app shell) and by the side pane of the
 * split view (components/SplitView.tsx), so that a new place can be shown in either.
 */
export function placeRoutes(user: Pick<PublicUser, "role">) {
  return (
    <>
      <Route index element={user.role === "guest" ? <GuestHomePage /> : <HomePage />} />
      {user.role !== "guest" && <Route path="/inbox" element={<InboxPage />} />}
      <Route path="/page/:id" element={<PagePage />} />
      <Route path="/file/:attachmentId" element={<FilePage />} />
      <Route path="/workspace/:id" element={<WorkspacePage />} />
      <Route path="/trash" element={<TrashPage />} />
      <Route path="/pages" element={<LibraryPage />} />
      <Route
        path="/graph"
        element={
          <Suspense fallback={null}>
            <GraphPage />
          </Suspense>
        }
      />
      <Route path="/reminders" element={<RemindersPage />} />
      <Route path="/tasks" element={<TasksPage />} />
      <Route path="/capture" element={<CapturePage />} />
      {/* A settings area opens on its first section, each on its own page (components/SettingsLayout.tsx). */}
      <Route path="/account" element={<AccountPage />} />
      <Route path="/account/:section" element={<AccountPage />} />
      <Route path="/sync" element={<SyncPage />} />
      {user.role === "admin" && <Route path="/admin" element={<AdminPage />} />}
      {user.role === "admin" && <Route path="/admin/:section" element={<AdminPage />} />}
    </>
  );
}
