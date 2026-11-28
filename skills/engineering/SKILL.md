---
name: engineering
description: Use when writing or changing code in a repo that uses the strand plugin - deciding whether a change needs a test first, shaping a commit and its message, splitting or merging files, or reviewing code for SOLID, Clean Code and DRY. Also says where lint and format checks belong.
---

# Engineering practices

These apply to every code change made in Build. The bead's acceptance criteria say what to build; this file says how the code should look when it is done.

## Test first, where it pays

A behaviour change or a bug fix starts with a test. Write it, run it, and see it fail for the reason you expect before writing the code that makes it pass. A bug fix's test reproduces the bug.

Skip the test-first step for work a test would not check:

- docs, comments and prose
- configuration and dependency bumps
- generated code
- visual layout tweaks (a browser check covers these instead)
- a spike that will be thrown away

When you skip it, say so in one line and give the reason. Do not write a test only to have written one first, and do not split one change into a run of tiny red-green cycles that add nothing. One test per behaviour is enough. Use a test that checks the outcome over one that checks how the code reached it.

## One coherent change per commit

A commit holds one change that makes sense on its own: a feature, a fix, a refactor, a rename. Two changes are two commits. Judge it by what the change is, not by how many lines it moved.

Keep a test in the same commit as the behaviour it checks. Split generated output, mechanical cleanup and docs-only edits into their own commits when each one still reads clearly alone.

The message says what changed and why, and names any decision a reader would otherwise have to guess. Keep it short. Do not narrate the steps taken to get there.

## SOLID, Clean Code and DRY

- **One responsibility** per module and per function. A function does one thing at one level of abstraction.
- **Depend on abstractions** that the caller passes in (a database handle, a clock, a runner), so the code can be tested without the real thing.
- **Extend by adding** a case, not by editing a switch that every case shares. Keep interfaces narrow.
- **Names carry the meaning.** A name that needs a comment to explain it is the wrong name. Prefer few arguments, or an options object. No flag arguments, no output arguments.
- **Commands change state; queries return it.** A function does one or the other, with no surprising side effects.
- **Errors are thrown**, not returned as codes.
- **One authoritative place** for each rule. Extract duplicated logic the second time it appears. Repeated fixtures in tests are fine when they make the test easier to read; repeated rules are not.

## File size

- **Split a file on a seam**: a second responsibility, or a second reason to change. Never split to meet a line count.
- **Fewer files beat smaller files.** Each file is another import and another place to look. A helper used in one place lives in that place. A module that exists only to keep its neighbour short goes back inside the neighbour.
- A test file covers one area, with one group per behaviour inside it.

## Lint and format

The repo owns its lint and format checks. They run in the repo's pre-push git hook and again in CI, using the repo's own config. Strand does not run them. Never hand-format around the formatter, and do not push a branch that the hook or CI would reject.

## Before calling it done

Check the work against this file and the bead's criteria. Tick each criterion with the evidence of the check that passed. If something here was not met, say which and why rather than leaving it unstated.
