# 🛡️ Project Watchtower

> **Windows 11 Screen Time Monitoring, Analysis, and Parental Control Ecosystem**

Watchtower is a parental-control system for **Windows 11**. It pairs a lean native **Rust** background daemon on the child's PC with a **Node.js (Fastify + TypeScript)** backend and a **React + Tailwind** parent dashboard, deployable to **Railway**, **Podman**, or **Docker**.

---

## ✨ Features

### Monitoring & analytics
- ⏱️ **Real-time focus & idle tracking** — active foreground app, window title, and idle state via native Win32 APIs (`GetForegroundWindow`, `GetLastInputInfo`). Screen time stops counting after 2 minutes without input, and immediately while the desktop is locked.
- 📊 **Usage analytics** — per-day totals, 24-hour distribution, multi-day history, and a **granular activity timeline**.
- 🏷️ **Editable categories** — reassign any app's category inline in the timeline; the override is saved on the device policy and **re-labels history** and category totals.
- 📺 **Deep telemetry** — YouTube video titles from browser tabs and IM chat context (Discord, Telegram, WeChat, WhatsApp, …) without browser extensions. *(Telemetry content stays in the dashboard and is never sent to Slack.)*

### Enforcement
- 🔒 **Workstation lock** on bedtime curfew, daily-limit exhaustion, emergency lock, or remote lock — **re-issued every heartbeat** so an unlock is re-locked within seconds. Locks never close apps, so no work is lost.
- 🖥️ **Applies everywhere** — session controls fire even at the desktop / lock screen / with no window focused (not only inside apps).
- 🛑 **Per-app & per-category limits** and always-blocked apps (`TerminateProcess`).
- 📅 **Weekend-only categories** — mark a category (e.g. Games) as allowed only on Saturday/Sunday (device-local); its apps are closed Monday–Friday, and its daily quota still applies on weekends.
- 🌍 **Timezone-correct** — bedtime, daily reset, and hour buckets are evaluated in the **device's local time** (the client reports its UTC offset), independent of where the server runs.
- 📴 **Offline enforcement** — the client caches the upcoming curfew, daily remaining time, and parent locks so it still locks the device without a connection, and reports screen time counted offline once reconnected.
- ⚠️ **5-minute warning** toast before time runs out.

### Remote control (parent dashboard)
- ⚡ **Near-instant sync** over a persistent WebSocket.
- ➕➖ **Bonus time** — grant (+15m / +30m / +1h) or **remove** bonus (−15m / Clear Bonus).
- 🚨 **Instant emergency lock / unlock** and remote **app kill**.
- 🗓️ **Daily quota + bedtime curfew** configuration, with an optional different curfew for each day of the week. Each day's entry is the curfew that starts on that day, so Friday 23:00 to 09:00 unlocks on Saturday at 09:00.

### Security
- 🔑 **No hardcoded password** — a strong random dashboard password is generated on first boot (or set via `ADMIN_PASSWORD`).
- 🔐 **Session tokens** that expire and can be revoked; **header-only** (never in URLs); dashboard WebSocket uses short-lived single-use tickets.
- ✋ **Re-authentication for sensitive actions** — granting/removing bonus, unlocking, and changing quotas require the parent password again, so a stolen session token alone can't use them.
- 🚦 **Brute-force protection** — proxy-spoof-resistant rate limiting with exponential backoff + lockout.
- 🪪 **Optional device authentication** — per-device enrollment tokens (`REQUIRE_DEVICE_AUTH`).
- 🧱 Helmet security headers, CORS allowlist, validated/size-capped WebSocket messages.

### Operations
- 🔄 **Client self-update** — the daemon periodically checks the published release checksum and hot-swaps itself (SHA-256 verified, atomic, rollback on failure).
- 🔔 **Slack logging** — security & activity events to a channel via webhook (see below).
- ☁️ **Container/Railway ready** with GitHub auto-deploy.

---

## 🏗️ Architecture Overview

