# Working on Strand (humans and coding agents)

This file is the entry point for anyone, a colleague or their coding agent, picking up development. Read it first, then `docs/roadmap.md` if you have the docs repo (below).

## The docs repo

The design docs (RFCs, ADRs, architecture, plans, roadmap, known issues) live in a separate, private repo. Maintainers clone it into this checkout's `docs/` folder, which this repo git-ignores, so the `docs/...` links below resolve on their machines and nowhere else. Without it, the code, tests and this file are the reference. Commit docs changes in `docs/` (its own git repo) and code changes here; one change can need a commit in each.

Commits in this repo use the project identity `The Strand Authors <authors@strand.invalid>`, set in the checkout's local git config. No personal name or email goes into this repo's files or history.

## What this repo is

An LLM-assisted SDLC system for one engineer, run the engineer's way ([RFC 0003](docs/rfc/0003-workflow-alignment.md)):

- **`strand` CLI + Claude Code plugin** (done): every task is a Beads bead, captured with a title, a type and a parent epic; before its spec is approved it gets a user story and acceptance criteria that name their checks. The engineer approves the spec (plan approval, the cockpit, or `/strand:approve`); Claude ticks each criterion with `(verified: ...)` evidence; the bead closes when its PR merges. Branch and PR are linked to the bead by labels, and bead ids never leave the PC. Six Claude Code hooks enforce the workflow and fail open. Stage is derived from facts; WIP limits warn by default; transcripts are archived per bead.
- **Cockpit** (done): a local web UI over the same data, in the Strand desktop app (Electron, [ADR 0022](docs/adr/0022-electron-window-cookie-handoff.md)): Brief, Board (six stages, sort, filter, drag to Specify) with bead detail, Criteria panel, Edit and a Claude Code terminal pane, Epics, Review queue, New bead, Approve spec and Request changes, open artefacts. One server per user ([RFC 0002](docs/rfc/0002-embedded-terminal.md), ADRs 0016, 0017 and 0022).

Design authority: [RFC 0001](docs/rfc/0001-sdlc-system.md) and [RFC 0003](docs/rfc/0003-workflow-alignment.md), plus the ADRs in [`docs/adr/`](docs/adr/). Current shape: [architecture doc](docs/architecture/cockpit-and-workflow.md). What's next: [roadmap](docs/roadmap.md). What's known to be imperfect: [known issues](docs/known-issues.md).

## Stack and layout

- **Node ≥ 24, TypeScript run directly by Node's type stripping**: no build step for server and CLI code ([ADR 0007](docs/adr/0007-node-type-stripping.md)). Erasable syntax only: no `enum`, `namespace`, parameter properties; imports use explicit `.ts` extensions; `import type` for types.
- **UI:** React 19 + Vite 8 in `ui/`, built to `dist/ui` (git-ignored). Components are shadcn/ui on Tailwind v4 and Radix with shadcn's default theme, unmodified ([ADR 0026](docs/adr/0026-shadcn-ui.md)): `ui/components.json`, the copied components in `ui/src/components/ui/` (imports made relative with `.tsx` extensions; no `@/` alias), the theme in `ui/src/index.css` and layout only in `ui/src/layout.css`. UI code may import *types* from `src/` and pure modules with no Node imports (e.g. `src/core/spec.ts`, `src/core/facts.ts`, `src/core/stage.ts`), never server code.
- **Runtime deps:** `@napi-rs/keyring`, `cross-spawn`, `fastify`, `@fastify/static`, `@fastify/websocket`, `node-pty` (pinned exactly at 1.2.0-beta.19, see [ADR 0017](docs/adr/0017-terminals-run-only-sdlc-work.md) and [ADR 0040](docs/adr/0040-node-pty-pre-release-for-the-handle-table-fix.md)), `open`, `react`, `react-dom`, `react-markdown` and `remark-gfm` (the bead text as Markdown), `@xterm/xterm`, `@xterm/addon-fit`, `@xterm/addon-web-links`, and for the UI `radix-ui`, `class-variance-authority`, `cn`, `lucide-react`, `tw-animate-css`, `@fontsource-variable/geist`. Dev only, beside the type packages, TypeScript and Vite: `tailwindcss` and `@tailwindcss/vite` (the UI's CSS), `shadcn` (its CLI and theme CSS), `ws` (a WebSocket client for the tests), `playwright-core` (pinned; the end-to-end checks in `scripts/e2e/` launch the desktop app through its Electron launcher), `electron` (pinned exactly at 45.5.0, the desktop app's runtime, whose Node 24 runs `electron/main.ts` by type stripping) and `electron-builder` (pinned, packaging). Adding one needs a reason in the commit message.

