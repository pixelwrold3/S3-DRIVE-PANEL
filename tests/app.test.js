const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmpTestDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rbp_node_test_'));
const fakeBinDir = path.join(tmpTestDir, 'bin');
const fakeRemoteDir = path.join(tmpTestDir, 'remote_gdrive');
const sampleSrcDir = path.join(tmpTestDir, 'sample_app');
fs.mkdirSync(fakeBinDir, { recursive: true });
fs.mkdirSync(path.join(fakeRemoteDir, 'backups'), { recursive: true });
fs.mkdirSync(sampleSrcDir, { recursive: true });
fs.writeFileSync(path.join(sampleSrcDir, 'hello.txt'), 'hello backup panel');

// Create a cross-platform fake rclone script for integration tests
const fakeRclonePy = path.join(fakeBinDir, 'fake_rclone.py');
fs.writeFileSync(
  fakeRclonePy,
  `import json, os, shutil, sys
REMOTE_DIR = ${JSON.stringify(fakeRemoteDir)}
args = sys.argv[1:]
while args and args[0] == "--config":
    args = args[2:]
cmd = args[0] if args else ""

def resolve_target(target):
    sub = target.split(":", 1)[1] if ":" in target else target
    sub = sub.strip("/")
    return os.path.join(REMOTE_DIR, *sub.split("/")) if sub else REMOTE_DIR

if cmd == "version":
    print("rclone v1.68.0-mock")
elif cmd == "config" and len(args) > 1 and args[1] == "file":
    print("Configuration file is stored at:\\n/tmp/mock-rclone.conf")
elif cmd == "listremotes":
    print("gdrive-test: drive")
    print("aws-s3-test: s3")
elif cmd == "config" and len(args) > 1 and args[1] == "dump":
    print(json.dumps({
        "gdrive-test": {"type": "drive", "scope": "drive", "token": "SECRET_MUST_NOT_LEAK"},
        "aws-s3-test": {"type": "s3", "provider": "AWS", "region": "ap-south-1", "secret_access_key": "SECRET"}
    }))
elif cmd == "about":
    print(json.dumps({"total": 1000000000, "used": 250000000}))
elif cmd == "copyto":
    src = args[1]
    dst = resolve_target(args[2])
    os.makedirs(os.path.dirname(dst), exist_ok=True)
    shutil.copy2(src, dst)
    print("Copied successfully")
elif cmd == "lsjson":
    target = resolve_target(args[1])
    files_only = "--files-only" in args
    dirs_only = "--dirs-only" in args
    items = []
    if os.path.isfile(target):
        st = os.stat(target)
        items.append({"Name": os.path.basename(target), "Size": st.st_size, "IsDir": False, "ModTime": "2026-12-14T10:00:00Z"})
    elif os.path.isdir(target):
        for entry in sorted(os.listdir(target)):
            full = os.path.join(target, entry)
            is_dir = os.path.isdir(full)
            if files_only and is_dir:
                continue
            if dirs_only and not is_dir:
                continue
            st = os.stat(full)
            items.append({"Name": entry, "Size": 0 if is_dir else st.st_size, "IsDir": is_dir, "ModTime": "2026-12-14T10:00:00Z"})
    print(json.dumps(items))
elif cmd == "deletefile":
    target = resolve_target(args[1])
    if os.path.isfile(target):
        os.remove(target)
    else:
        sys.exit(1)
elif cmd == "purge":
    target = resolve_target(args[1])
    if os.path.isdir(target):
        shutil.rmtree(target)
    else:
        sys.exit(1)
`
);

let fakeRcloneBin;
const pythonCmd = process.platform === 'win32' ? 'python' : 'python3';
if (process.platform === 'win32') {
  fakeRcloneBin = path.join(fakeBinDir, 'rclone.cmd');
  fs.writeFileSync(fakeRcloneBin, `@echo off\r\n${pythonCmd} "${fakeRclonePy}" %*\r\n`);
} else {
  fakeRcloneBin = path.join(fakeBinDir, 'rclone');
  fs.writeFileSync(fakeRcloneBin, `#!/usr/bin/env bash\nexec ${pythonCmd} "${fakeRclonePy}" "$@"\n`);
  fs.chmodSync(fakeRcloneBin, 0o755);
}

// Configure env BEFORE loading config/db/app
process.env.DATA_DIR = path.join(tmpTestDir, 'data');
process.env.TEMP_DIR = path.join(tmpTestDir, 'stage');
process.env.RCLONE_BIN = fakeRcloneBin;
process.env.PYTHON_BIN = pythonCmd;
process.env.RCLONE_PART_COOLDOWN_SEC = '0';
process.env.ADMIN_USERNAME = 'admin';
process.env.ADMIN_PASSWORD = 'TestPassword123!';
process.env.SESSION_SECRET = 'test-session-secret-0123456789';

