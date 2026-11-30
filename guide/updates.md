# Updates

From 0.1.1 the desktop app updates itself. 0.1.0 cannot: install 0.1.1 or later by hand.

## When it checks

A packaged app checks the latest published release on github.com 30 seconds after it starts, then every 6 hours. When a newer version exists, it downloads it in the background.

## How a download is checked

Before it marks a download for install, the app checks `SHA256SUMS.asc` against the release key built into the app, then checks the download against `SHA256SUMS`. A download that fails either check is deleted.

## When it installs

The update installs when you quit Strand, or when you choose **Help > Restart to Update**, which shows once a verified update is ready. It asks first if a Claude Code session is running. Strand never restarts by itself, so a live session is never cut off.

On a `.deb` install the update asks for your password (polkit) when you quit. Cancel it and the old version stays; the next quit asks again.

## What it sends

The check sends your IP address and a user agent to github.com, and nothing else. Set `STRAND_NO_UPDATE=1` to turn it off.
