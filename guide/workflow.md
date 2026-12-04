# The workflow

Every task is a Beads issue, called a bead. A bead moves through six stages. Strand works out the stage from facts about the bead, so you never set it by hand.

| Stage | What is true | What happens |
| --- | --- | --- |
| Backlog | not claimed | triage and prioritise |
| Specify | claimed, spec not approved | Claude writes the story, criteria and spec, then stops for your approval |
| Build | spec approved, criteria open | Claude makes the branch, writes tests first and implements |
| Verify | every criterion verified, no PR | Claude opens the pull request |
| Review | a PR is open | you review; Claude fixes CI failures and review comments only |
| Done | closed | the bead closes itself when its PR merges |

## Capturing a bead

A bead needs a title (at most 60 characters), a type and, unless it is an epic or a milestone, a parent epic. A milestone (such as MVP) is a release target beside the epics: a bead joins one, at most one, and keeps its epic and priority. The New bead form and `strand new` apply the same rule.

The description and acceptance criteria are optional when you capture a bead. The forms `As <role>, I want ..., so that ...` and `- [ ] <text> (check: <command>)` show as suggestions.

## The spec

Each bead gets a spec format, chosen when it is specified:

| Format | Spec body |
| --- | --- |
| `checklist` | a one-line intent; the criteria are the checklist |
| `gwt` | Given / When / Then scenarios, numbered AT-1, AT-2, ... |
| `ears` | When / While / If-then / shall statements, each with an id |
| `repro` | environment, steps, expected, actual, first failing test |
| `document` | an RFC or ADR, which is itself the spec |
| `brief` | a playbook brief for the bead type |

Every acceptance criterion names its check: a test file, a command, a browser check, or `user confirms in the app` for what a script cannot drive.

## Approval

You approve the spec. Claude never does. There are three ways:

- approve the plan in the Claude Code session;
- press **Approve spec** in the cockpit;
- run `/strand:approve <id>`.

**Approve spec** and `/strand:approve` check the spec rules first: the story line (not for a chore, an epic or a milestone), at least one criterion (not for a chore), and every acceptance line in the criterion form with a check. A refusal lists what is missing, and the cockpit shows the reasons beside the disabled button. Approval by plan or by a claim does not check them.

If the criteria change after approval, Strand tells you and asks. `strand criteria accept <id>` accepts the new list.

## Build and Verify

Claude makes the bead's branch with GitButler (`<prefix>/<topic>`) before the first file edit. It writes each test first, sees it fail, then implements. When a criterion's check passes, Claude ticks it with the evidence: `- [x] <criterion> (verified: <what passed>)`.

When every criterion is verified, Claude opens the PR with `strand pr`. A bead that changes no repo has no branch and closes as soon as its last criterion is verified.

## Branches, PRs and bead ids

The branch and PR are linked to the bead by labels on the bead (`branch:<name>`, `pr:<owner>/<repo>#<n>`). Bead ids are local to your machine, so they never appear in a branch name, commit message, PR title or PR body.

## WIP limits

Build and Review each have a work-in-progress limit (3 by default). By default a full stage only warns. Set the mode to `refuse` and starting Build is refused while Build is full. See [configuration](configuration.md).

## Work found along the way

Work outside the spec becomes a new bead, linked `discovered-from` the bead that found it. One session works one bead.