const { db } = require('../src/db/database');
const { createApp } = require('../src/app');
const { stopAllJobs } = require('../src/services/scheduler');

let server;
let baseUrl;

test.before(async () => {
  await db.init({
    adminUsername: process.env.ADMIN_USERNAME,
    adminPassword: process.env.ADMIN_PASSWORD,
  });
  const app = createApp();
  await new Promise((resolve) => {
    server = app.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      baseUrl = `http://127.0.0.1:${addr.port}`;
      resolve();
    });
  });
});

test.after(async () => {
  stopAllJobs();
  if (server) {
    await new Promise((resolve) => server.close(resolve));
  }
  db.close();
  fs.rmSync(tmpTestDir, { recursive: true, force: true });
});

test('Direct URLs and APIs strictly block unauthenticated access', async () => {
  const protectedPages = [
    '/',
    '/remotes',
    '/remotes/gdrive-test',
    '/remotes/gdrive-test/jobs/1',
    '/logs',
    '/settings',
  ];

  for (const pagePath of protectedPages) {
    const res = await fetch(`${baseUrl}${pagePath}`, { redirect: 'manual' });
    assert.equal(res.status, 302, `Expected 302 redirect for unauthenticated ${pagePath}`);
    const location = res.headers.get('location') || '';
    assert.ok(location.startsWith('/login'), `Expected redirect to /login, got ${location}`);
  }

  const protectedApis = [
    '/api/remotes',
    '/api/fs/browse',
    '/api/runs',
    '/api/jobs/1',
  ];
  for (const apiPath of protectedApis) {
    const res = await fetch(`${baseUrl}${apiPath}`);
    assert.equal(res.status, 401, `Expected 401 for unauthenticated ${apiPath}`);
  }
});

test('Login, session protection, remote discovery, directory browser, job CRUD, execution, and logout', async () => {
  // 1. Invalid login fails
  const badLogin = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password: 'wrong-password' }),
  });
  assert.equal(badLogin.status, 401);

  // 2. Valid login succeeds and sets HttpOnly cookie
  const goodLogin = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password: 'TestPassword123!', next: '/remotes' }),
  });
  assert.equal(goodLogin.status, 200);
  const setCookie = goodLogin.headers.get('set-cookie');
  assert.ok(setCookie && setCookie.includes('rbp_session='), 'Expected session cookie');
  const cookieHeader = setCookie.split(';')[0];

  // 3. Authenticated access to /remotes returns HTML and lists Linux rclone remotes without leaking tokens
  const remotesPage = await fetch(`${baseUrl}/remotes`, {
    headers: { Cookie: cookieHeader },
  });
  assert.equal(remotesPage.status, 200);
  const remotesHtml = await remotesPage.text();
  assert.ok(remotesHtml.includes('gdrive-test'));
  assert.ok(remotesHtml.includes('aws-s3-test'));
  assert.ok(!remotesHtml.includes('SECRET_MUST_NOT_LEAK'));

  // 4. API remotes also does not leak secrets
  const remotesApi = await fetch(`${baseUrl}/api/remotes`, {
    headers: { Cookie: cookieHeader },
  });
  assert.equal(remotesApi.status, 200);
  const remotesJson = await remotesApi.json();
  assert.equal(remotesJson.remotes.length, 2);
  assert.equal(JSON.stringify(remotesJson).includes('SECRET_MUST_NOT_LEAK'), false);

  // 5. Machine directory browser works
  const fsRes = await fetch(`${baseUrl}/api/fs/browse?path=${encodeURIComponent(tmpTestDir)}`, {
    headers: { Cookie: cookieHeader },
  });
  assert.equal(fsRes.status, 200);
  const fsJson = await fsRes.json();
  assert.ok(fsJson.directories.some((d) => d.name === 'sample_app'));

  // 6. Cron preview validates hourly schedule
  const cronRes = await fetch(`${baseUrl}/api/cron/preview`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookieHeader },
    body: JSON.stringify({ schedule_mode: 'hourly', schedule_config: { everyHours: 2, minute: 15 } }),
  });
  assert.equal(cronRes.status, 200);
  const cronJson = await cronRes.json();
  assert.equal(cronJson.cronExpression, '15 */2 * * *');
  assert.equal(cronJson.nextRuns.length, 5);

  // 7. Create Automated Backup job on gdrive-test
  const createJobRes = await fetch(`${baseUrl}/api/remotes/gdrive-test/jobs`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookieHeader },
    body: JSON.stringify({
      name: 'Automated Backup',
      source_dirs: [sampleSrcDir],
      remote_dest: 'backups',
      archive_format: 'tar',
      backup_mode: 'single',
      exclude_patterns: [],
      retention_count: 3,
      schedule_mode: 'hourly',
      schedule_config: { everyHours: 1, minute: 0 },
      enabled: true,
    }),
  });
  assert.equal(createJobRes.status, 201);
  const { job } = await createJobRes.json();
  assert.equal(job.remote_name, 'gdrive-test');
  assert.equal(job.retention_count, 3);

