#!/bin/sh
# Kiko's setup script: installs Kiko's backend on this computer (macOS or Linux), keeps it running in the background,
# and links it to your account at __KIKO_APP__. Nothing to open, forward or configure: the server connects out to the
# app, and the app reaches it over that connection.
#
#   curl -fsSL __KIKO_APP__/install.sh | sh -s -- --pair <code>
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
KIKO_HOME="${KIKO_HOME:-$HOME/.kiko}"
NODE_LINE="latest-v24.x"
NODE_MIN_MAJOR=22
NODE_MIN_MINOR=19
LABEL="works.kiko.server"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
USER_UNIT="$HOME/.config/systemd/user/kiko.service"
SYSTEM_UNIT="/etc/systemd/system/kiko.service"

if [ -t 1 ]; then BOLD=$(printf '\033[1m'); DIM=$(printf '\033[2m'); GREEN=$(printf '\033[32m'); RESET=$(printf '\033[0m'); else BOLD=""; DIM=""; GREEN=""; RESET=""; fi
say() { printf '%s\n' "$*"; }
step() { printf '\n%s%s%s\n' "$BOLD" "$*" "$RESET"; }
die() { printf '\n%skiko: %s%s\n' "$BOLD" "$*" "$RESET" >&2; exit 1; }

PAIR=""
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
    -h|--help) say "Usage: curl -fsSL $APP/install.sh | sh -s -- [--pair <code>] [--name <name>] [--port <n>] [--no-service]"; exit 0 ;;
    *) die "unknown option: $1 (see $APP/install.sh)" ;;
  esac
done
case "$PAIR" in *[!0-9a-f]*) die "that pairing code does not look right: copy the whole command from the app again" ;; esac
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
  tar -xzf "$TMP/$NODE_FILE" -C "$KIKO_HOME/node.new" --strip-components=1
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
tar -xzf "$TMP/kiko.tar.gz" -C "$KIKO_HOME/app.new" --strip-components=1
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
# another folder may hold it: that one is left running, unless this run registers the service and so takes it over.
own_service() { [ -f "$1" ] && { [ "$SERVICE" = 1 ] || grep -qF "$KIKO_HOME/bin/kiko" "$1"; }; }

stop_service() {
  if [ "$OS" = darwin ] && own_service "$PLIST"; then
    launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || launchctl bootout "user/$(id -u)/$LABEL" 2>/dev/null || launchctl unload "$PLIST" 2>/dev/null || true
  fi
  if [ "$OS" = linux ]; then
    if own_service "$SYSTEM_UNIT" && [ "$(id -u)" = 0 ]; then systemctl stop kiko.service 2>/dev/null || true; fi
    if own_service "$USER_UNIT"; then systemctl --user stop kiko.service 2>/dev/null || true; fi
  fi
  if [ -f "$KIKO_HOME/kiko.pid" ]; then
    kill "$(cat "$KIKO_HOME/kiko.pid")" 2>/dev/null || true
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
#   kiko start | key | pair --code <code> | rotate-key | help   the runner's own commands
#   kiko logs        follow the log
#   kiko restart     restart the background service
#   kiko uninstall   stop Kiko and remove it, keeping the data in ~/.kiko/data
set -eu
KIKO_HOME=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
. "$KIKO_HOME/kiko.env"
export KIKO_DATA_DIR="$KIKO_HOME/data" KIKO_SERVER_DIR="$KIKO_HOME/app/server" KIKO_SERVE_WEB=false KIKO_PORT KIKO_APP_URL
LABEL="works.kiko.server"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
USER_UNIT="$HOME/.config/systemd/user/kiko.service"
SYSTEM_UNIT="/etc/systemd/system/kiko.service"
# A service file counts only when it runs the Kiko in this folder: another install's service is not this one's to touch.
own_service() { [ -f "$1" ] && grep -qF "$KIKO_HOME/bin/kiko" "$1"; }
case "${1:-}" in
  logs)
    if own_service "$USER_UNIT"; then exec journalctl --user -u kiko.service -f; fi
    if own_service "$SYSTEM_UNIT" && [ "$(id -u)" = 0 ]; then exec journalctl -u kiko.service -f; fi
    exec tail -n 100 -f "$KIKO_HOME/logs/kiko.log" ;;
  restart)
    if own_service "$PLIST"; then launchctl kickstart -k "gui/$(id -u)/$LABEL" 2>/dev/null || launchctl kickstart -k "user/$(id -u)/$LABEL"; exit $?; fi
    if own_service "$USER_UNIT"; then exec systemctl --user restart kiko.service; fi
    if own_service "$SYSTEM_UNIT"; then exec systemctl restart kiko.service; fi
    echo "Kiko is not installed as a service; stop it and run: $0 start" >&2; exit 1 ;;
  uninstall)
    if own_service "$PLIST"; then launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || launchctl unload "$PLIST" 2>/dev/null || true; rm -f "$PLIST"; fi
    if own_service "$USER_UNIT"; then systemctl --user disable --now kiko.service 2>/dev/null || true; rm -f "$USER_UNIT"; fi
    if own_service "$SYSTEM_UNIT" && [ "$(id -u)" = 0 ]; then systemctl disable --now kiko.service 2>/dev/null || true; rm -f "$SYSTEM_UNIT"; fi
    if [ -f "$KIKO_HOME/kiko.pid" ]; then kill "$(cat "$KIKO_HOME/kiko.pid")" 2>/dev/null || true; fi
    rm -rf "$KIKO_HOME/app" "$KIKO_HOME/node" "$KIKO_HOME/logs" "$KIKO_HOME/kiko.env" "$KIKO_HOME/kiko.pid" "$KIKO_HOME/bin"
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
  if [ -n "$NAME" ]; then "$KIKO" pair --code "$PAIR" --app "$APP" --name "$NAME" || PAIR_FAILED=1
  else "$KIKO" pair --code "$PAIR" --app "$APP" || PAIR_FAILED=1; fi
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
  say "  In $APP, choose \"Or use your own computer or server\" and run the command it shows."
fi
say ""
say "  Data:       $KIKO_HOME/data ${DIM}(back this folder up)${RESET}"
say "  Logs:       $KIKO logs"
say "  Uninstall:  $KIKO uninstall"
if [ "$OS" = darwin ]; then say "  ${DIM}Kiko is reachable while this Mac is awake.${RESET}"; fi
if [ "$STARTED_WITH" = nohup ]; then say "  ${DIM}Kiko was started without a service manager: run the command again after a restart.${RESET}"; fi
if [ "$PAIR_FAILED" = 1 ]; then exit 1; fi
}
main "$@"
