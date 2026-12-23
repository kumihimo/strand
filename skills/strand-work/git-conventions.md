# Git conventions for bead work

Branches are made in one of two ways, and a bead keeps the one it started with. Git worktrees are the default: the context has a `Worktree:` line, and this bead works in a worktree of its own. Follow "Git worktrees" below wherever a file of this skill gives a `but` command. GitButler is optional, and this bead uses it when there is no such line: its own steering (installed by `but agent setup`) applies, and these rules sit on top of it. The hooks enforce both.

No bead id in a branch name, commit message, PR title or PR body. Bead ids are local to this PC. The bead finds its branch through its `branch:<name>` label and its PR through its `pr:<owner>/<repo>#<n>` label.

## Branches

The `but` commands here and in the next two sections are for GitButler.

- Name: `<prefix>/<topic>`. `<prefix>` is the engineer's branch prefix (config `branchPrefix`, shown in the context); you pick a short topic.
- Make it with `but branch new <prefix>/<topic>`. The hook labels the bound bead `branch:<name>`.
- One bead has one branch, and a branch belongs to one bead. A second branch for the same bead is refused: file a new bead for separate work.
- Stack on another bead's branch with `but branch new -A <parent-branch> <prefix>/<topic>`, using the parent's full name. The hook makes this bead depend on the parent's bead, so bead order is merge order.
- Rename with `but reword <full-name> -m <new-name>`. The label follows.
- In GitButler, do not make branches with `git checkout -b`, `git switch -c` or `git branch`.

## Commits

- `but commit --branch <the bead's branch> -m "<what and why>" <files>`, as on the `Commit with:` line of the context. Name the files; never commit unrelated changes.
- A commit to another bead's branch is refused. Changes for another bead belong in that bead's session.
- Do not use `but commit -A` or `-B` to make a branch while committing. Make it with `but branch new` first.

## PRs and pushes

- The first push and the PR: `$STRAND pr <id> --title "<title>" --body-file <file>` (see `verify.md`). The title and body follow the target repo's own PR rules.
- Later pushes of the same branch: `but push <name>`.
- In GitButler, parallel bead branches share one workspace folder: do not make worktrees there.

## Git worktrees

Only for a bead whose context has a `Worktree:` line. The naming, one-branch and no-bead-id rules above are the same.

- Edit, test and commit only in the folder on the `Worktree:` line. The bead's repo folder and other beads' worktrees are refused.
- `Worktree: none yet`: run `$STRAND worktree <id>` and work in the folder it prints. Never run `git worktree add` or `remove`: Strand makes the worktree, and removes it after the merge when nothing in it is uncommitted or unpushed.
- Files git ignores are not in a new worktree. Install the dependencies there before the first test run. If a local settings file is missing, ask the engineer.
- Branch: `git fetch origin`, then `git switch --no-track -c <prefix>/<topic> <remote default branch>`, as on the `Branch: none yet` line. The hook labels the bead.
- Stack on another bead's branch by starting from it: `git switch --no-track -c <prefix>/<topic> <parent-branch>`.
- Switch and commit in two commands. A line that moves to a commit or to a branch git does not have yet, and then commits, is refused.
- Rename with `git branch -m <full-name> <new-name>`. The label follows.
- Commit: `git add <files>`, then `git commit -m "<what and why>"`. Never `git add -A`.
- The first push and the PR: `$STRAND pr`. Later pushes: `git push -u origin <name>`.
- Another repo of the workspace (a docs repo, a context folder): use plain git in its own folder, with the same naming and message rules. Make a branch first, since a commit on its default branch is refused when the repo has an `origin`. The branch gets no label, and `$STRAND pr` does not open its PR: tell the engineer about it.