async function waitForRunCompletion(runId, cookieHeader, maxAttempts = 120) {
  for (let i = 0; i < maxAttempts; i++) {
    await new Promise((r) => setTimeout(r, 150));
    const check = await fetch(`${baseUrl}/api/runs/${runId}`, {
      headers: { Cookie: cookieHeader },
    });
    const body = await check.json();
    if (body.run.status !== 'running') {
      return body.run;
    }
  }
  return null;
}

  // 8. Trigger manual run & poll until finished
  const runRes = await fetch(`${baseUrl}/api/jobs/${job.id}/run`, {
    method: 'POST',
    headers: { Cookie: cookieHeader },
  });
  assert.equal(runRes.status, 202);
  const { runId } = await runRes.json();

  const runRecord = await waitForRunCompletion(runId, cookieHeader);
  assert.ok(runRecord, 'Run did not complete in time');
  assert.equal(runRecord.status, 'success', `Expected backup run success, got error: ${runRecord.error_message}`);
  assert.match(runRecord.archive_name, /^Automated Backup \(sample_app\) \d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}\.tar$/);

  // 9. Verify remote file listing via API
  const remoteFilesRes = await fetch(`${baseUrl}/api/jobs/${job.id}/remote-files`, {
    headers: { Cookie: cookieHeader },
  });
  assert.equal(remoteFilesRes.status, 200);
  const remoteFilesJson = await remoteFilesRes.json();
  assert.ok(remoteFilesJson.files.some((f) => f.name === runRecord.archive_name));

  // 10. Create & run a job with omitted backup_mode (must default to snapshot_folders)
  const snapSrcDir = path.join(tmpTestDir, 'volumes_sample');
  fs.mkdirSync(path.join(snapSrcDir, 'server-alpha'), { recursive: true });
  fs.writeFileSync(path.join(snapSrcDir, 'server-alpha', 'world.txt'), 'chunk-data');

  const createSnapJobRes = await fetch(`${baseUrl}/api/remotes/gdrive-test/jobs`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookieHeader },
    body: JSON.stringify({
      name: 'Automated Backup',
      source_dirs: [snapSrcDir],
      remote_dest: 'backups',
      archive_format: 'tar.gz',
      max_part_size_mb: 1200,
      exclude_patterns: [],
      retention_count: 3,
      schedule_mode: 'hourly',
      schedule_config: { everyHours: 1, minute: 0 },
      enabled: true,
    }),
  });
  assert.equal(createSnapJobRes.status, 201);
  const { job: snapJob } = await createSnapJobRes.json();
  assert.equal(snapJob.backup_mode, 'snapshot_folders');
  assert.equal(snapJob.max_part_size_mb, 1200);

  const runSnapRes = await fetch(`${baseUrl}/api/jobs/${snapJob.id}/run`, {
    method: 'POST',
    headers: { Cookie: cookieHeader },
  });
  assert.equal(runSnapRes.status, 202);
  const { runId: snapRunId } = await runSnapRes.json();

  const snapRunRecord = await waitForRunCompletion(snapRunId, cookieHeader);
  assert.ok(snapRunRecord, 'Snapshot run did not complete in time');
  assert.equal(snapRunRecord.status, 'success', `Snapshot run failed: ${snapRunRecord.error_message}`);
  assert.match(snapRunRecord.archive_name, /^Automated Backup \(volumes_sample\) \d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}$/);

  // 11. Test Kill endpoint on an active run & confirm temp staging cleanup
  const killSrcDir = path.join(tmpTestDir, 'kill_test_src');
  fs.mkdirSync(killSrcDir, { recursive: true });
  for (let i = 0; i < 600; i++) {
    fs.writeFileSync(path.join(killSrcDir, `file_${i}.txt`), `payload-${i}-`.repeat(200));
  }
  const createKillJobRes = await fetch(`${baseUrl}/api/remotes/gdrive-test/jobs`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookieHeader },
    body: JSON.stringify({
      name: 'Kill Test Backup',
      source_dirs: [killSrcDir],
      remote_dest: 'backups',
      archive_format: 'tar.gz',
      backup_mode: 'single',
      max_part_size_mb: 1200,
      retention_count: 3,
      schedule_mode: 'hourly',
      schedule_config: { everyHours: 1, minute: 0 },
      enabled: false,
    }),
  });
  assert.equal(createKillJobRes.status, 201);
  const { job: killTargetJob } = await createKillJobRes.json();

  const startKillRun = await fetch(`${baseUrl}/api/jobs/${killTargetJob.id}/run`, {
    method: 'POST',
    headers: { Cookie: cookieHeader },
  });
  assert.equal(startKillRun.status, 202);
  const { runId: killRunId } = await startKillRun.json();

  const killRes = await fetch(`${baseUrl}/api/jobs/${killTargetJob.id}/kill`, {
    method: 'POST',
    headers: { Cookie: cookieHeader },
  });
  assert.ok(killRes.status === 200 || killRes.status === 404);
  const killRunRecord = await waitForRunCompletion(killRunId, cookieHeader);
  assert.ok(killRunRecord, 'Killed run did not settle in time');
  if (killRes.status === 200) {
    assert.equal(killRunRecord.status, 'killed');
  }
  assert.equal(fs.readdirSync(process.env.TEMP_DIR).length, 0);

  // 12. Logout invalidates session cookie
  const logoutRes = await fetch(`${baseUrl}/api/auth/logout`, {
    method: 'POST',
    headers: { Cookie: cookieHeader },
  });
  assert.equal(logoutRes.status, 200);

  const afterLogoutPage = await fetch(`${baseUrl}/remotes/gdrive-test`, {
    headers: { Cookie: cookieHeader },
    redirect: 'manual',
  });
  assert.equal(afterLogoutPage.status, 302);
  assert.ok((afterLogoutPage.headers.get('location') || '').startsWith('/login'));
});