```
 ┌─────────────────────────────────────────────────────────┐
 │                   Windows 11 Host PC                     │
 │  ┌───────────────────────────────────────────────────┐  │
 │  │ Watchtower Rust Daemon (Scheduled Task, user       │  │
 │  │  session; auto-restart + self-update)              │  │
 │  │  • Win32 activity & idle tracker                   │  │
 │  │  • Enforcer (TerminateProcess / forced logoff)     │  │
 │  │  • 5-minute warning toasts                         │  │
 │  │  • YouTube & IM telemetry inspector                │  │
 │  │  • WebSocket client (tokio-tungstenite, wss)       │  │
 │  └──────────────────────────▲────────────────────────┘  │
 └─────────────────────────────┼───────────────────────────┘
                               │ Secure WebSocket (wss/TLS)
                               ▼
 ┌─────────────────────────────────────────────────────────┐
 │               Railway / Cloud Backend                    │
 │  ┌───────────────────────────────────────────────────┐  │
 │  │ Node.js Server (Fastify + WebSockets, SQLite)      │  │
 │  │  • Quota ledger & policy sync (device-local time)  │  │
 │  │  • Enforcement engine · telemetry aggregator       │  │
 │  │  • Auth/session manager · device enrollment        │  │
 │  │  • Slack notifier                                  │  │
 │  └──────────────────────────▲────────────────────────┘  │
 │  ┌──────────────────────────┴────────────────────────┐  │
 │  │ React / Tailwind Web Dashboard (Parent Portal)     │  │
 │  │  • Live view · remote kill · emergency lock        │  │
 │  │  • Quota & bedtime · bonus add/remove              │  │
 │  │  • Analytics, timeline & editable categories       │  │
 │  └───────────────────────────────────────────────────┘  │
 └─────────────────────────────────────────────────────────┘
```

---

## 🚀 Quick Start

### 1. Run the backend & dashboard locally

```bash
cd backend
npm install
npm run build:web       # Build React/Tailwind frontend
npm run build:server    # Compile TypeScript backend
npm start               # http://localhost:4000
```

### 2. Run with Podman / Docker

```bash
podman build -t watchtower-server .
podman run -d -p 4000:4000 -v watchtower-data:/app/data --name watchtower watchtower-server
```

### 3. Deploy to Railway

1. Push this repository to GitHub.
2. In **Railway**, connect the service to the GitHub repo (**Settings → Source**) so pushes to `main` auto-deploy. (CLI: `railway service source connect --repo <owner>/<repo> --branch main`.)
3. Railway detects the `Dockerfile` and deploys.
4. Set the environment variables below as needed.

---

## 🔐 Security configuration

On first boot Watchtower seeds the dashboard password from `ADMIN_PASSWORD` (if set, ≥ 8 chars); otherwise it **generates a random password and prints it once to the server logs** (and to Slack if configured). Grab it, then change it from the dashboard.

| Env var | Purpose | Default |
|---|---|---|
| `ADMIN_PASSWORD` | Dashboard password on first boot (min 8 chars) | random (logged once) |
| `RESET_PASSWORD=true` | Re-seed the password on next boot, then remove it | off |
| `SESSION_TTL_HOURS` | Dashboard session token lifetime | `4` |
| `ALLOWED_ORIGINS` | Comma-separated CORS allowlist for the dashboard origin(s) | reflect (no credentials) |
| `TRUST_PROXY` | `false` if the server is exposed directly with no proxy | on (Railway proxy) |
| `TRUST_PROXY_HOPS` | Trusted proxy hops for client-IP resolution (rate limiting) | `1` |
| `DEVICE_ENROLLMENT_SECRET` | Secret required to enroll a client device (min 16 chars); authoritative when set | random |
| `REQUIRE_DEVICE_AUTH=true` | Reject client WebSocket connections without a valid device token | off |
| `SLACK_WEBHOOK_URL` | Incoming-webhook URL for event logging (see below) | off |

Sensitive dashboard actions (grant/remove bonus, unlock, quota/bedtime changes) require the parent password to be re-entered even with a valid session.

### Device authentication (optional, recommended)

Set `REQUIRE_DEVICE_AUTH=true` and a `DEVICE_ENROLLMENT_SECRET`, then install clients with the enrollment key so each device gets a device-bound token:

```powershell
irm "https://<your-server>/api/install.ps1?key=<DEVICE_ENROLLMENT_SECRET>" | iex
```

With `REQUIRE_DEVICE_AUTH` off (default) the classic one-liner still works and existing clients keep connecting — enable enforcement only after devices are re-enrolled with a key.

### 🔔 Slack logging

