# Updates

From 0.1.1 the desktop app updates itself. 0.1.0 cannot: install 0.1.1 or later by hand.

## When it checks

A packaged app checks the latest published release on github.com 30 seconds after it starts, then every 6 hours. When a newer version exists, it downloads it in the background.

## How a download is checked

Before it marks a download for install, the app checks `SHA256SUMS.asc` against the release key built into the app, then checks the download against `SHA256SUMS`. A download that fails either check is deleted.

## When it installs

The update installs when you quit Strand, or when you choose **Help > Restart to Update**, which shows once a verified update is ready. It asks first if a Claude Code session is running. Strand never restarts by itself, so a live session is never cut off.

Sessions keep running through an update. The session host runs from its own copy of the app for its version, under your local data folder (`strand/host/<version>`), so the installer can replace the app while sessions run. The first session after an update makes that copy, a few hundred MB, and the bead shows **Preparing sessions…** until it is done. The new version lists the old version's sessions read-only; the Sessions menu says so and offers **End host**. Once no host runs from the old copy, the app deletes it.

On a `.deb` install the update asks for your password (polkit) when you quit. Cancel it and the old version stays; the next quit asks again.

## What it sends

The check sends your IP address and a user agent to github.com, and nothing else. Set `STRAND_NO_UPDATE=1` to turn it off.
