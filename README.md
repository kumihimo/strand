# Strand

[![CI](https://github.com/kumihimo/strand/actions/workflows/ci.yml/badge.svg)](https://github.com/kumihimo/strand/actions/workflows/ci.yml)

**A desktop app for running AI-assisted software work one task at a time.**

Strand puts every task through the same steps: write the spec, approve it, build it with Claude Code, check each acceptance criterion, review the pull request. Tasks live in [Beads](https://github.com/steveyegge/beads), Claude Code runs inside the app, and nothing starts building until you approve the spec.

<p align="center">
  <img src="guide/images/strand-session.png" alt="The Strand cockpit with a bead open and a live Claude Code session asking its first question" width="100%" />
</p>

## Features

- **Six stages.** Every task moves through Backlog, Specify, Build, Verify, Review and Done. The stage comes from facts (an approval, ticked criteria, an open PR), so it can't drift.
- **You approve the spec.** Claude writes the user story and acceptance criteria, then stops. Building starts only after you press **Approve spec**.
- **Criteria with evidence.** Each criterion names the check that proves it, and Claude ticks it only with the result of that check.
- **Claude Code inside the app.** Start, resume and stop a Claude Code session for any task from its detail pane. Sessions survive a closed window.
- **Branches and PRs linked for you.** A task's branch and pull request are tied to it, and the task closes when the PR merges.
- **Enforced by hooks.** Claude Code hooks keep sessions to the workflow and fail open, so a hook error never blocks your work.
- **Safe updates.** The app checks each download against a signed checksum list and installs it only when you quit.

## Screenshots

<p align="center">
  <img src="guide/images/strand-board.png" alt="The Strand board with tasks in Backlog, Specify, Build, Verify and Review" width="100%" />
</p>
<p align="center"><em>The board: every task, in the stage its facts put it in.</em></p>

<p align="center">
  <img src="guide/images/strand-task.png" alt="A task in Specify with its story, criteria, spec and the Approve spec button" width="100%" />
</p>
<p align="center"><em>A task waiting for approval: story, criteria with their checks, and the spec.</em></p>

## Download

| Platform | Package |
| --- | --- |
| Windows (x64) | `Strand-Setup-<version>.exe` installer |
| Linux (x64) | `.deb` package (use this on Ubuntu 23.10 and later) |
| Linux (x64) | AppImage |

**[Download the latest release](https://github.com/kumihimo/strand/releases/latest)**

Each release comes with a signed `SHA256SUMS`. The [installation guide](guide/installation.md) shows how to check a download, and what to expect from Windows SmartScreen while the installer is unsigned.

## Getting started

Strand works with tools you may already have:

- [Claude Code](https://docs.anthropic.com/en/docs/claude-code/overview), which runs the sessions
- [GitButler](https://gitbutler.com/), for branches and commits
- [GitHub CLI](https://cli.github.com/), for repos on GitHub

The app carries its own Node, Beads and Git. On first start it checks for the rest and offers to install what is missing.

The [getting started guide](guide/getting-started.md) takes you from installing the app to your first finished task. To look around first, the [demo workspace](guide/demo.md) fills the app with sample tasks.

## Documentation

- [Getting started](guide/getting-started.md)
- [Installation](guide/installation.md) and [updates](guide/updates.md)
- [The workflow](guide/workflow.md)
- [The cockpit](guide/cockpit.md)
- [CLI reference](guide/cli.md)
- [Configuration](guide/configuration.md)
- [Architecture](guide/architecture.md) and [security](guide/security.md)
- [Moving from an older setup](guide/migration.md)

## Contributing

Bug reports, ideas and pull requests are welcome.

- [Report an issue](https://github.com/kumihimo/strand/issues)
- [Contributing guide](CONTRIBUTING.md): build from source, run the tests, make a release
- [AGENTS.md](AGENTS.md): how to work in this codebase, for people and coding agents

## Licence

Apache License 2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE). Copyright 2026 The Strand Authors.
