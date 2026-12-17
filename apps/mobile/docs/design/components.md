# Nibloft for iPad · shared components

The building blocks feature agents must reuse. If a screen needs something listed here, use the listed component; if
it needs a variant, extend the component (one owner, one PR) rather than drawing a copy. If it needs something not
listed, add it here first.

Layout and behaviour are in [`shell.md`](shell.md); values in [`src/design/tokens.ts`](../../src/design/tokens.ts).

## Native or React Native

The goals are "fully native" and "feels like iPadOS 26". Both are met by React Native views where the app draws its own
content, and by real UIKit/SwiftUI where iPadOS has the control, because only the real control gets Liquid Glass,
pointer effects, the large content viewer, keyboard focus, drag and drop, VoiceOver behaviour and future system changes
for free. The rule:

1. **System control exists → use it**, through Expo/React Native's wrapper if one exists and does the job, otherwise
   through a small native module in `apps/mobile/modules/`.
2. **Hot paths on large data or input latency → Swift** (the sidebar tree of thousands of rows, ink, PDF rendering).
3. **Everything else → React Native views** styled from the tokens, wrapped in `Tappable` for pointer and accessibility.

| Component | Build as | Why |
| --- | --- | --- |
| AppShell (split view, columns) | **UIKit** `UISplitViewController` with the inspector column: Expo Router `SplitView`, or a `modules/shell` wrapper if `SplitView` can't drive columns from code | Columns, overlay, glass, sizes and window controls are system behaviour |
| Sidebar list and rows | **UIKit** `UICollectionView` list, sidebar appearance and diffable data source, in `modules/shell`; data from JS | Thousands of rows, outline disclosure, multi-select, drag and drop, context menu previews, keyboard navigation |
| Toolbar, toolbar groups, title and subtitle | **UIKit** navigation bar items (bar button groups, iPadOS 26 subtitle) via react-native-screens / Expo Router header items; `modules/shell` for what they lack | Liquid Glass grouping, overflow, customisation, large content viewer |
| Menus, context menus | **UIKit** `UIMenu` / `UIContextMenuInteraction` (Expo UI or a context-menu wrapper) | Menu bar, previews, keyboard |
| Sheet | **UIKit** sheet presentation (react-native-screens `formSheet` with detents) | Detents, grabber, glass, adaptive sizes |
| Popover, page card | **UIKit** `UIPopoverPresentationController` hosting React Native content (`modules/popover`) | Arrow, adaptation to a sheet in compact width, glass |
| Segmented control | **UIKit** `UISegmentedControl` (@react-native-segmented-control or Expo UI) | Native look and VoiceOver |
| Search field | **UIKit** `UISearchTextField` / `UISearchController` | Tokens, dictation, keyboard |
| Pencil tools | **System** `PKToolPicker` (`modules/study-ink`, InkToolPicker.swift) | Apple's own tools, squeeze palette, double tap, edge docking and minimising |
| Ink canvas, PDF reader | **Swift** (PencilKit, PDFKit), `modules/study-ink`, `modules/pdf-reader` (work items C05, R07) | — |
| Pane divider | **UIKit** view in `modules/shell` | Resize pointer, smooth live resize of two native-backed panes |
| Everything else in this list | **React Native** with tokens | Page content and app-specific widgets; no system equivalent |

Rejected alternatives, so they aren't retried: an all-React-Native sidebar (FlashList) loses system drag, focus and
selection behaviour and costs more to get right than the module; the ink tools were first our own palette, because
`PKToolPicker` cannot show the study colours as labelled one-tap swatches; after TestFlight build 4 the owner chose
Apple's picker instead (December 2026), since iPad users already know it. Do not bring the custom palette back.

Icons: the icons the web shows (page types, sidebar destinations) are the web's lucide icons, exported once as template
images in `apps/mobile/assets/icons/` so React Native and Swift use the same shapes. System chrome (share, more, back,
sidebar toggle) uses SF Symbols.

