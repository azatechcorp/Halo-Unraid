# Halo — Modern Web Control Surface for Unraid

**Halo** is a zero-bloat, glassmorphic web control surface for **Unraid 6.12 & 7.x**, built with a pure Node.js HTTP/WebSocket backend and a React 19 + TypeScript + Tailwind CSS v4 frontend.

It combines kernel-direct host telemetry (`/proc`, `/sys`, `emhttp`, `docker.sock`, `emhttpd.socket`, `libvirt`, `apcupsd`) with automatic fallback and dynamic field-pruning against the official Unraid GraphQL API — so it runs seamlessly with full host mounts or in pure API-only mode.

---

## Highlights

- **Real-Time Dashboard & Launcher** — Customizable section layout, live CPU/per-thread/RAM/ZFS ARC/GPU (NVIDIA NVML, Linux DRM, PCI VFIO fallback)/NIC/Disk I/O/UPS telemetry, and editable container WebUI & custom link shortcuts.
- **Docker Engine, Compose Stacks & Unraid Appstore** — Start/stop/restart/pause containers, inspect config, tail logs, open interactive **xterm.js** `docker exec` TTY consoles, pull/update containers (automatically rebuilding `--net=container:` dependents such as VPN sidecars), manage Images/Networks (`bridge`, `macvlan`, `ipvlan`)/Volumes, deploy Compose or Git-backed Stacks, browse the **Unraid Community Applications** catalog with live XML-to-Compose translation, and schedule container auto-updates.
- **Virtual Machines** — Control KVM domains (start, graceful shutdown, pause, resume, reboot, hard reset, force off), inspect vCPU/RAM/UEFI/disk/NIC/PCI-passthrough hardware from libvirt XML or live QEMU `/proc` command lines, and launch VNC WebUI sessions.
- **Array, Parity & SMART Disks** — Start/stop the Unraid array, run/pause/resume/cancel parity checks with historical parity logs, spin individual or all drives up/down via `emhttpd.socket`, inspect SATA & NVMe SMART attributes + raw `smartctl` output, and acknowledge stable warning baselines (auto-alerting if raw counts rise).
- **File Manager & Public Share Links** — Dual-root Unraid browser (`/mnt/user` shares + `/mnt` disks) with Unraid FUSE-vs-disk same-file data-loss protection, mount-point guards, streaming uploads, drag-and-drop, inline text editor with optimistic `mtime` conflict checks, image/video/audio/PDF previews, recursive `chmod`/`chown`, folder `.zip` streaming, and expiring/password-protected/download-capped `/s/<token>` public share links.
- **Incremental Hard-Link Backups** — Cron-scheduled snapshot backups that hard-link unchanged files (`rsync --link-dest` style) with retention pruning and one-click copy or in-place restore.
- **Unraid Tools & Interactive Host SSH** — Browser-based SSH PTY terminal with Trust-On-First-Use (TOFU) host-key verification and optional AES-256-GCM encrypted credential storage, Mover/Trim/Governor/User-Scripts controls, Unraid `.cfg` & boot file (`go`, `smb-extra.conf`, `vfio-pci.cfg`) editor, PCI/IOMMU/VFIO & CPU-pinning maps, installed `.plg` plugins, live host processes, anonymized Diagnostics `.zip`, and secret-safe Flash Config Backup `.zip`.
- **Multi-User RBAC, TOTP 2FA & Push Alerts** — `viewer`, `operator`, and `admin` roles, Unraid `root` `/boot/config/shadow` SHA-512-crypt sign-in, zero-dependency ISO QR + RFC 6238 TOTP two-factor authentication with 10 single-use recovery codes, active session management, append-only audit log, and push alerts via **ntfy**, **Discord**, **Gotify**, **Telegram**, and **Webhooks**.

---

## Security Architecture

