#!/bin/sh
# Kiko's setup script: installs Kiko's backend on this computer (macOS or Linux), keeps it running in the background,
# and links it to your account at __KIKO_APP__. Nothing to open, forward or configure: the server connects out to the
# app, and the app reaches it over that connection.
#
#   curl -fsSL __KIKO_APP__/install.sh | KIKO_PAIR=<code> sh
#
# Options:
#   --pair <code>   link this computer to your account (get the command with its code from the app; a code works once
#                   and expires after 15 minutes). Without it, an existing install is updated and stays linked.
#   --name <name>   what to call this computer in the app (default: its host name)
#   --port <n>      the local port Kiko listens on, on 127.0.0.1 only (default: 8787, or the next free one)
#   --no-service    install and link, but do not start Kiko or set it to start with the computer
#
# Everything lives in ~/.kiko (or $KIKO_HOME): the app, a private Node.js when this computer has none recent enough,
# and your data in ~/.kiko/data. Running this again updates Kiko and keeps the data. `~/.kiko/bin/kiko uninstall`
# removes everything but the data.
#
# This file is served from apps/selfhost/install.sh in Kiko's repository; __KIKO_APP__ is the app it was downloaded from.
main() {
set -eu

APP="__KIKO_APP__"
NODE_LINE="latest-v24.x"
NODE_MIN_MAJOR=22
NODE_MIN_MINOR=19
LABEL="works.kiko.server"
SYSTEM_UNIT="/etc/systemd/system/kiko.service"

if [ -t 1 ]; then BOLD=$(printf '\033[1m'); DIM=$(printf '\033[2m'); GREEN=$(printf '\033[32m'); RESET=$(printf '\033[0m'); else BOLD=""; DIM=""; GREEN=""; RESET=""; fi
say() { printf '%s\n' "$*"; }
step() { printf '\n%s%s%s\n' "$BOLD" "$*" "$RESET"; }
die() { printf '\n%skiko: %s%s\n' "$BOLD" "$*" "$RESET" >&2; exit 1; }

if [ -z "${KIKO_HOME:-}" ] && [ -z "${HOME:-}" ]; then
  die "HOME is not set: run this as a logged-in user, or set KIKO_HOME to the folder Kiko should live in"
fi
KIKO_HOME="${KIKO_HOME:-$HOME/.kiko}"
PLIST="${HOME:-}/Library/LaunchAgents/$LABEL.plist"
USER_UNIT="${HOME:-}/.config/systemd/user/kiko.service"

PAIR="${KIKO_PAIR:-}"
unset KIKO_PAIR
NAME=""
PORT=""
SERVICE=1
PAIR_FAILED=0
UPDATING=0
while [ $# -gt 0 ]; do
  case "$1" in
    --pair) [ $# -ge 2 ] || die "--pair needs the code from the app"; PAIR="$2"; shift 2 ;;
    --pair=*) PAIR="${1#--pair=}"; shift ;;
    --name) [ $# -ge 2 ] || die "--name needs a name"; NAME="$2"; shift 2 ;;
    --name=*) NAME="${1#--name=}"; shift ;;
    --port) [ $# -ge 2 ] || die "--port needs a number"; PORT="$2"; shift 2 ;;
    --port=*) PORT="${1#--port=}"; shift ;;
    --no-service) SERVICE=0; shift ;;
    -h|--help) say "Usage: curl -fsSL $APP/install.sh | KIKO_PAIR=<code> sh -s -- [--pair <code>] [--name <name>] [--port <n>] [--no-service]"; exit 0 ;;
    *) die "unknown option: $1 (see $APP/install.sh)" ;;
  esac
done
if [ -n "$PAIR" ]; then
  case "$PAIR" in *[!0-9a-f]*) die "that pairing code does not look right: copy the whole command from the app again" ;; esac
  [ ${#PAIR} -eq 32 ] || die "that pairing code does not look right: copy the whole command from the app again"
fi
case "$PORT" in *[!0-9]*) die "--port must be a number" ;; esac

# ── This computer ──────────────────────────────────────────────────────────────────────────────────────────────────
case "$(uname -s)" in
  Darwin) OS=darwin ;;
  Linux) OS=linux ;;
  *) die "Kiko's backend runs on macOS and Linux. On Windows, run this command inside WSL: https://learn.microsoft.com/windows/wsl/install" ;;
esac
case "$(uname -m)" in
  x86_64|amd64) ARCH=x64 ;;
  arm64|aarch64) ARCH=arm64 ;;
  *) die "Kiko needs a 64-bit Intel/AMD or ARM processor; this one is $(uname -m)." ;;
