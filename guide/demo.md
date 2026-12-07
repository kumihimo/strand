# Demo workspace

The demo builds a throwaway workspace so you can try the cockpit without touching your real tracker or config. It needs a source checkout (see [CONTRIBUTING](../CONTRIBUTING.md)).

## One command

```sh
npm run app:demo
```

It opens the desktop app from the checkout on a fresh demo in `<checkout>/.demo/` (git-ignored):

- `config/`: the demo's strand config, which names the demo tracker and workspace, and its session host;
- `workspace/`: the demo repo, `orders-service`;
- `tracker/`: a Beads tracker with an epic and a bead in every stage: Backlog (a bug, a decision, a blocked task), Specify, Build (with a live session), Verify, Review and a chore; plus artefacts and an archived session transcript;
- `electron/`: the app's own profile, so it has its own single-instance lock and runs beside an installed Strand.

Each run resets the demo. If the demo's session host is still running, it asks first: "End the demo's N sessions and reset?". Yes ends them and resets; no opens the app on the existing demo. When stdin is not a terminal it opens the existing demo and says so. Quit the demo app before a reset: its open profile cannot be removed.

The demo's host follows from its config folder, so it never meets your real host. Updates are off (`STRAND_NO_UPDATE=1`). `HOME`, `APPDATA` and `XDG_CONFIG_HOME` stay yours, so Claude Code in a demo session keeps its own login. Seeding runs `bd` with a home inside `.demo/`, since `bd` keeps user files there; the app itself runs `bd` with your home. The UI is built first when `dist/ui` is missing; after UI changes run `npm run build:ui`.

## Into a folder of your choice

```sh
node scripts/seed-demo.ts /path/to/demo-dir
```

It seeds the same beads, repo and artefacts into an empty folder (it refuses one that already holds a tracker). It then prints the command that starts the desktop app from the checkout (`npm run app`) against the demo, for a POSIX shell and for PowerShell. Build the UI first with `npm run build:ui`. The command sets:

- `STRAND_WORKSPACE` to the demo folder;
- `STRAND_CONFIG_DIR` to a config folder inside it (it holds `config.json` and the cockpit's state);
- `STRAND_PLUGIN_DIR` to the checkout, the plugin each demo session loads with `--plugin-dir` (the default too, named here so the demo does not depend on it), so the slash commands and hooks work without setup;
- `STRAND_ELECTRON_PROFILE` to a profile folder inside it, so the demo app has its own single-instance lock and runs beside an installed Strand.

`APPDATA` and `XDG_CONFIG_HOME` stay real, so Claude Code in a demo terminal keeps its own login.

The screenshots in the README come from this demo.
