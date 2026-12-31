# Nibloft for iPad · shell and screen layout

This is the layout every iPad screen follows. Feature agents read it before building a screen; if a question about
layout or behaviour isn't answered here, ask in the issue rather than guess, and add the answer here.

- Values (colours, sizes, durations) come from [`src/design/tokens.ts`](../../src/design/tokens.ts). Never type a hex,
  a size or a duration into a screen: name the token.
- Shared building blocks (sidebar row, toolbar group, inspector section, sheet, chip, banner, palette…) are in
  [`components.md`](components.md). Reuse them; don't draw a second version.
- The web app is the reference for words, order and behaviour. Where the iPad does something else, this file says so
  and why, in one line marked **Deviation**.

Settled by the owner and not reopened here: direction A of the mockups (persistent sidebar, toolbar, inspector) is the
shell; File, Notebook and Whiteboard pages use direction C's focus mode with a floating Pencil palette; direction B's
"open beside" gives each pane its own tabs. The sidebar matches the web (all
spaces, same order and hierarchy); everything is native (no web views); PencilKit draws ink.

Contents: [1 Principles](#1-principles) · [2 Window sizes](#2-window-sizes) · [3 The shell](#3-the-shell) ·
[4 Sidebar](#4-sidebar) · [5 Toolbar](#5-toolbar) · [6 Inspector](#6-inspector) · [7 Page frame](#7-page-frame) ·
[8 Focus mode and the Pencil palette](#8-focus-mode-and-the-pencil-palette) · [9 Open beside](#9-open-beside) ·
[10 The seven screens](#10-the-seven-screens) · [11 States](#11-states) · [12 Appearance and accessibility](#12-appearance-and-accessibility) ·
[13 Pointer, keyboard and menu bar](#13-pointer-keyboard-and-menu-bar) · [14 Open questions](#14-open-questions-for-the-owner) · [My account](#my-account)

---

## 1. Principles

1. **System first.** Where iPadOS 26 has the control (split view with inspector column, navigation bar, sheets,
   popovers, menus, context menus, segmented controls, search field), use the real one. Draw our own only where the
   system has nothing (the Pencil palette, chips, page content). components.md lists which is which.
2. **Same words, same order as the web.** Labels come from the shared translations (`packages/shared/src/i18n`).
   The sidebar, the page menu and the reader's tools appear in the web's order.
3. **One place per thing.** Properties and comments live in the inspector; ink tools live in the Pencil palette;
   navigation lives in the sidebar. Other entry points (the title capsule, a toolbar button) open those same places.
4. **Ink surfaces get the room.** On File, Notebook and Whiteboard pages the panels step aside (focus mode).
5. **Nothing only by gesture or colour.** Every swipe, squeeze or drag has a button or a menu command; every colour has
   a text label.

## 2. Window sizes

iPadOS 26 windows resize freely. Layout depends on the **window's** width, not the device. Four classes
(`layoutClass()` in tokens.ts):

| Class | Window width | Sidebar | Inspector | Example windows |
| --- | --- | --- | --- | --- |
| `wide` | ≥ 1220 | docked | docked beside the sidebar | 13″ landscape full screen (1366 × 1024 Air, 1376 × 1032 Pro) |
| `regular` | 900–1219 | docked | docked, and the sidebar steps aside while it is open | 11″ landscape (1180 × 820 Air, 1210 × 834 Pro); 13″ portrait (1024 × 1366, 1032 × 1376) |
| `medium` | 600–899 | overlays the page | overlays the page (trailing panel) | 11″ portrait (820 × 1180, 834 × 1210); half of a 13″ landscape screen (≈ 680) |
| `compact` | < 600 | root of a navigation stack | sheet | half of an 11″ landscape screen (≈ 585); a third of the screen (≈ 375–450); the narrowest window |

- The thresholds are computed, not arbitrary: `regular` = sidebar 300 + `contentMin` 600; `wide` = sidebar 300 +
  inspector 320 + 600 (`canDockSidebar()`, `canDockBoth()`). If the person resizes the sidebar or inspector, the same
  rule applies with their widths.
- The split view's horizontal size class decides between one column (compact) and columns (regular). Use the system's
  size class for that switch, and `layoutClass()` only to refine "regular". They agree at 600 within a few points; when
  they disagree, the size class wins.
- **Minimum window:** the app asks for 375 × 480 (`windowMinimum`, `UIWindowScene.sizeRestrictions.minimumSize`).
  The system may allow smaller; every screen must stay usable at 320 pt wide (`designFloorWidth`).
- **Short windows** (height < 600, `breakpoints.shortHeight`): the Pencil palette docks on a side edge instead of the
  bottom, and sheets open at the large detent.
- **Narrowest** (width < 400): the toolbar keeps at most three trailing items (the rest go in More), and the Pencil
  palette starts minimised.
- **Window controls.** In a window, iPadOS 26 puts the close/minimise/tile controls at the leading edge of the toolbar.
  The navigation bar wraps around them by itself. App-drawn chrome near the top-leading corner (focus-mode leading
  group, the overlay sidebar's header) must lay out against the window-control-aware layout guide (UIKit's corner
  adaptation for layout margins, iPadOS 26), never a fixed inset. No essential control in the top-leading 100 × 60 pt.

Collapse order when the window shrinks (each step happens only when the previous one isn't enough):

1. The inspector stops being docked: in `regular` it docks only while the sidebar steps aside; in `medium` it overlays.
2. The sidebar stops being docked and overlays (`medium`).
3. Toolbar items move into the More menu, lowest priority first (section 5 gives each type's order).
4. One column (`compact`): the sidebar becomes the root of a navigation stack, the inspector a sheet, open beside
   stacks its panes or moves the second page to a new window (section 9).

Growing the window reverses the steps, restoring what the person had open (a docked sidebar they had hidden stays
hidden). The medium sidebar overlay temporarily takes the inspector’s place. Closing the overlay or widening the
window restores the inspector if it was open.

## 3. The shell

```
 regular / wide                                                    medium (portrait 11″)
┌────────────┬───────────────────────────────────┬────────────┐   ┌──────────────────────────────┐
│  SIDEBAR   │ ◧ ‹ ›  Title          [  ⚑][◨ …] │ INSPECTOR  │   │ ◧ ‹ ›  Title    [💬 ⇪][◨ …]  │
│ (glass,    │  Breadcrumb · status              │ (glass,    │   │                              │
│  docked)   │───────────────────────────────────│  docked)   │   │          PAGE                │
│            │                                   │            │   │                              │
│            │              PAGE                 │ tabs       │   │ ┌─────────┐       ┌─────────┐│
│            │                                   │ sections   │   │ │SIDEBAR  │       │INSPECTOR││
│            │                                   │            │   │ │(overlay)│       │(overlay)││
│            │                                   │            │   │ └─────────┘       └─────────┘│
└────────────┴───────────────────────────────────┴────────────┘   └──────────────────────────────┘
```

- **The container is a `UISplitViewController`** with a sidebar column, a secondary column and the iPadOS 26 inspector
  column. Preferred route: Expo Router's `SplitView` (it is that controller, with `SplitView.Inspector`). If it can't
  yet show, hide and overlay columns from code as this spec needs, wrap the controller in a small native module
  (components.md, AppShell). Never imitate the split view with React Native views.
- The sidebar and the inspector are Liquid Glass columns floating over the page (system appearance). The page scrolls
  under the toolbar with the system's scroll-edge effect.
- **Sidebar visibility** is saved per window. Use the first button in the page toolbar, ⌘\ or ⌃⌘S. In overlay
  mode, you can also swipe from the leading edge. Choose a page, tap outside the sidebar or press Esc to close it.
- **Inspector visibility** is per window: the inspector toggle (◨), ⌥⌘I, or the comments button (opens it on Comments).
  It stays open while moving between pages of the same type; it opens on the tab last used for that type.
- **Navigation.** A page replaces the secondary column's content; back/forward (‹ ›, ⌘[ ⌘]) walk that window's history,
  like the web. Tapping the current page's row again scrolls the page to the top. In `compact`, the sidebar is the
  root of the stack; a page pushes over it, and Back returns to the sidebar.
- **Several windows.** Each iPadOS window is an independent Nibloft scene with its own sidebar, history, panes and
  focus state, restored after relaunch (work item A04b). Opening in a new window is deferred to that work item.

### Feature API

`useShell()` exposes a memoised value with the layout class, current target, navigation history controls, sidebar and
inspector visibility, focus mode, and pane controls. Call `open(target, { beside: true })` to open a target in the side
pane. `back()` and `forward()` follow the window’s history. `canBack` and `canForward` report availability.

A feature registers inspector tabs with `inspector.register(pageType, tabs)`. Each tab has an ID, a title, and a
component that receives the current target. The shell saves the last tab per page type in the scene. Register a toolbar
group with `registerToolbar({ id, placement, items })`. Each item declares its ID, title, SF Symbol, and action.
Both registrations return a cleanup function for the feature to call on unmount.

The bell (`src/notices/watching/WatchBell.tsx`) is such a group on every page and item, but not on databases or Home: filled
when one watches the page. It opens a sheet that watches or stops, and says why one watches it and who else does. Whoever may comment adds others there;
that needs a connection. A database has the bell of the view that is open instead, beside "New" in its own toolbar
(`src/notices/watching/views/ViewWatchBell.tsx`), but not on a view that needs the page it is shown on, nor in the section of a layout.

My account › Notifications has, after what this iPad alerts to, what one watches by oneself and the views one watches.

## 4. Sidebar

The iPad sidebar honours the account's hidden items (`user.sidebarHidden`, My account › Appearance › Sidebar) and the guest variant.
Shortcut order and layout can be customised per account on this iPad.

```
┌──────────────────────────────┐
│ [logo] Nibloft               │     optional instance logo and name
│ ( ⚠ Offline, 2 changes … )   │  1  sync status pill, only when something is unsent or failed
│    ⌂         ☑        🔔 3   │
│   Home      Tasks  Reminders │  2  compact shortcuts in saved order
│    ▤         ⋰         ⌕    │
│  Library    Graph    Search  │
│      ⇩             ⏱ •      │
│    Capture        Timer      │  3  two wider tiles fill the last row
│ ───────── scrolls ────────── │
│ ▾ ★ Favorites                │  4  only when there are favorites
│   📅 Exam plan — January     │
│ ▾ 👤 Personal             +  │  5  one section per space, in the person's order
│   ▸ 📚 Courses               │
│     ▾ 🧫 Cell Biology        │
│         ▦ Lectures           │      databases are tree nodes; their rows are not listed
│         ▢ Reading notes      │
│ ▸ 👥 Biology BSc          +  │
│ ▾ ⇄ Shared                   │  6  only when pages are shared with the person
│ ─────── pinned footer ────── │
│ (AO) Amara Osei        ⌃⌄  🗑 │
└──────────────────────────────┘
```

Each compact tile is at least 48 pt tall, with an 18 pt symbol above a Dynamic Type caption. The toolbar
fits as many tiles per row as the available width and text size allow, then uses the fewest rows it needs.
The rows contain as close to the same number of tiles as possible, with the larger rows first. Tiles in
each row share its full width, and shortcuts follow the saved reading order.
Turn on **Full-width shortcut buttons** to give each shortcut its own row with the icon and label side by side.
Only destinations stay selected. In My account › Appearance › Sidebar, the visible and hidden previews balance independently.
Drag a visible tile onto another to take its position.
VoiceOver actions move a tile earlier or later. Tap a minus tile to hide it or a plus tile
under Hidden shortcuts to restore it. Timer appears only when enabled. Favorites, Shared and supported Trash
retain their own switches below the grid.

A third-party plugin's sidebar item runs browser code, which the iPad never loads. Members see each item the
browser shows after the built-in tiles: its name, its emoji icon (or a puzzle-piece symbol when there is
none), dimmed, with "Available in the browser" as its VoiceOver hint and pointer tooltip. VoiceOver reads it
as a button; a tap shows an alert with the item's name and "Available in the browser". There is no "Open in browser"
yet, because the stored item carries no address. An item
hidden in the browser stays hidden. These items are not in the iPad's shortcut editor and keep the server's order.

The Notifications badge counts what is open and unread in the local inbox, due reminders included, as on the web. What was
put off counts again from its time on, also without a connection. It displays up to 99+ and exposes the full count to VoiceOver. A running Timer shows a dot. Tap the tile for the sheet or hold
for available controls. The optional brand header starts at the window-control-aware safe area. It opens Home
and keeps its plain appearance at rest, on touch-down and under the pointer. Shortcuts
start below it and scroll independently of the page tree.

The sidebar toggle is the first button in the page toolbar. It stays available in focus mode to open the
sidebar as an overlay. In compact windows, choosing a page pushes it over the sidebar root. The toggle returns
to the sidebar. The leading-edge swipe and keyboard commands remain available.

**My account › Appearance** shows the instance name and logo by default. The pinned header displays a 40 pt
mark beside the name. A custom instance keeps its “Powered by Nibloft” credit there. Each iPad stores the
branding and shortcut layout switches per account in UserDefaults, alongside collapsed spaces. The iPad uses
the bundled nib until the instance logo is available.

The profile button shows an avatar or initials and the person's name. It opens My account, Offline, New space
(members only) and Sign out. When the server tells an administrator about a newer Nibloft version, the avatar
carries the browser's amber dot, VoiceOver and the pointer tooltip add "Nibloft x.y.z is available", and the menu
gains Administration with a warning symbol and that line beneath it. Administration opens the browser's
`/admin` page in the system browser. At accessibility text sizes the system menu wraps long lines and scrolls when
it is taller than the window, so every line, the version included, stays. Legacy `newSpace` flags never hide the menu action. The adjacent Trash shortcut respects
server support, guest access and the person's sidebar preferences.

**Deviation** from mockup A. The sidebar lists all spaces as sections. Database rows appear inside the database.

**Deviation** from the web. Offline covers downloads and storage.
New space lives in the menu to keep the tree clear on smaller iPad windows. The iPad app omits
instance administration.

### Row anatomy

```
▾  👤  Personal space                           +
    ▾  📚  Courses
        ▸  🧫  Cell Biology                 ⋯   +
           📄  Reading notes
▸  👥  Learning Hub                             +
```

**Space headers** keep the exact case of the space name. Use a semibold 17 pt Dynamic Type headline
(`typography.treeHeader`), no resting fill or underline, and 20 pt between groups. Tap the leading chevron
or name to fold or unfold the space. The chevron points down when open and right when closed. The iPad
remembers closed spaces locally for each server, instance and account, even after the window is discarded.
Creating a page in a closed space reopens it. Signing out clears that account's choices. Favorites, Shared
and individual page branches still restore with the window.

| Part | Spec |
| --- | --- |
| Height | At least 44 pt at every text size (`layout.sidebarRow.minHeight`). At accessibility sizes the title wraps onto as many lines as it needs and the row grows. Lines break between words; only a word wider than the row breaks with a hyphen. |
| Accessibility sizes | The row stacks, as the system's own lists do. The title keeps the full row width after the chevron and icon. The download mark, the unsent dot, ⋯ and + move to a second line beneath it, trailing-aligned. A row with none of them has no second line, so selecting a row without a mark adds at most that line's height. Below the accessibility sizes everything stays on one line. VoiceOver reads the title and its value first, then the controls. |
| Indent | Space headers use a reduced leading inset. Root pages sit 12 pt inside the header. Each further level adds 12 pt until the title and actions need the remaining width. |
| Disclosure | A 44 × 44 pt leading button in secondary label colour for sections and tertiary for pages. Leaves reserve the same space with no button. |
| Icon | Custom images and fallback symbols fit inside a padded slot. Emoji can use their natural glyph width. The iPad uses the symbol until the custom image is available. |
| Title | Regular 15 pt Dynamic Type subheadline (`typography.treeTitle`), including when selected. Selection uses `fillSelected` and `radius.row`. Untitled pages use `labelTertiary`. |
| Actions | Space headers show only + when available. Pages reveal ⋯ and any + after the unsent dot on selection, keyboard focus or pointer hover. Each control is 44 × 44 pt. Above the first accessibility text size their glyphs stop growing and a long press shows them in the large content viewer. Hide them while renaming. |
| Download mark | A caption-sized symbol after the title for a page that is ready offline (green check), downloading, waiting, outdated or incomplete, using the page header's symbols. VoiceOver reads the state as the row's value. A page that is simply not downloaded has no mark. Only rows whose state changed are repainted. |

**Creation** uses one + with no adjacent arrow. The page menu starts with **Empty page** and **Page from
template** when the server supports them, followed by File (PDF), Notebook and Whiteboard as available. The
template gallery confirms the space or parent from which it was opened. On databases, + creates a row using
the available row types. Hide + when no creation command or type is available, including on read-only spaces
and leaf page types.

**Context menus** open on a long press or secondary click anywhere on the row title or icon. Space names
offer Space settings, creation and supported imports. Pages, subpages, databases and favorited database rows
offer navigation, favorites, copy link, duplicate, rename, move, import, trash, sharing and creation as allowed by
permissions and server support. The page ⋯ menu omits creation because + sits beside it. Inside a database,
long-press a row title for that row’s menu. Swiping a tree row reveals no actions.

**Interactions**

| Action | Result |
| --- | --- |
| Tap a row | Opens the page in the focused pane. In overlay mode the sidebar closes. |
| Tap the disclosure | Expands or collapses without opening. |
| Long press / secondary click | Show the full menu, including Open in New Tab and Open on the Side on readable pages. |
| Drag to the content area | Open on the highlighted half (section 9). Read-only items support this too. |
| Drag within the tree | Drop before or after a row (`dropLine`), onto a page to nest (`dropInside`), or onto a space header to make it a root page. Cross-space moves ask for confirmation. VoiceOver offers move up and down on sibling rows. |
| Rename | Inline text field in the row; Return saves, Esc cancels (web). |
| Keyboard | ↑ ↓ move, → expands / goes to the first child, ← collapses / goes to the parent, Return opens, Space opens without moving focus out of the sidebar. Esc cancels rename, closes an overlay or inspector, then exits focus mode. |

The pinned profile bar and page content end at the system bottom safe area with no extra shell inset. A hairline separates the shortcuts from the tree. In short windows
the header scrolls independently within 45% of the safe height.
Selection and unsent badges update the visible cells by ID.
Page edits and changes to tree order apply as row patches and collection view diffs. The app observes edit revisions on
page selection, menu open, or drag start and keeps them in the account replica for offline use.

R03 keeps the sidebar in `modules/shell` so the collection view and its split-column controller share the same native
module. Compared with the web, Favorites can collapse, sign-out asks for confirmation, and shortcut labels remain
visible on touch layouts. The row supplies its own leading disclosure button. Space export remains unavailable.
The device move command requires full page access as well as an editable
space, so iPad disables Move for editors with narrower page access.

## 5. Toolbar

The toolbar is the secondary column's navigation bar (system Liquid Glass; items are grouped in glass capsules
automatically). Leading to trailing:

```
[◧] [‹ ›]  📄 Title of the page ⌄                 [status] [type group…] [💬² ⇪] [◨ ⋯]
           Cell Biology › Lectures
```

- **Leading** starts with the sidebar toggle ◧, then Back and Forward ‹ › with history on long press.
- **Trailing** retains Inspector ◨. Global Search lives in the sidebar. Open in New Tab lives in the sidebar
  context menu, with no global + in the page toolbar.
- **Title block:** type glyph or page icon, the title (`toolbarTitle`) and a subtitle (`toolbarSubtitle`). The title is
  a button: tap opens the title menu (Rename, Change icon, Copy link, Move to…, the breadcrumb ancestors to jump to).
  The subtitle shows the breadcrumb (`Space › Parent`) by default; File pages show "PDF · page 43 of 58"; Notebook
  "Notebook · page 3 of 5"; a database "24 pages". Use the navigation item's native title and subtitle (iPadOS 26).
- **Status item** (before the trailing groups, only when needed): lock badge (`lockBadge`) when the page is locked;
  the sync pill (`syncStatus`) when this page has unsent changes, is offline-only or failed. In `compact` these move
  into the subtitle as text ("Offline · 2 changes waiting").
- **Trailing groups**, per type:

| Page type | Groups (leading → trailing) | Move to More first → last as space runs out |
| --- | --- | --- |
| Document | [Comments² · Share] [Inspector ◨ · More ⋯] | Share, Comments |
| Database | [Search · Filter · Sort] [+ New row] [Inspector · More] | Sort, Filter, Search |
| File (PDF), not in focus | [Find] [Comments · Share] [Focus ⤢ · Inspector · More] | Share, Find, Comments |
| Notebook, not in focus | [Comments · Share] [Focus · Inspector · More] | Share, Comments |
| Whiteboard, not in focus | [Comments · Share] [Focus · Inspector · More] | Share, Comments |
| Home, Library, Tasks, Reminders, Graph, Trash | [More] where the web has actions | — |

  More (⋯) is a menu: the page's commands in the web's page-menu order, the items that didn't fit, and (ink types)
  Enter Focus Mode. **Deviation** from the system: our own More menu, never the automatic overflow, so items keep their
  order. Pencil tools are never in the toolbar (section 8). **Deviation** from mockup A, which put them in the centre
  of the toolbar: the owner chose C's palette.
- Comments shows the count of open threads as a badge. Tapping it opens the inspector on Comments (in focus mode, the
  page card on Comments).
- Share opens the share sheet of Nibloft (work item A05a) for those who can manage sharing; otherwise the system
  share sheet with the page link.
- People can customise the toolbar (iPadOS toolbar customisation) only for the trailing type group; the inspector,
  More and the leading groups are fixed.

## 6. Inspector

The inspector is the details panel of the page in the focused pane. Its tabs occupy one horizontally scrolling
row (44 pt minimum). Selecting or restoring a tab brings its full label into view. Share, when available, sits
below the tabs and above the scrolling sections (`InspectorSection`, components.md). UIKit places the close button
at the trailing end of the inspector navigation bar.

| Page type | Tabs (first is the default the first time; later, the last used) |
| --- | --- |
| Document | Details · Comments · Outline |
| Database | View · Details · Comments |
| File (PDF) | Annotations · Pages · Details · Comments |
| Notebook | Details · Comments · Pages |
| Whiteboard | Details · Comments |

- **Details** (every type): title and type line ("Notebook · 5 pages · in Lectures"); the row's properties for a
  database row (name, value; tap a value to edit it in place or in a popover, as the web's RowProperties); Backlinks
  (count, tap to list); Info (created, last edited by and when, location); page actions that have no other home on
  touch (Lock, Keep Offline). Pages that aren't rows have no properties section.
- **Comments** shows the open threads by age, as on the web, so that an answer moves none of them.
  Start thread, the resolved filter and status messages scroll with the list. The pinned reply field scrolls multiline drafts internally. Cancel and Send or Save
  have 44 pt targets. When height is tight, the field keeps the full recipient label for VoiceOver and uses it as
  the empty reply placeholder. On a Document, tapping a thread scrolls the page to its passage and marks it
  (`commentHighlightActive`); on a canvas, to its pin.
- **Outline** (Document): headings, indented by level; tap jumps (web's table of contents).
- **View** (database): layout (Table, Board, Gallery, List, Calendar, Timeline), visible properties, filter, sort,
  group, as the web's view menu, for the current view.
- **Annotations** (File): filter chips (All · Mine · each study colour with its label · other people), then cards
  grouped by page (`AnnotationCard`): colour bar, label and page ("Key term · p. 43"), quote, comment, author. The card
  of an annotation being drawn sits at the top with "drawing…". Tap jumps and flashes the mark (`motion.flash`).
- **Pages** (File): a segmented choice of Thumbnails (pages with a mark where there are annotations) or Outline
  (the PDF's bookmarks), as the web's side panel. **Pages** (Notebook): sheets as thumbnails with reorder, add, paper
  and page size.

**When narrow:** `wide` docked; `regular` docked while the sidebar steps aside (closing the inspector brings the
sidebar back if it was docked); `medium` a trailing overlay panel (`radius.panel`, `material.chrome`) that stays until
closed and doesn't dim the page; `compact` a sheet with medium and large detents and a grabber, tabs at its top.
**Deviation** from mockup A, which made the portrait inspector a bottom sheet: the system inspector overlays in
regular width and becomes a sheet only in compact width; following it keeps one component and puts the inspector in
the same place in every orientation. At accessibility text sizes the docked inspector widens to 400
(`layout.inspector.accessibilityWidth`); in `regular` and below it then becomes a sheet.

## 7. Page frame

Every page has the same frame (docs/PAGE_TYPES.md: ID, title, icon, access, lock, sharing, comments, trash); only the
body differs by type. On iPad every page fills the safe-area width of its own pane, including a database row opened
as a page. Rotation, docking and Open Beside change the available width. There is no reading-column limit.

**Page gutter.** Content never touches the edge of its pane (the sidebar, the inspector, the screen edge or the other
pane of Open Beside), also on a full-width page. `GutterFrame` (`src/shell/GutterFrame.tsx`) wraps every page in a
pane, measures the pane and gives its pages one gutter from `layout.pageGutter` by the pane's width (`pageGutter()`):
48 pt from 600 pt wide (the web's `sm:px-12`), 32 pt from 400, 20 pt below (the web's `px-5`). Pages and screens do
not add a horizontal inset of their own. They read it with `usePageInset()`: a scroll view applies it as content
padding, so the scroll bar stays at the pane's edge, and a title or toolbar applies it as padding. This covers Document,
database (title, toolbar, notes and the views, which scroll inside the gutter), row page, Home, Tasks, Reminders, Library,
Graph and the title of File, Notebook and Whiteboard pages. Ink canvases, PDF pages and the tab bar keep the full width.
The inspector and sheets are outside the frame and keep their own insets. A document’s web width preference
does not affect the iPad layout. Paper and PDFs keep their aspect ratio and zoom relative to fit width.

Where each frame element appears:

| Element | Document and database | File, Notebook, Whiteboard |
| --- | --- | --- |
| Title | Large title in the page (`pageTitle`), editable inline; and in the toolbar title once scrolled past it | Toolbar title (title capsule in focus mode); renamed from the title menu or Details |
| Icon | Above the title (`pageIcon`), tap to change (emoji, upload, remove), as the web's IconPicker | Before the toolbar title |
| Cover | Full width above the icon, 208 pt (144 in compact), drag to reposition, credit line bottom-trailing (web PageCover) | Not shown (the web's typed frame has none) |
| Breadcrumbs | Toolbar subtitle | Toolbar subtitle, replaced by the page indicator; full path in the title menu |
| Properties | Under the title for rows (web layout: name column `propertyName`, value `propertyValue`, rows of 36 pt), honouring the row's `propertiesView` (all, filled, hidden); also in Details | Details tab / page card |
| Comments | Toolbar button with count; passage marks in the text; Comments tab | Toolbar or capsule button; pins on Whiteboard; Comments tab |
| Lock | Lock badge in the toolbar; page is read-only; editors tap the badge to unlock (asks to confirm, as the web) | Same; ink tools disabled with "Locked" in the palette |
| Download state | Sidebar offline glyph; "Keep Offline" in Details and the context menu; not-downloaded state (section 11) | Same; plus a download progress ring in the title block while the original file downloads |
| Sync and unsent changes | Sync pill in the toolbar for this page, in the sidebar for the whole account (web SyncStatus); unsent dot on rows | Same |
| Role | Viewers and commenters see no editing affordances; a "Can view" / "Can comment" chip in the subtitle | Same; palette shows only the tools the role allows (commenters: none on canvases; highlights on PDFs follow the web's rules) |
| Trash | Banner "This page is in the trash" with Restore and Delete permanently | Same |

## 8. Focus mode and the Pencil palette

### When it engages

- Opening a **File, Notebook or Whiteboard** page in the main pane engages focus mode, unless the person left focus mode
  on a page of that type in this window; the choice is remembered per window and per type (scene state).
  **Deviation** from the web, which remembers it per page for the browser session and starts unfocused: ink surfaces
  are where the iPad differs most, and mockup A's notes asked for per-type memory.
- Opening the page from a comment link or a search result does not engage it (the web skips focus with a comment
  target too).
- Focus mode is per window. In open beside (section 9) the window is always in the focus layout.

### What changes

```
 regular, File page in focus mode
┌───────────────────────────────────────────────────────────────────────────────┐
│ [◧ ‹]  [📕 Course reader, ch. 11  p. 43 of 58 ⌄]          [⤡ ⌕ ☰ 💬 ⋯]        │
│                                                                               │
│ ┌──┐           ┌──────────────────────────────┐                              │
│ │41│           │                              │                              │
│ │42│           │          PDF page            │                              │
│ │43│           │                              │                              │
│ │44│           │                              │                              │
│ └──┘           └──────────────────────────────┘                              │
│            ╭───────────────────────────────────────────────╮                 │
│            │ ✎  ✎  ▮  ◻  ⌫ │ ● ● ● ● │ ↶ ↷ │ ⌄ │  palette               │
│            ╰───────────────────────────────────────────────╯                 │
└───────────────────────────────────────────────────────────────────────────────┘
```

- The sidebar collapses and the inspector closes (both animate out, `motion.slow`; cross-fade with Reduce Motion).
- The navigation bar stays, with fewer items, so it reads as C's capsules: leading [◧ sidebar · ‹ back]; the title
  capsule [type glyph · title · page indicator · ⌄]; trailing [⤡ exit focus · type items · ⋯]. Type items: File
  [Find · Annotations ☰ · Comments]; Notebook [Comments · Share]; Whiteboard [Comments · Share]. This is the same system
  bar as section 5, reconfigured, not a second chrome. The page scrolls under it.
- File: a page strip (thumbnails rail, `layout.thumbnails.railWidth`) floats at the leading edge, hidden in `compact`;
  tap a thumbnail to jump. Notebook: a page scrubber floats at the bottom centre above the palette (thumbnails,
  "3 / 5", + new page). Whiteboard: zoom capsule (− 85 % +, ⤢ fit) and overview map bottom leading.

### Getting things back

| Want | How (focus mode stays on) |
| --- | --- |
| The sidebar | ◧, ⌘\, or swipe from the leading edge: it overlays the page and closes after choosing a page. |
| Properties, comments, details | Tap the title capsule: the **page card**, a popover (360 wide, `layout.popover.pageCardWidth`) holding the inspector of section 6 with the same tabs. ⌥⌘I opens it too. Comments in the capsule opens it on Comments. In `compact` it is a sheet. |
| The full layout | ⤡ in the capsule, ⌃⌘F, Esc (when nothing else takes Esc: a popover, find, a selection, a lasso; as the web's `leavesFocus`), or "Exit Focus Mode" in More and the View menu. The sidebar and inspector come back as they were before. |

### The Pencil palette

Ink pages show Apple's own tool picker (`PKToolPicker`), shown whenever an ink canvas is first responder and hidden on
a read-only page. The owner chose it over the earlier custom palette after TestFlight build 4: iPad users already know
its tools, widths, colour picker, docking, minimising, squeeze palette and double tap.

Every ink page (Notebook, Whiteboard, File) offers the same tools: Pen · Monoline · Pencil · Marker (stored as the
highlighter) · Eraser (object or pixel) · Ruler.

- **No lasso:** the owner removed it after TestFlight build 5. Moving or resizing ink is not offered on the iPad.

- **Left out:** fountain pen, watercolor, crayon and reed, whose nibs and textures the web's round outline cannot draw.
- **Colours** come from the picker's own grid; there are no labelled study swatches. The picker's pure black is
  stored as the `default` token, so it follows dark mode on a board. A File highlighter is filed under the nearest
  study colour for the annotation list.
- **Widths** are the picker's. The painted width at the picker's width is kept in content units, so ink keeps its
  size on the page at any zoom (docs/INK_FORMAT.md, InkToolPicker.swift).
- **Accessory:** the picker's one slot for app controls is an undo button; a long press offers Undo, Redo and Draw
  with Finger. Undo and redo also answer the three-finger gestures and ⌘Z.
- **Saving** is never shown. Only work that could not be kept (an operation the server refused) shows a small note.
- **⇧⌘P** shows and hides it (mockup C).

### Pencil behaviour

| Input | Behaviour |
| --- | --- |
| Pencil touch | Always inks with the current tool on ink pages, focusing that pane if needed (no lost first stroke). |
| Finger | Scrolls, zooms, turns pages, selects, opens things. Draws only when Draw with Finger is on (then two fingers scroll). |
| Draw with Finger default | Follows the system's "Only Draw with Apple Pencil" setting (`UIPencilInteraction.prefersPencilOnlyDrawing`, PencilKit's default drawing policy): with no Pencil ever paired, fingers draw. The palette toggle overrides it on this device. |
| Double-tap | Follows the person's system setting (`preferredTapAction`), eraser by default. Never destructive. |
| Squeeze (Pencil Pro) | Follows `preferredSqueezeAction`; by default shows the **squeeze palette** at the tip: a ring of 44 pt buttons (current tool, three other tools of this page type, undo) with the page's four colours on an outer arc. It closes on the next stroke or a tap outside. Mockup C's ring. |
| Hover (Pencil hover) | Previews the mark: a circle the width and colour of the tool's stroke under the tip; over PDF text with Highlight, a faint preview of the line that would be highlighted. Never starts an action. |
| Barrel roll | Rotates marker and highlighter tips (PencilKit). |
| No Pencil at all | The palette still shows; tools work with a finger once Draw with Finger is on (it is on by default without a paired Pencil). |

## 9. Open beside

A second page next to the current one in the same window: a PDF beside its notes is the main case. It is the web's
"Open to the side" (apps/web/src/components/SplitView.tsx), labelled "Open on the Side" in the iPad sidebar.

**Invoking**

- Long press a sidebar destination, page, database, row, favorite or shared item and choose **Open on the Side**.
  Sheet tools such as Search, Capture and Timer keep their own controls.
- ⌘⇧\ (web): opens the page shown to the side, or closes the side pane if one is open. In the page's More menu:
  "Open Current Page to the Side".
- With a pointer or keyboard, ⌥-click on a link (web's Alt+click).
- Drag a sidebar item onto the left or right half of the visible content area. A tinted, outlined half shows
  where it will open. Left targets main (top when stacked), right targets side (bottom when stacked).
  On the first left drop, the original pane moves to the right with its tabs and history. Later drops navigate
  only the chosen pane. This gesture never moves a page in the tree.
- On a File page, a quote's source link and "Open notes beside" (Details) open the linked Document to the side.

**Layout**

```
 side by side (landscape, area ≥ 640 wide)        stacked (portrait, area < 900 wide)
┌─────────────────────┬─┬──────────────────────┐   ┌──────────────────────────────┐
│▔▔▔▔▔ (focus line)   │ │                      │   │▔▔▔▔ 📕 Course reader · p.43 ⋯│
│📕 Course reader ⋯   │┃│ ‹ 📄 Lecture 7  💬 ⋯ ✕│   │          PDF                 │
│                     │┃│                      │   │                              │
│        PDF          │ │      Document        │   ├━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━┤
│                     │ │                      │   │‹ 📓 Lecture 8  💬 ⋯ ✕        │
│   ╭ palette ╮       │ │                      │   │        Notebook              │
└─────────────────────┴─┴──────────────────────┘   └──────────────────────────────┘
```

- The page area (secondary column) splits into the **main pane** and the **side pane** with a divider (1 pt visible,
  24 pt hit area, resize pointer). Drag to resize; double-tap the divider for equal halves (web: double-click). The
  ratio is remembered per window (web default 0.5). A pane is never narrower or shorter than 320 pt
  (`layout.panes.minWidth`, web `MIN_PANE_WIDTH`).
- `paneArrangement()` decides: side by side when the area is landscape and at least 640 wide; stacked (main on top) in a
  portrait area narrower than 900 with room for two 320 pt panes (mockup B's portrait); otherwise side by side if it
  fits, else stacked if it fits.
- Opening beside closes the inspector and dismisses the sidebar overlay. When both panes are visible, the sidebar
  can reopen as an overlay. If two panes do not fit, the focused pane fills the area and Focus Other Pane switches
  between them. Both panes retain their tabs when the window resizes.

**Panes and focus**

- Each pane has a **pane header** (44 pt, components.md PaneHeader): type glyph, title, page indicator or chips of the
  main properties when room allows, Comments, More ⋯. The side pane's header adds ‹ (its own history) and ✕ close
  (⌘⇧\). More holds Swap Panes, Open in Main Pane, Close Side Pane (web's SideHeader commands) and Move to New Window.
- The window toolbar keeps navigation (◧, ‹ › for the focused pane) and the inspector toggle and More; page titles move
  into the pane headers.
- **The focused pane** is the one last touched, clicked or keyboard-focused. ⌘⌥\ switches (web). It is marked by a
  2 pt `tint` line along the top of its header and announced to VoiceOver ("Course reader, focused pane"). The focused
  pane receives keyboard shortcuts, the toolbar's ‹ ›, the inspector (which shows the focused pane's page), and the
  Pencil palette. A Pencil touch in the other ink pane focuses it and draws at once.
- Each pane keeps its own tool, zoom and scroll. Both panes are in the focus layout (sidebar overlay, no docked
  inspector).
- Dragging a highlight, an annotation card or a text selection from the PDF pane into a Document pane inserts a linked
  quote (web's fileQuote) at the drop point.

**Open on the Side** stays inside the current iPadOS window.
Each pane has independent tab history. Open in New Tab opens the selected item in the focused pane. A single tab uses no
extra row and keeps Pin, Duplicate and Close in the title menu. With two or more tabs, the toolbar background
continues into a 44 pt strip above a hairline. Equal-width tabs scroll horizontally once they reach 144 pt.
The active tab and hovered tabs show a close button. Long press a title for pinning, moving and bulk closing.

## 10. The seven screens

Each screen lists what shows at each layout class; controls not repeated here behave as sections 4–9 say.

### 10.1 Document

Regions: sidebar · toolbar (Document groups) · page (cover, icon, title, properties for a row, body) · inspector
(Details · Comments · Outline).

| Class | Sidebar | Page | Inspector |
| --- | --- | --- | --- |
| wide | docked | full pane width | docked when open |
| regular | docked; steps aside while the inspector is open | same | docked when open |
| medium | overlay | full pane width | overlay panel |
| compact | stack root | full pane width, cover 144 | sheet |

- Body text `contentBody`, headings `heading1–3`, blocks as the native editor work items define (R06, E01–E06). Blocks
  the app can't edit yet show the **unsupported block** placeholder (section 11) and are preserved.
- The large title scrolls with the page; the toolbar title fades in when it scrolls under the bar.
- Selection, the block menu and the formatting bar are the editor's own (work items R06/E01); they float above the
  keyboard or the selection, never in the window toolbar.

### 10.2 Database

Regions: sidebar · toolbar (Database groups; **New** creates a row with the database's default template, or opens New
page if typed rows are creatable) · page: icon, title, description, view tabs (the web's views, with + new view),
then the view · inspector (View · Details · Comments).

| Class | Content |
| --- | --- |
| wide, regular | The table fills the pane. When columns overflow, scroll sideways with the Name column pinned. |
| medium | Same; the view tabs scroll sideways. |
| compact | Table shows Name and the first two visible properties; the rest scroll sideways. View tabs become a menu button with the current view's name. Toolbar keeps Search and New; Filter and Sort go to More. |

- Rows: 44 pt; the Name cell shows the row's icon or type glyph, the title and, on hover, an Open button. Tap the name:
  opens the row as a page (pushes; context menu offers Open to the Side, Open in New Window). Tap another cell: edits
  it (popover for selects, dates, people; inline for text and numbers).
- Type is never icon-only: when typed rows exist, a "Type" property can show it in words (mockup A's Type column).
- Board, Gallery, Calendar, Timeline and List views follow the same frame (work items D03–D05).

### 10.3 File (PDF)

Regions: toolbar or focus capsules · reader (pages on `surfaces.readerDesk`) · page strip (focus) · Pencil palette ·
inspector or page card (Annotations · Pages · Details · Comments).

| Class | Default state on open | Reader | Palette | Annotations |
| --- | --- | --- | --- | --- |
| wide | focus mode | fit width of the page area, max zoom 400 % | bottom centre | page card; or inspector if the person exits focus (docked beside the sidebar) |
| regular | focus mode | fit width | bottom centre | page card; inspector docked when out of focus |
| medium | focus mode | fit width; page strip hidden until ☰ | bottom centre | page card; inspector overlays when out of focus |
| compact | focus mode | fit width, no page strip | bottom, minimised under 400 wide | sheet |

- Finger: scrolls continuously, pinch zooms; double-tap with a finger toggles fit-width / 200 %. ← → and Page Up/Down
  turn pages with a keyboard; + − 0 zoom (web).
- Text selection with a finger shows the selection bar (web's SelectionToolbar order: the study colours, then
  Underline, Strike, Note, Copy, Quote into…). Tapping an existing mark opens its popover (colour, comment, quote, copy,
  delete), as the web.
- Dark mode: pages dimmed, never inverted, when "Dim pages in dark mode" is on (web reading setting;
  `surfaces.readerPageDimmed`, `readerDimFilter`).
- **Deviation** from mockup C: annotations stay in the inspector list (the web's side panel); margin cards are an open
  question.

### 10.4 Notebook

Regions: toolbar or focus capsules · sheets (paper, `surfaces.paper`) · page rail (out of focus, leading, 96) or page
scrubber (focus, bottom) · palette · inspector or page card (Details · Comments · Pages).

| Class | Sheets | Pages | Palette |
| --- | --- | --- | --- |
| wide, regular | one sheet fit to pane width | scrubber (focus) | bottom centre |
| medium (portrait) | fit width | scrubber | bottom centre |
| compact | fit width | scrubber collapses to "3 / 5" with ‹ › | bottom, minimised under 400 wide |

- Swipe with one finger between sheets (vertical scroll, as the web); + at the end of the scrubber adds a sheet with the
  notebook's paper; N with a keyboard (web). Sheet menu (long press a thumbnail): Duplicate, Paper…, Move, Delete.
- Paper stays light in dark mode unless the person turns on dark paper (web `paperColors`).

### 10.5 Whiteboard

Regions: toolbar or focus capsules · canvas (`surfaces.whiteboard`, dot grid) · zoom capsule and overview map (bottom
leading) · palette (with insert tools) · comment pins · inspector or page card (Details · Comments).

| Class | Canvas | Controls |
| --- | --- | --- |
| wide, regular, medium | edge to edge under the bar | zoom capsule + overview map bottom leading; palette bottom centre |
| compact | edge to edge | zoom capsule only (overview in More); palette minimised under 400 wide |

- Finger: pan with one finger when the Select tool is active, two fingers always; pinch zoom; tap selects. Keyboard: ⌘A,
  ⌘D, ⌘Z/⌘⇧Z/⌘Y, Space-drag pans (web).
- Comment pins: avatar dots on the board; tap opens the thread in the page card.
- Page cards and PDF snippets on the board open their page on tap; ⌥-tap or the context menu opens them to the side.

### 10.6 New page

A form sheet (640 × 560, `layout.sheet`) over the current screen; in `compact` a full-height sheet.

```
┌──────────────────────────────────────────────────────────┐
│ Cancel              New page in Lectures                 │
├──────────────────────────────────────────────────────────┤
│ ┌───────────────────────┐  ┌───────────────────────┐     │
│ │ [preview] 📄 Document │  │ [preview] 📓 Notebook  │     │
│ │ Text, lists, tables…  │  │ Handwritten pages…     │     │
│ └───────────────────────┘  └───────────────────────┘     │
│ ┌───────────────────────┐  ┌───────────────────────┐     │
│ │ [preview] ▭ Whiteboard│  │ [preview] 📕 File      │     │
│ └───────────────────────┘  └───────────────────────┘     │
│ TEMPLATES OF LECTURES                                    │
│ [📓 Cornell notes] [📄 Lecture summary] [📕 Slides+notes]│
└──────────────────────────────────────────────────────────┘
```

- Opened by: ⌘N (new page where the focused page is: its database, or as a subpage of a Document; from Home, the first
  space's top level), the + of a space header or row, the database's New, the File menu.
- Shows only the types `GET /api/capabilities` lists as creatable **and** the destination allows (docs/PAGE_TYPES.md).
  When only Document is creatable and there are no templates, the sheet is skipped and a Document is created at once
  (mockup A).
- Choosing **Document** creates and opens it with the title focused. **Notebook** pushes a second step in the sheet:
  paper (the web's presets) and page size, with the web's defaults preselected, and Create. **Whiteboard** creates and
  opens it. In a database, Notebook and Whiteboard rows open directly. The server creates the first blank sheet
  or board when the queued row syncs. **File** opens the system PDF picker. The page opens from the local copy
  while the file uploads in the background. The title block shows progress.
- Templates of the destination database appear as chips with their type glyph; tapping creates from the template.
- Keyboard: arrow keys move between cards, Return creates, Esc cancels.

### 10.7 Portrait

Portrait is not a separate layout; it is the size classes above. For full screen:

| Device | Size | Class | Shell |
| --- | --- | --- | --- |
| 11″ portrait | 820 × 1180 (Air), 834 × 1210 (Pro) | medium | Sidebar overlays (from ◧, ⌘\, edge swipe) and closes on choosing a page (mockup A7). Inspector overlays as a trailing panel. The document fills the pane width. Open beside stacks vertically. |
| 13″ portrait | 1024 × 1366, 1032 × 1376 | regular | Sidebar docked; the inspector docks while the sidebar steps aside. Open beside: stacked (area < 900 once the sidebar collapses). |

In portrait on ink pages, the Notebook sheet fits the width and the palette sits at the bottom; the PDF fits width.

## 11. States

Use the shared components (components.md: EmptyState, Skeleton, PlaceholderBlock, Banner, Toast). Text comes from the
shared translations; where the web has a string, use it.

| State | Where | What shows | Actions |
| --- | --- | --- | --- |
| Loading | Page area, sidebar tree, inspector | Skeleton bars shaped like the content after 150 ms (`motion.skeletonDelay`), never a spinner on a full page; PDF pages show a shimmering placeholder sheet at the page's size | — |
| Empty space | Sidebar section | "No pages" in `labelTertiary` (web `tree.empty`) | + New page |
| Empty page | Document body | Placeholder text of the editor ("Type / for commands" equivalent) | — |
| Empty database view | View area | EmptyState: "No pages" with the view's filter summary | New, Clear filters |
| Empty search, inbox, tasks | Their screens | EmptyState with the web's message | — |
| Offline, page downloaded | Page | Works normally; sync pill "Offline" / "Offline, n changes waiting" (web strings) | — |
| Offline, not downloaded | Page area | EmptyState: cloud-slash glyph, "Not downloaded", "This page isn't on this iPad yet. It will open when you're back online." | Keep Offline (downloads when online) |
| Original file not downloaded | File page | The frame and annotations list show; the reader shows the not-downloaded state with a progress ring once online | Download now |
| Unsupported block | Inside a Document | PlaceholderBlock: type glyph, the block's name ("Mermaid diagram"), "Edit this on the web", its plain text if any, read-only; preserved untouched on save | Open on the web (system browser) |
| Unknown page type or newer body version | Page area | Frame (title, properties, comments) as usual; body EmptyState "This page needs a newer version of Nibloft" | Check for updates (App Store) |
| Module off | New page | The type is simply not offered (section 10.6) | — |
| Locked | Page | Lock badge; editing disabled; tapping a disabled control shows "This page is locked" | Unlock (editors) |
| Read-only role | Page | No editing affordances; subtitle chip "Can view" | — |
| Trashed | Page | Banner (`danger` tint) "This page is in the trash" | Restore, Delete permanently |
| Access lost | Page | EmptyState "You no longer have access to this page"; the local copy is removed (owner's decision on revoked data) | Back |
| Sync failed | Toolbar, sidebar | Red pill "n changes couldn't be saved" (web string); tap lists them | Retry, Dismiss |
| Error loading | Page area | EmptyState with the error text and the page ID | Try again |

## 12. Appearance and accessibility

**Light and dark.** Follow the system, or the person's theme preference (work item A03, same values as the web's).
Every colour comes from a `Themed` token. Paper stays light unless dark paper is chosen; PDF pages dim, never invert.
Highlights multiply in both appearances (the page under them is light or dimmed).

**Reduce Transparency, Increase Contrast.** Glass becomes opaque with a hairline (`material.chrome.fallback*`); system
components do this by themselves. Increase Contrast also raises `labelTertiary` to `labelSecondary`.

**Dynamic Type.** All text scales with its text style (`typography`), up to the accessibility sizes. Page content of
File, Notebook and Whiteboard does not scale (it zooms). The toolbar keeps icons at every size and shows their labels
in the large content viewer on long press (system bar items do this). Sidebar rows wrap to two lines. The inspector
widens then becomes a sheet. Chips wrap rather than truncate in the inspector; in table cells they truncate with the
full value in the cell's accessibility value.

**VoiceOver order:** sidebar → toolbar (leading → trailing) → page header (title, properties) → page content → Pencil
palette → inspector. In open beside: main pane, then side pane, each a container named after its page ("Course reader,
PDF, side pane"). Rows read their type and state ("Krebs cycle map, whiteboard, kept offline, 2 unsent changes").
Study colours read their label first ("Key term, yellow"). Canvas content is read as a list in reading order (strokes
grouped into lines and shapes, sticky notes, cards), with a summary ("8 shapes, 3 sticky notes"). Custom rotors on
Documents: Headings, Comments, Links; on PDFs: Annotations, Pages.

**Reduce Motion:** panels and focus mode cross-fade instead of sliding; durations become 0 (`motion`), as the web's
`prefers-reduced-motion` rules.

**Targets:** 44 × 44 pt for every control (`hitTarget.min`); hover-only buttons (row ⋯ and +) may be 28 because
touch has the context menu.

## 13. Pointer, keyboard and menu bar

**Pointer.** System controls get the system hover effect. App-drawn controls use the shared `Tappable`
(components.md), which adds the highlight hover effect; rows get the fill hover (`fillHover`). Row ⋯ and + appear on
hover, as on the web. The divider shows the resize pointer. Right-click opens context menus. ⌥-click on a link opens it
to the side.

**Keyboard shortcuts.** The web's shortcuts are kept; iPad additions follow iPadOS conventions. Every shortcut is also a
menu bar command (iPadOS 26 menu bar), so people find them with ⌘-hold or the menu bar.

| Command | Keys | Source |
| --- | --- | --- |
| Search | ⌘K | web |
| Quick capture | ⌥⌘N | web |
| Show/Hide Sidebar | ⌘\ (and ⌃⌘S) | web; iPadOS |
| Show/Hide Inspector | ⌥⌘I | iPad. **Deviation** from mockup A's ⌘⌥0: ⌥⌘I is the Inspector shortcut of Apple's own iPad and Mac apps. |
| Enter/Exit Focus Mode | ⌃⌘F; Esc exits | iPad (iPadOS full-screen convention); Esc as the web |
| Show/Hide Pencil Palette | ⇧⌘P | mockup C |
| Open to the Side / Close Side Pane | ⇧⌘\ | web |
| Switch Pane | ⌥⌘\ | web |
| Back / Forward | ⌘[ / ⌘] | iPadOS |
| New Page | ⌘N | iPad |
| New Window | ⇧⌘N | iPad |
| Duplicate | ⌘D | web |
| Undo / Redo | ⌘Z / ⇧⌘Z, ⌘Y | web |
| Find in page (PDF) | ⌘F | web |
| Reader: next/previous page, zoom, fit width, highlight selection | → ← Page Down/Up · + − · 0 · H | web |
| Notebook: pen, highlighter, eraser, new page, widths | P · H · E · N · 1–4 | web |
| Editor: link, highlight, align, move block | ⌘K with a selection, ⇧⌘H, ⇧⌘L/E/R/J, ⇧⌘↑/↓ | web |

**Menu bar** (iPadOS 26 `UIMainMenuSystem`; document-style File items removed):

- **File:** New Page ⌘N · New Window ⇧⌘N · Quick Capture ⌥⌘N · Import… · Close Side Pane
- **Edit:** system items · Find ⌘F
- **View:** Show Sidebar ⌘\ · Show Inspector ⌥⌘I · Enter Focus Mode ⌃⌘F · Show Pencil Palette ⇧⌘P · Zoom In/Out/Fit
- **Go:** Back ⌘[ · Forward ⌘] · Search ⌘K · Home · Reminders · Tasks · Library · Graph
- **Page:** Add to Favorites · Share… · Copy Link · Rename · Duplicate ⌘D · Move to… · Keep Offline · Lock · Move to Trash
- **Window:** Open to the Side ⇧⌘\ · Switch Pane ⌥⌘\ · Swap Panes · Open in Main Pane · system window items

## My account

My account is laid out like the web's account page (`apps/web/src/pages/AccountPage.tsx`): a vertical list of sections
on the leading side and the chosen section beside it.

| Window | Layout |
| --- | --- |
| `medium` and larger (≥ 600) | Two columns. The list takes a third of the width (`layout.settings`, 260–320 pt, `settingsNavWidth()`) on the grouped background, the detail the rest, at most 640 pt wide (`layout.settings.detailMaxWidth`), under the section's title. Choosing a row swaps the detail without a push. The selected row is highlighted (`fillSelected`, semibold) and the first section is selected on open. |
| `compact` (< 600) | A navigation stack of two screens: the list as an inset grouped list with chevrons, then the section under a back button. Back returns to the list. |

The selection lives above the layout, so it survives rotation and resizing: a section chosen in a wide window is shown
in a compact one, and the list comes first in a compact window until a section is chosen. The route `/account/<section>`
opens a section (`profile`, `security`, `language`, `appearance`, `reading`, `emails`, `notifications`, `offline`,
`import`, `agents`, `about`, `delete`); `/offline` is an alias for `/account/offline`. The page download control's
"Manage" and the sidebar's Offline entry land on Offline downloads this way. An unknown or unavailable section opens
the first, as on the web.

Sections, in the web's order and with its names (`accountSections.ts`):

| Section | Holds | Web | iPad |
| --- | --- | --- | --- |
| Profile | Picture, display name | Profile (and e-mail, which the iPad leaves to the web) | same |
| Sign-in and security | Sessions, passkeys, two-factor codes | Security | same; a server without the operations links to the web |
| Language | Language, date order | Language | same |
| Appearance | Theme, app name in the sidebar, sidebar shortcuts and sections | Appearance (incl. Sidebar) | same |
| Reading | Reader typography and colours | Reading | same |
| E-mails | Which e-mails the server sends | E-mails | same |
| Notifications | Push categories, the way to the notification inbox | – | **iPad only** |
| Offline downloads | Storage, Wi-Fi only, pinned spaces and pages | – | **iPad only** |
| Import | Files and archives into a space | Import (members) | members, when the server can import |
| AI agents and API | API tokens, agent connections | AI agents and API (members) | members, when the server has the operations |
| About | App and server versions, licence and notices | footer (version, credits) | same |
| Delete data | Account deletion | Delete data | same |

Web sections with no native counterpart on the iPad (Quick capture until it is added, plugin sections, Demo page,
Connected services) are not listed and have no placeholder. A signed-out device lists only About, under the sign-in
row. A guest does not see Import or AI agents and API.

Each section is one pane component in `src/account/preferences/sections/`. To add a section, add its id, label and SF
Symbol to `accountSections.ts` and mount its pane in `sections/index.tsx`. Panes read the signed-in account's shared
state (preferences, save, role) from `SettingsModel.tsx`. The list is a `SettingsNav` (components.md): rows are
focusable for Tab and Full Keyboard Access, Space or Return choose, ↑ and ↓ move the selection (native key view), and VoiceOver
reads each row as a button that is "selected" in the detail, inside a list named "Account sections".

## 14. Open questions for the owner

Only matters of taste; each has a default the work proceeds with.

1. **Primary buttons: blue or black?** The web's primary button is black (white in dark mode); iPadOS prominent buttons
   use the app tint. **Default: blue tint** (`colors.tint`) for prominent buttons such as sheet Create, as the
   mockups showed; `buttonNeutralFill` stays available if you prefer the web's black.
2. **Type glyph colours in the sidebar.** The web draws File, Notebook and Whiteboard glyphs in grey; the mockups gave
   each type a colour (red, orange, teal). **Default: grey, as the web** (`pageTypeGlyph`, `labelTertiary`).
3. **PDF annotations in the margin.** The web lists them in a side panel; mockup C put cards in the margin beside each
   highlight. **Default: the list only** (inspector Annotations tab, page card in focus mode); margin cards can come
   later as a setting.
4. **Sidebar section headers: uppercase or sentence case?** The web writes FAVORITES and space names in small capitals;
   iPadOS sidebars use sentence case. **Default: sentence case**, the system's style.