esac
if [ "$OS" = linux ] && ldd --version 2>&1 | grep -qi musl; then
  die "Kiko's runtime needs glibc, which this Linux (Alpine or another musl system) does not have. Use Debian, Ubuntu, Fedora or similar."
fi
if [ "$OS" = darwin ] && [ "$(id -u)" = 0 ]; then
  die "Run this as yourself, not with sudo: Kiko runs as your user on a Mac."
fi
if [ "$(id -u)" = 0 ]; then
  say "You are installing Kiko as root: commands Yuki runs on this computer will run as root. To avoid that, run the same command as a normal user."
fi
for tool in curl tar gzip; do
  command -v "$tool" >/dev/null 2>&1 || die "this needs $tool; install it and run the command again"
done
if command -v sha256sum >/dev/null 2>&1; then SHA="sha256sum"; elif command -v shasum >/dev/null 2>&1; then SHA="shasum -a 256"; else die "this needs sha256sum or shasum"; fi
sha256_of() { $SHA "$1" | awk '{print $1}'; }
fetch() { curl -fsSL --retry 3 --connect-timeout 20 -o "$2" "$1"; }

TMP=$(mktemp -d 2>/dev/null || mktemp -d -t kiko)
trap 'rm -rf "$TMP" "$KIKO_HOME/app.new" "$KIKO_HOME/node.new"' EXIT
mkdir -p "$KIKO_HOME/bin" "$KIKO_HOME/logs" "$KIKO_HOME/data"
# One spelling of the folder, the same one bin/kiko works out for itself: service files are matched against it.
KIKO_HOME=$(CDPATH= cd -- "$KIKO_HOME" && pwd)
chmod 700 "$KIKO_HOME/data" "$KIKO_HOME/logs"

say "${BOLD}Installing Kiko's backend on this computer${RESET} ${DIM}($OS-$ARCH, into $KIKO_HOME)${RESET}"

# ── Node.js ────────────────────────────────────────────────────────────────────────────────────────────────────────
node_ok() {
  [ -x "$1" ] || return 1
  [ -x "$(dirname "$1")/npm" ] || return 1
  version=$("$1" -p 'process.versions.node' 2>/dev/null) || return 1
  major=${version%%.*}
  rest=${version#*.}
  minor=${rest%%.*}
  [ "$major" -gt "$NODE_MIN_MAJOR" ] || { [ "$major" -eq "$NODE_MIN_MAJOR" ] && [ "$minor" -ge "$NODE_MIN_MINOR" ]; }
}

NODE=""
if node_ok "$KIKO_HOME/node/bin/node"; then
  NODE="$KIKO_HOME/node/bin/node"
else
  # A system-wide Node stays where it is; one from a version manager (nvm, fnm, volta) can vanish under the service.
  SYSTEM_NODE=$(command -v node 2>/dev/null || true)
  case "$SYSTEM_NODE" in
    /usr/bin/node|/usr/local/bin/node|/opt/homebrew/bin/node) if node_ok "$SYSTEM_NODE"; then NODE="$SYSTEM_NODE"; fi ;;
  esac
fi
if [ -z "$NODE" ]; then
  step "Downloading Node.js, which Kiko runs on…"
  fetch "https://nodejs.org/dist/$NODE_LINE/SHASUMS256.txt" "$TMP/SHASUMS256.txt" || die "could not reach nodejs.org"
  NODE_FILE=$(awk '{print $2}' "$TMP/SHASUMS256.txt" | grep -E "^node-v[0-9.]+-$OS-$ARCH\.tar\.gz\$" | head -n 1)
  [ -n "$NODE_FILE" ] || die "nodejs.org has no Node.js for $OS-$ARCH"
  fetch "https://nodejs.org/dist/$NODE_LINE/$NODE_FILE" "$TMP/$NODE_FILE" || die "could not download $NODE_FILE"
  [ "$(sha256_of "$TMP/$NODE_FILE")" = "$(awk -v f="$NODE_FILE" '$2 == f {print $1}' "$TMP/SHASUMS256.txt")" ] ||
    die "$NODE_FILE does not match its published checksum; run the command again"
  rm -rf "$KIKO_HOME/node.new"
  mkdir -p "$KIKO_HOME/node.new"
  tar -xzf "$TMP/$NODE_FILE" -C "$KIKO_HOME/node.new" --strip-components=1 --no-same-owner
  rm -rf "$KIKO_HOME/node"
  mv "$KIKO_HOME/node.new" "$KIKO_HOME/node"
  NODE="$KIKO_HOME/node/bin/node"
  node_ok "$NODE" || die "the downloaded Node.js does not run on this computer"
