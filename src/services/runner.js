const { spawn, execFile } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const config = require('../config');
const { db } = require('../db/database');
const rcloneService = require('./rclone');

// jobId -> { runId, child, paused, killed, killReason, stagingDir, appendLog, flushLogs }
const runningJobs = new Map();

function parseJsonSafe(raw, fallback) {
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function formatJobRow(row) {
  if (!row) return null;
  return {
    ...row,
    source_dirs: parseJsonSafe(row.source_dirs, []),
    exclude_patterns: parseJsonSafe(row.exclude_patterns, []),
    schedule_config: parseJsonSafe(row.schedule_config, {}),
    enabled: Boolean(row.enabled),
  };
}

function isJobRunning(jobId) {
  return runningJobs.has(Number(jobId));
}

function isJobPaused(jobId) {
  return Boolean(runningJobs.get(Number(jobId))?.paused);
}

function getRunningRunId(jobId) {
  return runningJobs.get(Number(jobId))?.runId || null;
}

function signalProcessGroup(child, sig) {
  if (!child || !child.pid) return;
  if (process.platform !== 'win32') {
    process.kill(-child.pid, sig);
  } else {
    child.kill(sig);
  }
}

function forceKillProcessTree(child) {
  if (!child || !child.pid) return;
  if (process.platform !== 'win32') {
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch {
      try {
        child.kill('SIGKILL');
      } catch {
        // already exited
      }
    }
  } else {
    execFile('taskkill', ['/pid', String(child.pid), '/T', '/F'], () => {
      try {
        child.kill('SIGKILL');
      } catch {
        // already exited
      }
    });
  }
}

function pauseJob(jobId, username = 'admin') {
  const numericJobId = Number(jobId);
  const entry = runningJobs.get(numericJobId);
  if (!entry) {
    const err = new Error('No active backup run found for this job');
    err.statusCode = 404;
    throw err;
  }
  if (entry.killed) {
    const err = new Error('Backup is currently terminating');
    err.statusCode = 409;
    throw err;
  }
  if (entry.paused) {
    return { ok: true, jobId: numericJobId, runId: entry.runId, status: 'paused' };
  }
  if (process.platform === 'win32') {
    const err = new Error('Stop/Pause & Resume is supported on Linux/Ubuntu servers (uses SIGSTOP/SIGCONT); use Kill on Windows.');
    err.statusCode = 501;
    throw err;
  }

  signalProcessGroup(entry.child, 'SIGSTOP');
  entry.paused = true;
  const nowIso = new Date().toISOString();
  entry.appendLog(`[${nowIso}] [CONTROL] Backup stopped (paused) by ${username}.`, true);
  db.run("UPDATE backup_runs SET status = 'paused' WHERE id = ?", [entry.runId]);
  db.run("UPDATE backup_jobs SET last_status = 'paused' WHERE id = ?", [numericJobId]);

  return { ok: true, jobId: numericJobId, runId: entry.runId, status: 'paused' };
}

function resumeJob(jobId, username = 'admin') {
  const numericJobId = Number(jobId);
  const entry = runningJobs.get(numericJobId);
  if (!entry) {
    const err = new Error('No paused backup run found for this job');
    err.statusCode = 404;
    throw err;
  }
  if (entry.killed) {
    const err = new Error('Backup is currently terminating');
    err.statusCode = 409;
    throw err;
  }
  if (!entry.paused) {
    return { ok: true, jobId: numericJobId, runId: entry.runId, status: 'running' };
  }
  if (process.platform === 'win32') {
    const err = new Error('Pause/Resume is supported on Linux/Ubuntu servers (uses SIGSTOP/SIGCONT).');
    err.statusCode = 501;
    throw err;
  }

  signalProcessGroup(entry.child, 'SIGCONT');
  entry.paused = false;
  const nowIso = new Date().toISOString();
  entry.appendLog(`[${nowIso}] [CONTROL] Backup resumed by ${username}.`, true);
  db.run("UPDATE backup_runs SET status = 'running' WHERE id = ?", [entry.runId]);
  db.run("UPDATE backup_jobs SET last_status = 'running' WHERE id = ?", [numericJobId]);

  return { ok: true, jobId: numericJobId, runId: entry.runId, status: 'running' };
}

function killJob(jobId, username = 'admin') {
  const numericJobId = Number(jobId);
  const entry = runningJobs.get(numericJobId);
  if (!entry) {
    const err = new Error('No active backup run found to kill');
    err.statusCode = 404;
    throw err;
  }

  entry.killed = true;
  entry.killReason = `Killed by ${username}`;
  const nowIso = new Date().toISOString();
  entry.appendLog(`[${nowIso}] [CONTROL] Kill requested by ${username}. Stopping worker and cleaning up...`, true);

  if (process.platform !== 'win32') {
    try {
      if (entry.paused) {
        signalProcessGroup(entry.child, 'SIGCONT');
        entry.paused = false;
      }
      signalProcessGroup(entry.child, 'SIGTERM');
    } catch {
      // process may have exited
    }
    entry.killTimer = setTimeout(() => {
      if (runningJobs.has(numericJobId)) {
        forceKillProcessTree(entry.child);
      }
    }, 3000);
  } else {
    forceKillProcessTree(entry.child);
  }

  return { ok: true, jobId: numericJobId, runId: entry.runId, status: 'killing' };
}

async function executeJob(jobId, triggerType = 'manual') {
  const numericJobId = Number(jobId);
  if (runningJobs.has(numericJobId)) {
    const err = new Error(`Job #${numericJobId} is already running`);
    err.statusCode = 409;
    throw err;
  }

  const rawJob = db.get('SELECT * FROM backup_jobs WHERE id = ?', [numericJobId]);
  if (!rawJob) {
    const err = new Error(`Backup job #${numericJobId} not found`);
    err.statusCode = 404;
    throw err;
  }
  const job = formatJobRow(rawJob);

  const pastArchivesRows = db.all(
    `SELECT DISTINCT archive_name FROM backup_runs
     WHERE job_id = ? AND status = 'success' AND archive_name IS NOT NULL`,
    [numericJobId]
  );
  const knownJobArchives = pastArchivesRows.map((r) => r.archive_name).filter(Boolean);

  const startedAt = new Date();
  const startedIso = startedAt.toISOString();

  const insertRes = db.run(
    `INSERT INTO backup_runs (job_id, remote_name, job_name, trigger_type, status, started_at, logs)
     VALUES (?, ?, ?, ?, 'running', ?, ?)`,
    [
      numericJobId,
      job.remote_name,
      job.name,
      triggerType,
      startedIso,
      `[${startedIso}] Starting ${triggerType} backup for job "${job.name}"...\n`,
    ]
  );

  const runId = insertRes.lastInsertRowid;
  const stagingDir = path.join(
    config.tempDir,
    `run_${runId}_${crypto.randomBytes(4).toString('hex')}`
  );

  const logLines = [`[${startedIso}] Starting ${triggerType} backup for job "${job.name}"...`];
  let lastFlushTime = Date.now();

  function appendLog(line, forceFlush = false) {
    logLines.push(line);
    if (logLines.length > 2000) {
      logLines.shift();
    }
    const nowMs = Date.now();
    if (forceFlush || nowMs - lastFlushTime > 1200) {
      lastFlushTime = nowMs;
      db.run('UPDATE backup_runs SET logs = ? WHERE id = ?', [logLines.join('\n') + '\n', runId]);
    }
  }

  const stateEntry = {
    runId,
    child: null,
    paused: false,
    killed: false,
    killReason: null,
    killTimer: null,
    stagingDir,
    appendLog,
  };
  runningJobs.set(numericJobId, stateEntry);

  db.run(
    `UPDATE backup_jobs SET last_status = 'running', last_run_at = ? WHERE id = ?`,
    [startedIso, numericJobId]
  );

  let remoteType = '';
  try {
    remoteType = await rcloneService.getRemoteType(job.remote_name);
  } catch {
    remoteType = '';
  }

  const payload = {
    job_id: numericJobId,
    job_name: job.name,
    remote_name: job.remote_name,
    remote_type: remoteType,
    remote_dest: job.remote_dest || '',
    source_dirs: job.source_dirs,
    archive_format: job.archive_format || 'tar.gz',
    backup_mode: job.backup_mode || 'snapshot_folders',
    max_part_size_mb: Number(job.max_part_size_mb ?? 1200),
    exclude_patterns: job.exclude_patterns || [],
    retention_count: Number(job.retention_count ?? 3),
    temp_dir: config.tempDir,
    staging_dir: stagingDir,
    rclone_bin: config.rcloneBin,
    rclone_config: config.rcloneConfig || '',
    rclone_drive_chunk_size: config.rcloneDriveChunkSize,
    rclone_tps_limit: config.rcloneTpsLimit,
    rclone_tps_burst: config.rcloneTpsBurst,
    rclone_retries: config.rcloneRetries,
    rclone_retries_sleep: config.rcloneRetriesSleep,
    rclone_part_cooldown_sec: Number(config.rclonePartCooldownSec ?? 8),
    rclone_extra_args: config.rcloneExtraArgs,
    known_job_archives: knownJobArchives,
  };

  return new Promise((resolve) => {
    const child = spawn(config.pythonBin, [config.workerScript], {
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
      env: {
        ...process.env,
        PYTHONIOENCODING: 'utf-8',
        TZ: config.timezone,
      },
    });
    stateEntry.child = child;

    let stdoutBuffer = '';
    let resultData = null;

    child.stdout.on('data', (chunk) => {
      stdoutBuffer += chunk.toString('utf8');
      const parts = stdoutBuffer.split(/\r?\n/);
      stdoutBuffer = parts.pop() || '';
      for (const line of parts) {
        if (!line.trim()) continue;
        try {
          const evt = JSON.parse(line);
          if (evt.event === 'stage') {
            appendLog(`[${evt.ts}] [STAGE: ${evt.stage}] ${evt.message}`);
          } else if (evt.event === 'log') {
            const lvl = String(evt.level || 'info').toUpperCase();
            appendLog(`[${evt.ts}] [${lvl}] ${evt.message}`);
          } else if (evt.event === 'result') {
            resultData = evt;
          }
        } catch {
          appendLog(`[worker] ${line}`);
        }
      }
    });

    child.stderr.on('data', (chunk) => {
      const text = chunk.toString('utf8').trim();
      if (text) {
        for (const errLine of text.split(/\r?\n/)) {
          appendLog(`[STDERR] ${errLine}`);
        }
      }
    });

    child.on('error', (err) => {
      appendLog(`[ERROR] Failed to launch Python worker (${config.pythonBin}): ${err.message}`);
      finish(1, err.message);
    });

    let finished = false;
    function finish(exitCode, spawnError = null) {
      if (finished) return;
      finished = true;

      if (stateEntry.killTimer) {
        clearTimeout(stateEntry.killTimer);
        stateEntry.killTimer = null;
      }

      if (stdoutBuffer.trim()) {
        try {
          const evt = JSON.parse(stdoutBuffer.trim());
          if (evt.event === 'result') resultData = evt;
        } catch {
          appendLog(`[worker] ${stdoutBuffer.trim()}`);
        }
      }

      // Fallback cleanup in case worker was hard-killed before its finally block ran
      try {
        if (fs.existsSync(stagingDir)) {
          fs.rmSync(stagingDir, { recursive: true, force: true });
        }
      } catch {
        // best effort
      }

      runningJobs.delete(numericJobId);
      const finishedAt = new Date();
      const durationMs = Math.max(0, finishedAt.getTime() - startedAt.getTime());
      const wasKilled = Boolean(stateEntry.killed);
      const success = !wasKilled && Boolean(resultData?.success) && exitCode === 0 && !spawnError;
      const status = wasKilled ? 'killed' : success ? 'success' : 'failed';
      const errorMsg = success
        ? null
        : wasKilled
          ? stateEntry.killReason || 'Killed by user'
          : resultData?.error || spawnError || `Worker exited with code ${exitCode}`;

      appendLog(
        `[${finishedAt.toISOString()}] Backup ${status.toUpperCase()} in ${(durationMs / 1000).toFixed(2)}s`
      );

      db.run(
        `UPDATE backup_runs
         SET status = ?,
             archive_name = ?,
             remote_path = ?,
             archive_size_bytes = ?,
             files_count = ?,
             deleted_old_files = ?,
             error_message = ?,
             logs = ?,
             finished_at = ?,
             duration_ms = ?
         WHERE id = ?`,
        [
          status,
          resultData?.archive_name || null,
          resultData?.remote_path || null,
          Number(resultData?.archive_size_bytes || 0),
          Number(resultData?.files_count || 0),
          JSON.stringify(resultData?.deleted_old_files || []),
          errorMsg,
          logLines.join('\n') + '\n',
          finishedAt.toISOString(),
          durationMs,
          runId,
        ]
      );

      db.run(
        `UPDATE backup_jobs SET last_status = ?, last_run_at = ? WHERE id = ?`,
        [status, startedIso, numericJobId]
      );

      resolve({
        runId,
        jobId: numericJobId,
        status,
        archiveName: resultData?.archive_name || null,
        remotePath: resultData?.remote_path || null,
        archiveSizeBytes: Number(resultData?.archive_size_bytes || 0),
        filesCount: Number(resultData?.files_count || 0),
        deletedOldFiles: resultData?.deleted_old_files || [],
        error: errorMsg,
        durationMs,
      });
    }

    child.on('close', (code) => {
      finish(code ?? 1);
    });

    if (stateEntry.killed) {
      forceKillProcessTree(child);
      return;
    }

    child.stdin.write(JSON.stringify(payload));
    child.stdin.end();
  });
}

module.exports = {
  formatJobRow,
  isJobRunning,
  isJobPaused,
  getRunningRunId,
  pauseJob,
  resumeJob,
  killJob,
  executeJob,
};
