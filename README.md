# t3-keep-awake

Keep your Linux PC awake while local T3 Code agents work. Normal sleep resumes
when the work finishes. Runs as a systemd user service and starts with your user
session.

Requires **native Linux, Node.js 24+, systemd/logind, and a running local T3 Code
server using protocol 2**. WSL is unsupported. DMS is only needed for the optional
status indicator.

## Install

Run as your normal user, without sudo:

```sh
npx --yes \
  --package=https://github.com/ecruzolivera/t3-keep-awake/releases/download/v0.6.0/t3-keep-awake-0.6.0.tgz \
  t3-keep-awake install
```

The installer detects local T3, saves the app outside the npx cache, and guides
you through pairing. In **T3 Settings → Authorized clients**, create a pairing
code granting only **Orchestration → Read** (`orchestration:read`). Paste the code
when prompted; input is hidden. This adds a local authorized client, not a T3
Connect machine slot. The grant also permits conversation access, but this app
only reads activity metadata.

Confirm the final prompt to enable and start the service. The installer checks
T3 connectivity and shows the startup journal. If connection is not confirmed
within five seconds, it reports failure and leaves the service enabled to retry.
Declining leaves a fresh installation stopped or an existing service unchanged.
Use `install --yes` to start or restart the service without the prompt.

The CLI is installed at `~/.local/bin/t3-keep-awake`. If that directory is not in
your PATH, use the full path or add it to your PATH.

To update, use the install command from a newer [GitHub release](https://github.com/ecruzolivera/t3-keep-awake/releases).
Pairing and configuration are preserved; confirm the prompt to restart onto the
new version. Rerun installation if you move or replace your Node.js installation.

## What keeps the PC awake

The companion monitors all threads in one selected local T3 environment.

| Activity | Keeps awake |
| --- | --- |
| Running turns and observable local subagents | Yes |
| Awaited background processes, including after the parent turn finishes | Yes |
| Waiting only for input, approval, another thread, or a future schedule | No |
| PR watchers and unawaited dev servers | No |

Other local work continues to hold the inhibitor while one thread waits.
Remote work is excluded where T3 identifies it. T3 does not expose every kind of
activity: anonymous remote subagents can look local, and an awaited dev server
can look like a finite process. See [protocol and detection limits](docs/protocol.md).

With the DMS plugin installed, active local work also pauses DMS idle timers,
keeping an unlocked screen from automatically locking or turning off. Without
the plugin, screen locking and display sleep continue normally. The sleep inhibitor **can
also block manual or lid-triggered suspend**, and may interfere with emergency
suspend if the power manager honors it. No power settings are changed. Stop the
companion before intentionally suspending:

```sh
systemctl --user stop t3-keep-awake.service
```

Resume monitoring with:

```sh
systemctl --user start t3-keep-awake.service
```

## Status and troubleshooting

```sh
t3-keep-awake status
t3-keep-awake diagnose
journalctl --user -u t3-keep-awake.service -f
systemd-inhibit --list --no-pager
```

While work runs, status should show `running: true`, `connected: true`, and
`held: true`. An idle companion normally reports `held: false`. The inhibitor
list should contain a `t3-keep-awake` entry only while the lock is held.
`stale: true` means the status is over five seconds old: the companion is stopped
or cannot write its status file, so trust the inhibitor list and journal instead.

Temporary connection failures retry with a default 1–30 second backoff. A held
lock is released after the disconnect grace period, which defaults to 30 seconds.
The pairing renews itself while the companion runs. If T3 changes port, the
companion stays stopped for more than 30 days, or an older non-renewing pairing
expires, rerun the installer. Authentication or
protocol failures require repair before restarting; they do not retry forever.
After a T3 upgrade, check connectivity and consult the [compatibility notes](docs/protocol.md).

Private configuration and credentials are stored in
`~/.config/t3-keep-awake/`, diagnostics in `~/.local/state/t3-keep-awake/`, and
installed releases in `~/.local/share/t3-keep-awake/`. These respect the
corresponding XDG directory overrides. The configuration file supports
`disconnectGraceMs`, `reconnectMinMs`, and `reconnectMaxMs`.

## DMS status indicator

With **DankMaterialShell 1.6+** running, add the badge to DankBar:

```sh
t3-keep-awake install-indicator
```

Click the badge for activity counts and sleep-protection status.

While local work runs, the plugin pauses DMS idle timers.
Full idle timeouts restart when work stops, the companion disconnects, or its
status becomes stale (after five seconds). Input alerts do not interrupt this
while other work continues. Observe mode does not pause timers. Already locked
sessions and powered-off displays are left alone.

The plugin temporarily overrides DMS's idle monitoring switch and restores its
previous value or binding on release, including when the plugin is unloaded.

| Badge | Meaning |
| --- | --- |
| Yellow fill | Working; takes priority over completed and idle threads |
| Red fill | Input needed, a failed thread, or work without sleep protection |
| Green fill | Completed work |
| Green outline | All counted threads idle |
| Gray outline | No counted threads, disconnected, stopped, stale status, or observe mode |

Activity priority is red (failure/input needed), yellow (working), green fill
(completed), then green outline (all idle).

Any unanswered question or approval request makes the badge red, including
nonblocking questions while work continues. Settled, archived, and deleted
threads are excluded from input alerts. A thread can count as both working and
waiting for you; sleep protection follows running work independently of alerts.

The indicator reads the companion's local status; no additional pairing is
needed. Reinstalling preserves its bar position. The original bar settings are
backed up at `~/.config/DankMaterialShell/settings.json.before-t3-indicator`.

## Uninstall

If using the indicator, disable **T3 Code Status** in DMS Settings → Plugins and
remove its widget in DankBar settings. Its files are under
`~/.config/DankMaterialShell/plugins/t3-keep-awake/`.

Remove the companion:

```sh
systemctl --user disable --now t3-keep-awake.service
rm -- "${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user/t3-keep-awake.service"
systemctl --user daemon-reload
rm -- "$HOME/.local/bin/t3-keep-awake"
rm -r -- "${XDG_DATA_HOME:-$HOME/.local/share}/t3-keep-awake"
```

Revoke its authorized client in T3. Saved configuration, credentials, and
status files remain in the directories listed above; remove them if no longer
needed. Check that no `t3-keep-awake` lock remains in the inhibitor list.

## Development and releases

```sh
npm run check
npm pack
```

Tests use simulated T3 and system boundaries; they do not acquire real sleep
inhibitors or alter your service. Quickshell monitor tests run headlessly when
Quickshell is installed.

To release, update the version in `package.json` and this README, push to
`master`, then run:

```sh
gh workflow run release.yml --ref master --repo ecruzolivera/t3-keep-awake
```

A matching `vVERSION` tag also triggers the workflow. It runs checks, packages the
app, smoke-tests the packaged CLI through npx, and publishes the tarball and
`SHA256SUMS` to GitHub Releases. Existing releases are not overwritten.

See the [protocol notes](docs/protocol.md) and
[suspend-inhibition research](docs/suspend-inhibition-research.md) for technical details.