fi
NODE_DIR=$(dirname "$NODE")
say "${DIM}Node.js $("$NODE" -p 'process.versions.node') at $NODE${RESET}"

# ── Kiko ───────────────────────────────────────────────────────────────────────────────────────────────────────────
step "Downloading Kiko…"
fetch "$APP/selfhost/kiko-selfhost.tar.gz" "$TMP/kiko.tar.gz" || die "could not download Kiko from $APP"
fetch "$APP/selfhost/kiko-selfhost.tar.gz.sha256" "$TMP/kiko.sha256" || die "could not download Kiko's checksum from $APP"
[ "$(sha256_of "$TMP/kiko.tar.gz")" = "$(awk '{print $1}' "$TMP/kiko.sha256")" ] || die "the download was damaged; run the command again"
rm -rf "$KIKO_HOME/app.new"
mkdir -p "$KIKO_HOME/app.new"
tar -xzf "$TMP/kiko.tar.gz" -C "$KIKO_HOME/app.new" --strip-components=1 --no-same-owner
[ -f "$KIKO_HOME/app.new/kiko-selfhost.mjs" ] || die "the download is not a Kiko bundle"
VERSION=$(sed -n 's/.*"version": *"\([^"]*\)".*/\1/p' "$KIKO_HOME/app.new/bundle.json" | head -n 1)

REUSE_MODULES=0
if [ -d "$KIKO_HOME/app/node_modules" ] && cmp -s "$KIKO_HOME/app/package.json" "$KIKO_HOME/app.new/package.json"; then
  REUSE_MODULES=1
else
  step "Installing Kiko's runtime (Cloudflare's open-source workerd)…"
  (cd "$KIKO_HOME/app.new" && PATH="$NODE_DIR:$PATH" npm install --omit=dev --no-audit --no-fund --loglevel=error) ||
    die "installing Kiko's dependencies failed (see npm's message above)"
fi

# ── The service ────────────────────────────────────────────────────────────────────────────────────────────────────
port_free() {
  "$NODE" -e 'const s=require("net").createServer();s.once("error",()=>process.exit(1));s.listen(+process.argv[1],"127.0.0.1",()=>s.close(()=>process.exit(0)))' "$1"
}

# Whether a service file runs the Kiko in this folder. The service has one name per user, so a Kiko installed in
# another folder may hold it: that one is foreign and is never stopped, rewritten or removed.
own_service() { [ -f "$1" ] && grep -qF "$KIKO_HOME/bin/kiko" "$1"; }

# True when the process is this install's Kiko: the pid file can be left over from before a restart.
our_pid() { case "$(ps -p "$1" -o args= 2>/dev/null || true)" in *"$KIKO_HOME/bin/kiko"*|*"$KIKO_HOME/app/kiko-selfhost.mjs"*) return 0 ;; esac; return 1; }

stop_service() {
  if [ "$OS" = darwin ] && own_service "$PLIST"; then
    launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || launchctl bootout "user/$(id -u)/$LABEL" 2>/dev/null || launchctl unload "$PLIST" 2>/dev/null || true
  fi
  if [ "$OS" = linux ]; then
    if own_service "$SYSTEM_UNIT" && [ "$(id -u)" = 0 ]; then systemctl stop kiko.service 2>/dev/null || true; fi
    if own_service "$USER_UNIT"; then systemctl --user stop kiko.service 2>/dev/null || true; fi
  fi
  if [ -f "$KIKO_HOME/kiko.pid" ]; then
    PID=$(cat "$KIKO_HOME/kiko.pid" 2>/dev/null || true)
    case "$PID" in
      ''|*[!0-9]*) ;;
      *) if kill -0 "$PID" 2>/dev/null && our_pid "$PID"; then kill "$PID" 2>/dev/null || true; fi ;;
    esac
    rm -f "$KIKO_HOME/kiko.pid"
  fi
}

PREVIOUS_PORT=""
if [ -f "$KIKO_HOME/kiko.env" ]; then PREVIOUS_PORT=$(sed -n "s/^KIKO_PORT='\{0,1\}\([0-9]*\)'\{0,1\}\$/\1/p" "$KIKO_HOME/kiko.env" | head -n 1); fi
if [ -d "$KIKO_HOME/app" ]; then
  step "Stopping the running Kiko to update it…"
  UPDATING=1
  stop_service
  # Give it a moment to let go of its port and data.
  waited=0
  while [ -n "$PREVIOUS_PORT" ] && ! port_free "$PREVIOUS_PORT" && [ $waited -lt 15 ]; do sleep 1; waited=$((waited + 1)); done
