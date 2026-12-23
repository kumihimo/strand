import type { SetupView } from '../../../src/cockpit/setup-routes.ts';
import type { BranchMode } from '../../../src/core/config.ts';
import { rowOf, type SetupRow } from './setup.ts';

/** The ways to make branches, as first-run setup and Settings offer them. The first is the default for someone new. */
export const BRANCH_CHOICES: readonly { value: BranchMode; title: string; line: string }[] = [
  { value: 'worktree', title: 'Git worktrees', line: 'Each bead works in a folder of its own. Nothing to install.' },
  { value: 'gitbutler', title: 'GitButler', line: 'Beads share the repo folder. Needs GitButler.' },
];

export const BRANCHES_NOTE = 'Applies to beads you start from now on. A bead in progress keeps the way it began.';

export type BranchStep = {
  /** Save this now. */
  save?: BranchMode;
  /** GitButler is picked and missing: its offer. */
  but?: SetupRow;
  /** Said above the offer. */
  note?: string;
};

/**
 * What a pick leads to. GitButler is saved only once it is installed: until then the setting, and so every bead that
 * starts, stays as it is. `picked` is what was pressed and is not saved yet, `current` what is in force. A missing
 * GitButler that is in force is offered in the list of tools.
 */
export function branchStep(current: BranchMode, picked: BranchMode | undefined, setup: SetupView | undefined): BranchStep {
  const tool = setup?.tools.find((t) => t.name === 'but');
  const missing = tool?.status === 'missing';
  if (picked !== undefined && picked !== current) {
    if (picked !== 'gitbutler' || (tool && !missing)) return { save: picked };
    return tool && setup ? { but: rowOf(tool, setup), note: 'GitButler is not installed. Beads use git worktrees until it is.' } : {};
  }
  return current === 'gitbutler' && missing ? { note: 'GitButler is not installed, so beads cannot make branches. Install it under Tools.' } : {};
}
