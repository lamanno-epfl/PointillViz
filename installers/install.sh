#!/bin/bash
# PointillViz installer for macOS and Linux.
#
# Installs pixi when it is missing, downloads PointillViz, builds its
# environment and adds a PointillViz app: in Applications on a Mac, in the
# applications menu on Linux. Opening that app starts PointillViz on this
# computer when it is not running yet, and shows it in the browser.
#
#   bash install.sh               install, or update an installation it made
#   bash install.sh --uninstall   remove the app; PointillViz's folder stays
#   bash install.sh --help
#
# The macOS disk image carries this same file as "Install PointillViz.command".
# Run from inside a PointillViz folder (its installers/ folder, in a clone or an
# unpacked ZIP of the repository, whatever that folder is called), it sets that
# folder up where it is. A "PointillViz" folder handed out with the installer is
# copied into place instead of downloading PointillViz: one next to this script,
# or one or two folders up. Opened from the disk image on a Mac, both are looked
# for from the image file.
# Nothing here needs administrator rights. Every step can be run again: an
# interrupted installation continues where it stopped.
#
# Settings, as environment variables:
#   POINTILLVIZ_DIR      where PointillViz goes            (~/PointillViz, or the folder it is run from)
#   POINTILLVIZ_REPO     the git repository to download    (GitHub, lamanno-epfl/PointillViz)
#   POINTILLVIZ_BRANCH   its branch                        (main)
#   POINTILLVIZ_PORT     the first port the app tries      (8090)
#   POINTILLVIZ_NO_OPEN  set to 1: do not open PointillViz at the end
#
# Written for the bash 3.2 that macOS ships, and for BSD and GNU tools alike.

PV_INSTALLER_VERSION="1.3.0"
PV_REPO="${POINTILLVIZ_REPO:-https://github.com/lamanno-epfl/PointillViz.git}"
PV_BRANCH="${POINTILLVIZ_BRANCH:-main}"
PV_DIR="${POINTILLVIZ_DIR:-$HOME/PointillViz}"
PV_PORT="${POINTILLVIZ_PORT:-8090}"
PV_MIN_PIXI="0.68.0"          # pixi.lock is format 7, which pixi reads from 0.68 on
PV_MIN_MACOS=13               # pixi.lock's macOS packages need macOS 13 (__osx=13.0)
PV_MIN_GLIBC="2.28"           # and its Linux packages glibc 2.28 (__glibc=2.28)
PV_MIN_FREE_KB=3145728        # 3 GB: the environment (about 1.5 GB) plus pixi's package cache
PV_BUNDLE_ID="com.pointillviz.PointillViz"

LOG=/dev/null
CHILD=
LOCK_DIR=

# ---------------------------------------------------------------- output ---

ui_init() {
  IS_TTY=0
  [ -t 1 ] && IS_TTY=1
  B="" D="" R="" G="" Y="" N=""
  if [ "$IS_TTY" = 1 ] && [ "${TERM:-dumb}" != dumb ] && [ -z "${NO_COLOR:-}" ]; then
    B=$(printf '\033[1m') D=$(printf '\033[2m') R=$(printf '\033[31m')
    G=$(printf '\033[32m') Y=$(printf '\033[33m') N=$(printf '\033[0m')
  fi
  case "${LC_ALL:-${LC_CTYPE:-${LANG:-}}}" in
    *UTF-8*|*utf-8*|*UTF8*|*utf8*)
      MARK_OK="✓" MARK_BAD="✗" MARK_WARN="!"
      SPIN_FRAMES=("⠋" "⠙" "⠹" "⠸" "⠼" "⠴" "⠦" "⠧" "⠇" "⠏") ;;
    *)
      MARK_OK="ok" MARK_BAD="x" MARK_WARN="!"
      SPIN_FRAMES=("|" "/" "-" "\\") ;;
  esac
}

say()  { printf '%s\n' "$*"; }
log()  { printf '%s %s\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$*" >>"$LOG" 2>/dev/null; }
ok()   { printf '  %s%s%s %s\n' "$G" "$MARK_OK" "$N" "$*"; log "ok: $*"; }
warn() { printf '  %s%s%s %s\n' "$Y" "$MARK_WARN" "$N" "$*"; log "warning: $*"; }

die() {
  printf '\n  %s%s %s%s\n' "$R" "$MARK_BAD" "$*" "$N" >&2
  log "error: $*"
  if [ "$LOG" != /dev/null ]; then
    printf '\n  %sThe full log: %s%s\n' "$D" "$LOG" "$N" >&2
    printf '  Run the installer again to retry: it continues where it stopped.\n\n' >&2
  fi
  exit 1
}

# Shows the last lines of the log, for a step whose own output went there.
show_log_tail() {
  [ -f "$LOG" ] || return 0
  printf '\n  %sThe end of the log:%s\n' "$D" "$N" >&2
  tail -n "${1:-20}" "$LOG" | sed 's/^/    /' >&2
}

fmt_time() { printf '%d:%02d' $(($1 / 60)) $(($1 % 60)); }

# run_step LABEL COMMAND...: runs COMMAND with its output in the log. On a
# terminal, LABEL is shown with a spinner and the time so far.
run_step() {
  local label="$1" start i n rc
  shift
  log "run: $*"
  if [ "$IS_TTY" != 1 ]; then
    say "  ... $label"
    "$@" >>"$LOG" 2>&1 </dev/null
    return $?
  fi
  "$@" >>"$LOG" 2>&1 </dev/null &
  CHILD=$!
  start=$SECONDS i=0 n=${#SPIN_FRAMES[@]}
  while kill -0 "$CHILD" 2>/dev/null; do
    printf '\r  %s %s %s%s%s ' "${SPIN_FRAMES[$((i % n))]}" "$label" "$D" "$(fmt_time $((SECONDS - start)))" "$N"
    i=$((i + 1))
    sleep 0.2
  done
  wait "$CHILD"
  rc=$?
  CHILD=
  printf '\r\033[K'
  return "$rc"
}

# retry N COMMAND...: runs COMMAND up to N times, waiting a little longer each time.
retry() {
  local tries="$1" attempt=1
  shift
  while :; do
    "$@" && return 0
    [ "$attempt" -ge "$tries" ] && return 1
    log "attempt $attempt failed; trying again"
    sleep $((attempt * 5))
    attempt=$((attempt + 1))
  done
}

on_signal() {
  if [ -n "$CHILD" ]; then
    kill "$CHILD" 2>/dev/null
  fi
  printf '\n\n  Stopped. Run the installer again to continue where it stopped.\n\n' >&2
  log "interrupted"
  exit 130
}

on_exit() {
  [ -n "$LOCK_DIR" ] && rm -rf "$LOCK_DIR"
}

# ----------------------------------------------------------------- tools ---

have() { command -v "$1" >/dev/null 2>&1; }

# version_ge A B: whether dotted version A is at least B.
version_ge() {
  local a="$1" b="$2" x y
  while [ -n "$a$b" ]; do
    x=${a%%.*} y=${b%%.*}
    case "$a" in *.*) a=${a#*.} ;; *) a="" ;; esac
    case "$b" in *.*) b=${b#*.} ;; *) b="" ;; esac
    x=${x%%[!0-9]*} y=${y%%[!0-9]*}
    x=$((10#${x:-0})) y=$((10#${y:-0}))
    [ "$x" -gt "$y" ] && return 0
    [ "$x" -lt "$y" ] && return 1
  done
  return 0
}

# fetch URL FILE: downloads URL to FILE with curl or wget.
fetch() {
  if have curl; then
    curl -fsSL --retry 3 --connect-timeout 20 -o "$2" "$1"
  else
    wget -q -T 20 -t 3 -O "$2" "$1"
  fi
}

# reachable URL: whether URL answers at all.
reachable() {
  if have curl; then
    curl -fsS -o /dev/null --max-time 20 "$1" 2>>"$LOG"
  else
    wget -q -T 20 -t 1 -O /dev/null "$1" 2>>"$LOG"
  fi
}

# The free space, in KB, of the filesystem that holds PATH or its nearest existing parent.
free_kb() {
  local p="$1"
  while [ ! -d "$p" ]; do p=$(dirname "$p"); done
  df -Pk "$p" 2>/dev/null | awk 'NR == 2 { print $4 }'
}

# --------------------------------------------------------------- places ---

setup_paths() {
  case "$(uname -s)" in
    Darwin) PV_OS=mac ;;
    Linux) PV_OS=linux ;;
    *) die "This installer is for macOS and Linux. For Windows, see https://docs.pointillviz.com/installation/" ;;
  esac
  if [ "$PV_OS" = mac ]; then
    PV_SUPPORT="$HOME/Library/Application Support/PointillViz"
    PV_LOGS="$HOME/Library/Logs/PointillViz"
    PV_STATE="$PV_SUPPORT"
    # Two tools outside PATH. Found on PATH first, which lets a test stand in for them.
    PLISTBUDDY=$(command -v PlistBuddy 2>/dev/null || echo /usr/libexec/PlistBuddy)
    LSREGISTER=$(command -v lsregister 2>/dev/null ||
      echo /System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister)
  else
    PV_SUPPORT="${XDG_DATA_HOME:-$HOME/.local/share}/pointillviz"
    PV_LOGS="${XDG_STATE_HOME:-$HOME/.local/state}/pointillviz"
    PV_STATE="$PV_LOGS"
    PV_DESKTOP_FILE="${XDG_DATA_HOME:-$HOME/.local/share}/applications/pointillviz.desktop"
  fi
  case "$PV_DIR" in
    /*) ;;
    *) PV_DIR="$(pwd -P)/$PV_DIR" ;;
  esac
  # Files that came with this script: the app icon, next to it in the disk image.
  PV_ASSETS=""
  case "$0" in
    */*) [ -d "$(dirname "$0")/.assets" ] && PV_ASSETS="$(cd "$(dirname "$0")/.assets" && pwd -P)" ;;
  esac
  # Run from inside a PointillViz folder: that folder, where it is, unless
  # POINTILLVIZ_DIR names another (find_bundled).
  if [ -z "${POINTILLVIZ_DIR:-}" ] && find_bundled && [ "$PV_BUNDLED_INSIDE" = 1 ]; then
    PV_DIR="$PV_BUNDLED"
  fi
}

