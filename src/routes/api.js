const express = require('express');
const bcrypt = require('bcryptjs');
const config = require('../config');
const { db } = require('../db/database');
const { requireApiAuth } = require('../services/auth');
const rcloneService = require('../services/rclone');
const fsService = require('../services/filesystem');
const {
  formatJobRow,
  isJobRunning,
  isJobPaused,
  getRunningRunId,
  pauseJob,
  resumeJob,
  killJob,
  executeJob,
} = require('../services/runner');
const {
  buildCronFromSchedule,
  describeSchedule,
  previewCron,
  getNextRunAt,
  syncScheduler,
} = require('../services/scheduler');

const router = express.Router();

// Every API route here requires authentication
router.use(requireApiAuth);

function enrichJob(row) {
  const job = formatJobRow(row);
  const active = isJobRunning(job.id);
  const paused = isJobPaused(job.id);
  return {
    ...job,
    active,
    paused,
    running: active && !paused,
    active_run_id: getRunningRunId(job.id),
    schedule_summary: describeSchedule(job.schedule_mode, job.schedule_config, job.cron_expression),
    next_run_at: getNextRunAt(job.cron_expression, job.enabled),
  };
}

function parseExcludes(raw) {
  if (Array.isArray(raw)) {
    return raw.map((s) => String(s).trim()).filter(Boolean);
  }
  if (typeof raw === 'string') {
    return raw
      .split(/[\n,]+/)
      .map((s) => s.trim())
      .filter(Boolean);
  }
  return [];
}

function validateJobPayload(body) {
  const name = String(body.name || '').trim();
  if (!name || name.length > 100) {
    throw new Error('Job name is required (max 100 characters)');
  }

  const sourceDirs = fsService.validateSourceDirs(body.source_dirs);
  const remoteDest = rcloneService.normalizeRemoteSubpath(body.remote_dest || '');
  const archiveFormat = body.archive_format === 'tar' ? 'tar' : 'tar.gz';
  const backupMode = body.backup_mode === 'snapshot_folders' ? 'snapshot_folders' : 'single';
  const rawPartMb =
    body.max_part_size_mb === undefined || body.max_part_size_mb === ''
      ? 1200
      : parseInt(body.max_part_size_mb, 10);
  if (Number.isNaN(rawPartMb) || rawPartMb < 0 || rawPartMb > 10240) {
    throw new Error('Max part size must be between 0 (no split) and 10240 MB');
  }
  const excludePatterns = parseExcludes(body.exclude_patterns);

  const retentionCount = parseInt(body.retention_count, 10);
  if (Number.isNaN(retentionCount) || retentionCount < 0 || retentionCount > 365) {
    throw new Error('Retention count must be between 0 (unlimited) and 365');
  }

  const scheduleMode = String(body.schedule_mode || 'hourly');
  const scheduleConfig = body.schedule_config || {};
  const { cronExpression, normalizedConfig } = buildCronFromSchedule(scheduleMode, scheduleConfig);

  const enabled = body.enabled === undefined ? true : Boolean(body.enabled);

  return {
    name,
    sourceDirs,
    remoteDest,
    archiveFormat,
    backupMode,
    maxPartSizeMb: rawPartMb,
    excludePatterns,
    retentionCount,
    scheduleMode,
    scheduleConfig: normalizedConfig,
    cronExpression,
    enabled,
  };
}

// --- Filesystem Browser ---
router.get('/fs/browse', (req, res) => {
  try {
    const showHidden = req.query.showHidden === '1' || req.query.showHidden === 'true';
    const data = fsService.browseDirectory(req.query.path, { showHidden });
    return res.json(data);
  } catch (err) {
    return res.status(err.statusCode || 400).json({ error: err.message });
  }
});

// --- Cron Preview ---
router.post('/cron/preview', (req, res) => {
  try {
    const { schedule_mode = 'hourly', schedule_config = {} } = req.body || {};
    const { cronExpression, normalizedConfig } = buildCronFromSchedule(
      schedule_mode,
      schedule_config
    );
    const preview = previewCron(cronExpression, 5);
    return res.json({
      ...preview,
      summary: describeSchedule(schedule_mode, normalizedConfig, cronExpression),
    });
  } catch (err) {
    return res.status(400).json({ valid: false, error: err.message });
  }
});

