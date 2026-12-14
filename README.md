# rclone Automated Backup Panel (Ubuntu 24.04)

A **Node.js + Python 3** web panel for **Ubuntu 24.04** that integrates directly with Linux `rclone` remotes (Google Drive, AWS S3, Cloudflare R2, MinIO, Wasabi, etc.) to run customizable scheduled `.tar` / `.tar.gz` directory backups with upload-verified retention cleanup.

---

## Features

- **Linux `rclone` Auto-Discovery:** Automatically reads all remotes configured via `rclone config` on your Ubuntu server (`rclone listremotes --long` + metadata), never storing cloud credentials inside the panel.
- **Strict Login & Protected Page URLs:**
  - Dedicated `/login` page with `bcryptjs` password hashing & signed `HttpOnly` server-side sessions.
  - Distinct URLs per view (`/remotes`, `/remotes/:remoteName`, `/remotes/:remoteName/jobs/:jobId`, `/logs`, `/settings`).
  - Direct URL pasting while logged out immediately redirects (`302`) to `/login` on the server — no page content or API data is exposed unauthenticated.
- **Full Machine Directory Browser:** Browse directories anywhere on your Ubuntu machine (`/`, `/home`, `/var/www`, `/etc`, etc.) directly inside the UI and pick one or multiple directories per backup job.
- **Multiple Automated Backups per Remote:** Create as many independent jobs as you want inside any remote, with custom schedules:
  - Every N minutes
  - Every hour / every N hours
  - Daily, Weekly, Monthly
  - Custom 5-field Cron expression with live next-run preview
- **Tar Packaging + Exact Naming:** Python worker (`worker/backup_worker.py`) creates `.tar.gz` or `.tar` archives named:
  ```text
  <Job Name> (<Directory>) <YYYY-MM-DD_HH-MM-SS>.tar.gz
  ```
  Example: `Automated Backup (mysite) 2026-12-14_22-45-00.tar.gz`
- **Safe Post-Upload Retention:**
  - Configurable per job (e.g., keep `3` latest backups on the remote; `0` = keep all).
  - Uploads the new archive and verifies it exists on the remote first via `rclone lsjson`.
  - **Only after upload verification succeeds**, deletes the oldest backups beyond your retention limit (e.g., deletes the 4th oldest after the new one is safely uploaded). If upload fails, existing backups are untouched.

---

## Default Login Credentials

On first startup (when the SQLite database has no users), a default admin account is automatically seeded using `.env` (`ADMIN_USERNAME` and `ADMIN_PASSWORD`):

- **Username:** `admin`
- **Password:** `BackupAdmin@2026`

> **Important:** Change the default password immediately after your first login via **Settings & Users** (`/settings`), or set custom credentials in `.env` before the first run.

---

## Quick Setup on Ubuntu 24.04

### 1. Configure `rclone` Remotes on Linux

Make sure your Google Drive or S3 remotes are configured in `rclone` under the user that will run the panel:

```bash
sudo apt update && sudo apt install -y rclone
rclone config
rclone listremotes
```

### 2. Install & Start via Script (Recommended)

```bash
sudo bash scripts/install-ubuntu.sh
```

This installs Node.js 20 LTS (if needed), Python 3, `rclone`, npm dependencies, generates a `.env`, and sets up & starts the `rclone-backup-panel` `systemd` service on port `3080`.

### 3. Manual Setup (Alternative)

```bash
cp .env.example .env
# Edit .env (set SESSION_SECRET, ADMIN_PASSWORD, RCLONE_CONFIG, TZ)
npm install --omit=dev
npm start
```

Open `http://<your-server-ip>:3080/login` in your browser.

---

## Architecture

- `src/server.js` / `src/app.js`: Express web server, security headers, strict auth gates (`requirePageAuth`, `requireApiAuth`).
- `src/db/database.js`: SQLite persistence (`sql.js` WASM — zero C++ native compile requirements) for users, sessions, backup jobs, and run logs.
- `src/services/rclone.js`: Safe `execFile` wrapper for `rclone listremotes`, `config dump`, `about`, `lsjson`, and `deletefile`.
- `src/services/filesystem.js`: Ubuntu/Linux server directory tree explorer.
- `src/services/scheduler.js`: `croner`-powered scheduler with per-job overlap protection.
- `src/services/runner.js`: Spawns `worker/backup_worker.py` and streams structured JSON progress logs into SQLite.
- `worker/backup_worker.py`: Python 3 worker handling tar creation, exclusion patterns, `rclone copyto` upload, remote verification, temp file cleanup, and post-upload retention deletion.

---

## Running Tests

```bash
npm test
npm run test:py
```
