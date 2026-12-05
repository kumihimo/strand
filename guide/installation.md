# Installation

Strand ships as a desktop app for x64 Windows and Linux. Each release on the [Releases page](https://github.com/kumihimo/strand/releases) has:

| File | What it is |
| --- | --- |
| `Strand-Setup-<version>.exe` | Windows installer |
| `strand_<version>_amd64.deb` | Linux package for Debian and Ubuntu |
| `Strand-<version>.AppImage` | Linux AppImage |
| `SHA256SUMS`, `SHA256SUMS.asc` | checksums of every file, and their signature |
| `latest.yml`, `latest-linux.yml`, `*.blockmap` | the update feed the app reads |

The app carries its own Node, Beads and Git, and the Claude Code plugin, which it loads into each session it starts. To use the full workflow you also need Claude Code and GitButler. See [getting started](getting-started.md).

## Verify a download

Check every download before you install it. Import the release key (`RELEASE-KEY.asc`, in the repo root), check the signature on the checksum list, then check the files against it:

```sh
gpg --import RELEASE-KEY.asc
gpg --verify SHA256SUMS.asc SHA256SUMS
sha256sum -c --ignore-missing SHA256SUMS
```

`gpg --verify` must report a good signature from the release key, `Strand release signing`, with this fingerprint:

```
9B0B 04DF 2033 A161 CFAA  EA62 9CAF 8A0C E880 3C2C
```

On Windows, `Get-FileHash Strand-Setup-<version>.exe` gives the SHA-256 to compare with the line in `SHA256SUMS`.

## Windows

Run `Strand-Setup-<version>.exe`. It installs the Visual C++ runtime too when it is missing.

The installer is not code-signed yet, so Windows SmartScreen shows "Windows protected your PC". Check the download against `SHA256SUMS` first, then choose **More info** and **Run anyway**.

## Linux

Use the `.deb` on Ubuntu 23.10 and later:

```sh
sudo apt install ./strand_<version>_amd64.deb
```

It installs an AppArmor profile, so Electron's sandbox works under Ubuntu's default `kernel.apparmor_restrict_unprivileged_userns=1`. The AppImage cannot set that up, so on those Ubuntu versions it stops at start-up.

The AppImage suits other distributions. Make it executable and run it:

```sh
chmod +x Strand-<version>.AppImage
./Strand-<version>.AppImage
```

An unpacked build (from `npm run package`, see [CONTRIBUTING](../CONTRIBUTING.md)) needs its `chrome-sandbox` helper owned by root with mode 4755 on Ubuntu 24.04 and later, or Chromium refuses to start:

```sh
sudo chown root:root chrome-sandbox && sudo chmod 4755 chrome-sandbox
```

For `npm run app` from a checkout, an AppArmor profile at `/etc/apparmor.d/strand-dev` that grants `userns` to the checkout's `node_modules/electron/dist/electron` does the same job, and it survives `npm install`. [CONTRIBUTING](../CONTRIBUTING.md#build-from-source) gives the profile. The checkout's app runs beside an installed Strand, with its own profile folder (`strand-desktop-dev`), port and session host.

## Updates

From 0.1.1 the app updates itself and checks each update the same way. See [updates](updates.md).
