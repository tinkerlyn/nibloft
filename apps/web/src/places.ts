// The app's frame and the places people go to all day, loaded together (lib/screens.ts): they share nearly all their
// code, and apart they would be some fifty small files. What is opened now and then is loaded on its own.
export { AppShell } from "./components/AppShell";
export { PageSkeleton } from "./components/Skeleton";
export { CapturePage } from "./components/QuickCapture";
export { FilePage } from "./pages/FilePage";
export { GuestHomePage, HomePage } from "./pages/HomePage";
export { LibraryPage } from "./pages/LibraryPage";
export { PagePage } from "./pages/PagePage";
export { TrashPage } from "./pages/TrashPage";
export { UnavailablePage } from "./pages/UnavailablePage";
export { WorkspacePage } from "./pages/WorkspacePage";
export { TasksPage } from "./tasks/TasksPage";