fi
# Leftovers from an update that did not finish; the old Kiko has stopped, so they are no longer needed.
rm -rf "$KIKO_HOME/app.next" "$KIKO_HOME/app.old" "$KIKO_HOME/app.failed" "$KIKO_HOME/update.tmp"
if [ -z "$PORT" ]; then PORT="$PREVIOUS_PORT"; fi
if [ -z "$PORT" ]; then
  for candidate in 8787 8788 8789 8790 8791 8792 8793 8794 8795 8796 8797; do
    if port_free "$candidate"; then PORT="$candidate"; break; fi
  done
  [ -n "$PORT" ] || PORT=$("$NODE" -e 'const s=require("net").createServer();s.listen(0,"127.0.0.1",()=>{console.log(s.address().port);s.close()})')
fi

if [ "$REUSE_MODULES" = 1 ]; then mv "$KIKO_HOME/app/node_modules" "$KIKO_HOME/app.new/node_modules"; fi
rm -rf "$KIKO_HOME/app.old"
if [ -d "$KIKO_HOME/app" ]; then mv "$KIKO_HOME/app" "$KIKO_HOME/app.old"; fi
mv "$KIKO_HOME/app.new" "$KIKO_HOME/app"
rm -rf "$KIKO_HOME/app.old"

# Settings the command below reads. Single-quoted: a path may hold spaces.
cat > "$KIKO_HOME/kiko.env" <<EOF
KIKO_PORT='$PORT'
KIKO_NODE='$NODE'
KIKO_APP_URL='$APP'
EOF

