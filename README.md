# Corelume

A light system monitor for Windows. Processor, graphics card, memory, disks and network
on one dashboard, plus small widgets pinned to your desktop.

![Corelume overview (demo data)](docs/overview.png)

## What it shows

Each page opens with one sentence on what its component is doing and whether anything holds
it back, coloured only when something needs a look.

- **Overview**: one row per component with that sentence, two figures and the last 2 minutes;
  the busiest programs; and the readings you choose to add.
- **Processor**: load, clock and temperature per core, power, and whether it is held back by
  its power limit or by heat, and for how long. Every program, sortable.
- **Graphics card**: what it is doing (gaming, video, compute), load, temperature against its
  limit, power, clocks, video memory, and what held it back. The programs using it.
- **Memory**: whether you are short of memory, and where all of it goes, including what Task
  Manager leaves out (compressed memory, Windows itself, drivers). Programs that keep growing.
- **Disks**: each drive with its model, type and Windows' health status, how busy it is, and
  its free space drawn to scale. Which programs read and write the drives.
- **Network**: the path from this PC to the router, errors and dropped packets, a link
  running slower than usual, and the programs holding connections.
- **Widgets** on your desktop, behind your windows, about 30 kinds in one to three sizes:
  - **Whole PC**: health on one line, a card per component, and any reading of the Overview.
    Temperatures and power side by side, recent alerts with how long they lasted, uptime and the
    battery.
  - **Programs**: the top programs of each component, or one table of all of them.
  - **Processor**: each core by load or temperature, each thread, boost, power and voltage.
  - **Graphics card**: what limits a game or a stream, its engines, clocks and fan, power limit.
  - **Memory**: where it goes, the commit limit and page file, and the modules.
  - **Disks**: free space (all, internal or removable drives), how busy each drive is, reads
    and writes, and drive health. The drive lists show 2, up to 5 or all of them (growing with
    the drives), in the order you choose.
  - **Network**: traffic, adapters, addresses, data used and the Wi-Fi signal.

  The Widgets page arranges them as on your desktop, in as many columns or rows as you like,
  puts the block on a spot of the screen or anywhere you drag it, sets how see-through they are,
  and starts from presets. A click on a widget opens its page. Program lists and the Wi-Fi are
  read every 3 s, drive health every minute, and only while a widget shows them.

## Requirements

- Windows 11, 64-bit. Windows 10 should work but has not been tested.
- CPU temperatures and power need an Intel processor. Everything else works on any PC.
- Graphics details need an NVIDIA graphics card.
- The Wi-Fi widget needs "Let desktop apps access your location" on (Settings, Privacy and
  security, Location): since Windows 11 24H2, Windows shares Wi-Fi details only then.

## Install

1. Download `Corelume_1.3.1_x64-setup.exe` from the [latest release](../../releases/latest).
2. Run it and accept the administrator prompt.

   The installer is not signed, so Windows SmartScreen may warn you: choose
   **More info**, then **Run anyway**.

The installer also:

- installs the [PawnIO](https://github.com/namazso/PawnIO) driver if it is missing. Corelume uses it to read
  CPU temperatures and power, and only reads.
- sets up Corelume's sensor helper, which reads the CPU sensors and which programs use the
  drives. Windows keeps these for administrators, so the helper runs with administrator rights
  without asking you each time. Corelume itself runs as you, so other programs (window
  managers, Stream Deck, Windows snapping) can move and size its window.
- starts Corelume with Windows. You can turn that off in Corelume's **Settings**.

Closing the window keeps Corelume running next to the clock. To quit, right-click its icon
there and choose **Quit Corelume**.

## Update

In Corelume, open **Settings** and choose **Check for updates**, under **About**. When a
newer version is out, **Download and install** downloads its setup and the setup's signature
from GitHub, and starts the setup only if it is signed with the Corelume release key, whose
public half is built into Corelume. A release changed by anyone without that key is refused,
even on GitHub. Corelume closes while the setup runs.

Or by hand:

1. Quit Corelume: right-click its icon next to the clock, then **Quit Corelume**.
2. Download the new setup from the [latest release](../../releases/latest) and run it.

Either way, it replaces the old version and keeps your settings.

## Discord

New versions of Corelume are announced on the [OliMatthDev Discord server](https://discord.gg/UGNhaHZfGu).
Pick Corelume in **Channels & Roles** to be pinged when one comes out. Bugs and ideas go in
Corelume's **feedback** forum there.

## Resource use

Measured with version 1.0.0. Since 1.1.0, the Overview also reads the running programs every
3 seconds while it is open, which these figures do not include yet. Memory counts Corelume and the Microsoft Edge WebView2
processes that draw its window and widgets (Task Manager can list them apart from
Corelume, under **WebView2 Manager**). Processor is the share of the whole processor.

| Corelume is…                              | Task Manager shows | Memory reserved | Processor |
| ----------------------------------------- | -----------------: | --------------: | --------: |
| open                                      |             129 MB |          247 MB |    0.05 % |
| minimised                                 |             125 MB |          250 MB |    0.04 % |
| closed, only its icon next to the clock   |              28 MB |           38 MB |  < 0.01 % |
| open, with the 5 widgets on the desktop   |             228 MB |          403 MB |    0.15 % |
| closed, with the 5 widgets on the desktop |             194 MB |          336 MB |    0.06 % |

- **Task Manager shows** the memory in use right now, as in its Memory column.
- **Memory reserved** is all the memory these processes have set aside, including the
  parts Windows has compressed or moved to disk while they are not needed.

Each figure is an average over 30 seconds, taken 20 seconds after the change. Windows
keeps shrinking the memory of an app left idle, so Task Manager's figures go down further
over time: with the 5 widgets and the window closed, about 145 MB after a while.

Since 1.2.0 the widgets share one window: a first measurement on the same PC with six widgets and
the window closed gives 221 MB reserved and 0.02 % of the processor, against 336 MB and
0.06 % for five widgets in 1.0.0.

Corelume reads your PC's sensors locally and sends nothing over the network. It goes online
only when you click **Check for updates**, to ask GitHub for the latest release and download it.

## Development

After cloning, turn on the hook that runs `cargo test` before each push and cancels the
push if a test fails:

```sh
git config core.hooksPath .githooks
```

### Publishing a release

Setups are signed with the owner's release key, an ECDSA P-256 key kept outside the
repository. Corelume embeds its public half, [src-tauri/release-key.pub](src-tauri/release-key.pub),
and installs an update only if its setup carries a valid signature. This is not a code signing
certificate: Windows SmartScreen still warns when you download the setup yourself.

Raise the version in `src-tauri/Cargo.toml`, `src-tauri/tauri.conf.json`, `src-tauri/Cargo.lock`
and the setup name in [Install](#install), and merge. Then, from an up-to-date `main`, with the
release notes in a Markdown file outside the repository:

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\release.ps1 -Pfx <key file> -Notes <notes file>
```

The same script, with the same steps, publishes ShojiScreens and deskfolds releases. It builds
the setup without the paths of your PC and stops if `corelume.exe` still holds one. It signs the
setup (`scripts\sign-release.ps1`). Then, on GitHub, it tags `v<version>`, publishes the release
with `Corelume_<version>_x64-setup.exe`, its `.sig` and the PawnIO source archives, and keeps the
released commit as the branch `release/<version>`. Nothing is pushed from your PC: the commit
already passed the pre-push tests on its way to `main`. `-DryRun` builds, checks and signs
without publishing.

## License

Corelume is under the [MIT License](LICENSE).

The installer includes the PawnIO driver setup (GPL-2.0) and its IntelMSR module
(LGPL-2.1), unmodified, from their author: see [vendor/pawnio](vendor/pawnio/README.md).
Their source code is attached to each release.
