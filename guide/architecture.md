# Architecture

Strand has four parts. All of them share one core library in `src/core/`, so each rule lives in one place:

- **The `strand` CLI** (`src/cli/`): files, starts, approves and opens PRs for beads.
- **The Claude Code plugin** (`.claude-plugin/`, `commands/`, `skills/`, `hooks/hooks.json`): the `/strand:*` commands, the stage-aware work skill, and the hooks that keep a session to the workflow. `strand work` loads it into each session it starts with `--plugin-dir`, from the folder the CLI runs from; nothing is installed at user scope.
- **The cockpit server** (`src/cockpit/`): a Fastify server on localhost that serves the UI in `ui/` and runs the terminal sessions.
- **The desktop app** (`electron/`): starts the cockpit server on the Node it carries and shows it in a native window.

[AGENTS.md](../AGENTS.md) maps the code file by file.

## Where the data lives

Strand keeps no database of its own. Every view comes from:

- the Beads tracker (one `bd list --all --json` per refresh, derived in memory, never one `bd show` per bead);
- git and GitButler;
- the session index and the artefacts folder inside the tracker;
- the forge (Gitea or GitHub) for PRs and CI.

The only thing the cockpit stores is its work queue (`queue.json` beside the config). Close the cockpit and nothing is lost.

A bead's stage is derived from facts: whether it is claimed, whether its spec is approved, whether its criteria are verified, whether it has a PR, whether it is closed. The branch and PR are found through labels on the bead.

## The hooks

The plugin registers a hook for each of these Claude Code events. Each is a small Node script in `src/hooks/`.

| Event | What it does |
| --- | --- |
| SessionStart | Sets the session's title and context, adopts a handover after `/clear`, and reports drift. |
| UserPromptSubmit | On `/strand:work <id>`, records the session against the bead, binds it, claims an open bead and injects its context: type, stage, spec format, WIP, branch, criteria and spec. On every prompt, reminds the session of its bead and stage. |
| PreToolUse | Checks edits, shell commands, plan approval and questions against the workflow rules, and denies the ones that break one. |
| PostToolUse | Records what happened: a new branch is labelled on the bead, an approved plan writes the approval and the criteria baseline, a changed criteria list is flagged. |
| Stop | Before Claude stops, asks it to tick the criteria whose checks passed, or to say which remain. |
| SessionEnd | Records that the session ended. No network or git work, within a 1.5 second budget. |
| Notification | Marks the bead as needing you when Claude is waiting. |

### What a hook denies

A hook denies an action only by a rule of the workflow. For example:

- a file edit while the bead is still in Specify (except RFCs and ADRs);
- Claude approving a spec or claiming a bead to get past Specify;
- a commit to another bead's branch, or a second branch for the same bead;
- a bead id in a branch name, commit message, PR title or PR body;
- closing a bead whose branch is not merged.

The denial message gives the reason, and the work skill tells Claude to follow it.

### Failing open

On an error or a timeout, a hook allows the action, writes the reason to stderr and exits 0. A broken hook never stops your work. Hooks never call the forge.

## Sessions

Every session started by `strand work` runs Claude Code in the bead's primary repo folder, with its context folders passed as `--add-dir`. In the cockpit a session host runs it in a pseudo-terminal (`node-pty`), and the terminal endpoint runs only `strand work` with a validated bead id. See [security](security.md).

The session host is a small detached Node process that owns the terminals. It keeps them running when the cockpit or the app stops and starts again; a session can then be resumed or reopened from its bead. It exits 10 s after its last session ends. The cockpit finds it through `host.json` in the config folder and talks to it over a named pipe (Windows) or a Unix socket in a user-only folder, never a TCP port; a key handshake on every connection keeps other users out. `strand audit` reports a live session whose host is gone.
