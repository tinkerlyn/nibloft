# Writing a Nibloft plugin

A plugin adds editor **blocks** (`/` command), **database column types**, **API routes**, **scheduled tasks** and
**formula functions** to Nibloft. The administrator turns it on and off and fills in its settings in **Administration › Plugins**.

> Plugins are installed on trust, as on any personal server: their server code runs with the same rights
> as Nibloft. Only install plugins whose source you know. See [Trust](#trust).

The **Embeds** plugin that ships with Nibloft is a complete example: [`apps/server/plugins/embed`](../apps/server/plugins/embed).

## Installing a plugin

1. Copy the plugin's folder to `/data/plugins/<id>/` (Nibloft's data volume).
2. Restart the container.
3. Turn it on in **Administration › Plugins**. Turning it on or off, or changing a setting, needs no restart.

## Structure

```
my_plugin/
├── manifest.json   required (enough on its own to add an embed provider)
├── server.js       server code (ES module), optional
├── client.js       browser code (ES module), optional
└── assets/         files served as they are (libraries, styles, images), optional
```

### manifest.json

```json
{
  "id": "my_plugin",
  "name": "My plugin",
  "version": "1.0.0",
  "description": "What the plugin does.",
  "author": "Me",
  "homepage": "https://example.org",
  "server": "server.js",
  "client": "client.js",
  "connectOrigins": ["https://api.example.org"],
  "blocks": [
    { "id": "map", "title": "My map", "description": "Text of the / menu", "icon": "🗺️", "keywords": "map plan", "defaultData": {} }
  ],
  "propertyTypes": [
    { "id": "stars", "name": "Rating", "description": "One to five stars", "icon": "⭐" }
  ],
  "settings": [
    { "key": "apiKey", "label": "API key", "type": "password", "help": "Encrypted on the server." },
    { "key": "mode", "label": "Mode", "type": "select", "default": "simple", "options": [{ "value": "simple", "label": "Simple" }] }
  ]
}
```

- `id`: lowercase letters, digits and `_` (2 to 40 characters). It appears in URLs and in page content.
- `connectOrigins` is optional. List exact external HTTP(S) or WebSocket origins only when browser code needs
  to connect to them. Include any non-default port. Use bare origins without paths or wildcards. The browser
  policy for newly loaded pages includes these origins while the plugin's client code is enabled. Calls made
  by the plugin's server code need no entry.
- Setting types: `text`, `password`, `number`, `boolean`, `select`. Passwords are encrypted (with
  `APP_SECRET`) and never sent back to the browser.
- Blocks declared here stay known to the editor even when the plugin is off: pages keep them and show a
  "plugin turned off" placeholder. When the plugin is removed, or a version no longer declares a block, pages keep it
  too, behind a placeholder that names the plugin's id, until a version that declares it is back. A block whose `id` was
  renamed stays behind that placeholder, so don't rename one from one version to the next.

### Translations

Every text of the manifest (`name`, `description`, block `title`, `description` and `keywords`, setting `label`,
`help` and option `label`) can be a plain string or one string per language:

```json
{ "name": { "en": "My plugin", "fr": "Mon plugin" } }
```

Each user sees the texts in their language, or in English when theirs is missing. Block keywords of every language
are searched in the `/` menu. In code, `nibloft.locale` (browser) and `nibloft.locale()` (server, during a request)
give the user's language (`"en"`, `"fr"`…) to pick the plugin's own texts.

The plugins that ship with Nibloft carry all five languages of the interface (`en`, `fr`, `de`, `es`, `it`), in their
manifests and in their code, and a test keeps it so. To add a language to a plugin, give its two-letter code next to
the others in each text of the manifest, and add its table to the texts of the code. A language the manifest misses is
shown in English. In code the fallback is the plugin's own: write `TEXTS[nibloft.locale] ?? TEXTS.en`, and a person
whose language has no table reads English.

## Adding an embed provider

An embed provider tells Nibloft which addresses of a site can be shown in a page, and where that site's player is. It is
an entry of `embeds` in the manifest. The `/embed` block draws it, pasting such an address offers **Embed**, and public
pages show it too, all through the **Embeds** plugin, which must be on. No code is needed: this `manifest.json`, alone in
its folder, is a complete plugin.

```json
{
  "id": "miro",
  "name": "Miro boards",
  "version": "1.0.0",
  "embeds": [
    {
      "id": "miro",
      "name": "Miro",
      "icon": "🟨",
      "match": ["miro.com/app/board/{id}", "www.miro.com/app/board/{id}"],
      "src": "https://miro.com/app/live-embed/{id}/",
      "origins": ["https://miro.com"],
      "ratio": "4/3"
    }
  ]
}
```

| Field | Content |
|---|---|
| `id`, `name` | an id, and the site's name (the title of the frame) |
| `icon` | optional emoji, shown in the menu after pasting |
| `match` | the addresses it recognises: a host, then parts of the path, then optional `?key=part&key=part`. A part is a word that must be there, `{name}` (one part, kept under that name), `{name:track\|episode}` (one of these words, kept too) or `*` (anything). What follows in the address is ignored. The host is exact: list `example.org` and `www.example.org` if both exist. Only `https` addresses are matched, and `https://` isn't written. |
| `src` | the player's address: `https://`, a host written out, then a path that may hold the names of `match` and `{address}` (the whole address, encoded). Leave it out when the address itself can be framed. |
| `origins` | every origin the frame loads from: the player's own, and those it redirects to. Exact `https` origins. |
| `height` or `ratio` | a height in pixels (50 to 2000), or a ratio such as `"4/3"`. `"16/9"` by default. |
| `permissions` | optional, what the frame may ask the browser for, from this list only: `"camera"`, `"microphone"`, `"display-capture"` |

Patterns are not regular expressions, and there are no other fields. The sandbox is the same for every embed and
can't be changed. When the server starts, an entry it can't accept (a player outside `origins`, a permission outside
the list, an unknown field…) is left out with a warning in the server log, and the rest of the plugin works. The
first provider that knows an address is used, starting with those that ship with Nibloft. Pages only keep the
address: when a provider goes away, its embeds become link cards.

Video sites (YouTube, Vimeo, Dailymotion, Loom, Twitch, Google Drive, PeerTube) are shared with the Video block and the
iPad app, and still live in `packages/shared/src/video.ts`.