```
src/core/        adapters (bd, but, gitea, gitfacts, exec, config, secrets, tools) + pure logic
                 (facts, stage, snapshot, wip, naming, spec, criteria-hash) + approve, create-bead,
                 edit-bead, release, binding, sessions, archive, audit, migrate, migrate-prefix, repos (workspace
                 repo list), folders (folder and repo-name comparison), links (the http(s)-only external link rule),
                 vendor (the bundled node, bd and git, else PATH; runTool, ADR 0031), milestones (release targets
                 beside epics: the milestone bead type and its milestone:<id> label),
                 tracker (initBeads: bd init and custom types, shared by setup and cockpit start)
src/cli/         strand CLI: strand.ts dispatches to commands/<name>.ts -> main(args, ctx)
src/hooks/       Claude Code hooks: one entry file per event; parse.ts (shell parser), gate.ts (PreToolUse),
                 track.ts (PostToolUse), prompt.ts, session.ts, stop.ts, common.ts, runtime.ts (runHook),
                 messages.ts (messages from other sessions for UserPromptSubmit and Stop)
src/host/        the session host (RFC 0005): terminals + ring (node-pty sessions and their output ring), terminal-api (what clients
                 share with it, without node-pty), paths (pipe and file names), hostfile + atomic
                 (host.json, user-only atomic writes), protocol + server + client (framing, handshake, the pipe server and the client), launch
                 (start lock, spawn, find or start the host), copy (the packaged host's per-version copy, ADR 0037), kill (a process and its tree, for End host and a hung host), fds (closing what it inherits from the app), journal (sessions it runs,
                 sweep of a dead host's), records (session index ends), log, main + run (the detached process),
                 messages (the message router between sessions, never imports terminals), session-client (one
                 session-role request, for the bridge and hooks), mcp-bridge (the stdio MCP server strand-messages, ADR 0038)
src/cockpit/     Fastify server, auth, routes, actions (open), read model; app-server.ts (the server as the app runs it: tracker,
                 host client, work queue, listen and close); terminal-routes.ts (session routes, WebSocket)
electron/        the desktop app's main process: main.ts (runs the cockpit server in-process via
                 src/cockpit/app-server.ts, sets the cookie, the window, the menu) + handoff.ts (pure, unit-tested:
                 cookie, env, profile folder, navigation rules)
                 + menu.ts (pure, unit-tested: the macOS menu, command lists, unload prompts) + preload.cjs
                 (fixed-name bridge both ways, ADR 0030) + icon.png + licences.ts (pure, unit-tested: Help >
                 Licences page and its navigation rules, ADR 0031)
ui/src/          React app: views/, components/ (AppMenubar, AppSidebar, TerminalPane, TerminalBoundary, EditBead, ViewControls, ...),
                 components/ui/ (shadcn/ui, from ui/components.json), hooks/ (shadcn hooks), index.css (theme), layout.css,
                 lib/ (pure, unit-tested: filter, terminal, detail, drawer, views, ...), useStoredView, useDrawers,
                 useUnloadGuard, api.ts
commands/, skills/strand-work/, hooks/hooks.json, .claude-plugin/   the Claude Code plugin
installer/       setup.ts (+ install.ps1 / install.sh wrappers)
scripts/seed-demo.ts   demo workspace for trying the cockpit; scripts/demo.ts (npm run app:demo) seeds it into .demo/ and opens the app
scripts/fetch-vendor.ts, after-pack.ts, hooks-rewrite.ts   bundled tools: fetch at packaging time, check them and
                 point the packaged hooks.json at the bundled Node (electron-builder afterPack)
vendor/          manifest.json (in git: version, URL and SHA256 of Node, bd and git per platform); the fetched
                 tools beside it are git-ignored (ADR 0031)
docs/            (git-ignored; the private docs repo) rfc/, adr/, architecture/, design/mockups/,
                 superpowers/plans/ (implementation plans), cutover-checklist.md
guide/           the public user guide (in git): getting started, installation, updates, workflow, cockpit,
                 cli, configuration, architecture, security, migration, demo; images/ (README screenshots)
README.md, CONTRIBUTING.md   the product page; build from source, tests, packaging and the release steps
```

