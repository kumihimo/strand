# Working on Strand (humans and coding agents)

This file is the entry point for anyone, a colleague or their coding agent, picking up development. Read it first.

## The docs repo

The design docs (RFCs, ADRs, architecture, plans, roadmap, known issues) live in a separate, private repo. This file names them by number (RFC 0003, ADR 0017) and does not link to them. Maintainers clone that repo beside this checkout, as `../strand-docs`, and read its `AGENTS.md` for how the docs are kept. Without it, the code, tests and this file are the reference.

Commits in this repo use the project identity `The Strand Authors <authors@strand.invalid>`, set in the checkout's local git config. No personal name or email goes into this repo's files or history.

## What this repo is

An LLM-assisted SDLC system for one engineer, run the engineer's way (RFC 0003):

- **`strand` CLI + Claude Code plugin** (done): every task is a Beads bead, captured with a title, a type and an epic; before its spec is approved it gets a story and criteria that name their checks. The engineer approves the spec (plan approval, the cockpit, or `/strand:approve`); Claude ticks each criterion with `(verified: ...)` evidence; the bead closes when its PR merges. Each bead works in a git worktree of its own by default; GitButler is optional (ADRs 0043 and 0056). Branch and PR are linked to the bead by labels, and bead ids never leave the PC. Six Claude Code hooks enforce the workflow and fail open. Stage is derived from facts; WIP limits warn by default; transcripts are archived per bead.
- **Cockpit** (done): a local web UI over the same data, in the Strand desktop app (Electron, ADR 0022), which opens on the Board: Board (six stages, sort, filter, drag to Specify, the pull request of a bead in review), Epics and Milestones (each made, edited, filled, closed, reopened and deleted from its own page, and all of it in `strand tui` too, ADR 0049), New bead, Approve spec and Request changes, open artefacts, a bead drawer under every view (detail, Criteria panel, Edit and the changed files as a tree, and beside them a Session tab with the Claude Code terminal and a Diff tab with the code, ADRs 0045 and 0054), and manager chats beside any view: a Claude session for the workspace, an epic or a milestone that works no bead (ADR 0041). One server per user (RFC 0002, ADRs 0016, 0017 and 0022).

Design authority: RFC 0001 and RFC 0003, plus the ADRs.

## Stack and layout