An administrator who only wants to show their own Grafana or another tool needs no plugin: **Administration › Plugins ›
Embeds › Other sites to embed** takes `https` origins, one per line. Addresses on these sites are framed as they are. The
site must allow being framed (`frame-ancestors`, `X-Frame-Options`).

Everyone signed in, guests included, receives the whole list of providers and allowed sites with the app, so internal host
names in it are not secret from them. Visitors of a public page receive only those of the sites that page names.

A plugin can offer such a setting too: `"embedSites"`
in its manifest names a setting of type `text`, which Nibloft then checks and uses this way.

## Modules

A **module** is a feature of Nibloft itself that administrators can switch off like a plugin, in **Administration ›
Plugins**, below the plugins. Its code stays in the app: the plugin folder holds only a `manifest.json` that names what
goes away with it. Modules ship with Nibloft and are on by default; a plugin you install can't declare one.

```json
{
  "id": "core_graph",
  "name": { "en": "Graph" },
  "version": "1.0.0",
  "description": { "en": "The map of the pages each person can read." },
  "enabledByDefault": true,
  "module": { "routes": ["/api/pages/graph"], "places": ["/graph"] }
}
```

- `routes`: routes of the server as they are registered (`/api/import/notion`, not a full address). Each stands for itself
  and for everything under it.
- `places`: places of the web app, as in `apps/web/src/routes.tsx`.

| Module | Routes | Places |
| --- | --- | --- |
| [`core_graph`](../apps/server/plugins/core_graph/manifest.json) | `/api/pages/graph` | `/graph` |
| [`core_notion_import`](../apps/server/plugins/core_notion_import/manifest.json) | `/api/import/notion` | none: a part of My account › Import |
| [`core_calendar_feeds`](../apps/server/plugins/core_calendar_feeds/manifest.json) | `/api/calendar-feeds`, `/api/ical` | none: a button of the calendar block |

A declaration with anything wrong in it is refused whole, with a warning in the log, and the feature stays on.

While a module is off:

- Its routes answer the ordinary `404 not_found` to everyone (sessions, access tokens, links without an account) before
  anything else of the request is read. When it is on, the routes check permissions exactly as before.
- Its places, sidebar button and palette command are gone, and its code isn't downloaded. Its address goes to Home, like
  one that doesn't exist.
- Its data stays. Switched on again, everything is back: calendar feeds keep their addresses.