start_log() {
  mkdir -p "$PV_LOGS" 2>/dev/null || die "Cannot create $PV_LOGS."
  LOG="$PV_LOGS/install.log"
  if [ -f "$LOG" ] && [ "$(wc -c <"$LOG" | tr -d ' ')" -gt 5000000 ]; then
    mv -f "$LOG" "$LOG.old"
  fi
  {
    printf '\n==== PointillViz installer %s, %s\n' "$PV_INSTALLER_VERSION" "$(date '+%Y-%m-%d %H:%M:%S')"
    printf 'system: %s\n' "$(uname -a)"
    printf 'dir: %s\nrepo: %s (%s)\n' "$PV_DIR" "$PV_REPO" "$PV_BRANCH"
  } >>"$LOG"
}

take_lock() {
  mkdir -p "$PV_SUPPORT" 2>/dev/null || die "Cannot create $PV_SUPPORT."
  local lock="$PV_SUPPORT/install.lock" pid
  if ! mkdir "$lock" 2>/dev/null; then
    pid=$(cat "$lock/pid" 2>/dev/null)
    if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then
      die "Another PointillViz installer is running (process $pid). Wait for it to finish."
    fi
    rm -rf "$lock"
    mkdir "$lock" 2>/dev/null || die "Cannot create $lock."
  fi
  echo $$ >"$lock/pid"
  LOCK_DIR="$lock"
}

# ---------------------------------------------------------------- system ---

check_system() {
  local arch ver kb glibc
  arch=$(uname -m)
  if [ "$PV_OS" = mac ]; then
    ver=$(sw_vers -productVersion 2>/dev/null)
    if [ -n "$ver" ] && ! version_ge "$ver" "$PV_MIN_MACOS"; then
      die "PointillViz needs macOS $PV_MIN_MACOS (Ventura) or newer; this Mac has macOS $ver."
    fi
    # On Apple silicon, the arm64 pixi even when this shell runs under Rosetta.
    PIXI_ARCH_HINT=""
    if [ "$(sysctl -n hw.optional.arm64 2>/dev/null)" = 1 ]; then
      PIXI_ARCH_HINT=arm64
      MACHINE="macOS $ver, Apple silicon"
    else
      MACHINE="macOS $ver, Intel"
    fi
  else
    case "$arch" in
      x86_64|amd64) ;;
      *) die "PointillViz runs on 64-bit Intel or AMD Linux (x86_64); this computer is $arch." ;;
    esac
    glibc=$(getconf GNU_LIBC_VERSION 2>/dev/null | awk '{ print $2 }')
    if [ -z "$glibc" ]; then
      die "PointillViz needs a Linux with glibc $PV_MIN_GLIBC or newer (for example Ubuntu 20.04, Debian 10, RHEL 8)."
    fi
    if ! version_ge "$glibc" "$PV_MIN_GLIBC"; then
      die "PointillViz needs glibc $PV_MIN_GLIBC or newer; this Linux has $glibc."
    fi
    MACHINE="Linux $arch, glibc $glibc"
  fi
  if ! have curl && ! have wget; then
    die "This installer needs curl or wget to download. Install one of them first."
  fi
  kb=$(free_kb "$PV_DIR")
  if [ -n "$kb" ] && [ ! -d "$PV_DIR/.pixi/envs" ] && [ "$kb" -lt "$PV_MIN_FREE_KB" ]; then
    die "PointillViz needs about 3 GB of free disk space; $(dirname "$PV_DIR") has $((kb / 1024)) MB."
  fi
  if ! reachable "https://github.com"; then
    die "Cannot reach github.com. Check the internet connection (or the proxy settings) and try again."
  fi
  ok "Checked this computer: $MACHINE"
}

# ------------------------------------------------------------------ pixi ---