test('Legacy single-mode jobs are migrated once to snapshot_folders without blocking future explicit single jobs', async () => {
  const { DatabaseManager } = require('../src/db/database');
  const legacyDbPath = path.join(tmpTestDir, 'legacy_migration.db');

  // Create a pre-migration database holding a legacy 'single' job and no app_meta flag
  const mgr1 = new DatabaseManager(legacyDbPath);
  await mgr1.init({ adminUsername: 'admin', adminPassword: 'TestPassword123!' });
  const now = new Date().toISOString();
  mgr1.run('DELETE FROM app_meta WHERE key = ?', ['default_snapshot_folders_v1']);
  mgr1.run(
    `INSERT INTO backup_jobs (remote_name, name, source_dirs, remote_dest, archive_format, backup_mode, max_part_size_mb, exclude_patterns, schedule_mode, schedule_config, cron_expression, retention_count, enabled, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 'single', 1200, '[]', 'hourly', '{}', '0 * * * *', 3, 1, ?, ?)`,
    ['gdrive-test', 'Legacy Job', JSON.stringify([sampleSrcDir]), 'backups', 'tar.gz', now, now]
  );
  mgr1.close();

  // Re-opening upgrades the legacy job once to snapshot_folders
  const mgr2 = new DatabaseManager(legacyDbPath);
  await mgr2.init({ adminUsername: 'admin', adminPassword: 'TestPassword123!' });
  const upgraded = mgr2.get('SELECT backup_mode FROM backup_jobs WHERE name = ?', ['Legacy Job']);
  assert.equal(upgraded.backup_mode, 'snapshot_folders');

  // Explicit single jobs saved after migration stay single across future restarts
  mgr2.run(
    `INSERT INTO backup_jobs (remote_name, name, source_dirs, remote_dest, archive_format, backup_mode, max_part_size_mb, exclude_patterns, schedule_mode, schedule_config, cron_expression, retention_count, enabled, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 'single', 1200, '[]', 'hourly', '{}', '0 * * * *', 3, 1, ?, ?)`,
    ['gdrive-test', 'Explicit Single Job', JSON.stringify([sampleSrcDir]), 'backups', 'tar.gz', now, now]
  );
  mgr2.close();

  const mgr3 = new DatabaseManager(legacyDbPath);
  await mgr3.init({ adminUsername: 'admin', adminPassword: 'TestPassword123!' });
  const explicitSingle = mgr3.get('SELECT backup_mode FROM backup_jobs WHERE name = ?', ['Explicit Single Job']);
  assert.equal(explicitSingle.backup_mode, 'single');
  mgr3.close();
});