cat > "$KIKO_HOME/bin/kiko" <<'EOF'
#!/bin/sh
# Kiko's backend on this computer, installed by the setup script.
#   kiko start | key | pair --code <code> | add-device <code> | rotate-key | help   the runner's own commands
#   kiko logs        follow the log
#   kiko stop        stop Kiko until the next login or computer start
#   kiko status      show whether Kiko is running and connected
#   kiko restart     restart the background service
#   kiko update      install the latest Kiko, keeping the data and the link
#   kiko uninstall   stop Kiko and remove it, keeping the data in ~/.kiko/data
set -eu
KIKO_HOME=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
. "$KIKO_HOME/kiko.env"
export KIKO_DATA_DIR="$KIKO_HOME/data" KIKO_SERVER_DIR="$KIKO_HOME/app/server" KIKO_SERVE_WEB=false KIKO_PORT KIKO_APP_URL
LABEL="works.kiko.server"
PLIST="${HOME:-}/Library/LaunchAgents/$LABEL.plist"
USER_UNIT="${HOME:-}/.config/systemd/user/kiko.service"
SYSTEM_UNIT="/etc/systemd/system/kiko.service"
# A service file counts only when it runs the Kiko in this folder: another install's service is not this one's to touch.
own_service() { [ -f "$1" ] && grep -qF "$KIKO_HOME/bin/kiko" "$1"; }
# True when the process is this install's Kiko: the pid file can be left over from before a restart.
our_pid() { case "$(ps -p "$1" -o args= 2>/dev/null || true)" in *"$KIKO_HOME/bin/kiko"*|*"$KIKO_HOME/app/kiko-selfhost.mjs"*) return 0 ;; esac; return 1; }
case "${1:-}" in
  start)
    export KIKO_SUPERVISED=1 KIKO_HOME
    SWAPPED_AT=0
    SWAPPED_VERSION=""
    CHILD=""
    STOPPING=""
    trap 'if [ -z "$STOPPING" ]; then STOPPING=143; fi; kill -TERM "$CHILD" 2>/dev/null || true' TERM
    trap 'if [ -z "$STOPPING" ]; then STOPPING=130; fi; kill -TERM "$CHILD" 2>/dev/null || true' INT
    trap 'if [ -z "$STOPPING" ]; then STOPPING=129; fi; kill -TERM "$CHILD" 2>/dev/null || true' HUP
    while :; do
      # A stop that arrived between two runs ends the loop instead of starting another one.
      if [ -n "$STOPPING" ]; then exit "$STOPPING"; fi
      # A swap interrupted between the two moves leaves the old app in app.old: put it back before touching anything.
      if [ ! -d "$KIKO_HOME/app" ] && [ -d "$KIKO_HOME/app.old" ]; then mv "$KIKO_HOME/app.old" "$KIKO_HOME/app"; fi
      # The runner leaves a staged update in app.next; swap it in before starting.
      if [ -f "$KIKO_HOME/app.next/.ready" ]; then
        if [ -d "$KIKO_HOME/app" ]; then rm -rf "$KIKO_HOME/app.old"; fi
        if [ -f "$KIKO_HOME/app.next/.reuse-modules" ] && [ -d "$KIKO_HOME/app/node_modules" ]; then
          mv "$KIKO_HOME/app/node_modules" "$KIKO_HOME/app.next/node_modules"
        fi
        if mv "$KIKO_HOME/app" "$KIKO_HOME/app.old" && mv "$KIKO_HOME/app.next" "$KIKO_HOME/app"; then
          rm -f "$KIKO_HOME/app/.ready" "$KIKO_HOME/app/.reuse-modules"
          SWAPPED_AT=$(date +%s)
          SWAPPED_VERSION=$(sed -n 's/.*"version": *"\([^"]*\)".*/\1/p' "$KIKO_HOME/app/bundle.json" 2>/dev/null | head -n 1)
          [ -n "$SWAPPED_VERSION" ] || SWAPPED_VERSION="unknown"
        else
          # The swap failed: put the previous app back and keep running it.
          if [ -d "$KIKO_HOME/app.old" ] && [ ! -d "$KIKO_HOME/app" ]; then
            mv "$KIKO_HOME/app.old" "$KIKO_HOME/app"
          fi
          if [ -d "$KIKO_HOME/app.next/node_modules" ] && [ ! -d "$KIKO_HOME/app/node_modules" ]; then
            mv "$KIKO_HOME/app.next/node_modules" "$KIKO_HOME/app/node_modules"
          fi
          rm -rf "$KIKO_HOME/app.next"
        fi
      fi

      "$KIKO_NODE" "$KIKO_HOME/app/kiko-selfhost.mjs" start &
      CHILD=$!
      while :; do
        STATUS=0
        wait "$CHILD" || STATUS=$?
        if [ -n "$STOPPING" ]; then
          kill -0 "$CHILD" 2>/dev/null || exit "$STOPPING"
        else
          kill -0 "$CHILD" 2>/dev/null || break
        fi
      done
      CHILD=""

      if [ "$STATUS" -eq 75 ]; then continue; fi
      if [ "$STATUS" -ne 0 ] && [ "$SWAPPED_AT" -ne 0 ] && [ -d "$KIKO_HOME/app.old" ] && [ $(( $(date +%s) - SWAPPED_AT )) -lt 60 ]; then
        rm -rf "$KIKO_HOME/app.failed"
        mv "$KIKO_HOME/app" "$KIKO_HOME/app.failed"
        mv "$KIKO_HOME/app.old" "$KIKO_HOME/app"
        if [ -d "$KIKO_HOME/app.failed/node_modules" ] && [ ! -d "$KIKO_HOME/app/node_modules" ]; then
          mv "$KIKO_HOME/app.failed/node_modules" "$KIKO_HOME/app/node_modules"
        fi
        printf 'kiko: the update to %s did not start; went back to the previous version\n' "$SWAPPED_VERSION" >&2
        SWAPPED_AT=0
        continue
      fi
      exit "$STATUS"
    done ;;
  logs)
    if own_service "$USER_UNIT"; then exec journalctl --user -u kiko.service -f; fi
    if own_service "$SYSTEM_UNIT" && [ "$(id -u)" = 0 ]; then exec journalctl -u kiko.service -f; fi
    exec tail -n 100 -f "$KIKO_HOME/logs/kiko.log" ;;
  restart)
    if own_service "$PLIST"; then
      launchctl kickstart -k "gui/$(id -u)/$LABEL" 2>/dev/null ||
        launchctl bootstrap "gui/$(id -u)" "$PLIST" 2>/dev/null ||
        launchctl kickstart -k "user/$(id -u)/$LABEL" 2>/dev/null ||
        launchctl bootstrap "user/$(id -u)" "$PLIST"
      exit $?
    fi
    if own_service "$USER_UNIT"; then exec systemctl --user restart kiko.service; fi
    if own_service "$SYSTEM_UNIT"; then exec systemctl restart kiko.service; fi
    echo "Kiko is not installed as a service; stop it and run: $0 start" >&2; exit 1 ;;
  stop)
    if own_service "$PLIST"; then
      launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || launchctl bootout "user/$(id -u)/$LABEL" 2>/dev/null || launchctl unload "$PLIST" 2>/dev/null || true
      echo "Kiko is stopped. It starts again at the next login."
      exit 0
    fi
    if own_service "$USER_UNIT"; then
      systemctl --user stop kiko.service
      echo "Kiko is stopped."
      exit 0
    fi
    if own_service "$SYSTEM_UNIT"; then
      systemctl stop kiko.service
      echo "Kiko is stopped."
      exit 0
    fi
    if [ -f "$KIKO_HOME/kiko.pid" ]; then
      PID=$(cat "$KIKO_HOME/kiko.pid" 2>/dev/null || true)
      case "$PID" in
        ''|*[!0-9]*) rm -f "$KIKO_HOME/kiko.pid" ;;
        *)
          if kill -0 "$PID" 2>/dev/null && our_pid "$PID"; then
            kill "$PID" 2>/dev/null || true
            rm -f "$KIKO_HOME/kiko.pid"
            echo "Kiko is stopped."
            exit 0
          fi
          rm -f "$KIKO_HOME/kiko.pid" ;;
      esac
    fi
    echo "Kiko is not running."
    exit 0 ;;
  status)
    SERVICE="not installed as a service"
    if own_service "$PLIST"; then
      if PRINT=$(launchctl print "gui/$(id -u)/$LABEL" 2>/dev/null); then
        if printf '%s\n' "$PRINT" | grep -Eq 'pid = [0-9]+'; then SERVICE="running"; else SERVICE="stopped"; fi
      else
        SERVICE="not loaded"
      fi
    elif own_service "$USER_UNIT"; then
      SERVICE=$(systemctl --user is-active kiko.service 2>/dev/null || true)
      [ -n "$SERVICE" ] || SERVICE="unknown"
    elif own_service "$SYSTEM_UNIT"; then
      SERVICE=$(systemctl is-active kiko.service 2>/dev/null || true)
      [ -n "$SERVICE" ] || SERVICE="unknown"
    elif [ -f "$KIKO_HOME/kiko.pid" ]; then
      PID=$(cat "$KIKO_HOME/kiko.pid" 2>/dev/null || true)
      SERVICE="not running"
      case "$PID" in
        ''|*[!0-9]*) rm -f "$KIKO_HOME/kiko.pid" ;;
        *)
          if kill -0 "$PID" 2>/dev/null && our_pid "$PID"; then
            SERVICE="running (pid $PID)"
          else
            rm -f "$KIKO_HOME/kiko.pid"
          fi ;;
      esac
    fi
    VERSION=$(sed -n 's/.*"version": *"\([^"]*\)".*/\1/p' "$KIKO_HOME/app/bundle.json" 2>/dev/null | head -n 1)
    [ -n "$VERSION" ] || VERSION="unknown"
    if [ -f "$KIKO_HOME/data/relay-status.json" ]; then
      RELAY=$(sed -n 's/.*"state": *"\([a-z]*\)".*/\1/p' "$KIKO_HOME/data/relay-status.json" | head -n 1)
      [ -n "$RELAY" ] || RELAY="no status yet"
    elif [ ! -f "$KIKO_HOME/data/relay.json" ]; then
      RELAY="not linked"
    else
      RELAY="no status yet"
    fi
    printf 'Service:   %s\n' "$SERVICE"
    printf 'Version:   %s\n' "$VERSION"
    printf 'Relay:     %s\n' "$RELAY"
    printf 'Port:      %s\n' "$KIKO_PORT"
    printf 'Data:      %s\n' "$KIKO_HOME/data"
    exit 0 ;;
  update)
    TMPFILE=$(mktemp "${TMPDIR:-/tmp}/kiko-update.XXXXXX") || { echo "kiko: could not make a temporary file for the update" >&2; exit 1; }
    trap 'rm -f "$TMPFILE"' EXIT
    if ! curl -fsSL "$KIKO_APP_URL/install.sh" -o "$TMPFILE"; then
      echo "kiko: could not download the update from $KIKO_APP_URL" >&2
      exit 1
    fi
    if [ ! -s "$TMPFILE" ]; then
      echo "kiko: the update download was empty" >&2
      exit 1
    fi
    OWN_SERVICE=0
    if own_service "$PLIST" || own_service "$USER_UNIT" || own_service "$SYSTEM_UNIT"; then OWN_SERVICE=1; fi
    if [ "$OWN_SERVICE" = 0 ] && [ -f "$KIKO_HOME/kiko.pid" ]; then
      PID=$(cat "$KIKO_HOME/kiko.pid" 2>/dev/null || true)
      case "$PID" in
        ''|*[!0-9]*) ;;
        *) if kill -0 "$PID" 2>/dev/null && our_pid "$PID"; then OWN_SERVICE=1; fi ;;
      esac
    fi
    if [ "$OWN_SERVICE" = 1 ]; then
      KIKO_HOME="$KIKO_HOME" sh "$TMPFILE"
    else
      KIKO_HOME="$KIKO_HOME" sh "$TMPFILE" --no-service
    fi
    exit $? ;;
  uninstall)
    if own_service "$PLIST"; then launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || launchctl unload "$PLIST" 2>/dev/null || true; rm -f "$PLIST"; fi
    if own_service "$USER_UNIT"; then systemctl --user disable --now kiko.service 2>/dev/null || true; rm -f "$USER_UNIT"; fi
    if own_service "$SYSTEM_UNIT" && [ "$(id -u)" = 0 ]; then systemctl disable --now kiko.service 2>/dev/null || true; rm -f "$SYSTEM_UNIT"; fi
    if [ -f "$KIKO_HOME/kiko.pid" ]; then
      PID=$(cat "$KIKO_HOME/kiko.pid" 2>/dev/null || true)
      case "$PID" in
        ''|*[!0-9]*) ;;
        *) if kill -0 "$PID" 2>/dev/null && our_pid "$PID"; then kill "$PID" 2>/dev/null || true; fi ;;
      esac
    fi
    rm -rf "$KIKO_HOME/app" "$KIKO_HOME/app.next" "$KIKO_HOME/app.old" "$KIKO_HOME/app.failed" "$KIKO_HOME/update.tmp" "$KIKO_HOME/node" "$KIKO_HOME/logs" "$KIKO_HOME/kiko.env" "$KIKO_HOME/kiko.pid" "$KIKO_HOME/bin"
    echo "Kiko is uninstalled. Your data is still in $KIKO_HOME/data: delete that folder to remove it too."
    echo "To unlink this computer from your account, use Settings → Account and backend in the app."
    exit 0 ;;