- **Node ≥ 24, TypeScript run directly by Node's type stripping**: no build step for server and CLI code (ADR 0007). Erasable syntax only: no `enum`, `namespace`, parameter properties; imports use explicit `.ts` extensions; `import type` for types.
- **UI:** React 19 + Vite 8 in `ui/`, built to `dist/ui` (git-ignored). Components are shadcn/ui on Tailwind v4 and Radix with shadcn's default theme, unmodified (ADR 0026). **Use a shadcn component wherever one exists; do not make our own** (ADR 0047; which one for what, and what stays hand-made, is in `design/components.md` in the docs repo; `test/shadcn-only.test.ts` fails for a new one made by hand). Add one with `node scripts/shadcn.ts add <name>` and do not edit the copy: `ui/components.json`, the copied components in `ui/src/components/ui/` (imports made relative with `.tsx` extensions; no `@/` alias), the theme in `ui/src/index.css` and layout only in `ui/src/layout.css`. UI code may import *types* from `src/` and pure modules with no Node imports (e.g. `src/core/spec.ts`, `src/core/facts.ts`, `src/core/stage.ts`), never server code. `src/tui/` imports `ui/src/lib/` and the package ships it as source: keep those modules free of React, the DOM at load time and packages.
- **Runtime deps:** `@napi-rs/keyring`, `cross-spawn`, `fastify`, `@fastify/static`, `@fastify/websocket`, `node-pty` (pinned exactly at 1.2.0-beta.19, see ADR 0017 and ADR 0040), `open`, `react`, `react-dom`, `react-markdown` and `remark-gfm` (the bead text as Markdown), `@pierre/diffs` (pinned exactly at 1.7.3; draws the code of the files opened in the Diff tab, highlighted, unified or split, and loads its languages one at a time from the app's own files, ADR 0042), `@xyflow/react` (pinned exactly at 13.1.0; pans, zooms and draws the tree of an epic, whose layout is our own, and loads with the first tree, ADR 0051), `@xterm/xterm`, `@xterm/addon-fit`, `@xterm/addon-web-links`, and for the UI `radix-ui`, `class-variance-authority`, `cn`, `lucide-react`, `tw-animate-css`, `@fontsource-variable/geist`. Dev only, beside the type packages, TypeScript and Vite: `tailwindcss` and `@tailwindcss/vite` (the UI's CSS), `shadcn` (its CLI and theme CSS), `ws` (a WebSocket client for the tests), `playwright-core` (pinned; the end-to-end checks in `scripts/e2e/` launch the desktop app through its Electron launcher), `electron` (pinned exactly at 45.5.0, the desktop app's runtime, whose Node 24 runs `electron/main.ts` by type stripping) and `electron-builder` (pinned, packaging). Adding one needs a reason in the commit message. `overrides` in `package.json` moves packages that `electron-updater` and `electron-builder` ask for past versions with published holes. Each entry sits under the package that needs it, and `known-issues.md` in the docs repo says why it is there and when it can go. After a change to one, build the Linux packages and start the app: `npm test` does not run the packaging.

```
src/core/        adapters (bd, but, gitea, gitfacts, exec, config, secrets, tools) + pure logic
                 (facts, stage, order, snapshot, wip, naming, names (the name a person reads for a stored value), spec, criteria-hash) + approve, create-bead,
                 edit-bead, release, binding, sessions, archive, audit, migrate, migrate-prefix, repos (workspace
                 repo list), folders (folder and repo-name comparison), links (the http(s)-only external link rule),
                 worktree (where a bead's git worktree is and whether it uses one, ADR 0043; files only, for the hooks) + worktree-git
                 (makes, reads and removes it), presence (which sessions are in a worktree, which beads had one, and how a bead in progress began, ADR 0056), vendor (the bundled node, bd and git, else PATH; runTool, ADR 0031), milestones (release targets
                 beside epics: the milestone bead type and its milestone:<id> label),
                 containers (closes and deletes an epic or a milestone, and moves beads in and out of one, ADR 0049) +
                 container-rules (what is asked first; pure, also used by the UI and the text UI),
                 epic-colour (the colours an epic can have and its colour:<name> label, ADR 0050; pure, also used by the UI and the text UI),
                 chats (manager chats, ADR 0041: scope, members and names; pure, also used by the UI),
                 diff (the read-only git diff of the Files and Diff tabs: a branch from its merge base, or the folder's uncommitted
                 changes through a copy of the index, with size limits, ADR 0042),
                 story-start (the first 100 characters of a story as plain text; pure),
                 first-run (whether anyone has used Strand here: someone new gets git worktrees, everyone else who never
                 chose stays on GitButler; files only, writes nothing, ADR 0056),
                 news (what is told of a pull request: safe check names, our link, a plain line, when it is ready; pure, ADR 0057) + news-store (its files
                 beside the session index: what waits to be told, what was news already, and which bead a session works),
                 review (the review of a bead by agents, ADR 0058: the tiers and what each runs, the strict reading of answers, merging and
                 its words; pure, also used by the UI and the text UI) + review-store (its files beside the session index),
                 notices (what is told on the desktop, and in which words: the bead's id and title only; pure, ADR 0059) + notice-store
                 (what was told before: its files in .strand/notified),
                 tracker (initBeads: bd init and custom types, shared by setup and cockpit start)
src/cli/         strand CLI: strand.ts dispatches to commands/<name>.ts -> main(args, ctx)
src/hooks/       Claude Code hooks: one entry file per event; parse.ts (shell parser), git-args.ts (branches, commits and pushes in git's arguments), gate.ts (PreToolUse),
                 track.ts (PostToolUse), prompt.ts, session.ts, stop.ts, common.ts, runtime.ts (runHook),
                 messages.ts (messages from other sessions for UserPromptSubmit and Stop),
                 news.ts (pull request news for SessionStart and UserPromptSubmit, from its file, never from the forge),
                 needs-you.ts (Notification, PermissionRequest, PostToolUseFailure and SubagentStop: when Claude asks and when that is over; decides nothing),
                 manager.ts (manager chats: which session is one, its context, what the gate refuses in it)
src/host/        the session host (RFC 0005): terminals + ring (node-pty sessions and their output ring), terminal-api (what clients
                 share with it, without node-pty), idle (whether a line can be typed without anybody's text or question in the way, ADR 0057), ansi, paths (pipe and file names), hostfile + atomic
                 (host.json, user-only atomic writes), protocol + server + client (framing, handshake, the pipe server and the client), launch
                 (start lock, spawn, find or start the host), copy (the packaged host's per-version copy, ADR 0037), kill (a process and its tree, for End host and a hung host), fds (closing what it inherits from the app), journal (sessions it runs,
                 sweep of a dead host's), records (session index ends), log, main + run (the detached process),
                 messages (the message router between sessions, never imports terminals), session-client (one
                 session-role request, for the bridge and hooks), mcp-bridge (the stdio MCP server strand-messages, ADR 0038)
src/review/      a review of a bead by agents (ADR 0058), run by `strand review start` in a process of its own: folder (the commit's files for
                 the agents, no checkout), prompts (our words, and the code in a frame as data), agent (one `claude -p` with its guards
                 and its environment), run (specialists, then a check of each finding), start (tier, commits, stop, sweep), lock (one review at a time), runs (starts and
                 ends that process for the app and the text UI)
src/cockpit/     Fastify server, auth, routes, actions (open), read model; shared-actions.ts (what the routes and the text UI do around the core functions);
                 turns.ts (work on one bead or chat runs one at a time); app-server.ts (the server as the app runs it: tracker,
                 host client, work queue, listen and close); terminal-routes.ts (session routes, WebSocket);
                 diff-routes.ts (a bead's git diff);
                 forge-answers.ts (what the forges answered, shared, the oldest renewed first, and with back-off) + news-watch.ts (tells a session of failed CI and comments, ADR 0057);
                 review-routes.ts (a bead's review: tier, start, stop, send to its session, ADR 0058); idle-session.ts (which session of a bead can take a line now, for both);
                 notice-watch.ts (tells the desktop when a spec waits, something fails or a bead is ready for review, ADR 0059);
                 epic-tree.ts (pure: the beads and links the tree of an epic shows, ADR 0051);
                 chat-routes.ts (manager chats: start, resume, state, release)
src/tui/         the text UI `strand tui` (ADR 0044): state (keys and events -> next state and effects) + views (state -> lines),
                 both pure; text (cleaning, width, wrapping), keys (input decoding), edit (text entry), source (the cockpit's
                 Model and core functions), screen + app (the terminal and the loop). View rules come from ui/src/lib
electron/        the desktop app's main process: main.ts (runs the cockpit server in-process via
                 src/cockpit/app-server.ts, sets the cookie, the window, the menu) + handoff.ts (pure, unit-tested:
                 cookie, env, profile folder, navigation rules)
                 + quit.ts (pure, unit-tested: the order of a quit and its limits)
                 + tray.ts (unit-tested: closing the window may hide it only where a tray icon is seen, ADR 0059) + tray/ (its icons)
                 + menu.ts (pure, unit-tested: the macOS menu, command lists, unload prompts) + preload.cjs
                 (fixed-name bridge both ways, ADR 0030, and the region's locale, ADR 0048) + icon.png + licences.ts (pure, unit-tested: Help >
                 Licences page and its navigation rules, ADR 0031)
ui/src/          React app: views/, components/ (AppMenubar, AppSidebar, ChatPanel, TerminalPane, TerminalBoundary, EditBead, ViewControls,
                 DataTable (every table: its headings sort), IconButton (every button with only an icon, and Hint, the tooltip), BeadHover (around everything that shows a bead: the start of its story and its epic; `test/bead-hover.test.ts` fails for a view without it), Ask (`ask()`, the page's question before something is lost or ended), BranchChoice (git worktrees or GitButler, under Git and pull requests in Settings, and under Tools in a first run), InstallTool (the offer of a missing tool and how its install goes), SettingField (a setting with its name, line, error and the control `lib/settings.ts` names for it, ADR 0060), Notice (Notice, Nothing, Loading: a result, an empty list, waiting), useDiscard (a form asks before its unsaved text is lost; useDirty tells the page about that text), FilesTab (the changed files as a tree, in the details), ReviewTab (the review by agents: tier, start, progress, stop and findings, ADR 0058), DiffTab (their code, beside the session; ADR 0054), DiffCode (the lazy @pierre/diffs renderer), EpicTree (reads the tree of an epic), TreeCanvas (the lazy React Flow picture of it), PaneEdge (the edge that sizes the drawer, the chat and the Edit sheet), ...),
                 components/ui/ (shadcn/ui, from ui/components.json), hooks/ (shadcn hooks), index.css (theme, and the only rules for scroll bars, ADR 0055), layout.css,
                 lib/ (pure, unit-tested: filter, sort (a comparator per kind of value), tables (each table's columns and how they sort), terminal, chat, detail, diff, file-tree (the changed files by folder, and the keys of that tree), tree (the layout of an epic's tree, and where its keys and its picture go), drawer, size (limits, keys and defaults of the panes that can be sized), views, settings (the sections of Settings, the control of each setting, the names of its choices and its one line; `test/ui-settings.test.ts` fails for a setting without them), ...), useStoredView, useDrawers, useSize, useDiff (one read of a bead's changes for the Files and Diff tabs), useTools (the tools of first-run setup and the install that runs), useSettings (the reads and saves of Settings, one after the other),
                 useStay (which epic or milestone a page shows when its address names none), useUnloadGuard, scrolling (marks what scrolls while it does, for its bar), usePanes (F6 between page, drawer and chat), useNarrow, keepFocus (focus after a press that disables or removes its button), fieldInView (the focused field of a dialog that scrolls stays in view), useRoute (the address, and the one way code opens or closes a bead), api.ts
commands/, skills/strand-work/, hooks/hooks.json, .claude-plugin/   the Claude Code plugin
installer/       setup.ts (+ install.ps1 / install.sh wrappers)
scripts/seed-demo.ts   demo workspace for trying the cockpit; scripts/demo.ts (npm run app:demo) seeds it into .demo/ and opens the app
scripts/shadcn.ts   adds shadcn components, and compares ours with fresh copies (needs the network)
scripts/fetch-vendor.ts, after-pack.ts, hooks-rewrite.ts   bundled tools: fetch at packaging time, check them and
                 point the packaged hooks.json at the bundled Node (electron-builder afterPack)
vendor/          manifest.json (in git: version, URL and SHA256 of Node, bd and git per platform); the fetched
                 tools beside it are git-ignored (ADR 0031)
.github/images/  the README's screenshots, taken from the demo workspace
README.md, CONTRIBUTING.md   the product page (what Strand is, features, screenshots, download);
                 build from source, tests, packaging and the release steps
```

CLI commands (`node src/cli/strand.ts help`): `new`, `work` (`--specify`, `--resume <session-id>`, `--session-id <session-id>`), `manage` (a manager chat for the workspace, or `--epic <id>` or `--milestone <id>`; `--resume`, `--session-id` as for `work`), `approve`, `criteria accept`, `pr`, `none`, `worktree <id>` (make and print the bead's git worktree), `audit`, `migrate`, `migrate-prefix` (`<old> <new> [--apply]`), `keep`, `review show|start|stop|tier <id>` (agents review the pull request; from a Claude session only `show`), `brief`, `archive`, `tui` (the cockpit as text, for SSH; no server). The cockpit's server and web UI run only inside the desktop app (ADR 0036).

## Commands

```bash
npm install
npm test            # node --test --import ./test/setup.ts "test/**/*.test.ts"; integration tests skip when bd/but are absent
npm run typecheck   # tsc --noEmit
npm run test:browser  # build the UI, then scripts/e2e/detail.ts: the bead detail in the desktop app (Linux, needs a display)
npm run test:files  # build the UI, then scripts/e2e/files.ts: the Files tab, the Diff tab and a live terminal behind it in the desktop app (Linux, needs a display)
npm run test:hover  # build the UI, then scripts/e2e/hover.ts: the hover over a bead in every view of the desktop app (Linux, needs a display)
npm run test:drawer  # build the UI, then scripts/e2e/drawer.ts: the bead drawer on every page in the desktop app (Linux, needs a display)
npm run test:scroll  # build the UI, then scripts/e2e/scroll.ts: the scroll bars of the desktop app in every theme (Linux, needs a display)
npm run test:sort   # build the UI, then scripts/e2e/sort.ts: sorting every table by its headings in the desktop app (Linux, needs a display)
npm run test:resize  # build the UI, then scripts/e2e/resize.ts: the size of the drawer, the chat and the Edit sheet in the desktop app (Linux, needs a display)
npm run test:window  # build the UI, then scripts/e2e/window.ts: the desktop app fills its window and the document never scrolls, whatever is open (Linux, needs a display)
npm run test:containers  # build the UI, then scripts/e2e/containers.ts: epics and milestones from New to Delete in the desktop app (Linux, needs a display)
npm run test:colour  # build the UI, then scripts/e2e/colour.ts: the colour of an epic, its form, and the pill and edge it gives a board card, in the desktop app (Linux, needs a display)
npm run test:tree   # build the UI, then scripts/e2e/tree.ts: an epic as a tree, with a hundred beads too, in the desktop app (Linux, needs a display)
npm run test:progress  # build the UI, then scripts/e2e/progress.ts: the percent on epics and milestones in the desktop app (Linux, needs a display)
npm run test:placement  # build the UI, then scripts/e2e/placement.ts: where icons and controls sit in every view of the desktop app (Linux, needs a display)
npm run test:worktree  # build the UI, then scripts/e2e/worktree.ts: someone new, from the first run to an open pull request with git worktrees and no GitButler, and the choice between the two, in the desktop app (Linux, needs a display)
npm run test:views  # build the UI, then scripts/e2e/views.ts: the pages the desktop app has, and old addresses of removed ones (Linux, needs a display)
npm run test:news   # build the UI, then scripts/e2e/news.ts: failed CI and comments reach a session, with a stand-in Gitea, in the desktop app (Linux, needs a display)
npm run test:review # build the UI, then scripts/e2e/review.ts: the review of a bead by stand-in agents, from its tier to its findings, in the desktop app (Linux, needs a display)
npm run test:settings  # build the UI, then scripts/e2e/settings.ts: the sections of Settings, what is saved when, and its keys, in the desktop app (Linux, needs a display)
npm run test:notify  # build the UI, then scripts/e2e/notify.ts: notifications, the tray and their switches, on a stand-in desktop with a session bus of its own, in the desktop app (Linux, needs a display, dbus, and python3 with dbus and gi)
npm run test:questions  # build the UI, then scripts/e2e/questions.ts: the page's questions, and that nothing typed is lost unasked, in the desktop app (Linux, needs a display)
npm run test:chats  # build the UI, then scripts/e2e/chats.ts: manager chats in the desktop app (Linux, needs a display)
npm run test:wording  # build the UI, then scripts/e2e/wording.ts: reads every page, dialog and menu of the desktop app for stored values, lower-case names and words not to use (Linux, needs a display)
node scripts/shadcn.ts  # compare ui/src/components/ui with fresh copies from the shadcn CLI (network); `add <name>` adds one
npm run build:ui    # ui -> dist/ui
npm run app         # the desktop app from this checkout (electron .)
npm run app:demo    # the desktop app from this checkout on a fresh demo in .demo/ (its own config, tracker, host, profile)
npm run dev:ui      # Vite on 127.0.0.1:5173; proxies /api and the WebSocket to the app's server at STRAND_COCKPIT_PORT
                    # (start the app with the same STRAND_COCKPIT_PORT and STRAND_UI_DEV_URL=http://127.0.0.1:5173)
npm run test:dev-ui # scripts/e2e/dev-ui.ts: dev:ui against the app on the demo workspace (needs a display)
npm run package     # build the UI, fetch the pinned tools into vendor/, then the unpacked desktop app in release/
node scripts/fetch-vendor.ts [linux-x64|win-x64]   # only the tools; a SHA256 mismatch stops it
claude plugin validate .
```

Try everything against throwaway data: `npm run app:demo` (scripts/demo.ts: it resets `.demo/` in the checkout, with its own config, tracker, session host and Electron profile, asks before ending a running demo host's sessions, and starts the app with `STRAND_NO_UPDATE=1`), or `node scripts/seed-demo.ts <dir>`, then run the start command it prints (it starts the desktop app from this checkout with `STRAND_WORKSPACE`, `STRAND_CONFIG_DIR` for the strand config folder, `STRAND_PLUGIN_DIR` and `STRAND_ELECTRON_PROFILE` for an Electron profile of its own; it leaves `APPDATA` and `XDG_CONFIG_HOME` alone, since cockpit terminals inherit them). **Never run `npm run setup` on a development machine**, except the one-off cutover of the machine the engineer chose to self-host on (RFC 0004 project 1). The engineer starts it. It writes the real strand config, creates the tracker and removes any user-scope strand plugin registration. **Never run `strand migrate --apply`** except as the engineer's cutover step.

On a PC where `BEADS_DIR` is set globally, run tests as `env -u BEADS_DIR -u BEADS_ACTOR npm test`, so nothing can reach the real database.

## Rules that keep this codebase healthy

1. **Cross-platform first.** The primary user is on Windows. No shell-specific logic in `src/`; paths via `node:path`; spawn with `shell: false` (`run()` in `src/core/exec.ts`, which uses `cross-spawn` for `.cmd` shims and kills the process tree on timeout). Anything touching paths, processes or file names needs a thought about Windows (drive letters, spaces, trailing dots, `:` streams, case-insensitivity).
2. **Tests never touch real state.** Sandbox `APPDATA`, `HOME`, `USERPROFILE`, `XDG_CONFIG_HOME`, `STRAND_WORKSPACE` and keep `STRAND_CONFIG_DIR` unset or sandboxed: copy the environment only through `baseEnv()` in `test/fixtures/env.ts`, which drops it with `BEADS_DIR` and `BEADS_ACTOR`, and spawn with an env of your own only through `runWith()` there, since `run()` merges over `process.env` (`test/env-guard.test.ts` checks both; see helpers in `test/cli.test.ts`); inject runners for npm/claude/plugin commands; never write `~/.claude`, the real strand config or the keychain. Every bd call sets `BEADS_DIR` from the config. Make temp folders only with `tmpDir()` in `test/fixtures/tmp.ts`, which removes them when the file's process exits; `test/setup.ts` (loaded by `npm test`) points GitButler's data folder (`E2E_TEST_APP_DATA_DIR`) at one, so `but` never adds a test repo to the engineer's GitButler projects.
3. **TDD.** Write the failing test, see it fail, implement, see it pass.
4. **The cockpit stores nothing but the work queue, the pull request news, the reviews by agents and what was told on the desktop** (ADR 0005, ADR 0023: `queue.json` beside the config; ADR 0057: `.strand/news*/` and ADR 0058: `.strand/reviews/` and ADR 0059: `.strand/notified/` in the tracker). Every other view derives from Beads, git, the session index, the artefacts folder and Gitea. Writes go through the same core functions the CLI uses (`approveSpec`, `requestChanges`, `createBead`, ...); never duplicate a rule between CLI, hooks and cockpit.
5. **Performance rule for Beads:** never call `bd show` per bead in a loop (~80 ms per call). Use one `bd list --all --limit 0 --json` and derive in memory (`src/core/snapshot.ts`). There are no gate calls.
6. **Security model is load-bearing** (cockpit): localhost only, per-launch key cookie, fail-closed Host/Origin allow-list, anti-framing headers, open-in-default-app via an allowlist only, served HTML/SVG with `CSP: sandbox`, the key kept in the app's memory and never in a file, command line or URL (ADR 0036). Don't weaken any of it without an ADR.
7. **Hooks deny only by a rule in RFC 0003 or, in a manager chat, ADR 0041, for a bead in a git worktree, ADR 0043, or for `strand review` and its label, ADR 0058** (ADR 0014). On an error or a timeout a hook allows the action, writes to stderr and exits 0 (`runHook`). Hooks never call the forge. SessionEnd does no network or git work (1.5 s budget).
8. **The terminal endpoint runs only `strand work` or `strand manage`** (ADR 0017, ADR 0041): a validated bead id, mode and session id, in the bead's `repo:` folder (`strand work` itself derives the worktree from the bead id, ADR 0043); or a validated chat scope, mode and session id, in the workspace root. A new session's id is made by the server, never taken from a request. Never let anything else from a request reach a command line. What others wrote on a forge is data: a comment or its author is never typed into a session, put in its context or shown, and a check's name only when it is made safe (ADR 0057, `src/core/news.ts`).
9. **A review by agents starts only by the engineer's press or command** (ADR 0058): no hook, session, queue or manager chat starts one. The code and texts it reads, and what its agents answer, are data. An agent runs with every guard of `src/review/agent.ts` or not at all; tests use the stand-in of `test/fixtures/review-claude.ts`, never a real claude.

## How changes are made here

- **Wording:** `design/wording.md` in the docs repo has the word for each thing and the rules for every text a person reads; `test/wording.test.ts` and `npm run test:wording` check it.
- **Icons and controls:** the placement guide in the docs repo (`design/placement.md`) says where they go; `test/ui-placement.test.ts` and `npm run test:placement` check it.
- **Docs-as-code:** a significant change starts with an RFC, and each architecturally significant decision gets a short ADR. Both live in the docs repo, whose `AGENTS.md` has the rules.
- **Keep the README fresh and lean.** `README.md` is the product page: what Strand is, its features, screenshots and where to download it. A change that makes one of those untrue (a listed feature, a supported platform or package, a tool Strand drives, a screen in a screenshot) updates the README in the same change. It is not a manual: no install walkthroughs, getting-started steps or reference sections, and no other documentation files in this repo. Longer user and design docs belong in the docs repo.
- **Git:** small logical commits; stage files explicitly (never `git add -A`); commit messages explain what and why. No bead id in a branch name, commit message, PR title or PR body.

## Using the system on itself

The workflow of RFC 0003 applies to this repo too: a bead per task, filed with `strand new` (story, criteria with checks, epic); the spec format chosen per bead; the engineer approves the plan before any file edit; each criterion ticked with its evidence; a branch `<prefix>/<topic>`; the PR opened with `strand pr`; the bead closes on merge. The repo can keep its own Beads database for its backlog. Branches and commits are made as the context of the bead says: in its git worktree, the default, or with GitButler (`but branch new`, `but commit`) where the engineer chose that. This takes precedence over any personal plain-git rule. PRs on GitHub go through `gh` (ADR 0020).
