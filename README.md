# Strand

**A structured workflow for AI-assisted software development.**

Strand brings tasks, specifications, implementation, verification and code review into one connected workflow, powered by [Claude Code](https://docs.anthropic.com/en/docs/claude-code/overview) and [Beads](https://github.com/steveyegge/beads).

Keep development organised, make progress visible, and put human approval where it matters.

<p align="center">
  <img src=".github/images/strand-cockpit.png" alt="The Strand cockpit in its light and dark themes: the board grouped by milestone, and below it a task's acceptance criteria beside its session pane" width="100%" />
</p>
<p align="center"><em>The Strand cockpit, in light and dark</em></p>

## Features

- **Structured development** — Move work through Backlog, Specify, Build, Verify, Review and Done.
- **AI-powered implementation** — Work with Claude Code using task-specific context and persistent sessions.
- **Human approval** — Review specifications and acceptance criteria before implementation begins.
- **Evidence-based verification** — Track acceptance criteria with verification evidence.
- **Integrated cockpit** — Manage tasks, inspect specifications and interact with live Claude Code sessions.
- **Epics and milestones**: Make, edit, fill, colour, close, reopen and delete them in the cockpit or in the text UI. A task's card on the board names its epic in the epic's colour. See an epic as a list, or as a tree of what waits for what.
- **Text UI for SSH**: See the board, approve specs, manage epics and milestones and start sessions in a terminal with `strand tui`, with no display.
- **Manager chats**: Plan, file and manage related tasks in one Claude chat for the whole workspace, a milestone or an epic.
- **Pull request news**: When CI fails or somebody comments on a pull request, the task's Claude session is told and can work on it. With no session, the board shows it.
- **Review by agents**: Have specialist agents review a task's pull request, only when you ask. They look apart from each other for bugs, security problems, unmet criteria, weak tests and broken rules, and another agent tries to prove each finding wrong.
- **Desktop notifications**: Close the window and Strand stays in the tray. It tells you when a spec waits for your approval, when a session or CI fails, and when a task is ready for review.
- **Git integration**: Connect tasks, branches and pull requests throughout the workflow. Each task gets a git worktree of its own by default. GitButler is optional.
- **Files and diff**: See the files a task changed as a tree beside its spec, on its branch or not committed yet. Press one to read its diff in a tab beside the session.
- **Automatic updates** — Keep the desktop application up to date with verified releases.

## Screenshots

<p align="center">
  <img src=".github/images/strand-session.png" alt="A task open in the cockpit, with the terminal of its session beside it" width="100%" />
</p>
<p align="center"><em>A task with the terminal where its Claude Code session runs. The pictures show demo data, and a stand-in for Claude Code.</em></p>

<p align="center">
  <img src=".github/images/strand-board.png" alt="The Strand board with tasks in Backlog, Specify, Build, Verify and Review" width="100%" />
</p>
<p align="center"><em>The board: every task, in the stage its facts put it in.</em></p>

<p align="center">
  <img src=".github/images/strand-task.png" alt="A task in Specify with its criteria, their checks and the Approve spec button" width="100%" />
</p>
<p align="center"><em>A task waiting for approval: its criteria, each with its check.</em></p>

## Download

**[Get the latest release](https://github.com/kumihimo/strand/releases/latest)** for Windows (x64) or Linux (x64, `.deb` and AppImage).

## Contributing

Bug reports, ideas and pull requests are welcome.

- [Report an issue](https://github.com/kumihimo/strand/issues)
- [Contributing guide](CONTRIBUTING.md): build from source, run the tests, make a release
- [AGENTS.md](AGENTS.md): how to work in this codebase, for people and coding agents

## Licence

Apache License 2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE). Copyright 2026 The Strand Authors.