esac
exec "$KIKO_NODE" "$KIKO_HOME/app/kiko-selfhost.mjs" "$@"
EOF
chmod 755 "$KIKO_HOME/bin/kiko"
KIKO="$KIKO_HOME/bin/kiko"

# ── Linking ────────────────────────────────────────────────────────────────────────────────────────────────────────
if [ -n "$PAIR" ]; then
  step "Linking this computer to your account…"
  if [ -n "$NAME" ]; then KIKO_PAIR="$PAIR" "$KIKO" pair --app "$APP" --name "$NAME" || PAIR_FAILED=1
  else KIKO_PAIR="$PAIR" "$KIKO" pair --app "$APP" || PAIR_FAILED=1; fi
fi
LINKED=0
if [ -f "$KIKO_HOME/data/relay.json" ]; then LINKED=1; fi
# A failed link must not leave a Kiko that was running stopped: an install that was already here starts again below,
# as it was, and the script still ends in failure. A new install has nothing to go back to.
if [ "$PAIR_FAILED" = 1 ] && [ "$UPDATING" = 0 ]; then
  die "linking failed, so Kiko was installed but not started. Get a new command from $APP and run it again."
fi

# ── Starting ───────────────────────────────────────────────────────────────────────────────────────────────────────
start_launchd() {
  mkdir -p "$(dirname "$PLIST")"
  cat > "$PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key><array><string>$KIKO</string><string>start</string></array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>StandardOutPath</key><string>$KIKO_HOME/logs/kiko.log</string>
  <key>StandardErrorPath</key><string>$KIKO_HOME/logs/kiko.log</string>
</dict>
</plist>
EOF
  launchctl bootstrap "gui/$(id -u)" "$PLIST" 2>/dev/null || launchctl bootstrap "user/$(id -u)" "$PLIST" 2>/dev/null || launchctl load -w "$PLIST"
}

