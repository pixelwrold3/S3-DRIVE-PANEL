const fs = require('fs');
const path = require('path');
const initSqlJs = require('sql.js');
const bcrypt = require('bcryptjs');
const config = require('../config');

class DatabaseManager {
  constructor(dbPath = config.dbPath) {
    this.dbPath = dbPath;
    this.SQL = null;
    this.db = null;
    this._inTransaction = false;
  }

  async init({ adminUsername = config.adminUsername, adminPassword = config.adminPassword } = {}) {
    if (this.db) return this;

    const dir = path.dirname(this.dbPath);
    fs.mkdirSync(dir, { recursive: true });

    this.SQL = await initSqlJs();

    if (fs.existsSync(this.dbPath)) {
      const fileBuffer = fs.readFileSync(this.dbPath);
      this.db = new this.SQL.Database(fileBuffer);
    } else {
      this.db = new this.SQL.Database();
    }

    this.db.run('PRAGMA foreign_keys = ON;');
    this._migrate();
    this._cleanupInterruptedRuns();
    this._seedDefaultAdmin(adminUsername, adminPassword);
    this.save();
    return this;
  }

  _migrate() {
    this.db.run(`
      CREATE TABLE IF NOT EXISTS users (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        username TEXT UNIQUE NOT NULL,
        password_hash TEXT NOT NULL,
        role TEXT NOT NULL DEFAULT 'admin',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        user_id INTEGER NOT NULL,
        expires_at TEXT NOT NULL,
        created_at TEXT NOT NULL,
        user_agent TEXT,
        ip_address TEXT,
        FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS backup_jobs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        remote_name TEXT NOT NULL,
        name TEXT NOT NULL,
        source_dirs TEXT NOT NULL,
        remote_dest TEXT NOT NULL DEFAULT '',
        archive_format TEXT NOT NULL DEFAULT 'tar.gz',
        backup_mode TEXT NOT NULL DEFAULT 'snapshot_folders',
        max_part_size_mb INTEGER NOT NULL DEFAULT 1200,
        exclude_patterns TEXT NOT NULL DEFAULT '[]',
        schedule_mode TEXT NOT NULL DEFAULT 'hourly',
        schedule_config TEXT NOT NULL DEFAULT '{}',
        cron_expression TEXT NOT NULL,
        retention_count INTEGER NOT NULL DEFAULT 3,
        enabled INTEGER NOT NULL DEFAULT 1,
        last_run_at TEXT,
        last_status TEXT DEFAULT 'never',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS backup_runs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        job_id INTEGER NOT NULL,
        remote_name TEXT NOT NULL,
        job_name TEXT NOT NULL,
        trigger_type TEXT NOT NULL DEFAULT 'manual',
        status TEXT NOT NULL DEFAULT 'running',
        archive_name TEXT,
        remote_path TEXT,
        archive_size_bytes INTEGER DEFAULT 0,
        files_count INTEGER DEFAULT 0,
        deleted_old_files TEXT DEFAULT '[]',
        error_message TEXT,
        logs TEXT DEFAULT '',
        started_at TEXT NOT NULL,
        finished_at TEXT,
        duration_ms INTEGER DEFAULT 0,
        FOREIGN KEY (job_id) REFERENCES backup_jobs(id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_jobs_remote ON backup_jobs(remote_name);
      CREATE INDEX IF NOT EXISTS idx_runs_job ON backup_runs(job_id, started_at DESC);
      CREATE INDEX IF NOT EXISTS idx_runs_started ON backup_runs(started_at DESC);
      CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions(expires_at);

      CREATE TABLE IF NOT EXISTS app_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
    `);

    const jobCols = this.all('PRAGMA table_info(backup_jobs)').map((c) => c.name);
    if (!jobCols.includes('backup_mode')) {
      this.db.run("ALTER TABLE backup_jobs ADD COLUMN backup_mode TEXT NOT NULL DEFAULT 'snapshot_folders'");
    }
    if (!jobCols.includes('max_part_size_mb')) {
      this.db.run('ALTER TABLE backup_jobs ADD COLUMN max_part_size_mb INTEGER NOT NULL DEFAULT 1200');
    }

    const migratedSnap = this.get('SELECT value FROM app_meta WHERE key = ?', [
      'default_snapshot_folders_v1',
    ]);
    if (!migratedSnap) {
      this.db.run("UPDATE backup_jobs SET backup_mode = 'snapshot_folders' WHERE backup_mode = 'single'");
      this.db.run('INSERT INTO app_meta (key, value) VALUES (?, ?)', [
        'default_snapshot_folders_v1',
        new Date().toISOString(),
      ]);
    }
  }

  _cleanupInterruptedRuns() {
    const now = new Date().toISOString();
    this.db.run(
      `UPDATE backup_runs
       SET status = 'failed',
           error_message = COALESCE(error_message, 'Server stopped while backup was running'),
           finished_at = COALESCE(finished_at, ?)
       WHERE status IN ('running', 'paused')`,
      [now]
    );
    this.db.run(
      `UPDATE backup_jobs
       SET last_status = 'failed'
       WHERE last_status IN ('running', 'paused')`
    );
  }

  _seedDefaultAdmin(username, password) {
    const row = this.get('SELECT COUNT(*) AS cnt FROM users');
    if (row && row.cnt === 0) {
      const now = new Date().toISOString();
      const hash = bcrypt.hashSync(password, 10);
      this.db.run(
        `INSERT INTO users (username, password_hash, role, created_at, updated_at)
         VALUES (?, ?, 'admin', ?, ?)`,
        [username, hash, now, now]
      );
    }
  }

  save() {
    if (!this.db || this._inTransaction) return;
    const data = this.db.export();
    const buffer = Buffer.from(data);
    const tmpPath = `${this.dbPath}.tmp.${process.pid}`;
    fs.writeFileSync(tmpPath, buffer);
    fs.renameSync(tmpPath, this.dbPath);
  }

  all(sql, params = []) {
    const stmt = this.db.prepare(sql);
    try {
      stmt.bind(params);
      const rows = [];
      while (stmt.step()) {
        rows.push(stmt.getAsObject());
      }
      return rows;
    } finally {
      stmt.free();
    }
  }

  get(sql, params = []) {
    const rows = this.all(sql, params);
    return rows.length > 0 ? rows[0] : null;
  }

  run(sql, params = []) {
    this.db.run(sql, params);
    const idRow = this.get('SELECT last_insert_rowid() AS id');
    const changesRow = this.get('SELECT changes() AS changes');
    this.save();
    return {
      lastInsertRowid: idRow ? idRow.id : null,
      changes: changesRow ? changesRow.changes : 0,
    };
  }

  close() {
    if (this.db) {
      this.save();
      this.db.close();
      this.db = null;
    }
  }
}

module.exports = {
  DatabaseManager,
  db: new DatabaseManager(),
};
