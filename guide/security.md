# Security

The cockpit runs Claude Code sessions with your account, so it guards the way in. These rules are implemented in `src/cockpit/` and checked by its tests.

## The server

- It listens on `127.0.0.1` only.
- Every request needs the per-launch key: 32 random bytes, compared in constant time. The desktop app makes it, runs the server in its own process and sets the key as a cookie in memory: it is never written to a file, a command line or a URL. A key in a URL (`?key=...`) is not accepted. The cookie is `HttpOnly` and `SameSite=Strict`.
- It checks the Host and Origin of every request, the terminal WebSocket included, against an allow-list, and refuses anything not on it.
- It sends anti-framing headers, so another page cannot embed the cockpit.
- Served HTML and SVG artefacts carry `Content-Security-Policy: sandbox`, so they cannot run script against the cockpit.

## The terminal

The terminal endpoint runs only `strand work <id>` for a validated bead id, with `--session-id <uuid>` (made by the server, never taken from the request, plus `--specify`) or `--resume <uuid>`, in the bead's repo folder. Nothing else from a request reaches a command line.

The terminals run in a session host, a detached process. It listens on a Unix socket in a user-only folder (Linux, macOS) or a named pipe (Windows), with no TCP port. On Windows the pipe name is global and the pipe's default access lets other local users connect: the key handshake is what keeps them out. Each connection first proves the per-launch key kept in the user-only `host.json`, both ways, so a process that took the pipe name first learns nothing and one without the key gets nothing. The host runs only `strand work`.

## Claude permission mode

The `claudePermissionMode` setting ([configuration](configuration.md)) sets Claude Code's permission mode for the sessions `strand work` starts. It comes from the config file or the environment only, never from a bead or a request.

Strand's hooks run in every mode, so the workflow rules still hold: no file edits before the spec is approved, a branch before Build, no bead id in a commit. They do not guard anything else.

`bypassPermissions` turns off Claude Code's permission prompts. Claude then runs any command, edits any file the session's user can write and fetches any address without asking. Use it only for repos and machines where that is acceptable. `acceptEdits` and `auto` keep more checks in place.

## Opening files and links

Only `http` and `https` links open, and only allow-listed artefact types open in your default app.

## The desktop app

The window loads only the local cockpit's own origin. Navigation elsewhere and new windows are refused, and `http` and `https` links open in your default browser instead. Every browser permission is denied except writing to the clipboard, which the terminal's copy uses. Updates are checked against the release key built into the app before they install ([updates](updates.md)).

## Usage metrics

bd sends anonymous usage metrics by default. Strand turns them off for every bd it runs, its own calls and the bd a Claude session runs, by setting `BD_DISABLE_METRICS=1`. A bd you run yourself, outside a Strand session, follows your own bd config: `bd metrics` shows whether it sends them.