write_unit() {
  cat > "$1" <<EOF
[Unit]
Description=Kiko backend
After=network-online.target
Wants=network-online.target

[Service]
Environment="HOME=${HOME:-}"
ExecStart="$KIKO" start
Restart=always
RestartSec=5

[Install]
WantedBy=$2
EOF
}

start_nohup() {
  nohup "$KIKO" start >>"$KIKO_HOME/logs/kiko.log" 2>&1 &
  echo $! > "$KIKO_HOME/kiko.pid"
}

STARTED_WITH=""
rm -f "$KIKO_HOME/data/relay-status.json"
if [ "$SERVICE" = 1 ]; then
  TARGET_SERVICE=""
  if [ "$OS" = darwin ]; then
    TARGET_SERVICE="$PLIST"
  elif [ -d /run/systemd/system ] && [ "$(id -u)" = 0 ]; then
    TARGET_SERVICE="$SYSTEM_UNIT"
  elif [ -d /run/systemd/system ] && systemctl --user show-environment >/dev/null 2>&1; then
    TARGET_SERVICE="$USER_UNIT"
  fi
  if [ -n "$TARGET_SERVICE" ] && [ -f "$TARGET_SERVICE" ] && ! own_service "$TARGET_SERVICE"; then
    say "Another Kiko on this computer already uses the background service, so this one will not start by itself after a restart."
    start_nohup
    STARTED_WITH=nohup
  else
    step "Starting Kiko and setting it to start with this computer…"
    if [ "$OS" = darwin ]; then
      if start_launchd; then STARTED_WITH=launchd; else start_nohup; STARTED_WITH=nohup; fi
    elif [ -d /run/systemd/system ] && [ "$(id -u)" = 0 ]; then
      write_unit "$SYSTEM_UNIT" multi-user.target
      { systemctl daemon-reload && systemctl enable kiko.service >/dev/null 2>&1 && systemctl restart kiko.service; } ||
        die "could not start the kiko service (see: systemctl status kiko)"
      STARTED_WITH=systemd
    elif [ -d /run/systemd/system ] && systemctl --user show-environment >/dev/null 2>&1; then
      mkdir -p "$(dirname "$USER_UNIT")"
      write_unit "$USER_UNIT" default.target
      { systemctl --user daemon-reload && systemctl --user enable kiko.service >/dev/null 2>&1 && systemctl --user restart kiko.service; } ||
        die "could not start the kiko service (see: systemctl --user status kiko)"
      STARTED_WITH=systemd-user
      # Without lingering, a user's services stop when they log out (of an SSH session, say).
      if ! loginctl enable-linger "$(id -un)" >/dev/null 2>&1; then
        say "${DIM}Note: Kiko stops when you log out. To keep it running, run: sudo loginctl enable-linger $(id -un)${RESET}"
      fi
    else
      start_nohup
      STARTED_WITH=nohup
    fi
  fi