Set `SLACK_WEBHOOK_URL` to an incoming-webhook URL to receive events in a channel:

- 🔑 first-boot/reset dashboard password · 🛰️ server start
- ✅ successful login · ⚠️ failed login · 🔒 auth lockout · 🔧 password change · 🗑️ uninstall issued
- ⚙️ quota/bedtime change · ➕/➖ bonus granted/removed · 🔒/🔓 emergency lock · 🗡️ kill-app
- 🟢/🔴 device connect/disconnect · 🚫 rejected unauthenticated device
- 🌙 **in use during curfew** · 🕗 reported timezone-offset change · ⚠️ client auto-update disabled

Telemetry *content* (YouTube titles, chat text) is never sent to Slack.

---

## Tray and menu bar status

The client shows a status icon in the system tray on Windows and in the menu bar on macOS.

On Windows, the icon displays a short badge with the child's remaining screen time today (whole hours when an hour or more is left, or minutes when under an hour). Hovering over the icon shows a summary tooltip. Clicking the icon opens a read-only menu with the child's remaining daily time, the next or active curfew, and any active category limits (including weekend-only rules). When the device is unlinked, has no daily limit, or is not connected to the server, the icon falls back to the standard shield icon and the menu explains the current state.

On macOS, the menu bar shows the remaining screen time today (or a clock symbol when there is no daily limit, the device is unlinked, or the client is not connected). Clicking it opens the same read-only menu.

The menu is informational only and has no controls to quit or change the client.

---

## 💻 Windows client

### Install (1-line)

```powershell
irm https://watchtower-production-3b1e.up.railway.app/api/install.ps1 | iex
```

What it does:
1. Downloads the latest `watchtower.exe` from GitHub Releases.
2. Writes `config.json` (server URL, device id = `$env:COMPUTERNAME`; auto-upgrades `ws://` → `wss://` for remote hosts).
3. Registers a **Scheduled Task** (at-logon trigger, auto-restart) in the interactive user session, and starts the process hidden.
4. With `?key=<DEVICE_ENROLLMENT_SECRET>`, enrolls the device and stores a device token.

After a device runs this build once, it **self-updates** from future releases — no reinstall needed.

### Install for a child's Standard account (hardened, run by an admin)

The plain one-liner installs for whoever runs it, and that account can remove it. To install for a child's Standard account so they can't, open PowerShell **as administrator** (from any session) and pass the child's Windows account name:

```powershell
irm "https://watchtower-production-3b1e.up.railway.app/api/install.ps1?user=<child-account>" | iex
```

Add `&key=<DEVICE_ENROLLMENT_SECRET>` if device authentication is on. In this mode the installer:
1. Installs to `C:\ProgramData\Watchtower` and restricts the folder to SYSTEM and Administrators only.
2. Registers a SYSTEM supervisor task (`SystemDiagnosticsWatchdog`, at startup and every minute) that runs the client as SYSTEM inside the child's signed-in session, and removes any earlier per-user install from the child's profile.
3. Registers a SYSTEM task (`SystemDiagnosticsUpdateTask`, at startup and every 30 minutes) that applies SHA-256-verified updates.

Because the client runs as SYSTEM, a Standard account gets access denied when trying to end it in Task Manager. In this mode the client saves its offline schedule and pending offline time to `state.json` next to `config.json`, and the supervisor disconnects the child's session if a lock is due while the client cannot stay running. Run the uninstaller from an elevated PowerShell to remove a hardened install.

### Uninstall (password-protected)

```powershell
irm https://watchtower-production-3b1e.up.railway.app/api/uninstall.ps1 | iex
```
The removal payload is fetched in-memory only after the parent password is verified. (Pass it directly with `-Password "<your-password>"`.)

### Client config (`config.json`)

```json
{
  "server_url": "wss://<your-server>/ws/client",
  "device_id": "CHILD-PC",
  "auth_token": "<set automatically when enrolled>",
  "allow_insecure": false,
  "auto_update": true,
  "update_check_interval_secs": 1800,
  "heartbeat_interval_secs": 3
}
```

### Build from source (developers)

```powershell
cd client
cargo build --release
cargo run -- --config config.json --foreground
```

---

## 🍎 macOS client

The macOS client runs on Apple Silicon Macs with macOS 14 or later. It is installed by the parent for the child's Standard account, the same way as the hardened Windows install.

