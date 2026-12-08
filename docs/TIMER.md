# Timer and time tracking

Open **Timer** in the sidebar. Choose **Pomodoro**, **Countdown** or **Stopwatch**, then press **Start**. The timer
keeps going as you move between pages. While it runs or is paused, drag the floating pill by its handle to move it.
Select the time in the pill to open the controls. On a phone, the controls open from the bottom. **Alt+Shift+T**
starts, pauses or resumes the timer, and the same actions are in the command palette.

Choose a preset or enter your own durations. In Pomodoro mode, focus alternates with short breaks and a long break
at the end of each cycle. In **My account › Timer & tracking**, choose whether the next phase starts on its own and
whether phase endings play a chime or show a notification. Your browser may ask for notification permission when you
enable notifications or first start a timer.

## Recording time

Leave **Log to** on **Don’t log** to use the timer on its own. To save time in a database, choose a tracker in the
same menu. You can switch trackers while the timer runs or is paused. Fill in any fields it asks for and add a comment
if you like. Relation pickers can create new rows in databases you can edit. When a project belongs to a client,
selecting the client narrows the projects, and selecting a project can fill in its client. Open the timer while
viewing a related row to track time on that row.

**Stop** ends the timer and saves time when a tracker is selected, subject to the tracker's minimum and your review
setting. **Discard** asks for confirmation and ends the timer without saving a new entry. Any completed focus phases
that were already saved stay in the database. A countdown also saves when it finishes.

A Pomodoro tracker can save one row for the whole session, or a row for each focus phase, including partial phases
you skip or stop. A whole session's dates cover its breaks and pauses, and its duration column holds the time spent
focusing. Stopping a paused timer uses the pause time or the phase boundary as its end. After a delayed Pomodoro
catches up through a long break, it waits at that boundary. After saving, the confirmation can open the row or move
it to the trash with **Undo**.

Turn on **Review entries before saving** to edit the dates, duration, comment and fields. In any mode, a tracked timer
that exceeds its limit asks you whether to keep or discard the time. The optional idle check is off by default and
applies only to a tracked stopwatch. It sees activity inside Nibloft. If you work elsewhere, the check may offer to
remove that time. Offline entries wait in this browser and are sent when it reconnects. If saving keeps failing,
Nibloft asks you to retry or discard the entry.

## Trackers and templates

A tracker belongs to you. Its entries go into an ordinary database and follow that database's sharing permissions.
In **My account › Timer & tracking**, choose **Blank tracker** to use a database you can edit. Choose a date column
with time for the start and end, and optionally a number column for minutes or hours. A comment can go in the row title or a
text column. A mode column uses matching select options already in the database. Add up to four pickers and supply
preset values as you would for Quick capture. Use `today` or `{{today}}` for a date, an option’s name for a select,
`{{user}}` for your name, and `yes` or `no` for a checkbox. A preset supplies a picker until you choose a value
for it. If the selected date column only stores a date, the editor can find or add one with time.

**Study** creates an empty Subjects database and a Study sessions database with a subject picker, a kind picker and
a view grouped by subject. **Client work** creates Clients, Projects and Time entries, with a billable preset and a
view grouped by project. Choose the space where the **Time tracking** page and its databases should go. Guests can
use the timer, and set up trackers for databases they can edit through the timer's menu. Templates need a space where
you can create pages.

## How it works

The built-in plugin lives in `apps/server/plugins/timer`. It ships plain ES modules. `assets/engine.js` calculates
elapsed time, phase boundaries and entries from timestamps. Display updates do not write ticks to storage. When a tab
returns, the engine can replay completed phases at their original boundaries.

The server stores `state`, `prefs`, `trackers` and `logged` per user. State writes compare the client's revision
against the current one and return the current state on conflict. Queued entries follow the write that created
them and are dropped if that write loses a conflict. Live events prompt other devices to refresh. Tabs
also refresh when visible and share a local copy and offline queue through localStorage and BroadcastChannel.
Web Locks elect one tab to advance phases. Tabs share phase endings through BroadcastChannel so the focused tab
can signal them. Browsers without Web Locks use the last focused tab to advance phases when it is available. Pill position is local to the browser. Idle detection uses input in that browser's
Nibloft tabs. Tabs must be open and able to run JavaScript for alerts to arrive at the scheduled time.

The plugin's signed-in routes are under `/api/plugins/timer`.

| Routes                                                 | Purpose                                           |
| ------------------------------------------------------ | ------------------------------------------------- |
| `GET`, `PUT /state` and `/prefs`                       | Read or update the timer and its preferences      |
| `GET /trackers`, `PUT`, `DELETE /trackers/:id`         | Manage personal trackers                          |
| `GET /databases`, `GET`, `POST /databases/:id/columns` | Find editable databases and choose or add columns |
| `GET /context/:databaseId`                             | Find a tracker for the open row's database        |
| `GET`, `POST /trackers/:id/options/:propertyId`        | Search picker values or create a related row      |
| `GET /trackers/:id/totals`                             | Read your minutes today and this week             |
| `POST /log`, `DELETE /log/:rowId`                      | Save an entry or move a recent entry to trash     |
| `POST /templates/:kind`                                | Create the Study or Client work setup             |

Logging calls Nibloft's database API as the signed-in person. Dates use the sender's local time at minute precision,
and duration comes from the timer’s elapsed milliseconds or an edited value. An entry that crosses a clock change
may need review if its duration cannot fit between the local start and end times. The server remembers the last 200
successful entry IDs per user so repeated requests can return the same row. Totals include rows the signed-in person
created and use the mapped duration when it is present, or the date range otherwise. Picker searches return up to
50 choices. Each person’s tracker settings can use up to 256 KiB of storage.
