# Demo workspace

The demo builds a throwaway workspace so you can try the cockpit without touching your real tracker or config. It needs a source checkout (see [CONTRIBUTING](../CONTRIBUTING.md)).

```sh
node scripts/seed-demo.ts /path/to/demo-dir
```

It creates:

- a Beads tracker with an epic and a bead in every stage: Backlog (a bug, a decision, a blocked task), Specify, Build (with a live session), Verify, Review and a chore;
- a small repo, `orders-service`;
- artefacts and an archived session transcript.

It then prints the command that starts the cockpit against the demo, for a POSIX shell and for PowerShell. The command sets:

- `STRAND_WORKSPACE` to the demo folder;
- `STRAND_CONFIG_DIR` to a config folder inside it (it holds `config.json` and the cockpit key file);
- `STRAND_PLUGIN_DIR` to the checkout, the plugin each demo session loads with `--plugin-dir` (the default too, named here so the demo does not depend on it), so the slash commands and hooks work without setup;
- `STRAND_COCKPIT_DRY_OPEN=1`, so opening an artefact only reports what it would open.

`APPDATA` and `XDG_CONFIG_HOME` stay real, so Claude Code in a demo terminal keeps its own login.

The screenshots in the README come from this demo.