# pixi_ok PATH: whether PATH runs and is recent enough. Sets PIXI_SEEN_VERSION.
pixi_ok() {
  local v
  v=$("$1" --version 2>/dev/null </dev/null) || return 1
  v=${v##* }
  PIXI_SEEN_VERSION=$v
  version_ge "$v" "$PV_MIN_PIXI"
}

find_pixi() {
  local c
  OLD_PIXI=""
  for c in "${POINTILLVIZ_PIXI:-}" "$(command -v pixi 2>/dev/null)" \
           "${PIXI_HOME:-$HOME/.pixi}/bin/pixi" "$HOME/.pixi/bin/pixi"; do
    [ -n "$c" ] && [ -x "$c" ] || continue
    if pixi_ok "$c"; then
      PIXI="$c"
      return 0
    fi
    [ -z "$OLD_PIXI" ] && OLD_PIXI="$c" && OLD_PIXI_VERSION="${PIXI_SEEN_VERSION:-unknown}"
  done
  return 1
}

run_pixi_installer() {
  local script
  script=$(mktemp "${TMPDIR:-/tmp}/pixi-install.XXXXXX") || return 1
  if ! fetch "https://pixi.sh/install.sh" "$script"; then
    rm -f "$script"
    return 1
  fi
  if [ -n "${PIXI_ARCH_HINT:-}" ]; then
    PIXI_ARCH="$PIXI_ARCH_HINT" sh "$script"
  else
    sh "$script"
  fi
  local rc=$?
  rm -f "$script"
  return "$rc"
}

setup_pixi() {
  if find_pixi; then
    ok "pixi $PIXI_SEEN_VERSION is installed ($PIXI)"
    return
  fi
  if [ -n "$OLD_PIXI" ]; then
    log "pixi at $OLD_PIXI is $OLD_PIXI_VERSION; PointillViz needs $PV_MIN_PIXI or newer"
    if run_step "Updating pixi $OLD_PIXI_VERSION" "$OLD_PIXI" self-update && pixi_ok "$OLD_PIXI"; then
      PIXI="$OLD_PIXI"
      ok "Updated pixi to $PIXI_SEEN_VERSION ($PIXI)"
      return
    fi
    log "pixi self-update did not work; installing pixi with its installer"
  fi
  retry 3 run_step "Installing pixi" run_pixi_installer || {
    show_log_tail 15
    die "Could not install pixi. See https://pixi.sh for other ways to install it, then run this installer again."
  }
  PIXI="${PIXI_HOME:-$HOME/.pixi}/bin/pixi"
  pixi_ok "$PIXI" || die "pixi was installed in $(dirname "$PIXI") but does not run there."
  ok "Installed pixi $PIXI_SEEN_VERSION ($PIXI; new terminals have the pixi command)"
}

# ------------------------------------------------------------------- git ---

# git from the system when it works without prompting; otherwise git from
# conda-forge through pixi. On a Mac without the Command Line Tools,
# /usr/bin/git opens an installation dialog instead of running.
pick_git() {
  local g
  GIT=""
  if [ "${POINTILLVIZ_GIT:-}" != pixi ]; then
    g=$(command -v git 2>/dev/null)
    if [ -n "$g" ]; then
      if [ "$PV_OS" = mac ] && [ "$g" = /usr/bin/git ] && ! xcode-select -p >/dev/null 2>&1; then
        g=""
      fi
      if [ -n "$g" ] && "$g" --version >/dev/null 2>&1 </dev/null; then
        GIT="$g"
      fi
    fi
  fi
  log "git: ${GIT:-pixi exec git}"
}

git_() {
  if [ -n "$GIT" ]; then
    "$GIT" "$@"
  else
    "$PIXI" exec --spec git -- git "$@"
  fi
}

# A git repository that never asks for a password: a wrong address fails at once.
export GIT_TERMINAL_PROMPT=0

# ---------------------------------------------------------------- source ---

is_pointillviz_dir() {
  [ -f "$1/pixi.toml" ] && [ -f "$1/backend/serve.py" ] && grep -q '^name = "pointillviz"' "$1/pixi.toml"
}

clone_once() {
  rm -rf "$PV_DIR.download"
  git_ clone --depth 1 --branch "$PV_BRANCH" "$PV_REPO" "$PV_DIR.download"
}

# PointillViz without downloading it (PV_BUNDLED): the PointillViz folder this
# script is in, as its installers/ folder is, whatever that folder is called
# (PV_BUNDLED_INSIDE=1), else a "PointillViz" folder handed out next to it;
# looked for where this script is, then one and two folders up. Opened from the
# disk image on a Mac, the search starts next to the image file. Only when this
# script is a file: `curl ... | bash` has none.
find_bundled() {
  local here img d
  PV_BUNDLED=""
  PV_BUNDLED_INSIDE=0
  case "$0" in
    */*) ;;
    *) [ -f "$0" ] || return 1 ;;
  esac
  here="$(cd "$(dirname "$0")" 2>/dev/null && pwd -P)" || return 1
  if [ "$PV_OS" = mac ] && have hdiutil; then
    # The image whose volume holds this script: its image-path, then its
    # devices, the last field of a device line being where it is mounted.
    img=$(hdiutil info 2>/dev/null | awk -v vol="$here" '
      /^image-path[ \t]*:/ { img = $0; sub(/^image-path[ \t]*:[ \t]*/, "", img) }
      { line = $0; sub(/[ \t]+$/, "", line); n = length(line) - length(vol)
        if (img != "" && n > 0 && substr(line, n + 1) == vol && substr(line, n, 1) ~ /[ \t]/) { print img; exit } }')
    [ -n "$img" ] && here="$(dirname "$img")"
  fi
  for d in "$here" "$(dirname "$here")" "$(dirname "$(dirname "$here")")"; do
    if is_pointillviz_dir "$d"; then
      PV_BUNDLED="$(cd "$d" && pwd -P)"
      PV_BUNDLED_INSIDE=1
      return 0
    fi
    if is_pointillviz_dir "$d/PointillViz"; then
      PV_BUNDLED="$(cd "$d/PointillViz" && pwd -P)"
      return 0
    fi
  done
  return 1
}

copy_once() {
  rm -rf "$PV_DIR.download"
  cp -R "$PV_BUNDLED" "$PV_DIR.download"
}

update_once() {
  git_ -C "$PV_DIR" fetch --depth 1 origin "$PV_BRANCH" && git_ -C "$PV_DIR" reset --keep FETCH_HEAD
}

get_source() {
  local changed before after
  if [ -e "$PV_DIR" ] && [ ! -d "$PV_DIR" ]; then
    die "$PV_DIR exists and is not a folder. Move it, or choose another place: POINTILLVIZ_DIR=/some/folder"
  fi
  if [ -d "$PV_DIR" ] && [ -n "$(ls -A "$PV_DIR" 2>/dev/null)" ]; then
    is_pointillviz_dir "$PV_DIR" ||
      die "$PV_DIR already exists and is not PointillViz. Move it, or choose another place: POINTILLVIZ_DIR=/some/folder"
    if [ ! -f "$PV_DIR/.git/pointillviz-installer" ]; then
      ok "Using the PointillViz in $PV_DIR as it is (this installer did not download it)"
      return
    fi
    before=$(git_ -C "$PV_DIR" rev-parse --short HEAD 2>>"$LOG")
    changed=$(git_ -C "$PV_DIR" status --porcelain --untracked-files=no 2>>"$LOG")
    if [ -n "$changed" ]; then
      log "changed files: $changed"
      warn "Kept PointillViz $before as it is: some of its files were changed here (for example by a tool installed into PointillViz's environment)"
      return
    fi
    if ! retry 2 run_step "Checking for a newer PointillViz" update_once; then
      warn "Could not update PointillViz (offline?); kept version $before"
      return
    fi
    after=$(git_ -C "$PV_DIR" rev-parse --short HEAD 2>>"$LOG")
    if [ "$before" = "$after" ]; then
      ok "PointillViz $after is up to date ($PV_DIR)"
    else
      ok "Updated PointillViz from $before to $after ($PV_DIR)"
    fi
    return
  fi
  mkdir -p "$(dirname "$PV_DIR")" || die "Cannot create $(dirname "$PV_DIR")."
  [ -d "$PV_DIR" ] && rmdir "$PV_DIR"
  # A copy, not a clone of ours: running the installer again uses it as it is.
  if find_bundled; then
    if ! run_step "Copying PointillViz from $PV_BUNDLED" copy_once; then
      rm -rf "$PV_DIR.download"
      show_log_tail 12
      die "Could not copy PointillViz from $PV_BUNDLED."
    fi
    mv "$PV_DIR.download" "$PV_DIR" || die "Cannot move the copy to $PV_DIR."
    before=$(git_ -C "$PV_DIR" rev-parse --short HEAD 2>>"$LOG")
    ok "Copied PointillViz${before:+ $before} into $PV_DIR"
    return
  fi
  if ! retry 3 run_step "Downloading PointillViz" clone_once; then
    rm -rf "$PV_DIR.download"
    show_log_tail 12
    die "Could not download PointillViz from $PV_REPO."
  fi
  printf 'Downloaded by the PointillViz installer %s on %s. Running the installer again updates this folder.\n' \
    "$PV_INSTALLER_VERSION" "$(date '+%Y-%m-%d')" >"$PV_DIR.download/.git/pointillviz-installer"
  mv "$PV_DIR.download" "$PV_DIR" || die "Cannot move the download to $PV_DIR."
  ok "Downloaded PointillViz $(git_ -C "$PV_DIR" rev-parse --short HEAD 2>>"$LOG") into $PV_DIR"
}

