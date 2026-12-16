window.JobDetail = (() => {
  const jobId = window.__JOB_ID__;
  let currentRunId = window.__INITIAL_RUN_ID__;
  let pollTimer = null;

  const terminalEl = document.getElementById('run-log-terminal');
  const labelEl = document.getElementById('active-run-label');
  const runBtn = document.getElementById('run-now-btn');

  async function fetchRunLog(runId) {
    if (!runId) return;
    currentRunId = runId;
    try {
      const { run } = await RBP.apiFetch(`/api/runs/${runId}`);
      labelEl.textContent = `Showing Run #${run.id} (${run.status.toUpperCase()})${run.archive_name ? ' — ' + run.archive_name : ''}`;
      terminalEl.textContent = run.logs || 'Waiting for worker output...';
      terminalEl.scrollTop = terminalEl.scrollHeight;

      if (run.status === 'running') {
        startPolling(run.id);
      } else {
        stopPolling();
        if (runBtn) runBtn.disabled = false;
      }
    } catch (err) {
      RBP.showToast(err.message, 'error');
      stopPolling();
    }
  }

  function startPolling(runId) {
    stopPolling();
    pollTimer = setInterval(async () => {
      try {
        const { run } = await RBP.apiFetch(`/api/runs/${runId}`);
        labelEl.textContent = `Showing Run #${run.id} (${run.status.toUpperCase()})`;
        terminalEl.textContent = run.logs || 'Running...';
        terminalEl.scrollTop = terminalEl.scrollHeight;
        if (run.status !== 'running') {
          stopPolling();
          RBP.showToast(`Backup ${run.status}! Refreshing page...`, run.status === 'success' ? 'success' : 'error');
          setTimeout(() => window.location.reload(), 900);
        }
      } catch {
        stopPolling();
      }
    }, 1500);
  }

  function stopPolling() {
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
  }

  async function triggerRunNow() {
    if (!runBtn) return;
    runBtn.disabled = true;
    try {
      const res = await RBP.apiFetch(`/api/jobs/${jobId}/run`, { method: 'POST' });
      RBP.showToast(`Backup started (Run #${res.runId})`, 'info');
      await fetchRunLog(res.runId);
    } catch (err) {
      RBP.showToast(err.message, 'error');
      runBtn.disabled = false;
    }
  }

  async function loadRemoteFiles() {
    const box = document.getElementById('remote-files-box');
    box.innerHTML = '<p class="help-text">Querying rclone remote...</p>';
    try {
      const data = await RBP.apiFetch(`/api/jobs/${jobId}/remote-files`);
      const files = data.files || [];
      if (files.length === 0) {
        box.innerHTML = '<p class="page-subtitle">No files found in this remote folder yet.</p>';
        return;
      }
      box.innerHTML = `
        <div class="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Filename</th>
                <th>Size</th>
                <th>Modified Time</th>
              </tr>
            </thead>
            <tbody>
              ${files
                .map(
                  (f) => `
                <tr>
                  <td class="mono">${RBP.escapeHtml(f.name)}${f.isDir ? '/ <span class="badge badge-info">Folder</span>' : ''}</td>
                  <td>${f.isDir ? '—' : RBP.formatBytes(f.size)}</td>
                  <td>${RBP.formatDate(f.modTime)}</td>
                </tr>`
                )
                .join('')}
            </tbody>
          </table>
        </div>`;
    } catch (err) {
      box.innerHTML = `<div class="alert alert-danger">${RBP.escapeHtml(err.message)}</div>`;
    }
  }

  runBtn?.addEventListener('click', triggerRunNow);
  document.getElementById('refresh-log-btn')?.addEventListener('click', () => {
    if (currentRunId) fetchRunLog(currentRunId);
  });
  document.getElementById('load-remote-files-btn')?.addEventListener('click', loadRemoteFiles);

  if (window.__INITIAL_RUN_STATUS__ === 'running' && currentRunId) {
    startPolling(currentRunId);
  }

  return {
    viewRunLog: fetchRunLog,
  };
})();
