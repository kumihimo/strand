# Security

The cockpit runs Claude Code sessions with your account, so it guards the way in. These rules are implemented in `src/cockpit/` and checked by its tests.

## The server

- It listens on `127.0.0.1` only.
- Every request needs the per-launch key: 32 random bytes, compared in constant time. The desktop app receives it from the server over IPC and sets it as a cookie. In a browser tab it arrives in the link (`?key=...`). The cookie is `HttpOnly` and `SameSite=Strict`.
- While the server runs, the key is also kept in a key file readable only by you, so a second `strand cockpit` can find the running server instead of starting another one.
- It checks the Host and Origin of every request, the terminal WebSocket included, against an allow-list, and refuses anything not on it.
- It sends anti-framing headers, so another page cannot embed the cockpit.
- Served HTML and SVG artefacts carry `Content-Security-Policy: sandbox`, so they cannot run script against the cockpit.

## The terminal

The terminal endpoint runs only `strand work <id>` for a validated bead id, with `--session-id <uuid>` (made by the server, never taken from the request, plus `--specify`) or `--resume <uuid>`, in the bead's repo folder. Nothing else from a request reaches a command line.

## Opening files and links

Only `http` and `https` links open, and only allow-listed artefact types open in your default app.

## The desktop app

The window loads only the local cockpit's own origin. Navigation elsewhere and new windows are refused, and `http` and `https` links open in your default browser instead. Every browser permission is denied except writing to the clipboard, which the terminal's copy uses. Updates are checked against the release key built into the app before they install ([updates](updates.md)).