# ----------------------------------------------------------- environment ---

env_install() { "$PIXI" install --manifest-path "$PV_DIR/pixi.toml"; }

env_check() {
  cd "$PV_DIR" && "$PIXI" run --manifest-path "$PV_DIR/pixi.toml" python -c \
    "import numpy, scipy, pandas, anndata, h5py, zarr, cv2, sklearn, shapely, matplotlib; import backend.serve; print('imports ok')"
}

build_env() {
  if ! retry 2 run_step "Installing Python and the packages PointillViz uses (5 to 15 minutes the first time)" env_install; then
    show_log_tail 20
    die "Could not install PointillViz's packages."
  fi
  ok "Installed Python and the packages PointillViz uses"
  if ! run_step "Checking the installation" env_check; then
    show_log_tail 20
    die "PointillViz's environment is installed but does not start."
  fi
  PV_PYTHON=$(cd "$PV_DIR" && "$PIXI" run --manifest-path "$PV_DIR/pixi.toml" python -c 'import sys; print(sys.executable)' 2>>"$LOG" </dev/null | tail -n 1)
  [ -n "$PV_PYTHON" ] && [ -x "$PV_PYTHON" ] || die "Cannot find the Python of PointillViz's environment."
  ok "Checked the installation"
}

# -------------------------------------------------------------- launcher ---

write_launcher() {
  local tmp
  mkdir -p "$PV_SUPPORT" "$PV_LOGS" "$PV_STATE" || die "Cannot create $PV_SUPPORT."
  write_launch_py >"$PV_SUPPORT/launch.py.new" &&
    mv -f "$PV_SUPPORT/launch.py.new" "$PV_SUPPORT/launch.py" || die "Cannot write $PV_SUPPORT/launch.py."
  {
    printf '#!/bin/bash\n'
    printf '# Opens PointillViz, starting it first when it is not running.\n'
    printf '# Written by the PointillViz installer, which rewrites it when run again.\n'
    printf 'PYTHON=%q\n' "$PV_PYTHON"
    cat <<'EOF'
if [ ! -x "$PYTHON" ]; then
  echo "PointillViz's environment is missing ($PYTHON). Run the PointillViz installer again." >&2
  exit 1
fi
exec "$PYTHON" -I "$(cd "$(dirname "$0")" && pwd -P)/launch.py" "$@"
EOF
  } >"$PV_SUPPORT/launch.sh.new" &&
    chmod 755 "$PV_SUPPORT/launch.sh.new" &&
    mv -f "$PV_SUPPORT/launch.sh.new" "$PV_SUPPORT/launch.sh" || die "Cannot write $PV_SUPPORT/launch.sh."
  tmp="$PV_SUPPORT/launcher.json.new"
  "$PV_PYTHON" -I -c '
import json, sys
keys = ("dir", "pixi", "python", "port", "log_dir", "state_dir", "installer")
values = dict(zip(keys, sys.argv[2:]))
values["port"] = int(values["port"])
with open(sys.argv[1], "w") as fh:
    json.dump(values, fh, indent=2)
    fh.write("\n")
' "$tmp" "$PV_DIR" "$PIXI" "$PV_PYTHON" "$PV_PORT" "$PV_LOGS" "$PV_STATE" "$PV_INSTALLER_VERSION" &&
    mv -f "$tmp" "$PV_SUPPORT/launcher.json" || die "Cannot write $PV_SUPPORT/launcher.json."
  "$PV_PYTHON" -I -m py_compile "$PV_SUPPORT/launch.py" 2>>"$LOG" || die "The launcher does not compile."
  log "launcher written to $PV_SUPPORT"
}

