# The cockpit

The cockpit is the Strand desktop app's window: a local web UI over the same data the CLI uses (Beads, the artefacts folder, the session index and your forge), with Claude Code sessions running inside it. It stores nothing of its own except the work queue. Close it and nothing is lost.

## Running it

Start the desktop app. It runs the cockpit server itself, on a free port on 127.0.0.1. Quitting the app stops the server and frees its port; your sessions keep running in the session host. Start the app again while it runs and it brings its window to the front instead of starting a second one.

From a source checkout you can also run `strand cockpit` (or `npm run cockpit`; build the UI first with `npm run build:ui`):

- It prints `Cockpit: http://127.0.0.1:<port>/` and opens the desktop app, which starts a server of its own. Without the app it prints a link with the key, `http://127.0.0.1:<port>/?key=...`, and opens it in a normal browser tab.
- The console keeps running, because it is the server. Ctrl+C there stops it. On Linux and macOS your terminals keep running in the session host, a detached process, and can be resumed or reopened from the bead.
- Run `strand cockpit` again and it opens the running console server (`Cockpit already running: <link>`) instead of starting a second one.

Options: `--port <n>` (default 4747), `--window app|tab|none` for this run, `--no-open` to print the link only. See [configuration](configuration.md) for the matching settings.

## Views

The sidebar holds the views. It is collapsed to icons by default and expands while the pointer is on it. The toggle under the Settings gear, View > Toggle Sidebar or Ctrl+B pins it open.

- **Brief**: what waits on you, what is ready, what is blocked, live sessions and WIP against the limits.
- **Board**: six columns, Backlog to Done. Select a card to open its detail below the board. Each card has a stripe in its epic's colour. **Group by milestone** splits the board into one lane per milestone, in milestone order, with "No milestone" last; the sort applies inside each lane.
- **Epics**: each epic with its children and progress, marked with the epic's colour.
- **Milestones**: release targets such as MVP, in order: open before closed, then by due date (none last), then priority. Each shows its due date (marked when it has passed), how many of its beads are done and how many sit in each stage. **Create milestone** files one with a name and an optional due date. **Add beads** ticks open beads to put in it; **Remove** takes one out.
- **Review queue**: beads with an open PR.
- **Settings**: the tool check and installer, then the configuration.

The **Sessions** button in the header lists the live terminals across beads and opens the one you pick. **+ New bead** opens the New bead form.

## Bead detail

The detail shows the bead's relations, the Criteria panel with checks and evidence, the spec, the branch and PR, the repo and context folders, the activity and the artefacts. Open artefacts and links in your default app; only `http` and `https` links and allow-listed artefact types open.

For a bead in Specify, **Approve spec** and **Request changes** sit under the criteria. When the spec does not meet the approval rules, Approve spec is disabled and the reasons are listed beside it. A card whose spec is ready shows an "awaiting approval" pill.

## Creating a bead

The New bead form needs a title, a type and, unless it is an epic, a parent epic. Description, criteria and a milestone are optional. See [the workflow](workflow.md#capturing-a-bead).

Tick the repos the bead needs. The first ticked is the **primary repo**: the session's folder, where the branch and the PR live. The others are **context folders**, passed to Claude with `--add-dir` when the session starts. **Make primary** changes the primary; **Refresh** reads the workspace folders again. A bead with no repo cannot start a session until one is set.

## The terminal pane

The Session pane in the bead detail runs a real Claude Code session for the bead:

- **Start specifying** (Backlog) starts with `/strand:work <id>`. Claude asks its questions, saves the story and criteria to the bead and stops for **Approve spec**.
- **Start session**, **Resume** and **Stop**. Resume lists the bead's sessions, including one ended by Stop. One the tracker lists as live in another window is marked "(live elsewhere)".
- Each starts `strand work`, so the WIP check, claim, binding and hooks are the same as from a terminal.
- **Approve spec** types `Spec approved. Start Build.` into the bead's live session. **Request changes** types `Changes requested: <note>`.
- Sessions belong to the session host, not to the window or the server. Reload the page and the pane reconnects. Close the window or restart the cockpit or the app, and the sessions keep running in the session host; resume or reopen one from its bead. The host exits 10 s after its last session ends. At most 4 live terminals, one per bead. A card with a live terminal shows a "Terminal open" dot.
- Ctrl+Shift+F6 moves the keyboard focus out of the terminal. Tab and Escape go to Claude.
- If `node-pty` cannot load, the pane shows the `strand work <id>` command to copy into a terminal, with the reason.

Drag a Backlog card onto Specify to claim it and start specifying. Drag a Specify card back to Backlog (or press **Release**) to give the claim back; stop its session first. Other drops are refused with the reason on the column, because the stage is derived from facts.

## Drawers

With a bead open, two drawers make room. **Hide details** folds the details column to a thin strip so the terminal takes the full width. **Collapse** folds the whole lower panel to its title bar so the board takes the full height. Collapsing closes nothing: a live session and an unsaved edit stay. While the details column is folded, its strip shows an "Unsaved edits" dot for a draft in the edit form. Starting a session expands the panel again. The window remembers the drawers.

## Sorting and filtering

Board and Epics have **Sort** (priority, status, stage, type, updated, title; ascending or descending) and **Filters** (status, stage, type, repo, label, epic, milestone on the Board, ready, blocked, and a text box over id and title). Filters combine with AND.

Board columns show `<shown> of <total>` while a filter hides cards. Epics can hide epics with no matching child. Each view remembers its choice; **Clear** resets it.

## Editing a bead

**Edit** changes the title, description, acceptance criteria, spec body, type, priority, parent and repos of any bead that is not closed.

- Before approval the criteria are free text, stored as typed. After approval every line must be a criterion.
- The primary repo cannot change once the bead has a branch.
- A criterion keeps its tick and evidence only while its text and check are unchanged.
- If the bead changed since the form opened, the save is refused and the form shows the newer text for each clashing field, to take or overwrite.
- **Save and approve** saves, then approves (Specify only).
- Changing the criteria after approval records the new baseline and adds a bead comment. A bound session is told on its next prompt to re-read the spec.

## Themes

View > Theme picks light, dark or high contrast, or follows the system. The terminal follows the theme.
