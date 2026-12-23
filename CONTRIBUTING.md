# Contributing to Strand

Thanks for helping. Bug reports and ideas go in [issues](https://github.com/kumihimo/strand/issues). For code, read [AGENTS.md](AGENTS.md) first: it covers the stack, the layout and the rules that keep this codebase healthy, for people and coding agents alike.

## Build from source

You need Node 24 or newer, Git, [Beads](https://github.com/steveyegge/beads) (`bd`) and [Claude Code](https://docs.anthropic.com/en/docs/claude-code/overview). Strand uses git worktrees by default. [GitButler](https://gitbutler.com/) (`but`) is optional; without it, the tests that need it skip.

```sh
git clone https://github.com/kumihimo/strand.git
cd strand
npm install
npm run build:ui     # the cockpit UI, into dist/ui
npm run app          # the desktop app from this checkout; it runs the cockpit server
```

Server and CLI code is TypeScript that Node runs directly, so there is no build step except the UI.

To work on the UI with hot reload, run Vite and the app side by side, with one port for the app's server:

```sh
STRAND_COCKPIT_PORT=4790 npm run dev:ui                                               # Vite on 127.0.0.1:5173
STRAND_COCKPIT_PORT=4790 STRAND_UI_DEV_URL=http://127.0.0.1:5173 npm run app
```

The app loads the page from Vite and sets the key cookie on Vite's origin. Vite proxies `/api` and the terminal WebSocket to the app's server and rewrites `Host` and `Origin` to the server's, so the server's checks do not change. A packaged app ignores `STRAND_UI_DEV_URL`. `npm run test:dev-ui` checks this end to end against the demo workspace.

`npm run app` runs beside an installed Strand. An unpacked build uses its own Electron profile (`strand-desktop-dev`) and starts its cockpit with `STRAND_DEV=1`. That cockpit keeps its work queue and session host in `dev/` under the strand config folder. It reads the same `config.json` and tracker, so it shows your real beads. Sessions you start there run in the dev host, apart from the installed app's (`stateDir` in `src/core/config.ts`, `hostDir` in `src/host/paths.ts`).

On Ubuntu with `kernel.apparmor_restrict_unprivileged_userns=1` (Ubuntu's default), the checkout's Electron needs an AppArmor profile, or Chromium refuses to start. Save this as `/etc/apparmor.d/strand-dev`, with the path to your checkout:

```
abi <abi/4.0>,
include <tunables/global>

profile "strand-dev" "/path/to/strand/node_modules/electron/dist/electron" flags=(unconfined) {
  userns,
  include if exists <local/strand-dev>
}
```

Then load it with `sudo apparmor_parser -r /etc/apparmor.d/strand-dev`. It survives `npm install`. Setting `chrome-sandbox` to root and mode 4755 also works, but `npm install` resets it.

To try changes against throwaway data, run `npm run app:demo`: the app from this checkout on a fresh demo workspace in `.demo/`, beside any installed Strand.

To set up the full workflow on your machine from this checkout (config and tracker), run the installer: `installer/install.sh` or `installer\install.ps1`.

## Tests

```sh
npm test             # every test; integration tests skip when bd or but are missing
npm run typecheck
```

If `BEADS_DIR` is set in your environment, run `env -u BEADS_DIR -u BEADS_ACTOR npm test`, so no test can reach a real tracker. Tests never touch your real config, keychain or `~/.claude`; AGENTS.md explains the sandbox helpers.

Write the failing test first, see it fail, then implement.

```sh
npm run test:browser # build the UI, then scripts/e2e/detail.ts: the bead detail in the desktop app (Linux)
npm run test:files   # build the UI, then scripts/e2e/files.ts: the changed files as a tree, the diff and the terminal behind it in the desktop app (Linux)
npm run test:drawer  # build the UI, then scripts/e2e/drawer.ts: the bead drawer on every page in the desktop app (Linux)
npm run test:sort    # build the UI, then scripts/e2e/sort.ts: every table sorted by each of its headings in the desktop app (Linux)
npm run test:progress # build the UI, then scripts/e2e/progress.ts: the percent on epics and milestones in the desktop app (Linux)
npm run test:window  # build the UI, then scripts/e2e/window.ts: the desktop app fills its window, whatever is open (Linux)
npm run test:chats   # build the UI, then scripts/e2e/chats.ts: manager chats in the desktop app (Linux)
```

`scripts/e2e/detail.ts` launches the app from this checkout through Playwright in a sandbox (`scripts/e2e/sandbox.ts`: its own home, strand config, Electron profile, seeded demo workspace and a stand-in `claude`), at 1280x800. It checks the bead detail's scroll bars, tabs, Markdown, relation chips and diff. `scripts/e2e/files.ts` checks the changed files: the tree in the details, the code in the Diff tab, by pointer and keyboard, with as many files as are shown, and a live terminal behind it. `scripts/e2e/chats.ts` works the same way and checks manager chats: start, stop, resume and release. `scripts/e2e/drawer.ts` checks the bead drawer on every page: scroll, a live terminal across pages, back, forward and reload, and an unsaved edit. `scripts/e2e/sort.ts` presses every heading of every table in both directions, by pointer and keyboard, and checks the order, a live update and a reload. `scripts/e2e/progress.ts` reads the percent of epics and milestones, in the list and the open item, with filters on and off and in the three themes. `scripts/e2e/window.ts` checks that the app fills its window and the document never scrolls, with each chat, page and state of the drawer; every layout check uses the same measure, `windowFit` in `scripts/e2e/sandbox.ts`. Each needs a display, `bd` and `git`. Set `STRAND_E2E_SHOTS` to a folder to keep its screenshots. `npm test` stays browser-free.

## Package the app

```sh
npm run package      # build the UI, fetch the pinned tools into vendor/, then the unpacked app in release/
node scripts/fetch-vendor.ts [linux-x64|win-x64]   # only the bundled Node, bd and git
```

`vendor/manifest.json` pins the version, URL and SHA256 of each bundled tool per platform. A SHA256 mismatch stops the fetch.

## Pull requests

Keep each commit to one change, with a message that says what changed and why. Run the tests and the typecheck before you open a PR. CI runs both.

## Make a release

Maintainers only.

1. Set `version` in `package.json` on main, then tag that commit `v<version>` and push the tag.
2. Wait for the Release workflow to finish. It builds the Windows installer, the `.deb` and the AppImage, then `SHA256SUMS` and its signature `SHA256SUMS.asc`, and attaches them with the update feed (`latest.yml`, `latest-linux.yml`, the installer's `.blockmap`) to a draft release.
3. Check the draft: download its assets, check them against `SHA256SUMS` and its signature, and install each one by hand. Installed copies do not see a draft.
4. Publish the draft. From then on, installed copies pick it up at their next check.

Release notes belong on the GitHub Release.