# The launcher itself. It runs on PointillViz's own Python, so it behaves the
# same on macOS and Linux and needs nothing else on the computer.
write_launch_py() {
  cat <<'PYEOF'
"""Opens PointillViz in the browser, starting its server first when it is not running.

Written by the PointillViz installer, next to launcher.json (the paths it uses).
launch.sh runs it on PointillViz's own Python:

    launch.sh            open PointillViz, starting it when needed
    launch.sh --status   say whether it runs, and where
    launch.sh --stop     stop the PointillViz this launcher started

The server runs in a session of its own, so it outlives the app or terminal
that started it; the power button in PointillViz's top-left corner stops it.
The Mac app stays in the Dock while it runs: a click runs this again, which
brings the open tab forward; Quit runs --stop; and the app checks --status
every few seconds, quitting once PointillViz has stopped.
"""
import contextlib
import fcntl
import json
import os
import plistlib
import re
import shutil
import signal
import socket
import subprocess
import sys
import time
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
with open(os.path.join(HERE, "launcher.json")) as _fh:
    CONFIG = json.load(_fh)
PV_DIR = CONFIG["dir"]
PIXI = CONFIG["pixi"]
LOG_DIR = CONFIG["log_dir"]
STATE_DIR = CONFIG["state_dir"]
FIRST_PORT = int(CONFIG.get("port", 8090))
PORTS = range(FIRST_PORT, FIRST_PORT + 20)
IS_MAC = sys.platform == "darwin"
STATE_FILE = os.path.join(STATE_DIR, "server.json")
SERVER_LOG = os.path.join(LOG_DIR, "server.log")
LAUNCH_LOG = os.path.join(LOG_DIR, "launch.log")
#: The first start after an update may install packages, so it can take minutes.
START_TIMEOUT = 900


class LaunchError(Exception):
    """A reason PointillViz could not be opened, in words for the person."""


def note(message):
    try:
        with open(LAUNCH_LOG, "a") as fh:
            fh.write(f"{time.strftime('%Y-%m-%d %H:%M:%S')} {message}\n")
    except OSError:
        pass


# ---- the server, seen from outside --------------------------------------

#: No proxy, whatever http_proxy says: these requests never leave this computer.
_DIRECT = urllib.request.build_opener(urllib.request.ProxyHandler({}))


def answers(port):
    """Whether PointillViz answers on this port of this computer."""
    try:
        with _DIRECT.open(f"http://127.0.0.1:{port}/", timeout=3) as response:
            page = response.read(65536).decode("utf-8", "replace")
    except Exception:  # noqa: BLE001 - refused, reset, timed out, an HTTP error
        return False
    return "<title>PointillViz" in page


def listening(host, port):
    family = socket.AF_INET6 if ":" in host else socket.AF_INET
    try:
        with socket.socket(family, socket.SOCK_STREAM) as sock:
            sock.settimeout(1)
            return sock.connect_ex((host, port)) == 0
    except OSError:
        return False


def free(port):
    return not listening("127.0.0.1", port) and not listening("::1", port)


def url_for(port):
    # The server listens on 127.0.0.1 only. "localhost" is what its pages and
    # documentation use, unless something else holds the IPv6 side of the port,
    # which a browser might reach first.
    host = "127.0.0.1" if listening("::1", port) else "localhost"
    return f"http://{host}:{port}/"


def alive(pid):
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    return True


def is_our_server(pid):
    """Whether pid is still the `pixi run ... serve` this launcher started (pids are reused)."""
    if not alive(pid):
        return False
    try:
        cmd = subprocess.run(["ps", "-o", "command=", "-p", str(pid)], capture_output=True,
                             text=True, timeout=10).stdout
    except (OSError, subprocess.SubprocessError):
        return False
    return "pixi" in cmd and "serve" in cmd


def read_state():
    try:
        with open(STATE_FILE) as fh:
            state = json.load(fh)
        return {"port": int(state["port"]), "pid": int(state["pid"])}
    except (OSError, ValueError, KeyError, TypeError):
        return None


def write_state(port, pid):
    tmp = STATE_FILE + ".new"
    with open(tmp, "w") as fh:
        json.dump({"port": port, "pid": pid, "dir": PV_DIR,
                   "started": time.strftime("%Y-%m-%d %H:%M:%S")}, fh)
    os.replace(tmp, STATE_FILE)


def clear_state():
    with contextlib.suppress(OSError):
        os.remove(STATE_FILE)


def running_port():
    """The port of a PointillViz that already answers: ours first, then any other."""
    state = read_state()
    if state and alive(state["pid"]) and answers(state["port"]):
        return state["port"]
    for port in PORTS:
        if listening("127.0.0.1", port) and answers(port):
            return port
    return None


# ---- starting it --------------------------------------------------------

def login_shell_path():
    """PATH as the person's terminal sets it.

    An app opened from the Dock or a menu gets a bare PATH, without ~/.local/bin,
    Homebrew or npm's folders, so the Assistant would not find claude, codex or
    agy, nor tools the programs they need. A login, interactive shell reads the
    same files a new terminal does.
    """
    shell = os.environ.get("SHELL") or ("/bin/zsh" if IS_MAC else "/bin/bash")
    if not (os.path.isabs(shell) and os.access(shell, os.X_OK)):
        return ""
    name = os.path.basename(shell)
    mark = "__POINTILLVIZ_PATH__"
    if name == "fish":
        argv = [shell, "-l", "-c", f'printf "\\n{mark}%s{mark}\\n" (string join : $PATH)']
    elif name in ("zsh", "bash"):
        argv = [shell, "-l", "-i", "-c", f'printf "\\n{mark}%s{mark}\\n" "$PATH"']
    else:
        argv = [shell, "-c", f'printf "\\n{mark}%s{mark}\\n" "$PATH"']
    try:
        out = subprocess.run(argv, stdin=subprocess.DEVNULL, capture_output=True, timeout=20,
                             start_new_session=True).stdout.decode("utf-8", "replace")
    except (OSError, subprocess.SubprocessError) as exc:
        note(f"login shell PATH not read: {exc}")
        return ""
    match = re.search(re.escape(mark) + "(.*?)" + re.escape(mark), out)
    return match.group(1) if match else ""


def server_env():
    env = dict(os.environ)
    # Variables of an activated conda, pixi or virtual environment in the shell
    # that ran this would leak into PointillViz's own.
    for key in ("PIXI_PROJECT_ROOT", "PIXI_PROJECT_MANIFEST", "PIXI_PROJECT_NAME",
                "PIXI_ENVIRONMENT_NAME", "PIXI_IN_SHELL", "CONDA_PREFIX", "CONDA_DEFAULT_ENV",
                "CONDA_SHLVL", "VIRTUAL_ENV", "PYTHONHOME", "PYTHONPATH"):
        env.pop(key, None)
    home = os.path.expanduser("~")
    parts = login_shell_path().split(":") + env.get("PATH", "").split(":") + [
        os.path.dirname(PIXI), os.path.join(home, ".local", "bin"), os.path.join(home, ".pixi", "bin"),
        "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"]
    seen, path = set(), []
    for part in parts:
        if part and part not in seen:
            seen.add(part)
            path.append(part)
    env["PATH"] = os.pathsep.join(path)
    if not env.get("LANG") and not env.get("LC_ALL"):
        env["LANG"] = "en_US.UTF-8"     # apps opened from the Dock have no locale
    env["POINTILLVIZ_PIXI"] = PIXI      # the server installs community tools with this pixi
    return env


def why_it_stopped(port):
    try:
        with open(SERVER_LOG, "rb") as fh:
            fh.seek(0, os.SEEK_END)
            fh.seek(max(0, fh.tell() - 20000))
            tail = fh.read().decode("utf-8", "replace").splitlines()
    except OSError:
        tail = []
    tail = tail[-200:]
    start = max((i for i, line in enumerate(tail) if line.startswith("=== ")), default=-1)
    tail = [line for line in tail[start + 1:] if line.strip()]
    if any("Address already in use" in line for line in tail):
        return f"Port {port} is taken by another program. Close it, or try again."
    lines = "\n".join(tail[-8:]) or "(nothing)"
    return f"PointillViz stopped while starting. The end of its log ({SERVER_LOG}):\n{lines}"


def start():
    port = next((p for p in PORTS if free(p)), None)
    if port is None:
        raise LaunchError(f"Ports {PORTS[0]} to {PORTS[-1]} are all taken by other programs.")
    if not os.path.isfile(os.path.join(PV_DIR, "pixi.toml")):
        raise LaunchError(f"PointillViz is not in {PV_DIR} any more. Run the PointillViz installer again.")
    if not os.access(PIXI, os.X_OK):
        raise LaunchError(f"pixi is not in {PIXI} any more. Run the PointillViz installer again.")
    with contextlib.suppress(OSError):
        if os.path.getsize(SERVER_LOG) > 20_000_000:
            os.replace(SERVER_LOG, SERVER_LOG + ".old")
    with open(SERVER_LOG, "ab") as log:
        log.write(f"\n=== {time.strftime('%Y-%m-%d %H:%M:%S')} PointillViz on port {port}\n".encode())
        log.flush()
        proc = subprocess.Popen(
            [PIXI, "run", "--manifest-path", os.path.join(PV_DIR, "pixi.toml"), "serve", str(port)],
            cwd=PV_DIR, env=server_env(), stdin=subprocess.DEVNULL, stdout=log,
            stderr=subprocess.STDOUT, start_new_session=True, close_fds=True)
    write_state(port, proc.pid)
    note(f"started pid {proc.pid} on port {port}")
    deadline = time.monotonic() + START_TIMEOUT
    while time.monotonic() < deadline:
        if proc.poll() is not None:
            clear_state()
            raise LaunchError(why_it_stopped(port))
        if answers(port):
            note(f"port {port} answers")
            return port
        time.sleep(0.25)
    raise LaunchError(f"PointillViz did not answer within {START_TIMEOUT // 60} minutes. "
                      f"Its log: {SERVER_LOG}")


# ---- the browser and the person ------------------------------------------

#: Browsers whose AppleScript can list and select tabs: the bundle identifier as
#: LaunchServices records the default browser (lowercase), and as the app declares it.
SAFARI = {"com.apple.safari": "com.apple.Safari"}
CHROMIUM = {"com.google.chrome": "com.google.Chrome", "com.google.chrome.beta": "com.google.Chrome.beta",
            "com.google.chrome.dev": "com.google.Chrome.dev",
            "com.google.chrome.canary": "com.google.Chrome.canary",
            "com.microsoft.edgemac": "com.microsoft.edgemac", "com.brave.browser": "com.brave.Browser",
            "org.chromium.chromium": "org.chromium.Chromium", "com.vivaldi.vivaldi": "com.vivaldi.Vivaldi"}
LAUNCH_SERVICES = os.path.join("~", "Library", "Preferences", "com.apple.LaunchServices",
                               "com.apple.launchservices.secure.plist")


def default_browser():
    """The default web browser's bundle identifier, lowercase, as LaunchServices records it."""
    try:
        with open(os.path.expanduser(LAUNCH_SERVICES), "rb") as fh:
            handlers = plistlib.load(fh).get("LSHandlers", [])
    except (OSError, ValueError, AttributeError, plistlib.InvalidFileException):
        handlers = []
    for scheme in ("http", "https"):
        for handler in handlers:
            if isinstance(handler, dict) and handler.get("LSHandlerURLScheme") == scheme:
                if handler.get("LSHandlerRoleAll"):
                    return str(handler["LSHandlerRoleAll"]).lower()
    return "com.apple.safari"        # macOS's own until the person picks another


def tab_script(bundle, port):
    """AppleScript that brings forward a tab already showing PointillViz on this
    port, in this browser when it is running; it answers "focused" or "absent".
    None for a browser whose tabs AppleScript cannot select (Firefox among them)."""
    prefixes = f'{{"http://localhost:{port}/", "http://127.0.0.1:{port}/"}}'
    if bundle in SAFARI:
        app, select, restore = SAFARI[bundle], "set current tab of w to tab i of w", \
            "set miniaturized of w to false"
    elif bundle in CHROMIUM:
        app, select, restore = CHROMIUM[bundle], "set active tab index of w to i", \
            "set minimized of w to false"
    else:
        return None
    return f'''if application id "{app}" is not running then return "absent"
tell application id "{app}"
	repeat with w in windows
		try
			set i to 0
			repeat with t in tabs of w
				set i to i + 1
				set u to URL of t
				if u is not missing value then
					repeat with p in {prefixes}
						if u starts with (contents of p) then
							{select}
							try
								{restore}
							end try
							set index of w to 1
							activate
							return "focused"
						end if
					end repeat
				end if
			end repeat
		end try
	end repeat
end tell
return "absent"
'''


def focus_tab(port):
    """Brings forward the browser tab already showing PointillViz, in the default
    browser. The first time, macOS asks once whether PointillViz may control it;
    without that, or for another browser, the caller opens a new tab."""
    script = tab_script(default_browser(), port)
    if script is None:
        return False
    try:
        out = subprocess.run(["/usr/bin/osascript", "-"], input=script, capture_output=True,
                             text=True, timeout=180)
    except (OSError, subprocess.SubprocessError) as exc:
        note(f"no tab brought forward: {exc}")
        return False
    if out.returncode != 0:
        note(f"no tab brought forward: {out.stderr.strip()[:300]}")
        return False
    return out.stdout.strip() == "focused"


def show_page(port, fresh):
    """Shows PointillViz in the browser. A server that just started has no tab
    yet, so a new one opens; on a Mac, a running one gets its tab brought forward."""
    url = url_for(port)
    print(f"PointillViz: {url}")
    if IS_MAC:
        if not fresh and focus_tab(port):
            return
        subprocess.run(["/usr/bin/open", url], check=False)
        return
    if not (os.environ.get("DISPLAY") or os.environ.get("WAYLAND_DISPLAY")):
        return
    for argv in (["xdg-open", url], ["gio", "open", url], ["sensible-browser", url],
                 ["x-www-browser", url]):
        exe = shutil.which(argv[0])
        if not exe:
            continue
        try:
            if subprocess.run([exe, *argv[1:]], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                              stderr=subprocess.DEVNULL, timeout=30,
                              start_new_session=True).returncode == 0:
                return
        except subprocess.TimeoutExpired:
            return
        except OSError:
            continue
    import webbrowser
    webbrowser.open(url)


def tell(message):
    """Shows an error where the person will see it: stderr, which the macOS app
    turns into an alert, and on a Linux desktop a notification or a dialog."""
    print(message, file=sys.stderr)
    note(f"error: {message}")
    if IS_MAC or sys.stderr.isatty() or not (os.environ.get("DISPLAY") or os.environ.get("WAYLAND_DISPLAY")):
        return
    for argv in (["zenity", "--error", "--title=PointillViz", f"--text={message}"],
                 ["kdialog", "--title", "PointillViz", "--error", message],
                 ["notify-send", "PointillViz could not start", message]):
        exe = shutil.which(argv[0])
        if exe:
            with contextlib.suppress(OSError, subprocess.SubprocessError):
                subprocess.run([exe, *argv[1:]], timeout=600)
                return


@contextlib.contextmanager
def single_launcher():
    """One launcher at a time: a second click waits for the first start to finish."""
    with open(os.path.join(STATE_DIR, "launch.lock"), "w") as fh:
        deadline = time.monotonic() + START_TIMEOUT
        while True:
            try:
                fcntl.flock(fh, fcntl.LOCK_EX | fcntl.LOCK_NB)
                break
            except OSError:
                if time.monotonic() > deadline:
                    raise LaunchError("Another PointillViz launcher has been starting for a long time.")
                time.sleep(0.5)
        try:
            yield
        finally:
            fcntl.flock(fh, fcntl.LOCK_UN)


def stop():
    state = read_state()
    if not state or not is_our_server(state["pid"]):
        clear_state()
        print("PointillViz is not running from this launcher.")
        return 0
    pid, port = state["pid"], state["port"]
    for sig, wait in ((signal.SIGINT, 20), (signal.SIGTERM, 10), (signal.SIGKILL, 5)):
        with contextlib.suppress(ProcessLookupError, PermissionError):
            os.killpg(pid, sig)
        deadline = time.monotonic() + wait
        while time.monotonic() < deadline and (alive(pid) or listening("127.0.0.1", port)):
            time.sleep(0.2)
        if not alive(pid) and not listening("127.0.0.1", port):
            break
    clear_state()
    note(f"stopped pid {pid}")
    print("PointillViz stopped.")
    return 0


def status():
    port = running_port()
    if port is None:
        print("PointillViz is not running.")
        return 1
    print(f"PointillViz is running: {url_for(port)}")
    return 0


def main(argv):
    os.makedirs(LOG_DIR, exist_ok=True)
    os.makedirs(STATE_DIR, exist_ok=True)
    action = argv[1] if len(argv) > 1 else "--open"
    if action not in ("--open", "--stop", "--status"):
        print(__doc__)
        return 2
    if action == "--status":
        # Without the lock: the Mac app asks every few seconds, also while
        # another launch is still starting the server.
        return status()
    try:
        with single_launcher():
            if action == "--stop":
                return stop()
            port = running_port()
            fresh = port is None
            if fresh:
                port = start()
        show_page(port, fresh)
        return 0
    except LaunchError as exc:
        tell(str(exc))
        return 1
    except Exception as exc:  # noqa: BLE001 - say something useful rather than a traceback
        tell(f"PointillViz could not start: {exc}")
        return 1


if __name__ == "__main__":
    sys.exit(main(sys.argv))
PYEOF
}

