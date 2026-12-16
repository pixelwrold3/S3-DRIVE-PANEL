const { spawn } = require('child_process');
const config = require('../config');
const { db } = require('../db/database');
const rcloneService = require('./rclone');

const runningJobs = new Map(); // jobId -> runId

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

function getRunningRunId(jobId) {
  return runningJobs.get(Number(jobId)) || null;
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
  runningJobs.set(numericJobId, runId);

  db.run(
    `UPDATE backup_jobs SET last_status = 'running', last_run_at = ? WHERE id = ?`,
    [startedIso, numericJobId]
  );

  const remoteType = await rcloneService.getRemoteType(job.remote_name);

  const payload = {
    job_id: numericJobId,
    job_name: job.name,
    remote_name: job.remote_name,
    remote_type: remoteType,
    remote_dest: job.remote_dest || '',
    source_dirs: job.source_dirs,
    archive_format: job.archive_format || 'tar.gz',
    backup_mode: job.backup_mode || 'single',
    max_part_size_mb: Number(job.max_part_size_mb ?? 1200),
    exclude_patterns: job.exclude_patterns || [],
    retention_count: Number(job.retention_count ?? 3),
    temp_dir: config.tempDir,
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
      env: {
        ...process.env,
        PYTHONIOENCODING: 'utf-8',
        TZ: config.timezone,
      },
    });

    const logLines = [`[${startedIso}] Starting ${triggerType} backup for job "${job.name}"...`];
    let stdoutBuffer = '';
    let resultData = null;
    let lastFlushTime = Date.now();

    function appendLog(line) {
      logLines.push(line);
      if (logLines.length > 2000) {
        logLines.shift();
      }
      const nowMs = Date.now();
      if (nowMs - lastFlushTime > 1200) {
        lastFlushTime = nowMs;
        db.run('UPDATE backup_runs SET logs = ? WHERE id = ?', [logLines.join('\n') + '\n', runId]);
      }
    }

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

      if (stdoutBuffer.trim()) {
        try {
          const evt = JSON.parse(stdoutBuffer.trim());
          if (evt.event === 'result') resultData = evt;
        } catch {
          appendLog(`[worker] ${stdoutBuffer.trim()}`);
        }
      }

      runningJobs.delete(numericJobId);
      const finishedAt = new Date();
      const durationMs = Math.max(0, finishedAt.getTime() - startedAt.getTime());
      const success = Boolean(resultData?.success) && exitCode === 0 && !spawnError;
      const status = success ? 'success' : 'failed';
      const errorMsg = success
        ? null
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

    child.stdin.write(JSON.stringify(payload));
    child.stdin.end();
  });
}

module.exports = {
  formatJobRow,
  isJobRunning,
  getRunningRunId,
  executeJob,
};
