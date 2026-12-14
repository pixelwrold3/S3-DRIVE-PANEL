const { Cron } = require('croner');
const config = require('../config');
const { db } = require('../db/database');
const { executeJob, isJobRunning, formatJobRow } = require('./runner');

const scheduledTasks = new Map(); // jobId -> Cron instance

function clampInt(val, min, max, fallback) {
  const n = parseInt(val, 10);
  if (Number.isNaN(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function buildCronFromSchedule(mode, scheduleConfig = {}) {
  switch (mode) {
    case 'minutes': {
      const everyMinutes = clampInt(scheduleConfig.everyMinutes, 1, 59, 30);
      const cron = everyMinutes === 1 ? '* * * * *' : `*/${everyMinutes} * * * *`;
      return {
        cronExpression: cron,
        normalizedConfig: { everyMinutes },
      };
    }
    case 'hourly': {
      const everyHours = clampInt(scheduleConfig.everyHours, 1, 23, 1);
      const minute = clampInt(scheduleConfig.minute, 0, 59, 0);
      const hourPart = everyHours === 1 ? '*' : `*/${everyHours}`;
      return {
        cronExpression: `${minute} ${hourPart} * * *`,
        normalizedConfig: { everyHours, minute },
      };
    }
    case 'daily': {
      const hour = clampInt(scheduleConfig.hour, 0, 23, 2);
      const minute = clampInt(scheduleConfig.minute, 0, 59, 0);
      return {
        cronExpression: `${minute} ${hour} * * *`,
        normalizedConfig: { hour, minute },
      };
    }
    case 'weekly': {
      const hour = clampInt(scheduleConfig.hour, 0, 23, 2);
      const minute = clampInt(scheduleConfig.minute, 0, 59, 0);
      let days = Array.isArray(scheduleConfig.daysOfWeek)
        ? scheduleConfig.daysOfWeek
            .map((d) => parseInt(d, 10))
            .filter((d) => !Number.isNaN(d) && d >= 0 && d <= 6)
        : [0];
      days = Array.from(new Set(days)).sort((a, b) => a - b);
      if (days.length === 0) days = [0];
      return {
        cronExpression: `${minute} ${hour} * * ${days.join(',')}`,
        normalizedConfig: { hour, minute, daysOfWeek: days },
      };
    }
    case 'monthly': {
      const dayOfMonth = clampInt(scheduleConfig.dayOfMonth, 1, 31, 1);
      const hour = clampInt(scheduleConfig.hour, 0, 23, 2);
      const minute = clampInt(scheduleConfig.minute, 0, 59, 0);
      return {
        cronExpression: `${minute} ${hour} ${dayOfMonth} * *`,
        normalizedConfig: { dayOfMonth, hour, minute },
      };
    }
    case 'custom': {
      const expr = String(scheduleConfig.cronExpression || '').trim();
      validateCronExpression(expr);
      return {
        cronExpression: expr,
        normalizedConfig: { cronExpression: expr },
      };
    }
    default:
      throw new Error(`Unsupported schedule mode: ${mode}`);
  }
}

function validateCronExpression(expr) {
  if (!expr || typeof expr !== 'string') {
    throw new Error('Cron expression is required');
  }
  const fields = expr.trim().split(/\s+/);
  if (fields.length !== 5) {
    throw new Error('Cron expression must have 5 fields (minute hour day month weekday)');
  }
  try {
    const testJob = new Cron(expr.trim(), { paused: true, timezone: config.timezone });
    testJob.stop();
  } catch (err) {
    throw new Error(`Invalid cron expression "${expr}": ${err.message}`);
  }
  return expr.trim();
}

function describeSchedule(mode, cfg, cronExpression) {
  const pad = (n) => String(n).padStart(2, '0');
  const dayNames = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  switch (mode) {
    case 'minutes':
      return cfg?.everyMinutes === 1 ? 'Every minute' : `Every ${cfg?.everyMinutes || 30} minutes`;
    case 'hourly': {
      const h = cfg?.everyHours || 1;
      const m = pad(cfg?.minute ?? 0);
      return h === 1 ? `Every hour at :${m}` : `Every ${h} hours at :${m}`;
    }
    case 'daily':
      return `Daily at ${pad(cfg?.hour ?? 2)}:${pad(cfg?.minute ?? 0)}`;
    case 'weekly': {
      const days = (cfg?.daysOfWeek || [0]).map((d) => dayNames[d] || d).join(', ');
      return `Weekly (${days}) at ${pad(cfg?.hour ?? 2)}:${pad(cfg?.minute ?? 0)}`;
    }
    case 'monthly':
      return `Monthly on day ${cfg?.dayOfMonth || 1} at ${pad(cfg?.hour ?? 2)}:${pad(cfg?.minute ?? 0)}`;
    default:
      return `Custom (${cronExpression})`;
  }
}

function previewCron(cronExpression, count = 5) {
  const expr = validateCronExpression(cronExpression);
  const job = new Cron(expr, { paused: true, timezone: config.timezone });
  try {
    const runs = job.nextRuns(count).map((d) => d.toISOString());
    return {
      valid: true,
      cronExpression: expr,
      timezone: config.timezone,
      nextRuns: runs,
    };
  } finally {
    job.stop();
  }
}

function getNextRunAt(cronExpression, enabled = true) {
  if (!enabled) return null;
  try {
    const job = new Cron(cronExpression, { paused: true, timezone: config.timezone });
    const next = job.nextRun();
    job.stop();
    return next ? next.toISOString() : null;
  } catch {
    return null;
  }
}

function stopAllJobs() {
  for (const task of scheduledTasks.values()) {
    task.stop();
  }
  scheduledTasks.clear();
}

function syncScheduler() {
  stopAllJobs();
  const rows = db.all('SELECT * FROM backup_jobs WHERE enabled = 1');

  for (const raw of rows) {
    const job = formatJobRow(raw);
    try {
      const task = new Cron(
        job.cron_expression,
        {
          timezone: config.timezone,
          protect: true,
        },
        () => {
          if (isJobRunning(job.id)) {
            return;
          }
          executeJob(job.id, 'scheduled').catch((err) => {
            console.error(`[scheduler] Scheduled backup failed for job #${job.id}:`, err.message);
          });
        }
      );
      scheduledTasks.set(job.id, task);
    } catch (err) {
      console.error(`[scheduler] Could not schedule job #${job.id} (${job.cron_expression}):`, err.message);
    }
  }

  return scheduledTasks.size;
}

module.exports = {
  buildCronFromSchedule,
  validateCronExpression,
  describeSchedule,
  previewCron,
  getNextRunAt,
  syncScheduler,
  stopAllJobs,
};