# ------------------------------------------------------------------- mac ---

# The app's source. osacompile turns it into a real AppleScript application
# (a signed, universal executable): an app whose executable is a shell script
# makes Apple silicon Macs offer to install Rosetta. It is a stay-open applet,
# so it keeps its Dock icon while PointillViz runs. It holds no properties,
# which an applet would write back into itself (breaking its signature).
write_applescript() {
  cat <<'ASEOF'
-- PointillViz: starts PointillViz when it is not running and shows it in the browser.
-- It stays in the Dock while PointillViz runs: a click brings its page back, Quit
-- stops PointillViz, and the app quits by itself once PointillViz has stopped
-- (the power button on the page). Made by the PointillViz installer; launch.sh does the work.

on launcherPath()
	return (POSIX path of (path to application support folder from user domain)) & "PointillViz/launch.sh"
end launcherPath

on showPointillViz()
	set launcher to my launcherPath()
	try
		do shell script "test -x " & quoted form of launcher
	on error
		display alert "PointillViz is not installed for this account" message "Run the PointillViz installer again." as critical
		return false
	end try
	try
		do shell script quoted form of launcher
	on error errorMessage number errorNumber
		if errorNumber is not -128 then
			set logFolder to (POSIX path of (path to library folder from user domain)) & "Logs/PointillViz/"
			display alert "PointillViz could not start" message errorMessage as critical buttons {"Show Log", "OK"} default button "OK"
			if button returned of result is "Show Log" then
				do shell script "open " & quoted form of logFolder
			end if
		end if
		return false
	end try
	return true
end showPointillViz

on pointillVizRunning()
	try
		do shell script quoted form of (my launcherPath()) & " --status"
		return true
	on error
		return false
	end try
end pointillVizRunning

on run
	if not (my showPointillViz()) then quit
end run

on reopen
	if not (my showPointillViz()) then quit
end reopen

on idle
	if not (my pointillVizRunning()) then
		delay 3
		if not (my pointillVizRunning()) then quit
	end if
	return 10
end idle

on quit
	try
		do shell script quoted form of (my launcherPath()) & " --stop"
	end try
	continue quit
end quit
ASEOF
}