// --- rclone Remotes ---
router.get('/remotes', async (req, res) => {
  const result = await rcloneService.listRemotes();
  return res.json(result);
});

router.get('/remotes/:remoteName/lsd', async (req, res) => {
  try {
    const remoteName = req.params.remoteName;
    if (!rcloneService.isValidRemoteName(remoteName)) {
      return res.status(400).json({ error: 'Invalid remote name' });
    }
    const subpath = String(req.query.path || '');
    const dirs = await rcloneService.listRemoteDirs(remoteName, subpath);
    return res.json({
      remoteName,
      currentPath: rcloneService.normalizeRemoteSubpath(subpath),
      directories: dirs,
    });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

// --- Backup Jobs CRUD ---
router.get('/remotes/:remoteName/jobs', (req, res) => {
  const remoteName = req.params.remoteName;
  if (!rcloneService.isValidRemoteName(remoteName)) {
    return res.status(400).json({ error: 'Invalid remote name' });
  }
  const jobs = db
    .all('SELECT * FROM backup_jobs WHERE remote_name = ? ORDER BY id DESC', [remoteName])
    .map(enrichJob);
  return res.json({ jobs });
});

router.post('/remotes/:remoteName/jobs', async (req, res) => {
  try {
    const remoteName = req.params.remoteName;
    if (!rcloneService.isValidRemoteName(remoteName)) {
      return res.status(400).json({ error: 'Invalid remote name' });
    }

    const remoteInfo = await rcloneService.getRemoteInfo(remoteName);
    if (!remoteInfo.installed) {
      return res.status(400).json({ error: remoteInfo.error || 'rclone is not installed' });
    }
    if (!remoteInfo.remote) {
      return res.status(404).json({
        error: `rclone remote "${remoteName}" was not found in Linux rclone config`,
      });
    }

    const v = validateJobPayload(req.body || {});
    const now = new Date().toISOString();

    const result = db.run(
      `INSERT INTO backup_jobs (
        remote_name, name, source_dirs, remote_dest, archive_format,
        backup_mode, max_part_size_mb,
        exclude_patterns, schedule_mode, schedule_config, cron_expression,
        retention_count, enabled, last_status, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'never', ?, ?)`,
      [
        remoteName,
        v.name,
        JSON.stringify(v.sourceDirs),
        v.remoteDest,
        v.archiveFormat,
        v.backupMode,
        v.maxPartSizeMb,
        JSON.stringify(v.excludePatterns),
        v.scheduleMode,
        JSON.stringify(v.scheduleConfig),
        v.cronExpression,
        v.retentionCount,
        v.enabled ? 1 : 0,
        now,
        now,
      ]
    );

    syncScheduler();
    const created = db.get('SELECT * FROM backup_jobs WHERE id = ?', [result.lastInsertRowid]);
    return res.status(201).json({ job: enrichJob(created) });
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }
});

router.get('/jobs/:jobId', (req, res) => {
  const jobId = parseInt(req.params.jobId, 10);
  const raw = db.get('SELECT * FROM backup_jobs WHERE id = ?', [jobId]);
  if (!raw) {
    return res.status(404).json({ error: 'Backup job not found' });
  }
  const runs = db.all('SELECT * FROM backup_runs WHERE job_id = ? ORDER BY started_at DESC LIMIT 30', [
    jobId,
  ]);
  return res.json({ job: enrichJob(raw), runs });
});

router.put('/jobs/:jobId', (req, res) => {
  try {
    const jobId = parseInt(req.params.jobId, 10);
    const existing = db.get('SELECT * FROM backup_jobs WHERE id = ?', [jobId]);
    if (!existing) {
      return res.status(404).json({ error: 'Backup job not found' });
    }

    const v = validateJobPayload(req.body || {});
    const now = new Date().toISOString();

    db.run(
      `UPDATE backup_jobs
       SET name = ?, source_dirs = ?, remote_dest = ?, archive_format = ?,
           backup_mode = ?, max_part_size_mb = ?,
           exclude_patterns = ?, schedule_mode = ?, schedule_config = ?,
           cron_expression = ?, retention_count = ?, enabled = ?, updated_at = ?
       WHERE id = ?`,
      [
        v.name,
        JSON.stringify(v.sourceDirs),
        v.remoteDest,
        v.archiveFormat,
        v.backupMode,
        v.maxPartSizeMb,
        JSON.stringify(v.excludePatterns),
        v.scheduleMode,
        JSON.stringify(v.scheduleConfig),
        v.cronExpression,
        v.retentionCount,
        v.enabled ? 1 : 0,
        now,
        jobId,
      ]
    );

    syncScheduler();
    const updated = db.get('SELECT * FROM backup_jobs WHERE id = ?', [jobId]);
    return res.json({ job: enrichJob(updated) });
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }
});

router.post('/jobs/:jobId/toggle', (req, res) => {
  const jobId = parseInt(req.params.jobId, 10);
  const existing = db.get('SELECT * FROM backup_jobs WHERE id = ?', [jobId]);
  if (!existing) {
    return res.status(404).json({ error: 'Backup job not found' });
  }
  const nextEnabled = existing.enabled ? 0 : 1;
  db.run('UPDATE backup_jobs SET enabled = ?, updated_at = ? WHERE id = ?', [
    nextEnabled,
    new Date().toISOString(),
    jobId,
  ]);
  syncScheduler();
  const updated = db.get('SELECT * FROM backup_jobs WHERE id = ?', [jobId]);
  return res.json({ job: enrichJob(updated) });
});

router.delete('/jobs/:jobId', (req, res) => {
  const jobId = parseInt(req.params.jobId, 10);
  if (isJobRunning(jobId)) {
    return res.status(409).json({ error: 'Cannot delete a job while a backup run is in progress' });
  }
  const existing = db.get('SELECT * FROM backup_jobs WHERE id = ?', [jobId]);
  if (!existing) {
    return res.status(404).json({ error: 'Backup job not found' });
  }
  db.run('DELETE FROM backup_jobs WHERE id = ?', [jobId]);
  syncScheduler();
  return res.json({ ok: true });
});

router.post('/jobs/:jobId/run', (req, res) => {
  const jobId = parseInt(req.params.jobId, 10);
  const existing = db.get('SELECT * FROM backup_jobs WHERE id = ?', [jobId]);
  if (!existing) {
    return res.status(404).json({ error: 'Backup job not found' });
  }
  if (isJobRunning(jobId)) {
    return res.status(409).json({
      error: 'A backup run for this job is already in progress',
      runId: getRunningRunId(jobId),
    });
  }

  // Start backup asynchronously and return immediately with active runId
  executeJob(jobId, 'manual').catch((err) => {
    console.error(`[api] Manual backup error for job #${jobId}:`, err);
  });

  const activeRunId = getRunningRunId(jobId);
  return res.status(202).json({
    ok: true,
    jobId,
    runId: activeRunId,
    status: 'running',
  });
});

router.post('/jobs/:jobId/pause', (req, res) => {
  try {
    const jobId = parseInt(req.params.jobId, 10);
    const result = pauseJob(jobId, req.user?.username || 'admin');
    return res.json(result);
  } catch (err) {
    return res.status(err.statusCode || 400).json({ error: err.message });
  }
});

router.post('/jobs/:jobId/resume', (req, res) => {
  try {
    const jobId = parseInt(req.params.jobId, 10);
    const result = resumeJob(jobId, req.user?.username || 'admin');
    return res.json(result);
  } catch (err) {
    return res.status(err.statusCode || 400).json({ error: err.message });
  }
});

router.post('/jobs/:jobId/kill', (req, res) => {
  try {
    const jobId = parseInt(req.params.jobId, 10);
    const result = killJob(jobId, req.user?.username || 'admin');
    return res.json(result);
  } catch (err) {
    return res.status(err.statusCode || 400).json({ error: err.message });
  }
});

router.get('/jobs/:jobId/remote-files', async (req, res) => {
  try {
    const jobId = parseInt(req.params.jobId, 10);
    const existing = db.get('SELECT * FROM backup_jobs WHERE id = ?', [jobId]);
    if (!existing) {
      return res.status(404).json({ error: 'Backup job not found' });
    }
    const files = await rcloneService.listRemoteFiles(existing.remote_name, existing.remote_dest);
    return res.json({
      remoteName: existing.remote_name,
      remoteDest: existing.remote_dest,
      files,
    });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

// --- Backup Runs & Logs ---
router.get('/runs', (req, res) => {
  const limit = Math.min(200, Math.max(1, parseInt(req.query.limit || '50', 10)));
  const clauses = [];
  const params = [];
  if (req.query.remoteName) {
    clauses.push('remote_name = ?');
    params.push(String(req.query.remoteName));
  }
  if (req.query.jobId) {
    clauses.push('job_id = ?');
    params.push(parseInt(req.query.jobId, 10));
  }
  if (req.query.status) {
    clauses.push('status = ?');
    params.push(String(req.query.status));
  }
  const whereSql = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  const runs = db.all(
    `SELECT id, job_id, remote_name, job_name, trigger_type, status, archive_name, remote_path, archive_size_bytes, files_count, deleted_old_files, error_message, started_at, finished_at, duration_ms
     FROM backup_runs ${whereSql}
     ORDER BY started_at DESC
     LIMIT ?`,
    [...params, limit]
  );
  return res.json({ runs });
});

router.get('/runs/:runId', (req, res) => {
  const runId = parseInt(req.params.runId, 10);
  const run = db.get('SELECT * FROM backup_runs WHERE id = ?', [runId]);
  if (!run) {
    return res.status(404).json({ error: 'Run record not found' });
  }
  return res.json({ run });
});

// --- Account & Settings ---
router.post('/settings/password', (req, res) => {
  const { currentPassword, newPassword } = req.body || {};
  if (!currentPassword || !newPassword) {
    return res.status(400).json({ error: 'Current and new passwords are required' });
  }
  if (String(newPassword).length < 6) {
    return res.status(400).json({ error: 'New password must be at least 6 characters long' });
  }

  const user = db.get('SELECT * FROM users WHERE id = ?', [req.user.id]);
  if (!user || !bcrypt.compareSync(String(currentPassword), user.password_hash)) {
    return res.status(400).json({ error: 'Current password is incorrect' });
  }

  const hash = bcrypt.hashSync(String(newPassword), 10);
  db.run('UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?', [
    hash,
    new Date().toISOString(),
    req.user.id,
  ]);

  return res.json({ ok: true, message: 'Password updated successfully' });
});

router.post('/settings/users', (req, res) => {
  const username = String(req.body?.username || '').trim();
  const password = String(req.body?.password || '');

  if (!/^[A-Za-z0-9_.-]{3,40}$/.test(username)) {
    return res.status(400).json({
      error: 'Username must be 3-40 characters (letters, numbers, ., _, -)',
    });
  }
  if (password.length < 6) {
    return res.status(400).json({ error: 'Password must be at least 6 characters' });
  }

  const existing = db.get('SELECT id FROM users WHERE username = ?', [username]);
  if (existing) {
    return res.status(409).json({ error: `Username "${username}" already exists` });
  }

  const now = new Date().toISOString();
  const hash = bcrypt.hashSync(password, 10);
  const result = db.run(
    `INSERT INTO users (username, password_hash, role, created_at, updated_at)
     VALUES (?, ?, 'admin', ?, ?)`,
    [username, hash, now, now]
  );

  return res.status(201).json({
    user: {
      id: result.lastInsertRowid,
      username,
      role: 'admin',
      created_at: now,
    },
  });
});

router.delete('/settings/users/:userId', (req, res) => {
  const userId = parseInt(req.params.userId, 10);
  if (userId === req.user.id) {
    return res.status(400).json({ error: 'You cannot delete the currently signed-in account' });
  }
  const cntRow = db.get('SELECT COUNT(*) AS cnt FROM users');
  if (!cntRow || cntRow.cnt <= 1) {
    return res.status(400).json({ error: 'At least one admin account must remain' });
  }
  db.run('DELETE FROM users WHERE id = ?', [userId]);
  return res.json({ ok: true });
});

module.exports = router;