---

## Shell components

### AppShell

- **Anatomy:** sidebar column · secondary column (toolbar + one or two panes) · inspector column.
- **States:** sidebar docked / overlay / hidden / stack root; inspector docked / overlay / sheet / closed; focus layout
  on/off; one or two panes. All per window, restored from scene state.
- **API to features:** the memoised `useShell()` value exposes `layoutClass`, `target`, `open(target, { beside? })`,
  `back()`, `forward()`, `canBack`, `canForward`, `sidebar.visible`, `sidebar.show()/hide()`,
  `inspector.visible`, `inspector.tab`, `inspector.show(tab)/hide()`, `focus`, `panes`, and `focusedPane`.
  Register inspector tab components by page type with `inspector.register(pageType, tabs)`. Register native toolbar
  groups with `registerToolbar(group)`. Both return unregister functions. The inspector remembers the last tab for
  each page type per scene. Features use these APIs to control their content and actions.
- **Tokens:** `layout.sidebar`, `layout.inspector`, `layout.contentMin`, `breakpoints`, `motion.slow`.
- **Page frame:** every pane wraps its page in `GutterFrame` (`src/shell/GutterFrame.tsx`), which gives pages the gutter of `layout.pageGutter` by the pane's width. Pages read it with `usePageInset()` and never add a horizontal inset of their own (shell.md § 7).

### SidebarList, SidebarRow, SidebarSectionHeader

- **Row anatomy** follows shell.md § 4. Indent pages 12 pt per level under the space. Place a 44 pt disclosure
  before the icon and title. Spaces show only + when creation is available. Long-press the name for Space
  settings and other actions. Page actions appear on selection, focus or hover.
- **Row kinds:** destination (Search, Capture, Home, Reminders, Tasks, Library, Graph, plugin items, footer items),
  page (tree node), favorite, section header (Favorites, space, Shared), account row,
  status (sync pill), and an empty space row. Members can create a space from the account menu.
- **Header and shortcuts:** the optional instance logo and name are pinned above the shortcuts. The header opens Home
  and VoiceOver announces it as a button. It stays plain during touch and pointer interaction. Compact rows balance
  across the available width, with equal-width tiles within each row. My account uses the same toolbar for its
  separate visible and hidden previews. Drag a visible shortcut to reorder it, or use its VoiceOver actions.
- **States:** rest, hover (`fillHover`), pressed (`fillPressed`), selected (`fillSelected` + regular `treeTitle`),
  keyboard focused (focus ring), dragging (lifted), drop before/after (`dropLine`), drop inside (`dropInside`), renaming
  (inline field), unavailable offline (`labelQuaternary` + cloud-slash), disabled (guest).
- **Data in:** flat row records and ordered IDs from the catalog, with independent selection and unsent badges. Later
  updates send only new or changed records and include the order only when it changes. Events out include open,
  toggle, menu action, drop, and rename.