The `plugins` limits of accounts and the [team plugin policy](#team-plugin-policy) are about plugins; they don't touch
modules. The iPad app uses none of these routes; it draws its graph from its own copies and keeps it.

### Making a feature a module

1. Check that the iPad app doesn't use its routes. Add `apps/server/plugins/core_<name>/manifest.json` with its routes
   and places, and its name and description in the five languages. That covers the server's routes, the place, its
   preloading, and its sidebar button and palette command.
2. Where it shows inside another screen, ask `useModuleOn("core_<name>")` (`apps/web/src/lib/modules.ts`). If that part is
   large, load it through `lib/screens.ts` so that it isn't downloaded while off. Read its routes with `moduleQuery`
   (`lib/queries.ts`), so that it also leaves windows that were open when it was switched off.
3. Where the server works on it outside its routes (a timer, a long job), ask `app.plugins.moduleOn("core_<name>")` before each
   step.
4. Add it to `apps/server/test/modules.test.ts` and `apps/web/test/modules.test.tsx`: off, it is gone everywhere; on again,
   its data is there.

Only a feature at the edge of the app fits: nothing else needs it, and no content becomes unreadable without it.
Whiteboards, notebooks and file pages are page types that hold people's content; tasks, reminders, buttons, automations
and the reader are woven into pages and databases. They are deliberately not modules. Modules don't depend on each other
and have no settings.

## Features for spaces

A **feature for spaces** is a part of Nibloft itself that is off until somebody wants it, and that each space has or doesn't
have. There is one so far, [Product management](#product-management). An administrator makes one available in **Administration ›
Plugins**, under "For spaces". From then on the owners of each space find a switch for it in that space's settings, with the
settings it has there. While no feature is available, those settings don't mention features at all.

Three things decide, and any of them can say no: the administrator's switch, the owner's switch, and the
[plugin policy](#team-plugin-policy) of who owns the space (`features.plugins` and the allowlist, which takes the ids of
features too). A policy wins over the owner's switch; the switch then says that the feature isn't allowed in this space.

While a feature is off in a space, because of any of the three:

- Its addresses answer `404 not_found` for everything in that space, as for something that doesn't exist. They give the same
  answer to somebody who isn't allowed to see the thing. If the feature isn't available on the server, they answer so to
  everyone, before anything else of the request is read.
- Its [places](#places-in-the-web-app) are gone for that space: sidebar, palette, groups in Tasks, widget on Home. The address
  of one of its pages says that there is nothing there, the same as an address that no feature has. Its sections in the page of
  an item show their title and the sentence the layout has for that. Its code isn't downloaded by somebody who has no space
  where it is on, and for a shared page not before the server has said that it is on there.
- Its timers skip the space, its jobs don't run there, and its event handlers aren't asked about changes there. What waited when
  somebody switched it off is dropped and doesn't come back. It tells nobody anything; notices that people have already stay.
- Web links that it knows are plain links there, and it is asked nothing about them.
- Its data and its settings in the space stay. Switched on again, everything is back.

Only the members of a space are told which features are on in it (`features` in `GET /api/workspaces`). Somebody with a single
shared page or project can use what the feature offers on that page, and hears nothing about the space.

### Product management

Nibloft knows which databases of a space hold the work items, the projects, the sprints and the releases, and what their columns
mean. Such a set of databases is a **tracker**. A guided setup makes a new one, and your own databases can be one too. What
people can do is in [Trackers](DATABASES.md#trackers); how code finds a column of one, and how a setup is built, is in the
contract ([trackers](TRACKER_CONTRACTS.md#trackers), [setting one up](TRACKER_CONTRACTS.md#setting-up-a-tracker)).

It has one [place](#places-in-the-web-app), **Trackers**, and one section, `progress`, on the page of a project, a sprint or a
release.

Owners can also connect repositories on GitHub with a token that may only read, so that links to pull requests and issues show their
state: [for people](DATABASES.md#github-repositories), [for code](TRACKER_CONTRACTS.md#github-repositories). Pull requests that name an
item are linked with it, and can change its status: [for code](TRACKER_CONTRACTS.md#pull-requests-and-items). Nibloft then asks
`api.github.com` every three minutes, and nothing else.

### Making a feature for spaces

Like a module, it has a folder in `apps/server/plugins/` with only a `manifest.json`, here with `"scope": "space"`:

```json
{
  "id": "product_management",
  "name": { "en": "…", "fr": "…", "de": "…", "es": "…", "it": "…" },
  "version": "1.0.0",
  "description": { "en": "…", "fr": "…", "de": "…", "es": "…", "it": "…" },
  "scope": "space",
  "settings": [{ "key": "unit", "label": "Unit", "type": "select", "default": "points", "options": ["…"] }]
}
```

`settings` are those of each space; passwords are encrypted and never sent back. What would work for the whole server isn't
allowed in such a manifest (`server`, `client`, `blocks`, `propertyTypes`, `sidebarItem`, `connectOrigins`, `embeds`,
`embedSites`, `module`). A manifest with such a part is refused, and so is a `scope` in a plugin that somebody installs.

What it does is listed in three places in the code:

- **On the server**, `SPACE_FEATURES` in `apps/server/src/space-features.ts`: its routes, event handlers, jobs, timers, kinds of
  notices and link providers.
- **In the web app**, the lists in `apps/web/src/lib/screens.ts`: its [places](#places-in-the-web-app).
- **In the settings of a space**, `PARTS` in `apps/web/src/components/SpaceFeatures.tsx`: what its owners set up there beyond the
  `settings` of the manifest. It is loaded when somebody opens the settings of a space where the feature is on.

Its tables are its own, with a foreign key to the space or the page, so that what is deleted for good leaves nothing behind. What
only the feature's routes may change doesn't belong in its `settings`: an owner changes those in one general route.

**One question** comes before everything it does: may this person use this feature for this thing? The thing gives the space;
then the three switches above are asked, and the person's role on the thing. A feature doesn't ask it itself, so it can't
forget to:

```ts
{
  id: "product_management",
  routes: [
    {
      method: "PUT",
      path: "/items/:itemId/project/:projectId", // at /api/features/product_management/items/…
      things: { itemId: "page", projectId: "page" }, // what each part of the address names
      role: "editor", // on each of them
      handler: (use, req) => {
        const { sprintId } = parseBody(input, req.body);
        use.page(sprintId, "viewer"); // what the body names: the same question
        …
      },
    },
  ],
  // What it does by itself: see below.
  handlers: (app) => [ … ],
  jobs: (app) => [ … ],
  timers: (app) => [ … ],
  notices: [ … ],
  linkProviders: (app) => [ … ],
}
```

- *Routes.* Each parameter says what it names: a `"page"` (an item, a project, a database), a `"space"`, or something of the
  feature's own, with a function that finds its space. The role on a page can come from a share; the other two are for members
  of the space. `"full"` on those two means the owners of the space. On a page it means what it always does, and the editors
  of the space have it there, too. A route without a declaration, and any other route under `/api/features/`, stops the server from starting.
- *One space.* All that a request names has to be in the same space, so that an item of one can't be used to reach a project
  in another. Whatever the body, a query or a stored cell names has to go through `use.page(id, role)` or, for something of
  the feature's own, `use.inSpace(workspaceId)`. That is the one thing a handler has to remember: a review looks for it.
- *A route that waits for something* (a request to another service, a file) must ask the question again before it writes, in the
  transaction that writes: the feature can be off by then, or the person gone. For a page that is `use.page(id, role, tx)`, for a
  space `app.spaceFeatures.requireSpace(tx, use.userId, "<feature>", use.workspaceId, role)`. `use.on(tx)` alone only says whether the
  feature is on, and nothing about the person.
- *Event handlers, jobs, timers and notices*: [What a feature does by itself](#what-a-feature-does-by-itself).
- *Link providers* say more of some [web links](DATABASES.md#web-links) than their title, such as the state of a pull request:
  [how to write one](TRACKER_CONTRACTS.md#writing-a-link-provider). They are asked about links in spaces where the feature is on, and
  can change no others. If its titles may be private (`privateTitles`), the feature has `privateLinkTitles` in
  `GET /api/workspaces/:id/features`: its settings have to say that everybody who can read an item reads them there.
  Only links that a member of the space added get such titles. When a connection is removed, `app.linkProviders.release` takes them away again.
- *Anything else* (a part inside another route) asks `app.spaceFeatures`: `requirePage` or `requireSpace` for
  a person, `isOn` for what the server does by itself, each time it runs and not only when it is planned.
- *Access tokens* are refused on these routes, as on every route that isn't in the list of `api-tokens.ts`. The iPad app
  doesn't know features yet.
- *Tests.* `apps/server/test/space-features.test.ts` walks through all routes of all features in a space where they are off.
  The feature's own suite does the same with things it finds itself (`routesOf` in `space-feature-fixture.ts`). Its routes also
  get a line in `project-leaks-matrix.ts`; `mobile-route-inventory.test.ts` finds them itself. The tests that try every route with
  every kind of sign-in make all features available first (`offerSpaceFeatures`), and their snapshot gains the new routes.

#### Places in the web app

Each kind of place is a list fixed in code, in `apps/web/src/lib/screens.ts`. A feature adds its entries there. What an entry
names is loaded with `code()`, so no file of it is downloaded, ahead or otherwise, unless the feature is on somewhere the
person can see.

```ts
featurePlaces.push({ feature: "product_management", path: "roadmap", title: () => t("…"), icon: Map, part: roadmap, Screen: screen(roadmap, (m) => m.Roadmap) });
featureSections.push({ feature: "product_management", name: "sprint", title: () => t("…"), part: code(() => import("../x/SprintSection").then((m) => m.SprintSection)) });
featureCardMarks.push({ feature: "product_management", name: "pulls", part: code(() => import("../x/CardPulls").then((m) => m.CardPulls)) });
featureTaskGroups.push({ feature: "product_management", name: "mine", part: code(() => import("../x/TaskGroups").then((m) => m.TaskGroups)) });
featureWidgets.push({ feature: "product_management", name: "week", part: code(() => import("../x/Week").then((m) => m.Week)) });
```

| Kind | Where | Drawn with | Who gets it |
| --- | --- | --- | --- |
| `featurePlaces` | `/workspace/<id>/<path>`, a link under the space in the sidebar, a command in the palette, panes and tabs | `{ workspaceId }` | members of the space |
| `featureSections` | a section in the page of an item, where the database's layout has `{ "kind": "plugin", "pluginId": <feature>, "name" }` | `{ pageId, databaseId, workspaceId, canEdit }` | whoever can read the page |
| `featureCardMarks` | the card of a row on a board, below its properties; not on public pages | `{ rowId, databaseId }` | whoever can read the whole database |
| `featureTaskGroups` | the Tasks place, above the to-dos, once for each space where it is on (only the one chosen there) | `{ workspaceId, spaceName }` | members of the space |
| `featureWidgets` | Home, under its title, once for each space where it is on | `{ workspaceId, spaceName }` | members of the space |

- *What a component gets for free.* Its code when it is drawn, the notice when the file doesn't come, a short notice in its
  own place when it throws, and that it goes away when the feature is switched off, without a reload. A section has its title as
  heading (the layout's, if it has one). A group and a widget draw their own heading and name the space in it.
- *What it does itself.* Its data, from its own routes, with its loading and empty states. When one of them answers 404, it shows
  nothing of what it had. A group, a widget or a mark with nothing to show returns `null`. The marks of all cards share one
  question to the server, and one that fails is left out without a notice.
- *A section on paper and on public pages.* It is left out on both. With `prints: true` it is printed, and marks what it
  still loads with `data-print-wait`. Public pages never have it: the server doesn't send them such sections.
- *A section for somebody who has only that page.* The app asks `GET /api/features/<id>/on/<pageId>`, a route that every
  feature has: `{ "on": true }`, or the 404 of a page that doesn't exist. The feature's own routes on that page take `role` from the
  page, as all of them do.
- *A part in the settings of a space* is not in these lists: `PARTS`, above.
- *Tests.* `apps/web/test/featurePlaces.test.tsx` and `space-features.test.tsx` do each kind with a feature that exists only there.

#### Places in the iPad app

The iPad app has `featurePlaces` and `featureSections` with the same shape, in
[`apps/mobile/src/features/places.ts`](../apps/mobile/src/features/places.ts): a row under the space in the sidebar, a command
in the palette, tabs and panes, and the section in the page of an item. It has no marks on cards, no groups in Tasks and no widgets
on Home yet: add the list to that file with the first feature that has one there.

- *Which are on* comes with the sync (`operations.personal.spaceFeatures`, one frame `spaceFeatures` of the personal stream), so the
  places are there offline and go with the next sync after the switch, without a restart. `isOn` in `context.ts` is the one
  question. A feature never asks the server by itself whether it is on.
- *A feature's routes* are closed to devices until they are named in `apps/server/src/mobile/parity/features/inventory.ts`. Ask them
  only for what somebody looks at, never in a sync, and say so when there is no connection.
- *The settings of a space* have the switch of each feature for its owners (`FeatureSettings.tsx`). Switching needs a connection.
  The settings of a feature and what is in `PARTS` are in the browser: the iPad says so in the sentence of `inBrowser`, with a
  button that opens them. A feature that gets screens of its own there goes below its switch and out of `inBrowser`.
- *An older server* doesn't say which are on. Then there are no places, no switch and no sections of features, and nothing is asked.
- *A section of a plugin* shows its name, the layout's `fallback` sentence and a button that opens the page in the browser. The app
  never loads a plugin's code.

### What a feature does by itself

Four things happen without a request: it answers changes, does something regularly, finishes work that was started, and tells
people. All four are behind the same question as its routes. Where the feature is off, forbidden or not made available, nothing of
it runs and nobody is told anything.

```ts
handlers: (app) => [
  {
    name: "product-management-closed", // stored with each event: never rename it, never reuse it
    label: () => t("…"), // what administrators read if it was given up
    reach: "inside",
    wants: { rows: { columns: ["task.status"], keep: ["tracker.estimate"] }, events: ["comment.created"] },
    deliver: ({ event, decision, once }, space) => {
      once("sync", (tx) => app.spaceFeatures.startJob(tx, "product_management", "product-management-sync", { … }, { pageId: event.pageId! }));
    },
  },
],
jobs: (app) => [{ name: "product-management-sync", label, reach: "outside", run: async ({ decision, key, signal }, space) => { … } }],
timers: (app) => [{ name: "product-management-nightly", label, every: 3_600_000, run: async ({ once }, space) => { … } }],
notices: [{ kind: "sprint_ends", label: () => t("…") }],
```

Names of handlers, jobs and timers are shared by all features and the server itself, and stored with what waits: begin them with the id of
the feature (with hyphens), and never rename one. A name that is taken stops the server from starting. Each of them is delivered as
an event is ([Writing a handler](TRACKER_CONTRACTS.md#writing-a-handler)): later and outside the change, for a limited time
(`seconds`, 60 if not said), at least once, up to ten times in a day. What is given up after that is in the administrators'
list with its reason. What one writes inside Nibloft it writes with `once`, so that a second attempt doesn't repeat it. `space` has
the settings there (`space.settings()`), and `space.on()` to ask after waiting for something; `once` asks by itself.

- *Handlers* say beforehand, as data, what they want to be told of. Of items: changes of columns with a
  [meaning](TRACKER_CONTRACTS.md#meanings-of-columns), and what happens to the item as a whole (new, moved, to the trash and back);
  `kinds` narrows that, `keep` names columns whose value is kept as it was then. `decision.columns` has the ids of these columns. Of
  everything else: names of announced events, with what was announced in `decision.content`. None of the feature's code runs while
  somebody's change is written, so it can neither slow it down nor stop it.
- *Events without a page*: `announceEvent(tx, { kind, content, workspaceId })` says which space something is about, and reaches
  handlers in that space. An event with neither a page nor a space reaches no feature.
- *Jobs* are started with `app.spaceFeatures.startJob(tx, feature, job, input, { pageId } | { workspaceId })` in the transaction that
  decides on them, so there are both or neither. `input` is JSON, at the job as `decision`: ids, no titles and no values. `false` means that
  the feature is off there, or that this is the fifth reaction to a reaction. So a job that starts itself again ends there without a
  word: to ask somebody again and again, use a timer. Each job is by itself; those with the same `order` wait
  for each other, which also keeps a target that is down from holding up the others.
- *For an import start one job*, not one for each row: each costs about a millisecond in the transaction of whoever starts it, and a
  few more when it is done.
- *Timers* have a round in each space where the feature is on, every `every` milliseconds (a minute at least), and the first one when
  it is first switched on. When the next is due is stored: one that was missed while the server was off is made up for with one round at the
  next start. There is no new round while one is at work or waits for another attempt. They are looked at every ten seconds, and not
  at all if no feature has one. `reach` is always inside: a round that has something to send starts a job for it.
- *Spaces don't wait for each other.* Each has its own turns (`parallel`, 4 if not said). One handler works on up to 40 things at
  once in all spaces together; beyond that the spaces take turns. Behind more than 40 attempts that hang a space can wait for as long as
  one may take: a minute, if `seconds` doesn't say less. So keep `seconds` short for a service outside, and give it `signal`.
- *Switched off*, all that waits in that space is dropped and doesn't come back, and what is at work can't write any more. What was
  given up stays in the administrators' list. Trying it again is refused while the feature is off there, and delivers it
  once it is on again.
- *Notices*: `app.spaceFeatures.notify(tx, feature, kind, { pageId, userIds, text, actorId, at, about })`, in a step of a handler, a job or a
  round. `text: (t, locale) => …` gives one sentence, which is written down in all languages at that moment. It stands under the title of
  the page and is read by everybody of `userIds` who may read that page: **nothing of another page belongs in it**, no title, name or
  value. Nothing checks the stored sentence for that. In a handler call it inside `once`, or each attempt tells again, and with
  `at: event.at`, so that nobody is told of what happened before they came to the page. A notice waits five minutes, and a later one
  of the same kind about the same page takes its place, unless the two have different `about`.
- *Who gets a notice*: of `userIds` only who can read the page, when it is told, when it is given and when it is read, and only who
  hasn't switched the kind off. People find each kind in My account › Notifications, for the inbox and for e-mail (off at first), if
  the feature is on in a space of theirs or they were told something by it. It shows in the inbox of the web and the iPad. It is no push.
- *Without any feature* that does something by itself, no timer runs and a change costs what it did before.
- *Tests*: `space-feature-fixture.ts` has a feature with one of everything; `feature-work.test.ts` and `feature-notices.test.ts` show how
  to drive it.

## Server side (`server.js`)

```js
export function activate(nibloft) {
  // GET /api/plugins/my_plugin/hello/Ada: for signed-in users only
  nibloft.route("GET", "/hello/:name", ({ params, user, query, body }) => ({ message: `Hello ${params.name}, from ${user.name}` }));

  // Reachable without signing in (public pages): { public: true }
  nibloft.route("GET", "/status", () => ({ ok: true }), { public: true });

  // Error with an HTTP status, in the user's language
  nibloft.route("POST", "/refused", () => {
    throw new nibloft.HttpError(403, "refused", nibloft.locale() === "fr" ? "Pas autorisé." : "Not allowed.");
  });

  // Scheduled task (at least 1 second), stopped when the plugin is turned off
  nibloft.every(15 * 60 * 1000, async () => nibloft.log.info("syncing…"));

  // Formula function, usable in Formula columns: withTax(prop("Price"))
  nibloft.formulaFunction("withTax", { min: 1, max: 1, help: "withTax(amount): amount × 1.2", run: ([x]) => x * 1.2 });

  // Before showing a page to a user, check their access:
  // nibloft.pages.role(user.id, pageId) returns null, "viewer", "commenter", "editor" or "full".

  // Return a function: it is called when the plugin stops.
  return () => {};
}
```

What `activate` receives:

| Field | Purpose |
|---|---|
| `id` | the plugin's id |
| `settings` | setting values (passwords decrypted). The plugin restarts when they change. |
| `dataDir` | the plugin's own folder: `/data/plugin-data/<id>` |
| `log.info / warn / error` | server log |
| `route(method, path, handler, { public })` | route served under `/api/plugins/<id>/…` |
| `every(ms, task)` | repeated task |
| `formulaFunction(name, { min, max, help, run })` | formula function computed on the server. `run` receives the already evaluated arguments (numbers, texts, booleans, lists, dates). |
| `pages.role(userId, pageId)` | a user's role on a page |
| `HttpError` | error with an HTTP status |
| `locale()` | language of the user being served (`"en"`, `"fr"`…) |
| `userSecrets.get / set / delete(userId, value)` | data kept for one user (an account on another service, a token…), any JSON, stored encrypted with `APP_SECRET` and deleted with the user |
| `attachments.create({ userId, pageId, filename, mimeType, data })` | attaches a file to a page as if the user had uploaded it: they must be able to edit the page, and `MAX_UPLOAD_MB` applies. `data` is a Buffer or a stream (e.g. a `fetch` response's `body`). Returns `{ id, filename, mimeType, size, url }`. |
| `request(userId, method, path, body)` | calls Nibloft's API (`/databases/…`, `/pages/…`, see [API.md](API.md)) as a user, with their rights, as if they had made the request. Resolves with the JSON answer, throws an `HttpError` on an error. |
| `connectedAccount({ describe, disconnect })` | lists the user's account on another service in **My account › Connected services**: `describe(userId)` returns what to show ("ada@gmail.com") or null when not connected, `disconnect(userId)` forgets and revokes it. |
| `redirect(url)` | return it from a route to send the browser elsewhere (a sign-in page of another service…) |
| `appUrl` | Nibloft's address (`APP_URL`), e.g. to build an OAuth redirect address |
| `net.request(url, options)` | an http(s) request to an address **a user typed** (a link to preview, a webhook): it refuses the server's own network and throws, unless `allowPrivate: true`. Options: `method` (`GET`, `POST`), `headers`, `body`, `timeoutMs`, `maxRedirects` (0 by default, each hop is checked), `maxBytes` (how much of the answer is read, 0 by default), `stream` (hands the answer over as it arrives, in `stream`, instead of reading it; `timeoutMs` then counts until the headers, and `idleMs` of silence ends it, 60 s by default). Resolves with `{ status, ok, url, headers, body, stream }` (`body` is a Buffer). Use it instead of `fetch` for such addresses. |
| `net.linkPreview(url)` | the preview of a page **a user typed** the address of, read as link chips and cards read theirs. Resolves with `{ url, title, description, image, icon, site }`: texts are plain text, `image` and `icon` are http(s) addresses or null. A page that can't be read gives its address only; an address that isn't http or https throws a 400 `HttpError`. Answers are kept for an hour. It never reads the server's own network, unless the plugin declares a `boolean` setting named `allowPrivateNetworks` and an administrator turns it on: a `default: true` doesn't count, and the plugin can't ask for it in the call. Each signed-in person (on a public route, each visitor's address) has 60 previews a minute, all plugins together, answers already kept included; past that it throws a 429 `HttpError`, which the route may let through. What a plugin asks for outside a route (`every`) counts for the plugin. |
| `net.isPrivateAddress(ip)` | whether an IP address is local (loopback, private ranges, link-local, IPv4 inside IPv6…) |
| `binary(data, contentType)` | return it from a route to send a file instead of JSON. PNG, JPEG, GIF, WebP and AVIF images are shown in the browser; anything else is downloaded. |
| `stream(data, contentType)` | return it from a route to send text as it is written (a model's answer): `data` is a stream or an async generator of strings, `contentType` is `text/plain; charset=utf-8` by default. Each chunk reaches the browser at once; when the browser goes away, the stream is destroyed (a generator's `finally` runs). Read it in the browser with `nibloft.fetch`. |
| `userData.get / set / delete / keys(userId, key)` | JSON kept for one person, not encrypted (see [Keep data for each person](#keep-data-for-each-person)) |
| `live.send(userId, data)` | a message to that person's open tabs, read with `onLive` in the browser (see [Send a live message](#send-a-live-message)) |
| `cells.fromText(userId, databaseId, values, opts)` | cell values from texts such as "today" or an option's name, as Quick capture reads them (see [Read texts for database cells](#read-texts-for-database-cells)) |
| `markdown(text)` | page blocks, as the editor keeps them, from Markdown (headings, lists, to-dos, quotes, code, tables, links): to put text written elsewhere in a page. |

A plugin must never send a user data they couldn't see themselves.

### Keep data for each person

`nibloft.userData` keeps JSON for one plugin and one user. A key has 1–100 characters and can use letters,
digits, underscores, dots, colons and dashes. A value can take up to 256 KB as UTF-8 JSON. Invalid keys or
values throw.

```js
nibloft.userData.set(user.id, "prefs", { showBadge: true });
const prefs = nibloft.userData.get(user.id, "prefs"); // null when missing
const keys = nibloft.userData.keys(user.id);
nibloft.userData.delete(user.id, "prefs");
```

Turning the plugin off keeps its data. Deleting the user removes their data. Use `userSecrets` for anything
that needs encryption.

### Send a live message

`nibloft.live.send(userId, data)` sends JSON to that person's open Nibloft tabs. It throws if the data can't
be written as JSON or takes over 16 KB as UTF-8 JSON. The message carries the plugin's id so only its own
browser code receives it.

```js
nibloft.live.send(user.id, { kind: "prefsChanged" });
```

### Read texts for database cells

`nibloft.cells.fromText(userId, databaseId, values, opts)` reads preset texts as Quick capture does. Use
column ids as keys. The person must be able to read the database, or the call throws a 404. Pass a local
`now` in `YYYY-MM-DDTHH:mm` if words like “today” should use the browser's clock. Otherwise the server
clock is used.

```js
const values = nibloft.cells.fromText(user.id, databaseId, {
  [dateColumnId]: "today",
  [personColumnId]: "{{user}}",
  [statusColumnId]: "In progress",
}, { now: "2027-01-23T09:30", strict: false });
await nibloft.request(user.id, "POST", `/databases/${databaseId}/rows`, { title: "Today's work", values });
```

Missing and non-presettable columns are skipped. The default `strict: true` throws on texts the column
can't take. Use `strict: false` to skip those cells and keep the others. A name or address in a person column only
finds someone the person already works with (as in their people directory), so a preset can't tell who has an account.

### Team plugin policy

The instance administrator installs and enables plugins. Each team can additionally restrict those plugins
on its own resources through the [machine policy API](API.md#policy). Teams inherit instance availability
by default. The allowlist belongs to the resource owner. Personal work and work in other teams keep their
own policy. A plugin needs the user's ordinary resource permissions as well as policy approval.

The server checks permission and policy in `pages.role`, column preset reads, attachment uploads, Timer
database operations, and SDK calls to the internal API. Database and workspace listings omit refused
resources. Database relation reads omit refused targets, and a write that would also change a refused
target is rejected. Server formula functions and new plugin column definitions also check the owner's policy.
Uploads recheck policy before publishing the attachment record. Existing column and block data stay stored.

When a team denies a plugin, that plugin's `request` calls are limited to the supported internal routes:
the account profile and user directory reads, workspace and database lists, page creation and basic page
reads and edits, and database creation, row reads and edits, queries, properties and views. Other internal
routes return `403 plugins_off` while a team policy denies the calling plugin because their resource access
has not been reviewed for this use. A resource-specific refusal can return the ordinary `404 not_found`
response when the route conceals unavailable resources. The global catalog and assets still serve enabled
plugins for personal work, other teams and public rendering.

These controls apply to Nibloft's server interfaces. Installed server plugins run as trusted code in the
server process. A team list does not isolate a plugin's process or files, stop its personal settings and
background jobs, revoke code or data already delivered to a browser, or filter ordinary browser requests made
with the user's credentials. A plugin can receive arbitrary text from a caller, and the server cannot infer
which resource supplied it. Core automations and other core events retain their own execution policy.

### Trust

What Nibloft does and doesn't do for you:

- **Server code is not sandboxed.** `server.js` is ordinary Node.js code in Nibloft's process: it can read the
  whole database and every file of `/data`, and reach the network. Installing a plugin is giving it the keys.
- **Browser code runs as the person looking at the page**, in Nibloft's own origin: it can do whatever they can do.
  The Content-Security-Policy lets scripts served by Nibloft run. Ship the libraries you need in `assets/`.
- **Routes are for signed-in users** unless you pass `{ public: true }`. They are not open to API tokens. Nibloft
  doesn't check what a route returns: call `pages.role(user.id, pageId)` before showing anything of a page, and use
  `request(userId, …)` to read or write as the user, which applies their rights for you.
- **Addresses typed by users** go through `net.request` or `net.linkPreview`, not `fetch`: otherwise anyone who can use
  the plugin can make the server read the local network (the router's admin page, a cloud's metadata address…).
- **Settings of type password** and `userSecrets` are encrypted with `APP_SECRET` in the database, and never sent
  to the browser.

## Browser side (`client.js`)

The browser code is loaded by every page, public pages included. It receives the application's React:
don't bundle another one. No build tool needed, `React.createElement` is enough.

```js
export function activate(nibloft) {
  const { React } = nibloft;
  const h = React.createElement;
  const label = nibloft.locale === "fr" ? "Choisir un lieu" : "Choose a place";

  function Map({ data, setData, editable }) {
    if (!data.place) {
      return editable ? h("button", { onClick: () => setData({ place: "Lyon" }) }, label) : null;
    }
    return h("div", null, `📍 ${data.place}`);
  }

  nibloft.registerBlock("map", Map);
}
```

- `data`: the block's data, stored in the page (and shared live with other editors).
  Keep there what readers need to see, so public pages render without calling the server.
- `setData(object)`: replaces the block's data.
- `editable`: false for viewers and on public pages.
- `pageId`: the page the block is in (to create or find things next to it); null on public pages.
- `findEmbed(url)`: how to show an address in a frame, from the [embed providers](#adding-an-embed-provider) of the
  plugins that are on and allowed in the page's space: `{ name, icon, src, height, ratio, permissions }`, or null.
- `nibloft.api(path, { method, body })`: calls one of the plugin's routes (`/api/plugins/<id><path>`).
- `nibloft.locale`: the interface language. The page reloads when the user changes it.

The application's Tailwind classes aren't available to plugins: use inline styles.
An element with the `nibloft-hover-only` class only shows when the block is hovered (handy for edit buttons).
If the component crashes, only the block shows an error; the rest of the page keeps working.

### Libraries, styles and images

Files in an `assets/` folder of the plugin are served at `/api/plugins/<id>/assets/<path>` while the plugin is on, to
everyone (public pages included): JavaScript, CSS, JSON, images (PNG, JPEG, GIF, WebP) and WOFF2 fonts. Ship a
library there instead of loading it from a CDN:

```js
const script = document.createElement("script");
script.src = `/api/plugins/${nibloft.id}/assets/leaflet/leaflet.js`;
document.head.appendChild(script);
```

The **Map** plugin loads Leaflet this way: [`apps/server/plugins/map`](../apps/server/plugins/map).

### A section in the page of an item

A database's page layout can hold a section of a plugin: `{ "kind": "plugin", "pluginId": <your id>, "name": <which>, "title",
"fallback" }`, set through the API ([page layouts](API.md)). Register what it shows:

```js
nibloft.registerPageSection("issues", {
  title: () => "Issues", // used where the layout gives it none
  Section: ({ pageId, databaseId, workspaceId, canEdit }) => nibloft.React.createElement("p", null, "…"),
  prints: false, // left out on paper unless true
});
```

It is drawn where the plugin is on and allowed by the policy of who owns the space; elsewhere the layout's `fallback` sentence
stands there. `title` is asked only where the section is drawn: elsewhere the heading is the layout's title or your plugin's id, and
so it is when `title` fails. Public pages and row templates never have it. The iPad app shows its heading with the
`fallback` sentence and opens the page in the browser. This is the only place of the app a plugin shares with
[features for spaces](#places-in-the-web-app).

### Database column types

A column type declared in `propertyTypes` is offered with the others when adding a column to a database. Its cells
keep a **text** (up to 20,000 characters): the plugin decides what it holds (a number, a code, JSON…) and how it
looks and is edited. Nibloft filters, sorts, groups, searches and exports it as a text, so pick a text that reads
well in a CSV.

```js
nibloft.registerPropertyType("stars", {
  // value: the text, or null when empty. setValue(text or null) saves it. editable: false for readers.
  // variant: "table" (a compact, one-line cell) or "panel" (an opened row's properties, a card).
  Cell: ({ value, setValue, editable, variant }) => h(Stars, { value, setValue, editable }),
});
```

The component handles clicks and typing itself (stop the click's propagation if it opens something). When the plugin
is off, its columns stay and their cells show and edit the plain text. The **Ratings** plugin that ships with Nibloft
is a small example: [`apps/server/plugins/rating`](../apps/server/plugins/rating).

### Other places to pick files from

A plugin can offer files from a cloud drive or another source. `pick` supplies the page editor's `/` command.
Implement `pickForCell` too to appear under **Add a file** in a Files column.

```js
nibloft.registerFileSource({
  label: "My drive",
  icon: "🗂️",
  keywords: "drive cloud",
  // Let the user choose, attach copies to the page (with attachments.create on the server), and resolve with
  // what that returned: [{ id, filename, mimeType, size, url }]. Resolve with nothing when they cancel.
  pick: ({ pageId, multiple }) => nibloft.ui.showDialog((close) => h(MyPicker, { pageId, multiple, close })),
  // Resolve with File[] containing the selected bytes, or with nothing on cancellation.
  pickForCell: (cell) => nibloft.ui.showDialog((close) => h(MyPrivatePicker, { cell, close }), cell.signal),
});
```

`pickForCell` receives `{ databaseId, rowId, propertyId, multiple, signal }`. Pass `signal` to `nibloft.fetch`
when you fetch source bytes. `showDialog` accepts the same signal to close the picker when the operation is
cancelled. Return browser `File` objects with their names and MIME types. Keep cloud credentials on the server.
A server route serving the bytes should authenticate the connected account, check live edit access to the
destination row and Files column, and serve the response without caching. See the bundled Nextcloud plugin
for an example.

Nibloft holds the returned bytes in the account's upload recovery journal and uses the private preparation
and commit requests for that exact cell. A retry of a held upload uses the same upload IDs and source bytes.
Use the page attachment API only for `pick`. A page attachment is visible to page readers as soon as it
is created. Plugins with only `pick` still work in pages and must add `pickForCell` to appear in Files cells.
See [Uploading to a Files cell](API.md#uploading-to-a-files-cell).

The bundled Nextcloud picker requires an online connection and accepts up to 20 files and 50 MiB per Files-cell
selection. The server's upload and storage limits also apply. If the source download fails before the picker
returns the files, retry from the picker. After a successful download, upload recovery can retry from the copy
already held by Nibloft. Upgrade both the web app and server and reload any open web clients, including the
installed web app and desktop app. Files previously created as ordinary page attachments keep their existing
page permissions, including copies that were never added to a cell. Native iPad and phone apps need their own
picker integration to use browser plugin sources.

### Entries in the menu of a selection

A plugin can add a menu to the bar shown over selected text (and, on phones, a button in the bar above the
keyboard), for people who may edit the page. An entry receives the passage, and can show a panel in the page right
under it, while the passage stays highlighted. The panel puts its result in the page, or goes away (Escape closes it
too):

```js
nibloft.registerSelectionMenu({
  label: "Shout",
  icon: "📣",
  // A line under the entries, read each time the menu opens (to say where the text goes…).
  note: () => "Nothing leaves your server.",
  // Hidden while it returns false.
  visible: () => true,
  actions: [
    {
      id: "upper",
      label: "In capitals",
      icon: "🔠",
      run: ({ text, pageId, showPanel }) =>
        showPanel((panel) =>
          h("div", null, text.toUpperCase(), " ",
            h("button", { onClick: () => panel.replace(text.toUpperCase()) }, "Replace"),
            h("button", { onClick: () => panel.close() }, "Discard"))),
    },
  ],
});
```

The panel's `replace(content)` takes the passage's place, `insertAfter(content)` goes right after it (on the same
line when it is one paragraph), `insertBelow(content)` goes below its block; each closes the panel. `content` is plain
text (a paragraph per blank line) or editor blocks as JSON (for instance from `nibloft.markdown` on the server).
`panel.open` turns false once it is closed, by the plugin, Escape, another panel or leaving the page.

### A button at the bottom right of pages

`nibloft.registerPagePanel({ label, icon, visible, render })` adds a round button at the bottom right of pages (one
per plugin), which opens a panel beside the page (over it on a phone); Escape or its ✕ closes it. `render(ctx)`
draws its content, with `ctx.pageId`, `ctx.title()` and `ctx.text()` (the page as plain text, as it is now),
`ctx.canEdit`, `ctx.insert(content)` (below the cursor, or at the end of the page; plain text or editor blocks) and
`ctx.close()`.

To read a route that returns `nibloft.stream(…)` as it arrives, `nibloft.fetch(path, { method, body, signal })` gives
the `Response` (it throws, like `nibloft.api`, when the route answers with an error); pass an `AbortController`'s
signal to stop it. The **AI assistant** plugin uses both: [`apps/server/plugins/assistant`](../apps/server/plugins/assistant).

### A widget for the whole app

`nibloft.registerAppWidget(Component)` mounts a React component with no props in the signed-in app. It stays
mounted as people move between pages and use split view. A plugin has one widget and registering again replaces it.
Nibloft hides the widget's wrapper when printing. Give anything you portal outside it its own print styles.

Register the widget, the sidebar button and the account section once, from `activate`: each registration draws the
app's frame again. Commands may be registered again whenever they change (the palette reads them as it opens).

```js
function Status() {
  const page = nibloft.useCurrentPage();
  return page ? nibloft.React.createElement("output", { style: { position: "fixed", bottom: 12, left: 12 } }, page.title) : null;
}
nibloft.registerAppWidget(Status);
```

### A sidebar button

`nibloft.registerSidebarItem({ label, icon, onClick, Badge, visible })` puts a button after Graph in the
sidebar. Signed-in guests can see it too. Supply a label in the person's language and an emoji for the icon.
Nibloft closes the drawer on phones before calling `onClick`. `Badge` is an optional React component with
no props, drawn at the right. Return false from `visible` to hide the button for now. People can also hide it in
**My account › Appearance › Sidebar**. Registering again replaces the plugin's button.

```js
nibloft.registerSidebarItem({ label: "Drafts", icon: "📝", onClick: openDrafts, Badge: DraftCount });
```

### Commands in the palette

`nibloft.registerCommands(commands)` replaces the plugin's list in the Ctrl/⌘K palette. Each command needs an id
that is unique within the plugin. Nibloft prefixes it with `plugin:<pluginId>:`. The title and optional keywords
are read when the palette opens. `when` can hide the command, and `shortcut` shows the keys beside it. Bind
those keys in your plugin if you want them to run the command.

```js
nibloft.registerCommands([{
  id: "open-drafts",
  title: () => "Open drafts",
  keywords: () => "notes writing",
  run: openDrafts,
}]);
```

### A section in My account

`nibloft.registerAccountSection({ label, icon, render })` adds a page of personal settings after Quick capture
for members and administrators. Its address is `/account/plugin-<pluginId>`. The label is used for the menu
and heading. The icon is an emoji. Registering again replaces the section.

```js
nibloft.registerAccountSection({
  label: "Draft preferences",
  icon: "📝",
  render: () => nibloft.React.createElement(DraftPreferences),
});
```

### The page being worked in

`nibloft.currentPage()` reads the page in the focused pane. Use `nibloft.useCurrentPage()` in a React component
to draw it again when the person navigates or changes panes. Both return `{ id, title, icon, kind, databaseId }`
or null while the page is unknown or the person is somewhere else in the app. A row has its database's id in
`databaseId`. For a page or a database, that field is null.

```js
const page = nibloft.currentPage();
if (page?.kind === "row") openDraftsForRow(page.id, page.databaseId);
```

### Open a page or settings

`nibloft.navigate(path)` opens an app path in the focused pane, or the main pane when there is only one.
The app stays open and the plugin's widget stays mounted.

```js
nibloft.navigate(`/page/${rowId}`);
```

### The signed-in person and live updates

`nibloft.user()` gives `{ id, name, role }` for the signed-in person, or null. `nibloft.onLive(handler)` calls
the handler with the data sent by this plugin's server while the plugin is on. It returns a function that stops
the subscription. If you need to catch up after a tab has been away, you can refetch when it becomes visible.

```js
function DraftPreferences() {
  nibloft.React.useEffect(() => nibloft.onLive((data) => {
    if (data?.kind === "prefsChanged") reloadPreferences();
  }), []);
  return nibloft.React.createElement(DraftForm, { userName: nibloft.user()?.name });
}
```

### The app's interface

`nibloft.ui` gives a few pieces of Nibloft's interface, so that a plugin looks like the rest of the app (light and
dark themes included):

- `ui.showDialog((close) => element, signal?)` draws `element` above the page and resolves with the value passed
  to `close(value)`. If the optional signal aborts, the dialog closes and resolves with `undefined`.
- `ui.Modal`: a dialog box, `{ title, onClose, wide, children }`.
- `ui.Button`: a button, `{ variant: "primary" | "ghost" | "danger", ...button props }`.

The **Nextcloud** plugin uses all of these: [`apps/server/plugins/nextcloud`](../apps/server/plugins/nextcloud).