CLI commands (`node src/cli/strand.ts help`): `new`, `work` (`--specify`, `--resume <session-id>`, `--session-id <session-id>`), `approve`, `criteria accept`, `pr`, `none`, `audit`, `migrate`, `migrate-prefix` (`<old> <new> [--apply]`), `keep`, `brief`, `archive`. The cockpit runs only inside the desktop app ([ADR 0036](docs/adr/0036-cockpit-server-in-electron-main.md)).

## Commands

```bash
npm install
npm test            # node --test --import ./test/setup.ts "test/**/*.test.ts"; integration tests skip when bd/but are absent
npm run typecheck   # tsc --noEmit
npm run test:browser  # build the UI, then scripts/e2e/detail.ts: the bead detail in the desktop app (Linux, needs a display)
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
4. **The cockpit stores nothing but the work queue** ([ADR 0005](docs/adr/0005-stateless-cockpit.md), [ADR 0023](docs/adr/0023-cockpit-keeps-a-work-queue.md): `queue.json` beside the config). Every other view derives from Beads, git, the session index, the artefacts folder and Gitea. Writes go through the same core functions the CLI uses (`approveSpec`, `requestChanges`, `createBead`, ...); never duplicate a rule between CLI, hooks and cockpit.
5. **Performance rule for Beads:** never call `bd show` per bead in a loop (~80 ms per call). Use one `bd list --all --limit 0 --json` and derive in memory (`src/core/snapshot.ts`). There are no gate calls.
6. **Security model is load-bearing** (cockpit): localhost only, per-launch key cookie, fail-closed Host/Origin allow-list, anti-framing headers, open-in-default-app via an allowlist only, served HTML/SVG with `CSP: sandbox`, the key kept in the app's memory and never in a file, command line or URL ([ADR 0036](docs/adr/0036-cockpit-server-in-electron-main.md)). Don't weaken any of it without an ADR.
7. **Hooks deny only by a rule in RFC 0003** ([ADR 0014](docs/adr/0014-hooks-enforce-and-fail-open.md)). On an error or a timeout a hook allows the action, writes to stderr and exits 0 (`runHook`). Hooks never call the forge. SessionEnd does no network or git work (1.5 s budget).
8. **The terminal endpoint runs only `strand work`** ([ADR 0017](docs/adr/0017-terminals-run-only-sdlc-work.md)): a validated bead id, mode and session id, in the bead's `repo:` folder. A new session's id is made by the server, never taken from a request. Never let anything else from a request reach a command line.

## How changes are made here

- **Docs-as-code:** significant change: an RFC in `docs/rfc/NNNN-<slug>.md` first; each architecturally significant decision: a short Nygard ADR in `docs/adr/` (never edit an accepted ADR, supersede it); keep `docs/architecture/` current in the same change.
- **Implementation plans** live in `docs/superpowers/plans/` (task-by-task, TDD, with Global Constraints and a Review Focus). The existing plans show the expected level of detail. Agents using the superpowers plugin: brainstorm, write the plan, execute it with subagent-driven development (fresh implementer and reviewer per task, final whole-branch review).
- **Git:** small logical commits; stage files explicitly (never `git add -A`); commit messages explain what and why. No bead id in a branch name, commit message, PR title or PR body.

## Using the system on itself

The workflow of RFC 0003 applies to this repo too: a bead per task, filed with `strand new` (story, criteria with checks, parent epic); the spec format chosen per bead; the engineer approves the plan before any file edit; each criterion ticked with its evidence; a branch `<prefix>/<topic>` made with `but branch new`; the PR opened with `strand pr`; the bead closes on merge. The repo can keep its own Beads database for its backlog; `docs/roadmap.md` lists the work that should become beads. In this repo the strand plugin's GitButler workflow (`but branch new`, `but commit`) takes precedence over any personal plain-git rule. PRs on GitHub go through `gh` (ADR 0020).
