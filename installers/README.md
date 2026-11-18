# Installers

Install PointillViz from this folder, once the repository is on your computer
(cloned with git, or downloaded as a ZIP and unpacked). The installer sets up
the PointillViz folder it is in, where it is: keep that folder where you want
PointillViz to live.

| Computer | Install |
|---|---|
| macOS 13 or newer | Open `PointillViz-Installer.dmg`, then double-click **Install PointillViz** |
| Linux, 64-bit (glibc 2.28 or newer) | `bash install.sh` |

A Terminal window shows each step. The installer adds pixi when it is missing,
downloads what PointillViz needs (about 500 MB; the first time takes 5 to 15
minutes), and adds a **PointillViz** app: in Applications on a Mac, in the
applications menu on Linux. Opening it starts PointillViz and shows it in the
browser; the power button at the top left of the page stops it.

If macOS says it cannot verify **Install PointillViz**, open
**System Settings › Privacy & Security** and click **Open Anyway**, then
double-click it again.

To update PointillViz, update this folder (`git pull`, or a new ZIP).
`bash install.sh --uninstall` removes the app and keeps the folder, with your
datasets. More: [installation guide](https://docs.pointillviz.com/installation/).
