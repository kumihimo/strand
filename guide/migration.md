# Moving from an older setup

## Updating a source install

If you set up the workflow from a checkout ([getting started](getting-started.md#3-set-up-the-workflow)):

1. In the checkout, run `git pull`.
2. Re-run the installer (`installer/install.sh` or `installer\install.ps1`). It keeps your config. It installs dependencies only when `node_modules` is missing or older than `package-lock.json`, rebuilds the UI, re-links `strand` and removes the user-scope `strand` plugin an earlier installer registered. Strand loads the plugin from the checkout into each session it starts.
3. Start a new session from Strand to load the new plugin version.

The desktop app updates itself ([updates](updates.md)).

## Moving an existing tracker onto this workflow

Run these once, in this order, against the real tracker:

1. the installer as a dry run, with `--tracker-dir <path>`;
2. the installer;
3. `strand migrate` (a dry run that lists the changes);
4. `strand migrate --apply`;
5. a new Claude Code session;
6. `strand audit`.

Do not start a Claude Code session between the installer and `strand migrate --apply`.

The installer stops before any write if `BEADS_DIR` names another tracker, or if the folder has no `.beads`. Add `--init-tracker` only for a new database.

## Renamed from sdlc

The app used to be called sdlc (the `sdlc` CLI, the `sdlc` plugin, the `sdlc-cockpit` repo). It is Strand now. Strand still reads the old state:

- `<config dir>/sdlc/config.json`;
- the `sdlc` keychain entry;
- `SDLC_*` environment variables, for one release, with a warning;
- the tracker's `.sdlc/` folder.

It writes only the new names. The installer removes the old plugin registration.

## Renaming the bead prefix

After `bd rename-prefix <old> <new>`, run `strand migrate-prefix <old> <new>` to see what still names an old id, then again with `--apply` to move the artefacts folders and rewrite the sessions, bindings and handovers.
