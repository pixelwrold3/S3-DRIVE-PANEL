const path = require('path');
const os = require('os');
const crypto = require('crypto');

require('dotenv').config();

const ROOT_DIR = path.resolve(__dirname, '..');
const DATA_DIR = path.resolve(ROOT_DIR, process.env.DATA_DIR || './data');

function getDefaultTempDir() {
  if (process.env.TEMP_DIR) {
    return path.resolve(process.env.TEMP_DIR);
  }
  return path.join(os.tmpdir(), 'rclone-backup-panel');
}

function getDefaultPythonBin() {
  if (process.env.PYTHON_BIN) {
    return process.env.PYTHON_BIN;
  }
  return process.platform === 'win32' ? 'python' : 'python3';
}

const config = {
  rootDir: ROOT_DIR,
  port: parseInt(process.env.PORT || '3080', 10),
  host: process.env.HOST || '0.0.0.0',
  nodeEnv: process.env.NODE_ENV || 'development',
  sessionSecret:
    process.env.SESSION_SECRET ||
    crypto.createHash('sha256').update(`${ROOT_DIR}-fallback-secret`).digest('hex'),
  sessionTtlHours: parseInt(process.env.SESSION_TTL_HOURS || '24', 10),
  cookieName: 'rbp_session',
  adminUsername: process.env.ADMIN_USERNAME || 'admin',
  adminPassword: process.env.ADMIN_PASSWORD || 'BackupAdmin@2026',
  dataDir: DATA_DIR,
  dbPath: path.join(DATA_DIR, 'backup_panel.sqlite'),
  tempDir: getDefaultTempDir(),
  rcloneBin: process.env.RCLONE_BIN || 'rclone',
  rcloneConfig: process.env.RCLONE_CONFIG || '',
  rcloneDriveChunkSize: process.env.RCLONE_DRIVE_CHUNK_SIZE || '128M',
  rcloneTpsLimit: process.env.RCLONE_TPS_LIMIT || '2',
  rcloneTpsBurst: process.env.RCLONE_TPS_BURST || '2',
  rcloneRetries: process.env.RCLONE_RETRIES || '5',
  rcloneRetriesSleep: process.env.RCLONE_RETRIES_SLEEP || '30s',
  rclonePartCooldownSec: parseInt(process.env.RCLONE_PART_COOLDOWN_SEC || '8', 10),
  rcloneExtraArgs: process.env.RCLONE_EXTRA_ARGS || '',
  pythonBin: getDefaultPythonBin(),
  timezone: process.env.TZ || Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
  workerScript: path.join(ROOT_DIR, 'worker', 'backup_worker.py'),
};

module.exports = config;