- **R03 location and differences:** the Swift sidebar shares `modules/shell` with its parent split controller.
  Favorites can collapse, sign-out confirms, and shortcut labels are visible on touch. Commands awaiting iPad support
  are omitted from menus (#219).
- **Tokens:** `layout.sidebarRow`, `typography.treeTitle`, `typography.treeHeader`, `colors.fill*`,
  `colors.label*`, `colors.drop*`, `colors.badge`, `pageTypeGlyph`.

### ToolbarGroup, ToolbarButton, TitleBlock

- **Anatomy:** groups of 44 pt icon buttons in system glass capsules (48 high). The title block has a 20 pt icon,
  title (`toolbarTitle`) and subtitle (`toolbarSubtitle`).
- In page content, use `PageAction` for direct commands and `PageMenu` for UIKit menus. Both use the sidebar's
  secondary label at rest and a minimum 44 pt target. Database New row always leads with a plus. More uses the
  plain ellipsis. Use a pull-down for views when the segments would crowd the pane or at accessibility sizes.
- **States:** normal, selected (toggle on: inspector, focus, find), disabled, badged (comments count: `colors.tint`
  badge with `onTint`), in More menu.
- **Each button declares:** SF Symbol, title (menu and large content viewer), accessibility label, shortcut, priority
  (for the order of moving to More), and the menu-bar command it mirrors.
- **Tokens:** `layout.toolbar`, `typography.toolbar*`, `colors.tint`.

### PaneHeader

- **Anatomy (44 pt):** focus line (2 pt, `tint`, focused pane only) · [‹ side pane only] · type glyph 18 · title ·
  page indicator or up to three property chips (when wider than 560) · Comments · More ⋯ · [✕ side pane only].
- **States:** focused / unfocused (unfocused title in `labelSecondary`), narrow (chips hidden).
- **Build:** React Native in `Tappable`s.
- **Tokens:** `layout.paneHeader`, `layout.panes.focusLineHeight`, `optionChip`.

### PaneDivider

- 1 pt line (`separator`) in a 24 pt hit area; resize pointer; drag to resize with live layout; double-tap equalises;
  keyboard: ← → (or ↑ ↓ when stacked) by 5 %, Home/End to the limits (web).
- **Build:** UIKit in `modules/shell`.

### Inspector, InspectorTabs, InspectorSection

- **Inspector:** one row of `PageAction` tabs (44 pt minimum) scrolls horizontally when crowded. Each label can
  wrap within the pane width. Share and the active panel sit below the strip and stay in place as it scrolls.
  Use the same component in the docked column, the overlay panel, the sheet and the page card popover.
- **InspectorSection** uses the sidebar's 8 pt inset, 20 pt symbol, semibold `treeHeader` and regular `treeTitle`.
  Headings, notices and empty states scroll with their panel. Backlink rows and discussion actions use the
  same neutral hover, press and selection fills as the sidebar. UIKit supplies the column material.
- **PropertyRow:** glyph 16 (`labelTertiary`) · name (`propertyName`, `labelSecondary`, 120 pt column, or above the value
  at accessibility sizes) · value (`propertyValue`); 44 pt minimum height; tap edits (inline, popover or picker by
  property type, as the web's cells). Read-only rows have no pressed state.
- **States:** loading (skeleton rows), empty ("No properties"), read-only.
- **Build:** React Native content inside the native column/sheet/popover.
- **Tokens:** `layout.inspector`, `layout.sidebarRow`, `typography.tree*`, `typography.property*`, `colors.fill*`.

### Sheet

- System sheet: form sheet (640 × 560) for New page and dialogs; page sheet with medium/large detents for the inspector
  in compact width. Title bar: Cancel (leading), title, primary action (trailing, bold). Grabber when it has detents.
- Dismissal with unsaved input asks to confirm (system `isModalInPresentation` + confirmation).
- **Tokens:** `layout.sheet`.

### Popover and PageCard

- System popover with React Native content. Page card = Inspector inside a 360 pt popover anchored to the title capsule,
  max 70 % of the window height (`layout.popover`). Adapts to a sheet in compact width.

### Menu and ContextMenu

- System menus. Menu items declare title, SF Symbol, attributes (destructive, disabled, on/off), shortcut. The page
  menu is built once (`pageMenu(page, role)`) and used by the sidebar context menu, the toolbar More, the title menu,
  database rows and links, so the order never drifts from the web's.

### Tappable

- The base of every React Native control: `Pressable` + a native hover effect (pointer highlight), large content viewer
  for icon-only controls, `accessibilityRole`/label/hint, 44 pt minimum hit area (`hitSlop` grows small visuals to 44),
  pressed state (`fillPressed` or opacity 0.6 for icons).
- **Build:** React Native with a tiny native view (`modules/design`) for `UIPointerInteraction` and
  `UILargeContentViewerInteraction`.

### Text

- React Native `Text` preset per `typography` token: font, weight, line height, colour role, and the scale factor of its
  text style read from `UIFontMetrics` by `modules/design` (React Native's single font scale grows captions as fast as
  titles). Respects `maxScale`.

## Content components

### SettingsNav and SettingsList

- **SettingsNav** (`src/design/SettingsNav.tsx`): the vertical navigation of a two-column settings screen. Wide: a
  sidebar-style list on the grouped background, rows of at least 44 pt with an SF Symbol in the tint and the label, the
  selected row filled (`fillSelected`, semibold label), hover `fillHover`, pressed `fillPressed`, keyboard focus a
  `focusRing` outline. Compact (`grouped`): an inset grouped list with disclosure chevrons that pushes the section.
  The list is named for VoiceOver, each row is a button with the "selected" state, and `onKey` receives ↑ and ↓ from the
  shell's native key view (`NativeTaskKeys` with `arrowsOnly`; React Native delivers key-down events to a View on Android
  only), so Space and Return stay with the focused row. Used by My account (shell.md § My account); `layout.settings` sizes the columns.
- **SettingsList** (`src/design/SettingsList.tsx`): inset grouped sections, rows and switch rows inside a pane.

### Chip

- **Kinds:** option (select/multi-select value: `radius.chip`, `optionChip[color]`, `typography.chip`, 24 pt high,
  padding 8); status (option with the web's leading dot: hollow for To do, 60 % for In progress, filled for Complete,
  `radius.capsule`); filter chip (34 pt capsule, `fillSecondary`, selected uses `tint` at 15 % with `tint` label; a
  colour dot for study colours); "Can view"/"Can comment" role chip (neutral).
- **States:** rest, pressed, selected (filter), removable (× inside a 44 pt hit area, edit mode only).
- Chips never carry meaning by colour alone: the label is always the text.

### StatusPill

- The web's SyncStatus as a capsule: glyph 13 + text (`typography.statusPill`), colours `syncStatus.failed/offline/
  syncing`; the syncing glyph spins (static with Reduce Motion). Failed has a dismiss ×. Tap shows details (offline help
  text, the failed changes).

### LockBadge

- Capsule with a lock glyph, `lockBadge` colours; tap: unlock confirm (editors) or an explanation popover.

### Banner

- Full-width strip at the top of the page area under the toolbar, 44 pt minimum: glyph · message · up to two text
  buttons. **Kinds:** trashed (`danger`), offline-only info (`syncStatus.offline`), newer version needed (neutral),
  access changed (neutral). Announced to VoiceOver when it appears.

### Toast

- Bottom centre, 16 above the safe area, max 480 wide, capsule glass; message and one optional action (web Toasts:
  "Undo", "Open"); 4 s, or until the action with VoiceOver focus; announced politely. Never for errors that need a
  decision (use a Banner or an alert).

### EmptyState

- Centred in its region: glyph 44 (`labelTertiary`), title (`stateTitle`), message (`stateMessage`, max 420 wide), up to
  two buttons (primary, secondary). Same layout as the system's content-unavailable view.

### Skeleton

- Bars shaped like the content (`colors.skeleton`, `radius.control`), shimmer 1.4 s, appearing after 150 ms
  (`motion.skeletonDelay`, `motion.shimmer`); static with Reduce Motion.

### PlaceholderBlock

- A Document block the app can't edit yet: `fillSecondary` box, `radius.card`, padding 12; type glyph and block name
  (`cardMeta`), its plain text if any (`contentBody`, `labelSecondary`), "Edit this on the web" link. Selectable as a
  whole block (move, delete, duplicate keep working), never edited inside, preserved byte for byte.

### PageHeader (Document and database)

- Cover (`layout.cover`, reposition by drag, credit line) · icon (`pageIcon`, 8 pt overlap with the cover) · title
  (`pageTitle`, multiline, inline editing) · properties (PropertyRows, `propertiesView`) · separator.
- Hover/press on the empty area above the title shows "Add icon" and "Add cover" (web).

### AnnotationCard

- `radius.card`, `separator` border, padding 12/12/12/15; 4 pt colour bar at the leading edge (`studyColor.mark` or
  `annotationColor`); meta line "Key term · p. 43" (`cardMeta`) with "drawing…" while being drawn; quote
  (`cardBody`); comments with avatars. Selected: 2 pt `tint` border. Draggable into a Document (quote).

### CommentThread, CommentComposer

- Avatar 26 · name, time (`cardMeta`) · text (`cardBody`); replies indented 34; composer 44 pt capsule field with Send.
  Resolve/Reopen in the thread's menu.

### ThumbnailRail and PageScrubber

- Rail (PDF pages, out-of-focus Notebook sheets): 96 wide, thumbs 72 wide, page number under each, current outlined in
  `tint`; floating glass column in focus mode. Scrubber (Notebook in focus): capsule, 64 high, thumbs, "3 / 5", +.

### ZoomControl and OverviewMap

- Capsule 48: − · percentage (tap: fit; long press: menu 50/100/200 %) · + · ⤢ fit. Overview map 144 × 96 with the
  viewport outlined in `tint`; drag to pan.

### TypeCard (New page)

- 12 pt padding, `radius.card`, `separatorStrong` border; preview 120 wide on `fillSecondary`; type glyph and name
  (`headline`), description (`subheadline`, `labelSecondary`), a "Module" tag for Notebook and Whiteboard. Selected and
  focused states use the `tint` border.

### Avatar

- Circle 26 (lists) or 20 (chips); image or initials on a colour from the person's id; `badge` dot for presence when
  live (work item E01).

## Pencil components (Swift, `modules/pencil-palette`)

### PencilPalette

- **Anatomy:** grip · tool wells (40 × 64; the current tool raised 10 pt) · separator · swatches (28 in 44 hit areas,
  current ringed in `tint`) · separator · insert tools (Whiteboard) · undo, redo · options ⌄. Glass capsule
  (`material.chrome`), `radius.capsule`, thickness 72. Vertical on side edges.
- **States:** docked bottom / leading / trailing; dragging; minimised (52 pt dot with tool and colour); hidden; disabled
  (locked page or read-only role: tools dimmed, "Locked" label); finger drawing on (options button shows a hand
  badge).
- **Configuration from JS:** page type, tools and their order, colour sets (study colours with labels, pen colours,
  canvas ink), widths, current tool/colour/width, role. Events out: tool, colour, width, undo, redo, insert.
- **Accessibility:** each well and swatch a button with label and value ("Highlighter, selected"; "Key term, yellow");
  the palette is one container placed after the page in VoiceOver order; ⇧⌘P toggles it; P/H/E and 1–4 keys work while
  it's visible.
- **Tokens:** `layout.palette`, `studyColor`, `readerPenColors`, `canvasInk`, `readerInkWidths`, `material.chrome`,
  `motion.base`.

### SqueezePalette

- Ring at the Pencil tip on squeeze (Apple Pencil Pro, `preferredSqueezeAction` = show palette): 44 pt buttons on an
  84 pt radius (current tool at the top, three more tools, undo), colours on an outer arc. Appears with a 180 ms scale
  from the tip; closes on the next stroke, a tap elsewhere or another squeeze.

### HoverPreview

- Under a hovering Pencil: a circle of the stroke's width and colour (highlighter: a translucent bar of its height);
  over PDF text with Highlight, the line's highlight at 20 % opacity. Drawn by the canvas module; never acts.

---

## Ownership

`modules/shell`, `modules/popover`, `modules/design` and the React Native components in
`src/design/components/` are built by the shell work items (R03 sidebar, A04b commands and scenes) and the app
scaffold (F01); `modules/pencil-palette` by the ink proof (C05) and finished by R07/I02/I04. Until a component exists,
a feature agent builds against its interface in this file and leaves a `// TODO(components.md: <Name>)` where it would
plug in, rather than drawing a stand-in.
