const express = require('express');
const config = require('../config');
const { db } = require('../db/database');
const { requirePageAuth } = require('../services/auth');
const rcloneService = require('../services/rclone');
const { formatJobRow, isJobRunning, isJobPaused } = require('../services/runner');
const { describeSchedule, getNextRunAt } = require('../services/scheduler');

const router = express.Router();

// Every single page route requires strict server-side authentication
router.use(requirePageAuth);

function enrichJob(row) {
  const job = formatJobRow(row);
  const active = isJobRunning(job.id);
  const paused = isJobPaused(job.id);
  return {
    ...job,
    active,
    paused,
    running: active && !paused,
    schedule_summary: describeSchedule(job.schedule_mode, job.schedule_config, job.cron_expression),
    next_run_at: getNextRunAt(job.cron_expression, job.enabled),
  };
}

router.get('/', (req, res) => {
  return res.redirect('/remotes');
});

router.get('/remotes', async (req, res) => {
  const rcloneInfo = await rcloneService.listRemotes();
  const allJobs = db.all('SELECT * FROM backup_jobs ORDER BY id DESC').map(enrichJob);
  const recentRuns = db.all(
    'SELECT id, job_id, remote_name, job_name, trigger_type, status, archive_name, archive_size_bytes, started_at, finished_at, duration_ms FROM backup_runs ORDER BY started_at DESC LIMIT 8'
  );

  const jobsByRemote = new Map();
  for (const job of allJobs) {
    if (!jobsByRemote.has(job.remote_name)) jobsByRemote.set(job.remote_name, []);
    jobsByRemote.get(job.remote_name).push(job);
  }

  const remotes = rcloneInfo.remotes.map((remote) => {
    const jobs = jobsByRemote.get(remote.name) || [];
    const activeCount = jobs.filter((j) => j.enabled).length;
    const runningCount = jobs.filter((j) => j.running).length;
    const lastRun = jobs
      .map((j) => j.last_run_at)
      .filter(Boolean)
      .sort()
      .pop() || null;
    return {
      ...remote,
      jobCount: jobs.length,
      activeCount,
      runningCount,
      lastRun,
    };
  });

  // Also detect orphaned jobs whose remote was removed from Linux rclone config
  const knownNames = new Set(remotes.map((r) => r.name));
  const orphanedJobs = allJobs.filter((j) => !knownNames.has(j.remote_name));

  return res.render('remotes', {
    title: 'rclone Remotes — Backup Panel',
    activeNav: 'remotes',
    rcloneStatus: rcloneInfo,
    remotes,
    orphanedJobs,
    recentRuns,
    stats: {
      totalRemotes: remotes.length,
      totalJobs: allJobs.length,
      activeJobs: allJobs.filter((j) => j.enabled).length,
      runningJobs: allJobs.filter((j) => j.running).length,
    },
  });
});

router.get('/remotes/:remoteName', async (req, res) => {
  const remoteName = req.params.remoteName;
  if (!rcloneService.isValidRemoteName(remoteName)) {
    return res.status(400).render('error', {
      title: 'Invalid Remote',
      activeNav: 'remotes',
      statusCode: 400,
      message: 'Invalid rclone remote name.',
    });
  }

  const info = await rcloneService.getRemoteInfo(remoteName);
  const jobs = db
    .all('SELECT * FROM backup_jobs WHERE remote_name = ? ORDER BY id DESC', [remoteName])
    .map(enrichJob);

  const recentRuns = db.all(
    `SELECT id, job_id, remote_name, job_name, trigger_type, status, archive_name, archive_size_bytes, deleted_old_files, started_at, finished_at, duration_ms, error_message
     FROM backup_runs
     WHERE remote_name = ?
     ORDER BY started_at DESC
     LIMIT 15`,
    [remoteName]
  );

  return res.render('remote-detail', {
    title: `${remoteName} — Automated Backups`,
    activeNav: 'remotes',
    remoteName,
    remoteInfo: info.remote,
    rcloneStatus: info,
    jobs,
    recentRuns,
    timezone: config.timezone,
  });
});

router.get('/remotes/:remoteName/jobs/:jobId', async (req, res) => {
  const remoteName = req.params.remoteName;
  const jobId = parseInt(req.params.jobId, 10);
  if (!rcloneService.isValidRemoteName(remoteName) || Number.isNaN(jobId)) {
    return res.status(400).render('error', {
      title: 'Invalid Job',
      activeNav: 'remotes',
      statusCode: 400,
      message: 'Invalid remote or job ID.',
    });
  }

  const rawJob = db.get('SELECT * FROM backup_jobs WHERE id = ? AND remote_name = ?', [
    jobId,
    remoteName,
  ]);
  if (!rawJob) {
    return res.status(404).render('error', {
      title: 'Job Not Found',
      activeNav: 'remotes',
      statusCode: 404,
      message: `Backup job #${jobId} under remote "${remoteName}" was not found.`,
    });
  }

  const job = enrichJob(rawJob);
  const runs = db.all(
    `SELECT * FROM backup_runs WHERE job_id = ? ORDER BY started_at DESC LIMIT 40`,
    [jobId]
  );

  return res.render('job-detail', {
    title: `${job.name} (${remoteName}) — Job Details`,
    activeNav: 'remotes',
    remoteName,
    job,
    runs,
    timezone: config.timezone,
  });
});

router.get('/logs', (req, res) => {
  const remoteFilter = req.query.remote || '';
  const statusFilter = req.query.status || '';

  const clauses = [];
  const params = [];
  if (remoteFilter) {
    clauses.push('remote_name = ?');
    params.push(remoteFilter);
  }
  if (statusFilter) {
    clauses.push('status = ?');
    params.push(statusFilter);
  }

  const whereSql = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  const runs = db.all(
    `SELECT id, job_id, remote_name, job_name, trigger_type, status, archive_name, remote_path, archive_size_bytes, files_count, deleted_old_files, error_message, started_at, finished_at, duration_ms
     FROM backup_runs ${whereSql}
     ORDER BY started_at DESC
     LIMIT 100`,
    params
  );

  const remoteNames = db
    .all('SELECT DISTINCT remote_name FROM backup_runs ORDER BY remote_name ASC')
    .map((r) => r.remote_name);

  return res.render('logs', {
    title: 'Backup Run Logs — Backup Panel',
    activeNav: 'logs',
    runs,
    remoteNames,
    filters: { remote: remoteFilter, status: statusFilter },
  });
});

router.get('/settings', async (req, res) => {
  const rcloneStatus = await rcloneService.getRcloneStatus();
  const users = db.all('SELECT id, username, role, created_at, updated_at FROM users ORDER BY id ASC');

  return res.render('settings', {
    title: 'Settings & Credentials — Backup Panel',
    activeNav: 'settings',
    rcloneStatus,
    users,
    systemInfo: {
      nodeVersion: process.version,
      platform: `${process.platform} (${process.arch})`,
      timezone: config.timezone,
      tempDir: config.tempDir,
      pythonBin: config.pythonBin,
      dbPath: config.dbPath,
    },
  });
});

module.exports = router;