- **Strict CSP without `'unsafe-inline'` in `script-src`**: Static SPA HTML authorizes its inline theme/prefetch boot script via deterministic `'sha256-...'` hashes; `/s/<token>` public share pages use per-request cryptographic `'nonce-...'` tokens.
- **Hardened Cookies**:
  - `halo_session` (`Path=/; HttpOnly; SameSite=Lax`, plus `Secure` over HTTPS / trusted reverse proxy; session-scoped unless *Keep me signed in* sets `Max-Age`). Tokens are SHA-256 hashed at rest in `sessions.json`; stale cookies auto-clear on `/api/auth/status`, and re-login, password change, 2FA reset, or account disablement revokes prior sessions immediately.
  - `halo_sh_<prefix>` (`Path=/api/public/shares/<shareId>; HttpOnly; SameSite=Lax; Max-Age=43200`): path-scoped, HMAC-SHA256 signed unlock cookie bound to a single share ID and expiration timestamp.
- **CSRF & CSWSH Protection**: Every mutating `/api/*` request requires `X-Halo: 1` and rejects `Sec-Fetch-Site: cross-site`; WebSocket upgrades (`/api/docker/exec`, `/api/tools/ssh/ws`) validate same-origin `Origin` against the effective `Host` and consume single-use 2-minute tickets.
- **AES-256-GCM Secret Vault**: Saved SSH credentials, TOTP 2FA secrets, Docker registry/GitHub credentials, and notification channel tokens are encrypted at rest under `/config/.ssh-master.key` (`0600`), while public share cookies are signed with `/config/.share-secret` (`0600`).
- **Container Privilege Model**: Mounting `/var/run/docker.sock`, `/var/run/emhttpd.socket`, and `/mnt` gives the Halo container host-level administration capability. Run Halo on a trusted LAN/VPN (e.g., Tailscale) or behind a TLS reverse proxy with `TRUST_PROXY=true`, `HALO_SECURE_COOKIES=true`, and 2FA enforced for admins. Halo's own `CONFIG_DIR` (`/config`) is automatically blocked from the File Manager and Image Build contexts even when `/mnt` is mounted.

---

## Quick Start (Docker Compose)

Copy [.env.example](.env.example) to `.env`, set `UNRAID_URL` and `UNRAID_API_KEY`, and run:

```bash
docker compose up -d --build
```

For native Unraid installation via Community Applications / `dockerman`, use the template at [deploy/unraid/halo.xml](deploy/unraid/halo.xml).

### Key Environment Variables

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` / `HOST` | `8080` / `0.0.0.0` | HTTP & WebSocket listen port and bind address |
| `CONFIG_DIR` | `/config` | Persistent Halo state, encrypted vault, stacks, and audit logs |
| `UNRAID_URL` | *(empty)* | Unraid server URL (e.g. `http://192.168.1.10`) |
| `UNRAID_API_KEY` | *(empty)* | Unraid GraphQL API key (`Settings → Management Access → API Keys`) |
| `UNRAID_TLS_VERIFY` | `false` | Verify TLS certificates when `UNRAID_URL` uses `https://` (set `true` with a valid cert) |
| `TRUST_PROXY` | `false` | Trust `X-Forwarded-For` / `X-Forwarded-Proto` from non-loopback reverse proxies |
| `HALO_SECURE_COOKIES` | `false` | Force `Secure` attribute on all cookies even without `X-Forwarded-Proto: https` |
| `HALO_UNRAID_LOGIN` | `true` | Allow Unraid `root` sign-in verified against `/host/boot-config/shadow` |
| `HALO_ADMIN_USER` / `HALO_ADMIN_PASSWORD` | *(empty)* | Optional bootstrap admin account for API-only deployments |
| `APCUPSD` | *(empty)* | Optional `host:3551` address for `apcupsd` NIS UPS telemetry |

---

## Local Development & Verification

```bash
# Install dependencies
npm install

# Type-check frontend TypeScript
npm run typecheck

# Build production SPA bundle into dist/
npm run build

# Run backend API, parser, security, CSP & cookie test suite
npm run test:api

# Run full Playwright E2E browser suite (Full mode, API-only mode, First-run mode)
npm run test:e2e
```
