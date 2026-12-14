const fs = require('fs');
const path = require('path');
const os = require('os');

function getSystemRoots() {
  if (process.platform === 'win32') {
    const drives = [];
    for (let code = 65; code <= 90; code++) {
      const drive = `${String.fromCharCode(code)}:\\`;
      try {
        if (fs.existsSync(drive)) {
          drives.push({ label: drive, path: drive });
        }
      } catch {
        // ignore inaccessible drives
      }
    }
    return drives;
  }

  const candidates = [
    { label: '/ (Root)', path: '/' },
    { label: '/home', path: '/home' },
    { label: '/var/www', path: '/var/www' },
    { label: '/etc', path: '/etc' },
    { label: '/opt', path: '/opt' },
    { label: '/srv', path: '/srv' },
    { label: '/root', path: '/root' },
  ];

  const existing = [];
  for (const c of candidates) {
    try {
      if (fs.existsSync(c.path)) {
        existing.push(c);
      }
    } catch {
      // ignore
    }
  }
  return existing.length > 0 ? existing : [{ label: '/', path: '/' }];
}

function getDefaultBrowsePath() {
  if (process.platform === 'win32') {
    return os.homedir();
  }
  return '/';
}

function browseDirectory(inputPath, { showHidden = false } = {}) {
  const targetPath = inputPath && String(inputPath).trim()
    ? path.resolve(String(inputPath).trim())
    : getDefaultBrowsePath();

  let stat;
  try {
    stat = fs.statSync(targetPath);
  } catch (err) {
    const error = new Error(`Cannot access directory "${targetPath}": ${err.message}`);
    error.statusCode = err.code === 'ENOENT' ? 404 : 403;
    throw error;
  }

  if (!stat.isDirectory()) {
    const error = new Error(`Path "${targetPath}" is not a directory`);
    error.statusCode = 400;
    throw error;
  }

  let entries;
  try {
    entries = fs.readdirSync(targetPath, { withFileTypes: true });
  } catch (err) {
    const error = new Error(`Permission denied reading "${targetPath}": ${err.message}`);
    error.statusCode = 403;
    throw error;
  }

  const directories = [];
  for (const entry of entries) {
    if (!showHidden && entry.name.startsWith('.')) {
      continue;
    }

    const fullPath = path.join(targetPath, entry.name);
    let isDir = entry.isDirectory();

    if (entry.isSymbolicLink()) {
      try {
        isDir = fs.statSync(fullPath).isDirectory();
      } catch {
        isDir = false;
      }
    }

    if (!isDir) continue;

    let readable = true;
    let modifiedAt = null;
    try {
      fs.accessSync(fullPath, fs.constants.R_OK);
      const childStat = fs.statSync(fullPath);
      modifiedAt = childStat.mtime ? childStat.mtime.toISOString() : null;
    } catch {
      readable = false;
    }

    directories.push({
      name: entry.name,
      path: fullPath,
      readable,
      modifiedAt,
    });
  }

  directories.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));

  const parsed = path.parse(targetPath);
  const parentPath = targetPath === parsed.root ? null : path.dirname(targetPath);

  return {
    currentPath: targetPath,
    parentPath,
    roots: getSystemRoots(),
    directories,
  };
}

function validateSourceDirs(dirs) {
  if (!Array.isArray(dirs) || dirs.length === 0) {
    throw new Error('At least one source directory is required');
  }

  const unique = [];
  const seen = new Set();

  for (const rawDir of dirs) {
    if (typeof rawDir !== 'string' || !rawDir.trim()) {
      throw new Error('Directory path cannot be empty');
    }
    const resolved = path.resolve(rawDir.trim());
    if (seen.has(resolved)) continue;

    let stat;
    try {
      stat = fs.statSync(resolved);
    } catch (err) {
      throw new Error(`Directory not found or inaccessible: ${resolved} (${err.code || err.message})`);
    }
    if (!stat.isDirectory()) {
      throw new Error(`Selected path is not a directory: ${resolved}`);
    }

    seen.add(resolved);
    unique.push(resolved);
  }

  return unique;
}

module.exports = {
  getSystemRoots,
  getDefaultBrowsePath,
  browseDirectory,
  validateSourceDirs,
};