fi

# ── Done ───────────────────────────────────────────────────────────────────────────────────────────────────────────
STATE=""
if [ -n "$STARTED_WITH" ] && [ "$LINKED" = 1 ]; then
  step "Waiting for Kiko to connect to $APP…"
  waited=0
  while [ $waited -lt 120 ]; do
    if [ -f "$KIKO_HOME/data/relay-status.json" ]; then
      STATE=$(sed -n 's/.*"state": *"\([a-z]*\)".*/\1/p' "$KIKO_HOME/data/relay-status.json" | head -n 1)
      case "$STATE" in connected|unlinked|outdated|replaced) break ;; esac
    fi
    sleep 1
    waited=$((waited + 1))
  done
fi

say ""
if [ "$PAIR_FAILED" = 1 ] && [ "$LINKED" = 1 ]; then
  say "Linking with the new code failed (see the message above), so Kiko keeps the link it already had."
elif [ "$PAIR_FAILED" = 1 ]; then
  say "Linking failed (see the message above). Get a new command from $APP and run it again."
fi
if [ "$STATE" = connected ]; then
  say "${GREEN}${BOLD}✓ Kiko ${VERSION} is running on this computer and connected to your account.${RESET}"
  say "  Go back to $APP: it continues by itself."
elif [ -n "$STARTED_WITH" ] && [ "$LINKED" = 1 ]; then
  case "$STATE" in
    unlinked|outdated|replaced) say "${BOLD}Kiko is running, but app.kiko.works refused its connection:${RESET}" ;;
    *) say "${BOLD}Kiko is running but has not connected to $APP yet.${RESET}" ;;
  esac
  say "  See what it says with: $KIKO logs"
elif [ "$LINKED" = 1 ]; then
  say "${BOLD}✓ Kiko ${VERSION} is installed and linked.${RESET} Start it with: $KIKO start"
else
  say "${BOLD}✓ Kiko ${VERSION} is installed${RESET}, but not linked to an account yet."
  say "  In $APP, choose \"Use your computer or server\" and run the command it shows."
fi
say ""
say "  Data:       $KIKO_HOME/data ${DIM}(back this folder up)${RESET}"
say "  Logs:       $KIKO logs"
say "  Uninstall:  $KIKO uninstall"
if [ "$LINKED" = 1 ]; then
  say "  ${DIM}Your chats, files, keys and commands travel end-to-end encrypted: only your browsers can read them.${RESET}"
  say "  ${DIM}You can start updates from Settings in the app.${RESET}"
fi
if [ "$OS" = darwin ]; then say "  ${DIM}Kiko is reachable while this Mac is awake.${RESET}"; fi
if [ "$STARTED_WITH" = nohup ]; then say "  ${DIM}Kiko was started without a service manager: run the command again after a restart.${RESET}"; fi
if [ "$PAIR_FAILED" = 1 ]; then exit 1; fi
}
main "$@"
