# Configuration

Strand keeps its settings in one JSON file. The app's **Settings** page edits it and checks each field; the source installer writes it the first time.

## Where the file is

| Platform | Path |
| --- | --- |
| Windows | `%APPDATA%\strand\config.json` |
| macOS | `~/Library/Application Support/strand/config.json` |
| Linux | `$XDG_CONFIG_HOME/strand/config.json`, else `~/.config/strand/config.json` |

`STRAND_CONFIG_DIR` (an absolute folder) moves it: the file is then `<dir>/config.json`, with the cockpit key file beside it. A relative value is ignored with a warning.

## Settings

An environment variable, where one exists, wins over the file. Settings marked "restart" take effect when the cockpit restarts.

| Key | Settings label | Env | Default and values |
| --- | --- | --- | --- |
| `workspaceRoot` | Workspace folder | `STRAND_WORKSPACE` | the folder that holds your repos; restart |
| `trackerDir` | Tracker folder | | the Beads database folder; restart |
| `docsRepo` | Docs repo folder | | restart |
| `giteaUrl` | Gitea address | `STRAND_GITEA_URL` | restart; the token is `STRAND_GITEA_TOKEN` or the OS keychain |
| `wip.build` | WIP limit: Build | | 3 (1 to 99) |
| `wip.review` | WIP limit: Review | | 3 (1 to 99) |
| `wip.mode` | WIP limit mode | `STRAND_WIP_MODE` | `warn` (default) or `refuse` |
| `artefactsVcs` | Artefacts version control | `STRAND_ARTEFACTS_VCS` | `none` (default), `git` or `git-lfs` |
| `branchPrefix` | Branch prefix | `STRAND_BRANCH_PREFIX` | branches are `<prefix>/<topic>` |
| `claudePath` | Claude Code program | `STRAND_CLAUDE_PATH` | found on `PATH` or in known install folders when unset |
| `butPath` | GitButler program | `STRAND_BUT_PATH` | restart |
| `ghPath` | GitHub CLI program | `STRAND_GH_PATH` | restart |
| `claudeModel` | Claude model | `STRAND_CLAUDE_MODEL` | `opus` |
| `claudeEffort` | Claude effort | `STRAND_CLAUDE_EFFORT` | `high`; one of `low`, `medium`, `high`, `xhigh`, `max` |
| `claudePermissionMode` | Claude permission mode | `STRAND_CLAUDE_PERMISSION_MODE` | `default`; one of `default`, `acceptEdits`, `auto`, `bypassPermissions` |
| `cockpit.window` | Cockpit opens in | `STRAND_COCKPIT_WINDOW` | `app` (default), `tab` or `none`; restart |
| `cockpit.maxSessions` | Most live terminals | `STRAND_COCKPIT_MAX_SESSIONS` | 4 (1 to 32); restart |

For `claudeModel` and `claudeEffort`, the value `default` passes no flag, so Claude Code's own default applies. A bad value is ignored with a warning and the default is used. They are never taken from a bead or a request.

`claudePermissionMode` is passed to Claude Code as `--permission-mode` when it is not `default`. A bad value stops the config from loading, so a typo never grants more than you meant. `plan` and `dontAsk` are not offered: Strand starts plan mode itself, and `dontAsk` refuses every tool not on the allow list. See [security](security.md#claude-permission-mode) before choosing `bypassPermissions`.

An old `cockpit.browserPath` is ignored.

## Other environment variables

| Variable | Effect |
| --- | --- |
| `STRAND_COCKPIT_PORT` | the cockpit's port: for the desktop app a fixed port instead of a free one; for `strand cockpit` its default (4747, or 4748 with `STRAND_DEV=1`) |
| `STRAND_ELECTRON_PROFILE` | an absolute folder for the desktop app's profile, in place of its default; an app with its own profile runs beside the usual one |
| `STRAND_DEV=1` | set by the desktop app run from a checkout: its cockpit keeps its instance file, work queue and session host in `dev/` under the strand config folder, so it runs beside an installed Strand |
| `STRAND_NO_UPDATE=1` | turns off the update check ([updates](updates.md)) |
| `STRAND_NODE` | the Node the session host runs with, instead of the one the app carries (from a checkout: instead of `node` on `PATH`) |
| `STRAND_NO_SHELL_ENV` | on Linux and macOS, stops the app reading `PATH` from your login shell |
| `STRAND_PLUGIN_DIR` | an absolute folder holding the plugin, loaded with `--plugin-dir` in place of the one beside the CLI (the checkout, or the app's own); used by the [demo](demo.md) |
| `STRAND_DRY_RUN_CLAUDE=1` | `strand work` prints the Claude command instead of running it |
| `STRAND_COCKPIT_DRY_OPEN=1` | opening an artefact or link from the cockpit only reports what it would open |
