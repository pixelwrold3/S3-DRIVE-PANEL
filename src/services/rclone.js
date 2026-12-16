const { execFile } = require('child_process');
const { promisify } = require('util');
const config = require('../config');

const execFileAsync = promisify(execFile);

const SAFE_META_KEYS = new Set([
  'type',
  'provider',
  'region',
  'endpoint',
  'env_auth',
  'acl',
  'storage_class',
  'team_drive',
]);

function isValidRemoteName(name) {
  return typeof name === 'string' && /^[A-Za-z0-9_.-]+$/.test(name) && name.length <= 128;
}

function normalizeRemoteSubpath(subpath) {
  if (!subpath || typeof subpath !== 'string') return '';
  return subpath
    .replace(/\\/g, '/')
    .replace(/^\/+|\/+$/g, '')
    .trim();
}

function buildRemoteTarget(remoteName, subpath = '') {
  if (!isValidRemoteName(remoteName)) {
    throw new Error(`Invalid remote name: ${remoteName}`);
  }
  const clean = normalizeRemoteSubpath(subpath);
  return clean ? `${remoteName}:${clean}` : `${remoteName}:`;
}

function getBaseArgs() {
  const args = [];
  if (config.rcloneConfig && config.rcloneConfig.trim()) {
    args.push('--config', config.rcloneConfig.trim());
  }
  return args;
}

async function runRclone(args, { timeout = 20000 } = {}) {
  const fullArgs = [...getBaseArgs(), ...args];
  return execFileAsync(config.rcloneBin, fullArgs, {
    timeout,
    maxBuffer: 10 * 1024 * 1024,
  });
}

async function getRcloneStatus() {
  try {
    const { stdout } = await runRclone(['version'], { timeout: 5000 });
    const firstLine = stdout.split(/\r?\n/)[0] || 'rclone';
    let configFile = config.rcloneConfig || '';
    if (!configFile) {
      try {
        const cfgOut = await runRclone(['config', 'file'], { timeout: 5000 });
        const lines = cfgOut.stdout
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter(Boolean);
        configFile = lines[lines.length - 1] || '';
      } catch {
        configFile = 'default';
      }
    }
    return {
      installed: true,
      version: firstLine.trim(),
      configFile,
      error: null,
    };
  } catch (err) {
    return {
      installed: false,
      version: null,
      configFile: config.rcloneConfig || null,
      error: err.code === 'ENOENT' ? `rclone binary not found (${config.rcloneBin})` : err.message,
    };
  }
}

async function listRemotes() {
  const status = await getRcloneStatus();
  if (!status.installed) {
    return {
      ...status,
      remotes: [],
    };
  }

  let remotesMap = new Map();
  try {
    const { stdout } = await runRclone(['listremotes', '--long'], { timeout: 10000 });
    for (const rawLine of stdout.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line) continue;
      const match = line.match(/^([^:\s]+):\s+(.+)$/);
      if (match) {
        remotesMap.set(match[1], {
          name: match[1],
          type: match[2].trim(),
          meta: {},
        });
      }
    }
  } catch (err) {
    return {
      ...status,
      error: `Failed to list rclone remotes: ${err.message}`,
      remotes: [],
    };
  }

  try {
    const { stdout } = await runRclone(['config', 'dump'], { timeout: 10000 });
    const dumped = JSON.parse(stdout || '{}');
    for (const [name, details] of Object.entries(dumped)) {
      if (!remotesMap.has(name)) {
        remotesMap.set(name, {
          name,
          type: details?.type || 'unknown',
          meta: {},
        });
      }
      const entry = remotesMap.get(name);
      if (details && typeof details === 'object') {
        if (details.type) entry.type = details.type;
        const safeMeta = {};
        for (const [k, v] of Object.entries(details)) {
          if (SAFE_META_KEYS.has(k) && v !== undefined && v !== '') {
            safeMeta[k] = String(v);
          }
        }
        entry.meta = safeMeta;
      }
    }
  } catch {
    // config dump is optional enrichment; listremotes --long already provides names & types
  }

  const remotes = Array.from(remotesMap.values()).sort((a, b) =>
    a.name.localeCompare(b.name)
  );

  return {
    ...status,
    remotes,
  };
}

async function getRemoteInfo(remoteName) {
  const result = await listRemotes();
  if (!result.installed) {
    return { ...result, remote: null };
  }
  const remote = result.remotes.find((r) => r.name === remoteName) || null;
  if (!remote) {
    return { ...result, remote: null };
  }

  let about = null;
  try {
    const { stdout } = await runRclone(['about', `${remoteName}:`, '--json'], { timeout: 10000 });
    about = JSON.parse(stdout);
  } catch {
    about = null;
  }

  return {
    ...result,
    remote: {
      ...remote,
      about,
    },
  };
}

async function listRemoteDirs(remoteName, subpath = '') {
  const target = buildRemoteTarget(remoteName, subpath);
  const { stdout } = await runRclone(['lsjson', target, '--dirs-only', '--no-mimetype'], {
    timeout: 20000,
  });
  const items = JSON.parse(stdout || '[]');
  return items
    .filter((item) => item.IsDir)
    .map((item) => ({
      name: item.Name,
      path: normalizeRemoteSubpath(subpath ? `${normalizeRemoteSubpath(subpath)}/${item.Name}` : item.Name),
      modTime: item.ModTime || null,
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

async function listRemoteFiles(remoteName, subpath = '') {
  const target = buildRemoteTarget(remoteName, subpath);
  const { stdout } = await runRclone(['lsjson', target], {
    timeout: 25000,
  });
  const items = JSON.parse(stdout || '[]');
  return items
    .map((item) => ({
      name: item.Name,
      isDir: Boolean(item.IsDir),
      size: Number(item.Size || 0),
      modTime: item.ModTime || null,
      mimeType: item.MimeType || null,
    }))
    .sort((a, b) => {
      if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
      return String(b.modTime || '').localeCompare(String(a.modTime || ''));
    });
}

async function deleteRemoteFile(remoteName, subpath, filename) {
  const cleanSub = normalizeRemoteSubpath(subpath);
  const fullSub = cleanSub ? `${cleanSub}/${filename}` : filename;
  const target = buildRemoteTarget(remoteName, fullSub);
  await runRclone(['deletefile', target], { timeout: 20000 });
}

async function getRemoteType(remoteName) {
  try {
    const result = await listRemotes();
    const found = result.remotes.find((r) => r.name === remoteName);
    return found ? String(found.type || '').toLowerCase() : '';
  } catch {
    return '';
  }
}

module.exports = {
  isValidRemoteName,
  normalizeRemoteSubpath,
  buildRemoteTarget,
  getRcloneStatus,
  listRemotes,
  getRemoteInfo,
  getRemoteType,
  listRemoteDirs,
  listRemoteFiles,
  deleteRemoteFile,
};
