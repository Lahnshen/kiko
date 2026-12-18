# Self-hosting Kiko

Run Kiko's backend on a VPS or your own computer instead of Cloudflare. The runner starts the same backend Worker
on [workerd](https://github.com/cloudflare/workerd) (Cloudflare's open-source Workers runtime, through Miniflare). It
keeps everything (chats, memory, files, settings, scheduled routines) in one data directory on your disk and serves
the Yuki web app at the same address.

Linked with one command, your browsers reach it through an end-to-end encrypted tunnel: only your browsers can use
it, and app.kiko.works only carries the encrypted traffic. See [Who can use your server](#who-can-use-your-server).

You can use it three ways:

- **Linked to app.kiko.works, with one command** (the easy way). Sign in at app.kiko.works, choose **Use your
  computer or server**, and paste the command it shows into a terminal on the computer or VPS. Nothing to open,
  forward or configure: see [One-command setup](#one-command-setup).
- **On its own address.** Open `https://kiko.example.com` (or `http://localhost:8787` on your computer) and sign in
  with the server's access key. No account anywhere else.
- **From app.kiko.works, by address.** Under **Already have a server at an HTTPS address?**, enter the server's public
  HTTPS address and access key. app.kiko.works stores the key encrypted and forwards your requests to your server.
  (Not end-to-end encrypted, and no computer access; see [Who can use your server](#who-can-use-your-server).)

## One-command setup

The app shows a command for your operating system, with a code that works once and expires after 15 minutes.

On macOS and Linux:

```sh
curl -fsSL https://app.kiko.works/install.sh | KIKO_PAIR=<code> sh
```

The code travels in the environment, so it does not show in the process list. `--pair <code>` still works.
`kiko pair` and `kiko add-device` also read `KIKO_PAIR`.

On Windows, in PowerShell:

```powershell
$env:KIKO_PAIR="<code>"; irm https://app.kiko.works/install.ps1 | iex
```

On macOS and Linux (x64 or arm64; Linux needs glibc, so not Alpine) it runs without root, and:

1. installs Kiko into `~/.kiko`, with a private copy of Node.js 24 if the computer has no Node 22.19 or newer
   (downloaded from nodejs.org and checked against its published SHA-256);
2. links the computer to your account with the code;
3. keeps Kiko running in the background and starts it with the computer: a LaunchAgent on macOS, a systemd user unit
   on Linux (with lingering so it keeps running after you log out; a system unit if installed as root), or a plain
   background process otherwise;
4. waits until the app can reach it. The app moves on to the next step by itself.

On Windows it needs no admin rights either. It needs Windows 10 version 1803 or later (for `tar.exe`) and a 64-bit
CPU; on ARM64 Windows it runs the x64 build under emulation. It installs into `%USERPROFILE%\.kiko` (with a private
Node.js 24 when needed), links the computer to your account the same way, and registers a Scheduled Task named
`Kiko` that starts Kiko at sign-in, or at startup when installed from an elevated PowerShell. The wrapper there is
`%USERPROFILE%\.kiko\bin\kiko.cmd`.

The server then keeps one outbound connection open to app.kiko.works, which carries your requests to it. It listens
only on `127.0.0.1`, so nothing on the computer is exposed to the network, and no tunnel or domain is needed. Every
request travels through the end-to-end encrypted tunnel; the connection itself is authenticated with a relay key
(generated into `data/secrets.json` as `relayKey`), which app.kiko.works holds and which opens nothing else.

Read the script before running it: `curl -fsSL https://app.kiko.works/install.sh | less`, or
`https://app.kiko.works/install.ps1` in a browser. Options:

| Option         | Meaning                                                                     |
| -------------- | --------------------------------------------------------------------------- |
| `--name <n>`   | What to call the computer in the app (default: its host name)               |
| `--port <n>`   | Local port, on `127.0.0.1` only (default: 8787, or the next free one)       |
| `--no-service` | Install and link, but don't start Kiko or set it to start with the computer |

On Windows, set `KIKO_NAME`, `KIKO_PORT` or `KIKO_NO_SERVICE=1` in the environment before running the script for the
same options.

Afterwards, `~/.kiko/bin/kiko` manages it:

```sh
~/.kiko/bin/kiko logs                # follow the log
~/.kiko/bin/kiko stop                # stop the background service until the next login
~/.kiko/bin/kiko status              # show whether Kiko is running and connected
~/.kiko/bin/kiko restart             # restart the background service
~/.kiko/bin/kiko key                 # print the access key
~/.kiko/bin/kiko rotate-key          # replace the access key
~/.kiko/bin/kiko add-device <code>   # let one more browser use this server
~/.kiko/bin/kiko update              # install the latest Kiko, keeping your data and link
~/.kiko/bin/kiko uninstall           # stop and remove Kiko, keeping your data in ~/.kiko/data
```

On Windows, use `& "$env:USERPROFILE\.kiko\bin\kiko.cmd" <command>`. The runner's
own commands (`start`, `key`, `rotate-key`, `pair --code <code>`, `add-device <code>`, `help`) are the same on both.

To link the computer again, or to another account, get a new command from the app. Disconnecting the backend in
Settings unlinks the computer, and Kiko on it stops trying to connect. See [Updating](#updating) for updates.

A Docker container or a source checkout links the same way: take the code from the command and run the runner's
`pair --code <code>` command (`docker exec kiko node /app/kiko-selfhost.mjs pair --code <code>`, or
`bun run selfhost pair --code <code>`), then restart it. It gets the same encrypted link, but updates the way it was
installed (see [Updating](#updating)).

## Who can use your server

A linked server answers only to the browsers you paired with it. The link is end-to-end encrypted, and app.kiko.works
carries it without holding any key that opens it.

- **The one-time code** is made by the browser and shown in the setup (or add-device) command. app.kiko.works only
  ever sees the code's SHA-256 hash; the code itself reaches the server only through the command you paste. That
  stops app.kiko.works from swapping the keys exchanged at pairing.
- **Keys.** Each browser has a device key (ECDSA P-256); its private half is non-extractable and stays in that
  browser's IndexedDB. The server has an identity key stored in `data/identity.json`, and keeps the public keys of
  the browsers it accepts in `data/devices.json`. At pairing each side sends its public key tagged with the code
  (HMAC-SHA256), and checks the other's tag before accepting it.
- **The tunnel.** Every request and the live socket go through an end-to-end encrypted tunnel: an ephemeral ECDH
  P-256 handshake authenticated with the keys pinned at pairing, then AES-256-GCM records in each direction with a
  counter. app.kiko.works only carries the ciphertext. The server's access key never leaves the computer once
  linked; it is used on loopback only.
- **The relay key.** The relay key app.kiko.works stores (kept locally in `data/secrets.json` as `relayKey`) only
  lets the server's connection in. The server refuses everything from the relay except the encrypted tunnel, health
  checks, and Slate app pages (`/s/*`, which are served through app.kiko.works as before). Anything else gets `403`
  `end_to_end_required`.

To add another browser, sign in there; it shows a command to run on the server:

```sh
~/.kiko/bin/kiko add-device <code>
```

On Windows: `& "$env:USERPROFILE\.kiko\bin\kiko.cmd" add-device <code>`. `kiko add-device` also reads the code from
`KIKO_PAIR` when the code is not given as an argument. The code works once and expires after 15 minutes. No restart
is needed: the server reads `data/devices.json` at each new tunnel. To remove a browser, use Settings → This computer
(Browsers that can use this server); removing it closes its open tunnel, and it needs a new add-device command to
reconnect.

Honest limits:

- The web app's code itself is still served by app.kiko.works. A compromised app.kiko.works could ship a page that
  misuses the browser's device key while the page is open.
- Servers connected by address (the **Already have a server at an HTTPS address?** option, not linked with the setup
  command) are not end-to-end encrypted and never get computer access. app.kiko.works holds their access key and
  forwards requests with it.
- The installer and update bundles are downloaded from app.kiko.works and checked against a checksum that comes from
  the same place. This guards against a broken download, not against app.kiko.works itself.
- Pages of Slate apps you publish (`/s/*`) are not end-to-end encrypted: they are served through app.kiko.works like
  any website, and app.kiko.works tells the server who the viewer is. Treat what a published app shows and stores as
  visible to app.kiko.works.

## This computer

On a linked server, Yuki can use the machine Kiko runs on. It is only offered on servers linked to your account
(with the setup command, or `pair --code` in Docker or a source checkout). In Docker, that machine is the container:
commands and files stay inside it. To enable it on a standalone server with
no account link, set `KIKO_COMPUTER=1`. Only for an operator who runs Kiko only for themselves.

Yuki can:

- run commands in your login shell (your user's shell with your profile on macOS and Linux; PowerShell on Windows);
- read, write and list files, by relative path, absolute path or `~`;
- copy files between the computer and Kiko files.

Everything runs as the same user that runs Kiko, with that user's permissions. It can change anything that user can,
and paths outside the workspace are allowed. Commands get no input, so non-interactive commands work best. The file
tools never touch Kiko's own folder (`~/.kiko`, with its keys and databases), in either mode.

The workspace folder defaults to `~/Kiko`, or `KIKO_WORKSPACE` when set. Commands start there and relative paths
resolve against it; the folder is created if missing. Change it in Settings → This computer → Working folder, or
Reset to return to the default.

Approval modes, in Settings → This computer:

- **Ask me before each command or file change** (the default) asks before each command, each file write, and each
  file copied from Kiko to the computer. Reading and listing files inside the working folder never ask; outside it,
  Yuki asks first. Background tasks cannot ask, so in this mode they can only read inside the working folder; use
  **Run without asking** to allow more.
- **Run without asking** goes ahead without approval. Yuki can change anything your user can.

Turn it off with the **Let Yuki use this computer** switch in Settings → This computer; Yuki is then not offered the
computer tools and the runner refuses them.

Before a command runs, the runner removes these environment variables: `KIKO_ACCESS_KEY`, `VAULT_MASTER_KEY`,
`KIKO_RELAY_KEY`, `KIKO_SUPERVISED`, `KIKO_PAIR`, `OPENCODE_API_KEY`, `GITHUB_TOKEN`, `COMPOSIO_API_KEY`,
`VAPID_PRIVATE_KEY`, `WEBHOOK_EDGE_SECRET`, `WEBHOOK_SECRETS_JSON`. It also sets `NO_COLOR=1`, `PAGER=cat`,
`GIT_PAGER=cat` and `GIT_TERMINAL_PROMPT=0`.

Limits: commands time out after 120 seconds by default, at most 30 minutes (minimum 1 second), and the process tree
is killed on timeout. Output is capped at 1 MiB per stream (stdout and stderr), keeping the first and last parts and
marking the gap. Reads are at most 5 MiB per call, writes at most 25 MiB, and listings at most 1000 entries; up to 8
commands run at once.

### Limits

- Commands run as the user who installed Kiko. If you installed as root, they run as root: install as a normal user
  instead.
- The protected folders (Kiko's own data and program folders) are guarded for the file tools only. A command you
  approve, or any command in "Run without asking" mode, can read or change anything that user can.
- In "Run without asking" mode, scheduled and background work still waits for your approval unless you turn on
  "Also when I am not watching".
- Text Yuki reads (web pages, files, messages) can try to steer what she runs. "Ask me before each command" shows you
  the full command before it runs.
- Windows: a task installed from an elevated PowerShell starts with the computer but runs without your network logon
  (no mapped drives or saved network passwords). Keep `KIKO_HOME` inside your user profile so other accounts on the
  PC cannot read it.

## Requirements

- Node.js 22.19 or newer (Node 24 recommended), on Linux (x64 or arm64, with glibc), macOS (x64 or arm64), or
  Windows 10 version 1803 or newer (x64; on ARM64 Windows the x64 build runs under emulation). The setup command
  installs Node.js for you when needed.
- A small VPS is enough: the backend is one workerd process plus a small Node proxy.
- To build from source: [Bun](https://bun.sh) 1.4.

## Run it with Docker

From the repository root:

```sh
docker build -f apps/selfhost/Dockerfile -t kiko .
docker run -d --name kiko --restart unless-stopped -p 127.0.0.1:8787:8787 -v kiko-data:/data kiko
docker logs kiko     # the access key and a sign-in link, printed on first start
```

Open the sign-in link from the logs. It carries the key after `#`, which the browser never sends to a server. The
page signs in once and removes the key from the address bar.

### On a VPS with HTTPS

`docker-compose.yml` runs Kiko behind [Caddy](https://caddyserver.com), which gets a certificate for your domain.
Point the domain's DNS at the server and open ports 80 and 443. Then, from the repository root:

```sh
KIKO_DOMAIN=kiko.example.com docker compose -f apps/selfhost/docker-compose.yml up -d --build
docker compose -f apps/selfhost/docker-compose.yml logs kiko
```

## Run it without Docker

```sh
bun install
bun run selfhost:build        # builds the backend (apps/server) and the web app (apps/web)
bun run selfhost              # or: node apps/selfhost/src/main.ts
```

The first start prints the access key and a sign-in link. By default the runner listens on `127.0.0.1:8787` and
keeps its data in `./kiko-data`. `node apps/selfhost/src/main.ts help` lists every option.

## Expose it safely

The runner speaks plain HTTP. Before anyone reaches it from another machine, put HTTPS in front of it:

- **A reverse proxy** on a VPS. Keep the runner on `127.0.0.1` and set `KIKO_PUBLIC_URL` to the address people use:

  ```caddyfile
  kiko.example.com {
    reverse_proxy 127.0.0.1:8787
  }
  ```

  ```nginx
  server {
    listen 443 ssl;
    server_name kiko.example.com;
    # ssl_certificate ...;
    client_max_body_size 50m;
    location / {
      proxy_pass http://127.0.0.1:8787;
      proxy_http_version 1.1;
      proxy_set_header Host $host;
      proxy_set_header X-Forwarded-Proto $scheme;
      proxy_set_header Upgrade $http_upgrade;
      proxy_set_header Connection "upgrade";
      proxy_read_timeout 1h;
    }
  }
  ```

- **A tunnel**, for a computer at home with no public address (or skip this and use the
  [one-command setup](#one-command-setup), which needs neither):
  [Cloudflare Tunnel](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/)
  (`cloudflared tunnel --url http://localhost:8787` for a quick one) or
  [Tailscale Funnel](https://tailscale.com/kb/1223/funnel) (`tailscale funnel 8787`). Both give you a public HTTPS
  address. app.kiko.works runs in the cloud, so it can only reach your computer through one. A private Tailscale
  address (`100.x.y.z`) or a `.local` name won't work.

The runner refuses requests for workerd's internal paths (`/cdn-cgi/*`), and every API call needs the access key or a
browser session made with it.

## The access key

- `node apps/selfhost/src/main.ts key` prints it with a sign-in link. With Docker, run
  `docker exec kiko node /app/kiko-selfhost.mjs key`; after the one-command setup, `~/.kiko/bin/kiko key` (or
  `& "$env:USERPROFILE\.kiko\bin\kiko.cmd" key` on Windows).
- `node apps/selfhost/src/main.ts rotate-key` replaces it. Restart the runner afterwards. This signs out every
  browser. On a linked server the access key never leaves the computer and the app does not hold it, so no relink
  is needed. For a server connected by address, app.kiko.works needs the new key: disconnect the backend in
  Settings → Account and backend and connect it again.
- Setting `KIKO_ACCESS_KEY` in the environment overrides the stored key.

## Data and backups

Everything is in the data directory (`/data` in Docker, `~/.kiko/data` after the one-command setup,
`%USERPROFILE%\.kiko\data` on Windows):

| Path            | What it holds                                                                     |
| --------------- | --------------------------------------------------------------------------------- |
| `secrets.json`  | The access key, the relay key and the vault key that encrypts saved provider keys |
| `identity.json` | The server's identity key; browsers pin its public half at pairing                |
| `devices.json`  | The browsers allowed to open the encrypted tunnel                                 |
| `host.json`     | "This computer" settings: on/off, approval mode, working folder                   |
| `state/`        | Every SQLite database and stored file                                             |
| `relay.json`    | The link to app.kiko.works, after the one-command setup or `pair`                 |

Back up these files together, ideally with the runner stopped. Without `secrets.json`'s vault key, saved provider
sign-ins can't be decrypted. Keep `identity.json` with your backup: deleting it makes a new identity, which every
paired browser refuses until you add it again. Settings → Maintenance → Download backup also exports your memory,
skills, files and routines as a ZIP.

## Run it as a service (systemd)

```ini
# /etc/systemd/system/kiko.service
[Unit]
Description=Kiko backend
After=network-online.target
Wants=network-online.target

[Service]
User=kiko
WorkingDirectory=/opt/kiko
Environment=KIKO_DATA_DIR=/var/lib/kiko
Environment=KIKO_PUBLIC_URL=https://kiko.example.com
ExecStart=/usr/bin/node apps/selfhost/src/main.ts start
Restart=on-failure

[Install]
WantedBy=multi-user.target
```

```sh
sudo systemctl enable --now kiko
journalctl -u kiko     # the first start's access key
```

## Configuration

| Variable                              | Default                   | Meaning                                                    |
| ------------------------------------- | ------------------------- | ---------------------------------------------------------- |
| `KIKO_HOST`                           | `127.0.0.1`               | Interface to listen on (`0.0.0.0` in Docker)               |
| `KIKO_PORT` / `PORT`                  | `8787`                    | Port                                                       |
| `KIKO_DATA_DIR`                       | `./kiko-data`             | Data directory                                             |
| `KIKO_PUBLIC_URL`                     | unset                     | Address browsers use, such as `https://kiko.example.com`   |
| `KIKO_TRUST_PROXY`                    | on when listening locally | Trust a proxy's `X-Forwarded-Proto` and `X-Forwarded-Host` |
| `KIKO_SERVE_WEB`                      | `true`                    | `false` serves the API only                                |
| `KIKO_ACCESS_KEY`, `VAULT_MASTER_KEY` | generated                 | Override the keys in `secrets.json`                        |
| `KIKO_WORKSPACE`                      | `~/Kiko`                  | Default folder for "This computer" (Settings overrides it) |
| `KIKO_COMPUTER`                       | unset                     | `1` allows computer access on an unlinked server           |
| `DEFAULT_TIMEZONE`                    | the machine's time zone   | Time zone for schedules                                    |

The backend's own settings (`EMAIL_OWNER`, `KIKO_MODEL`, `GITHUB_TOKEN`, `COMPOSIO_API_KEY`, `VAPID_*`, …) pass
through from the environment unchanged.

## Updating

From the web app, Settings → Account and backend shows **Update to X** when a newer release exists. The app only
offers an update that is newer than what the server runs, and the server refuses to install anything that is not
newer. For a server installed by the setup command it downloads the new bundle from the linked app, checks its
SHA-256, installs it next to the running version (`app.next`), and restarts; if the new version exits with an error
within a minute, the wrapper goes back to the previous version and the app says "The update did not apply".
Progress shows as Downloading…, Installing… and Restarting…, and the data stays.

You can also run `~/.kiko/bin/kiko update` (Windows:
`& "$env:USERPROFILE\.kiko\bin\kiko.cmd" update`), which updates the install it belongs to (its own folder) and keeps
it without a background service if it had none. Or re-run the setup command from
[One-command setup](#one-command-setup) without the code. It keeps the link and the data. A server linked without
the setup command's wrapper (Docker, a source checkout) can't update itself from the app; Settings says so, and it
updates the way it was installed: rebuild the image and recreate the container, or pull the new version and rebuild
(`git pull && bun install && bun run selfhost:build`) then restart. The data directory
carries over. If app.kiko.works says your server needs an update, it's running an older Kiko than the app.

## Differences from Cloudflare

The runner gives the backend the same bindings that a deploy from app.kiko.works gets in your Cloudflare account:
SQLite Durable Objects, plus file storage that stands in for R2 and lives in `state/`. So the same features work.
What changes:

- Everything runs on one machine. There are no edge locations, and the machine must stay on for scheduled routines
  to run.
- Sending email needs Cloudflare's email binding, which isn't available here, the same as on a Cloudflare deploy.
- A computer linked with the one-command setup works only while it's on, awake and online. Its requests go through
  app.kiko.works, so uploads are capped at the app's upload limit. It has no public address of its own, so shared
  pages (`/p/…`) and incoming webhooks (`/api/hooks/…`) can't reach it: give it one with a reverse proxy or tunnel
  if you need those. Slate app pages (`/s/*`) are the exception: they are served through app.kiko.works as before.
