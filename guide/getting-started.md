# Getting started

This guide takes you from a fresh machine to your first finished task. It has two parts. Installing the desktop app gives you the cockpit. Setting up the workflow connects Claude Code to your task tracker, so sessions follow the Strand steps.

## 1. Install the app

Download the package for your platform from the [latest release](https://github.com/kumihimo/strand/releases/latest) and install it. The [installation guide](installation.md) covers checking the download, the `.deb` and AppImage difference on Linux, and Windows SmartScreen.

The app carries its own Node, Beads (`bd`) and Git. It runs its server and its tracker calls with those copies.

## 2. Install the tools Strand drives

On first start the app opens **Settings**, with **Tools** at the top. It checks for:

| Tool | Needed for |
| --- | --- |
| Claude Code | every session |
| GitButler (`but`) | branches and commits |
| GitHub CLI (`gh`) | repos hosted on GitHub only |
| Git and Beads | carried by the app; shown so you can see which copy is used |

For each missing tool the app shows its licence, where it comes from and what runs. Tick the consent box and press **Install**. Claude Code and GitButler use their makers' installers with no admin rights. `gh` is downloaded from its GitHub release, checked against the release's SHA-256 list, and unpacked into Strand's own tools folder.

Then sign in to Claude Code once from a terminal (`claude`), so sessions started by Strand can use your account.

## 3. Set up the workflow

The Claude Code plugin is what makes a session follow the workflow: the `/strand:*` commands, the hooks and the work skill. The app carries it and loads it into every session it starts, with `--plugin-dir`. Nothing is installed at user scope, so a `claude` you start yourself, and the Claude app, do not get Strand's commands, hooks or skill.

The installer runs on the Node, Git, Beads, GitButler and Claude Code found on your `PATH`, not the copies inside the app. Install Node 24 or newer and [Beads](https://github.com/steveyegge/beads) first. Then:

```sh
git clone https://github.com/kumihimo/strand.git
cd strand
installer/install.sh          # macOS, Linux
installer\install.ps1         # Windows (PowerShell)
```

The installer:

- checks the prerequisites and finds `claude` even when it is not on `PATH`;
- writes the config, asking for the workspace folder, the Gitea address and your branch prefix (branches are named `<prefix>/<topic>`); `--tracker-dir <path>` points it at an existing Beads database;
- sets up the tracker and docs folders (it never runs `bd init` on an existing database);
- runs `npm install` when needed, builds the cockpit UI and puts `strand` on your `PATH` with `npm link`;
- removes the `strand` plugin an earlier installer registered at user scope, since `strand work` now loads the plugin from the checkout into each session;
- keeps Claude Code transcripts for 365 days (`cleanupPeriodDays`), after backing up `settings.json`;
- lists the workspace repos whose `CLAUDE.md` has no `Test command` line.

Each repo you work on needs a `Test command:` line in its `CLAUDE.md`. Claude runs tests only through that command.

Re-run the installer whenever you update the checkout. It keeps your config. The [configuration guide](configuration.md) lists every setting, and the app's **Settings** page edits the same file.

## 4. Finish your first task

1. In the app, press **+ New bead**. Give it a title, a type and a parent epic, and tick the repo it changes.
2. Drag the card from Backlog to Specify, or press **Start specifying**. A Claude Code session opens in the detail pane. Claude asks its questions, writes the user story and acceptance criteria, and stops.
3. Read the spec and press **Approve spec**. The session moves to Build.
4. Claude makes a branch, writes tests first and implements. It ticks each criterion with the evidence of its check.
5. When every criterion is verified, Claude opens the pull request. The card moves to Review.
6. Review and merge the PR. The task closes by itself.

[The workflow](workflow.md) explains each stage and its rules. [The cockpit](cockpit.md) describes every view and control.