# The bundle identifier of the app at PATH, or nothing when there is no app there.
bundle_id() {
  [ -f "$1/Contents/Info.plist" ] || return 0
  "$PLISTBUDDY" -c "Print :CFBundleIdentifier" "$1/Contents/Info.plist" 2>/dev/null
}

plist_set() {
  "$PLISTBUDDY" -c "Delete :$2" "$1" >/dev/null 2>&1
  "$PLISTBUDDY" -c "Add :$2 string $3" "$1"
}

# Builds PointillViz.app in a scratch folder and moves it into place:
# /Applications when this account may write there, else ~/Applications.
make_mac_app() {
  local work app plist icon target id
  work=$(mktemp -d "${TMPDIR:-/tmp}/pointillviz-app.XXXXXX") || die "Cannot create a scratch folder."
  app="$work/PointillViz.app"
  write_applescript >"$work/PointillViz.applescript"
  osacompile -s -o "$app" "$work/PointillViz.applescript" >>"$LOG" 2>&1 ||
    die "Could not build the PointillViz app (osacompile)."
  plist="$app/Contents/Info.plist"
  icon=""
  [ -n "$PV_ASSETS" ] && [ -f "$PV_ASSETS/PointillViz.icns" ] && icon="$PV_ASSETS/PointillViz.icns"
  [ -z "$icon" ] && [ -f "$PV_DIR/installers/.assets/PointillViz.icns" ] && icon="$PV_DIR/installers/.assets/PointillViz.icns"
  [ -z "$icon" ] && [ -f "$PV_DIR/installer/assets/PointillViz.icns" ] && icon="$PV_DIR/installer/assets/PointillViz.icns"
  if [ -n "$icon" ]; then
    # Written anew rather than copied, so no download quarantine comes with it.
    cat "$icon" >"$app/Contents/Resources/applet.icns"
    rm -f "$app/Contents/Resources/Assets.car"
    "$PLISTBUDDY" -c "Delete :CFBundleIconName" "$plist" >/dev/null 2>&1
    plist_set "$plist" CFBundleIconFile applet >>"$LOG" 2>&1 || warn "The app keeps the default icon (Info.plist)"
  else
    log "no icon next to the installer or in the clone; the app keeps the default icon"
  fi
  {
    plist_set "$plist" CFBundleIdentifier "$PV_BUNDLE_ID" &&
      plist_set "$plist" CFBundleName PointillViz &&
      plist_set "$plist" CFBundleDisplayName PointillViz &&
      plist_set "$plist" CFBundleShortVersionString "$PV_INSTALLER_VERSION" &&
      plist_set "$plist" PointillVizInstallerVersion "$PV_INSTALLER_VERSION"
  } >>"$LOG" 2>&1 || die "Could not set up the PointillViz app (Info.plist)."
  # Stays open (in the Dock); its idle check runs on time even in the background
  # (no App Nap); and macOS's question before it brings a browser tab forward
  # says why. plutil takes each value as one argument, spaces included.
  {
    plutil -replace OSAAppletStayOpen -bool YES "$plist" &&
      plutil -replace NSAppSleepDisabled -bool YES "$plist" &&
      plutil -replace NSAppleEventsUsageDescription -string \
        "PointillViz brings forward the browser tab where it is already open." "$plist"
  } >>"$LOG" 2>&1 || warn "Could not set the app's Dock settings (Info.plist); it still opens PointillViz"
  # Changing the bundle broke the signature osacompile gave it; sign it again (ad hoc).
  # codesign refuses files with extended attributes ("detritus"); quarantine is one.
  xattr -cr "$app" 2>/dev/null
  if ! codesign --force --sign - "$app" >>"$LOG" 2>&1; then
    warn "Could not sign the PointillViz app; it may need a right-click > Open the first time"
  fi

  target="/Applications"
  [ -w "$target" ] || target="$HOME/Applications"
  # An app this installer made before, in either place, is replaced there.
  for dir in /Applications "$HOME/Applications"; do
    id=$(bundle_id "$dir/PointillViz.app")
    if [ "$id" = "$PV_BUNDLE_ID" ]; then
      target="$dir"
      break
    fi
  done
  mkdir -p "$target" || die "Cannot create $target."
  PV_APP="$target/PointillViz.app"
  if [ -e "$PV_APP" ]; then
    id=$(bundle_id "$PV_APP")
    if [ "$id" != "$PV_BUNDLE_ID" ]; then
      die "$PV_APP exists and is another app. Move it, then run the installer again."
    fi
    rm -rf "$PV_APP.old"
    if ! mv "$PV_APP" "$PV_APP.old" 2>>"$LOG"; then
      warn "Kept the PointillViz app already in $target: macOS did not let it be replaced (it still works)"
      rm -rf "$work"
      return
    fi
  fi
  if ! mv "$app" "$PV_APP" 2>>"$LOG"; then
    [ -e "$PV_APP.old" ] && mv "$PV_APP.old" "$PV_APP"
    die "Could not put the PointillViz app into $target."
  fi
  rm -rf "$PV_APP.old" "$work"
  touch "$PV_APP"
  "$LSREGISTER" -f "$PV_APP" >/dev/null 2>&1
  ok "Added PointillViz to $target"
}

