# Self-hosting Kiko

Run Kiko's backend on a VPS or your own computer instead of Cloudflare. The runner starts the same backend Worker
on [workerd](https://github.com/cloudflare/workerd) (Cloudflare's open-source Workers runtime, through Miniflare). It
keeps everything (chats, memory, files, settings, scheduled routines) in one data directory on your disk and serves
the Yuki web app at the same address.

You can use it three ways:

- **Linked to app.kiko.works, with one command** (the easy way). Sign in at app.kiko.works, choose **Or use your own
  computer or server**, and paste the command it shows into a terminal on the computer or VPS. Nothing to open,
  forward or configure: see [One-command setup](#one-command-setup).
- **On its own address.** Open `https://kiko.example.com` (or `http://localhost:8787` on your computer) and sign in
  with the server's access key. No account anywhere else.
- **From app.kiko.works, by address.** Under **Already have a server at an HTTPS address?**, enter the server's public
  HTTPS address and access key. app.kiko.works stores the key encrypted and forwards your requests to your server.

## One-command setup

The app shows a command like this, with a code that works once and expires after 15 minutes:

```sh
curl -fsSL https://app.kiko.works/install.sh | sh -s -- --pair <code>
```

It runs on macOS and Linux (x64 or arm64) without root, and:

1. installs Kiko into `~/.kiko`, with a private copy of Node.js 24 if the computer has no Node 22.19 or newer
   (downloaded from nodejs.org and checked against its published SHA-256);
2. links the computer to your account with the code;
3. keeps Kiko running in the background and starts it with the computer: a LaunchAgent on macOS, a systemd service
   on Linux (a user service with lingering when you aren't root), or a plain background process otherwise;
4. waits until the app can reach it. The app moves on to the next step by itself.

The server then keeps one outbound connection open to app.kiko.works, which carries your requests to it. It listens
only on `127.0.0.1`, so nothing on the computer is exposed to the network, and no tunnel or domain is needed. The
connection is authenticated with the server's access key, which app.kiko.works stores encrypted.

Read the script before running it: `curl -fsSL https://app.kiko.works/install.sh | less`. Options:

| Option         | Meaning                                                                          |
| -------------- | -------------------------------------------------------------------------------- |
| `--name <n>`   | What to call the computer in the app (default: its host name)                     |
| `--port <n>`   | Local port, on `127.0.0.1` only (default: 8787, or the next free one)             |
| `--no-service` | Install and link, but don't start Kiko or set it to start with the computer       |

Afterwards, `~/.kiko/bin/kiko` manages it:

```sh
~/.kiko/bin/kiko logs        # follow the log
~/.kiko/bin/kiko restart     # restart the background service
~/.kiko/bin/kiko key         # print the access key
~/.kiko/bin/kiko uninstall   # stop and remove Kiko, keeping your data in ~/.kiko/data
```

To update, run `curl -fsSL https://app.kiko.works/install.sh | sh` (Settings → Account and backend shows it). It
keeps the link and the data. To link the computer again, or to another account, get a new command from the app.
Disconnecting the backend in Settings unlinks the computer, and Kiko on it stops trying to connect.

A Docker container or a source checkout links the same way: take the code from the command and run the runner's
`pair --code <code>` command (`docker exec kiko node /app/kiko-selfhost.mjs pair --code <code>`, or
`bun run selfhost pair --code <code>`), then restart it.

## Requirements

- Node.js 22.19 or newer (Node 24 recommended), on Linux (x64 or arm64, with glibc) or macOS. The setup command
  installs it for you when needed. Windows should work too, since workerd supports it, but nobody has tested it.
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
  `docker exec kiko node /app/kiko-selfhost.mjs key`; after the one-command setup, `~/.kiko/bin/kiko key`.
- `node apps/selfhost/src/main.ts rotate-key` replaces it. Restart the runner afterwards. This signs out every
  browser, and app.kiko.works needs the new key: run a new setup command from the app (for a linked server), or
  disconnect the backend in Settings → Account and backend and connect it again.
- Setting `KIKO_ACCESS_KEY` in the environment overrides the stored key.

## Data and backups

Everything is in the data directory (`/data` in Docker, `~/.kiko/data` after the one-command setup):

| Path           | What it holds                                                          |
| -------------- | ---------------------------------------------------------------------- |
| `secrets.json` | The access key and the vault key that encrypts saved provider keys     |
| `state/`       | Every SQLite database and stored file                                  |
| `relay.json`   | The link to app.kiko.works, after the one-command setup or `pair`      |

Back up both together, ideally with the runner stopped. Without `secrets.json`'s vault key, saved provider sign-ins
can't be decrypted. Settings → Maintenance → Download backup also exports your memory, skills, files and routines
as a ZIP.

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

| Variable                                  | Default                    | Meaning                                                    |
| ----------------------------------------- | -------------------------- | ---------------------------------------------------------- |
| `KIKO_HOST`                               | `127.0.0.1`                | Interface to listen on (`0.0.0.0` in Docker)               |
| `KIKO_PORT` / `PORT`                      | `8787`                     | Port                                                       |
| `KIKO_DATA_DIR`                           | `./kiko-data`              | Data directory                                             |
| `KIKO_PUBLIC_URL`                         | unset                      | Address browsers use, such as `https://kiko.example.com`   |
| `KIKO_TRUST_PROXY`                        | on when listening locally  | Trust a proxy's `X-Forwarded-Proto` and `X-Forwarded-Host` |
| `KIKO_SERVE_WEB`                          | `true`                     | `false` serves the API only                                |
| `KIKO_ACCESS_KEY`, `VAULT_MASTER_KEY`     | generated                  | Override the keys in `secrets.json`                        |
| `DEFAULT_TIMEZONE`                        | the machine's time zone    | Time zone for schedules                                    |

The backend's own settings (`EMAIL_OWNER`, `KIKO_MODEL`, `GITHUB_TOKEN`, `COMPOSIO_API_KEY`, `VAPID_*`, …) pass
through from the environment unchanged.

## Updating

After the one-command setup, run `curl -fsSL https://app.kiko.works/install.sh | sh` again. From source, pull the
new version and rebuild: `git pull && bun install && bun run selfhost:build`, then restart. With Docker,
rebuild the image and recreate the container. The data directory carries over. If app.kiko.works says your server
needs an update, it's running an older Kiko than the app.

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
  if you need those.
