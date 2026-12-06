# CLI reference

`strand` is installed on your `PATH` by the source installer (`npm link`). From a checkout without it, run `node src/cli/strand.ts <command>`. `strand help` prints the usage.

| Command | What it does |
| --- | --- |
| `new "<title>" --type <t> [--priority n] [--repo <name>] [--context <folder>]... [--parent <id>] [--milestone <id>] [--description <text>] [--acceptance <text>] [--description-file <path>] [--acceptance-file <path>] [--json]` | Files a bead. A title, a type and a parent epic are enough; description and criteria are optional free text, checked at approval. `--milestone` puts the bead in a milestone bead. The type is lowercase `a` to `z`, `0` to `9` and `-`; repo names may not contain `,`. |
| `work <bead-id> [--specify] [--resume <session-id> \| --session-id <session-id>] [--format <spec-format>] [--json]` | Starts (or resumes) a Claude Code session for the bead in its repo folder. `--specify` starts with `/strand:work <id>`. |
| `approve <bead-id>` | Approves the spec, after checking the spec rules. Refused from inside a Claude session. |
| `criteria accept <bead-id>` | Accepts criteria that changed after approval, as the new baseline. |
| `pr <bead-id> --title <title> (--body <text> \| --body-file <file>) [--base <branch>] [--json]` | Pushes the bead's branch and opens its pull request. |
| `none` | Records that this session needs no bead. |
| `audit [<repo>]` | Lists every applied GitButler branch with its beads and Claude sessions, and anything that has drifted from the labels. |
| `keep <bead-id> <scratch-file>` | Promotes a file from the bead's artefacts `scratch/` folder so it is kept. |
| `brief [--json]` | Prints the daily brief: what is ready, what waits on you, what is blocked, WIP against the limits. |
| `archive [--json]` | Archives every ended session transcript that is not archived yet into the tracker, per bead. |
| `cockpit [--port n] [--no-open] [--window app\|tab\|none]` | Starts the cockpit server and opens the window. See [the cockpit](cockpit.md#running-it). |
| `migrate [--apply] [--json]` | Moves an existing tracker onto the label workflow. Dry run unless `--apply`. See [migration](migration.md). |
| `migrate-prefix <old> <new> [--apply] [--json]` | After `bd rename-prefix`: moves the artefacts folders and rewrites the sessions, bindings and handovers that still name an old id. Dry run unless `--apply`. |

## Claude Code slash commands

The plugin adds these to Claude Code:

| Command | What it does |
| --- | --- |
| `/strand:new` | Files a bead bound to this repo. |
| `/strand:work <id>` | Works a bead in this session, from its current stage. |
| `/strand:approve <id>` | Approves the bead's spec (you run it; Claude cannot). |
| `/strand:brief` | Shows the daily brief. |

## Session model and effort

Sessions started by `strand work` (new, specify and resume, in the cockpit or a terminal) run the latest Opus model at high effort. See `claudeModel` and `claudeEffort` in [configuration](configuration.md); `claudePermissionMode` sets Claude Code's permission mode. `STRAND_DRY_RUN_CLAUDE=1 strand work <id>` prints the Claude command instead of running it.