# ----------------------------------------------------------------- linux ---

# Exec= in a desktop entry: double quotes around, with ", `, $ and \ escaped, and % doubled.
desktop_quote() {
  local s="$1"
  s=${s//\\/\\\\}
  s=${s//\"/\\\"}
  s=${s//\`/\\\`}
  s=${s//\$/\\\$}
  s=${s//%/%%}
  printf '"%s"' "$s"
}

make_desktop_entry() {
  local icon=""
  if [ -n "$PV_ASSETS" ] && [ -f "$PV_ASSETS/pointillviz.png" ]; then
    icon="$PV_ASSETS/pointillviz.png"
  elif [ -f "$PV_DIR/installers/.assets/pointillviz.png" ]; then
    icon="$PV_DIR/installers/.assets/pointillviz.png"
  elif [ -f "$PV_DIR/installer/assets/pointillviz.png" ]; then
    icon="$PV_DIR/installer/assets/pointillviz.png"
  fi
  if [ -n "$icon" ]; then
    cat "$icon" >"$PV_SUPPORT/pointillviz.png" || die "Cannot write $PV_SUPPORT/pointillviz.png."
    icon="$PV_SUPPORT/pointillviz.png"
  else
    icon="applications-science"
  fi
  mkdir -p "$(dirname "$PV_DESKTOP_FILE")" || die "Cannot create $(dirname "$PV_DESKTOP_FILE")."
  {
    printf '[Desktop Entry]\n'
    printf 'Type=Application\n'
    printf 'Version=1.0\n'
    printf 'Name=PointillViz\n'
    printf 'GenericName=Spatial omics viewer\n'
    printf 'Comment=Open PointillViz in the browser\n'
    printf 'Exec=%s\n' "$(desktop_quote "$PV_SUPPORT/launch.sh")"
    printf 'Icon=%s\n' "$icon"
    printf 'Terminal=false\n'
    printf 'Categories=Science;Biology;\n'
    printf 'Keywords=spatial;omics;transcriptomics;viewer;\n'
    printf 'StartupNotify=false\n'
  } >"$PV_DESKTOP_FILE.new" && mv -f "$PV_DESKTOP_FILE.new" "$PV_DESKTOP_FILE" ||
    die "Cannot write $PV_DESKTOP_FILE."
  chmod 644 "$PV_DESKTOP_FILE"
  have update-desktop-database && update-desktop-database "$(dirname "$PV_DESKTOP_FILE")" >/dev/null 2>&1
  ok "Added PointillViz to the applications menu"
}

# ---------------------------------------------------------------- finish ---

finish() {
  say ""
  say "  ${B}PointillViz is installed.${N}"
  if [ "$PV_OS" = mac ]; then
    say "  Open it from Applications, Launchpad or Spotlight: it starts PointillViz and"
    say "  shows it in your browser."
  else
    say "  Open it from the applications menu, or run:"
    say "    $PV_SUPPORT/launch.sh"
  fi
  say "  To stop it, press the power button at the top left of the page."
  say "  ${D}Its folder, with your datasets: $PV_DIR${N}"
  # Only a clone of its own is updated; a copy handed out with it stays as it is.
  if [ -f "$PV_DIR/.git/pointillviz-installer" ]; then
    say "  ${D}To update, run this installer again.${N}"
  fi
  say ""
  if [ "${POINTILLVIZ_NO_OPEN:-}" = 1 ] || [ "${OPEN_AT_END:-1}" != 1 ]; then
    return
  fi
  if [ "$PV_OS" = mac ]; then
    say "  Opening PointillViz..."
    open "$PV_APP" 2>>"$LOG" || "$PV_SUPPORT/launch.sh" || true
  elif [ -n "${DISPLAY:-}${WAYLAND_DISPLAY:-}" ]; then
    say "  Opening PointillViz..."
    "$PV_SUPPORT/launch.sh" || warn "PointillViz did not start; the log is in $PV_LOGS"
  fi
}

# ------------------------------------------------------------- uninstall ---

uninstall() {
  local dir id
  say ""
  say "  ${B}Removing the PointillViz app${N}"
  if [ -x "$PV_SUPPORT/launch.sh" ]; then
    "$PV_SUPPORT/launch.sh" --stop >/dev/null 2>&1
  fi
  if [ "$PV_OS" = mac ]; then
    for dir in /Applications "$HOME/Applications"; do
      id=$(bundle_id "$dir/PointillViz.app")
      if [ "$id" = "$PV_BUNDLE_ID" ]; then
        rm -rf "$dir/PointillViz.app" && ok "Removed $dir/PointillViz.app"
      fi
    done
  else
    if [ -f "$PV_DESKTOP_FILE" ]; then
      rm -f "$PV_DESKTOP_FILE" && ok "Removed the applications menu entry"
    fi
  fi
  rm -rf "$PV_SUPPORT" "$PV_LOGS"
  [ "$PV_STATE" != "$PV_SUPPORT" ] && rm -rf "$PV_STATE"
  ok "Removed the launcher and its logs"
  say ""
  say "  Kept PointillViz's folder, with your datasets: $PV_DIR"
  say "  ${D}To remove it too:  rm -rf \"$PV_DIR\"${N}"
  say "  ${D}pixi stays installed too (~/.pixi); see https://pixi.sh to remove it.${N}"
  say ""
}

usage() {
  cat <<EOF
PointillViz installer $PV_INSTALLER_VERSION, for macOS and Linux.

  bash install.sh               install PointillViz, or update an installation it made
  bash install.sh --no-open     the same, without opening PointillViz at the end
  bash install.sh --uninstall   remove the PointillViz app (PointillViz's folder stays)

PointillViz goes into ~/PointillViz (POINTILLVIZ_DIR to change it). Run from
inside a PointillViz folder (its installers/ folder), the installer sets that
folder up where it is. A folder named PointillViz next to the installer is
copied into place instead of downloaded.
EOF
}

# ------------------------------------------------------------------ main ---

main() {
  local action=install
  OPEN_AT_END=1
  while [ $# -gt 0 ]; do
    case "$1" in
      --uninstall) action=uninstall ;;
      --no-open) OPEN_AT_END=0 ;;
      -h|--help) usage; return 0 ;;
      *) usage >&2; return 2 ;;
    esac
    shift
  done
  ui_init
  trap on_signal INT TERM HUP
  trap on_exit EXIT
  [ -n "${HOME:-}" ] && [ -d "$HOME" ] || die "HOME is not set to a folder."
  setup_paths
  if [ "$action" = uninstall ]; then
    uninstall
    return 0
  fi

  say ""
  say "  ${B}PointillViz installer${N}"
  say "  Installs PointillViz into $PV_DIR and adds the PointillViz app."
  say "  It downloads about 500 MB; the first time takes 5 to 15 minutes."
  say ""
  start_log
  say "  ${D}Log: $LOG${N}"
  take_lock
  check_system
  setup_pixi
  pick_git
  get_source
  build_env
  write_launcher
  if [ "$PV_OS" = mac ]; then
    make_mac_app
  else
    make_desktop_entry
  fi
  log "installed"
  finish
  return 0
}

main "$@"; exit $?