### Install

Log in to the Mac with an admin account, open Terminal and run, with the child account's short name (the name of their home folder):

```bash
curl -fsSL "https://watchtower-production-3b1e.up.railway.app/api/install.sh?user=<child-short-name>" | sudo bash
```

Add `&key=<DEVICE_ENROLLMENT_SECRET>` inside the quotes if device authentication is on. `sudo` asks for the admin password. The installer stops with an error unless it runs as root on an Apple Silicon Mac with macOS 14 or later and the account exists. It warns if the child account is an administrator, because an administrator can remove Watchtower.

It installs these files, all owned by root:

1. `/Library/Application Support/Watchtower/watchtower`, the client, downloaded from GitHub Releases and checked against its published SHA-256.
2. `/Library/Application Support/Watchtower/config.json`, with the same fields the Windows installer writes. The device id is the Mac's local host name.
3. `/Library/Application Support/Watchtower/local.systemdiagnostics.host.plist`, a launch agent that runs the client as the child inside their login session and restarts it if it exits.
4. `/Library/Application Support/Watchtower/helper.sh` and `/Library/LaunchDaemons/local.systemdiagnostics.helper.plist`, a root launch daemon that runs the helper at startup and every minute. The helper loads the agent into the child's session whenever they are logged in and starts it again if the child stopped or unloaded it.

The child can read the client and its config but cannot change or delete them. Running the installer again replaces an earlier install. The client starts within a minute of the child logging in.

The lock fallback (`pmset displaysleepnow`) only locks the Mac when the child's account asks for the password immediately after sleep. macOS gives root no reliable way to set this for another account, so the installer reminds you: log in as the child once and set System Settings, Lock Screen, "Require password after screen saver begins or display is turned off" to Immediately.

### Updates

The client does not update itself on macOS. Every 30 minutes the helper compares the installed binary with the `watchtower-macos-arm64.sha256` published with the latest release. When they differ it downloads the new binary next to the old one, checks its hash, renames it over the old file and restarts the client. A failed download or a hash mismatch leaves the old client running, and the helper tries again on its next 30-minute check.

### Uninstall (password-protected)

From an admin account:

```bash
curl -fsSL https://watchtower-production-3b1e.up.railway.app/api/uninstall.sh | sudo bash
```

It asks for the Watchtower parent password without showing it, sends it to the server in the request body and runs the removal script the server returns after the password checks out. The removal script unloads the agent from every login session, unloads the daemon and deletes both plists, the install folder and the helper log.

### Limits

- The client is not signed with an Apple Developer ID (see `docs/adr/0001-unsigned-macos-client.md`). The `curl | sudo bash` install works because files downloaded with `curl` carry no quarantine flag.
- macOS devices send no window titles, so the dashboard has no YouTube or chat telemetry for them.
- macOS shows a "Background Items Added" notification when the daemon is installed, and the item appears in System Settings, General, Login Items. Leave it switched on there.
- A determined child can still stop the client in their own session for up to a minute at a time, or block the network. The disconnect shows up in Slack, as on Windows.

---

## 🛡️ Tamper resilience — what it does and doesn't do

Watchtower makes casual bypass harder and, more importantly, **visible**:

- Disguised binary/task names, hidden window, single-instance guard.
- Scheduled-task **auto-restart** (and restart at each logon).
- **Detection**: device connect/disconnect, in-use-during-curfew, offset-change, and auto-update-disabled alerts to Slack.

**It is not tamper-proof against a local administrator.** A child with admin rights can stop the process, edit config, block the server, or uninstall. For genuine enforcement against an admin user:

1. **Remove the child's admin rights** (make them a Standard user) — the single most effective step.
2. Enforce curfew **below the app**: Microsoft **Family Safety** (account-level screen time) and/or a **router/DNS** schedule — a local admin can't override the router.

Treat Watchtower's on-device enforcement as a strong default plus an alerting layer, not an admin-proof lock.

---

## 🧪 Testing

```bash
cd backend && npm test      # Vitest: auth, store, rules engine
cd client  && cargo test    # updater helpers, path handling
```

CI (GitHub Actions) builds + tests the backend and compiles/tests the Windows client on every pull request.

## License

MIT. See [LICENSE](LICENSE).
