window.JobDetail = (() => {
  const jobId = window.__JOB_ID__;
  const jobEnabled = Boolean(window.__JOB_ENABLED__);
  let currentRunId = window.__INITIAL_RUN_ID__;
  let pollTimer = null;

  const terminalEl = document.getElementById('run-log-terminal');
  const labelEl = document.getElementById('active-run-label');
  const actionsEl = document.getElementById('job-control-actions');
  const badgeEl = document.getElementById('job-status-badge');

  const ICONS = {
    play: '<span class="ui-icon"><svg viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M4.5 3.2v9.6l8-4.8-8-4.8z"/></svg></span>',
    pause: '<span class="ui-icon"><svg viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><rect x="3.5" y="3" width="3.2" height="10" rx="0.8"/><rect x="9.3" y="3" width="3.2" height="10" rx="0.8"/></svg></span>',
    stop: '<span class="ui-icon"><svg viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><rect x="3.5" y="3.5" width="9" height="9" rx="1.2"/></svg></span>',
  };

  function renderControlsForStatus(status) {
    if (!actionsEl || !badgeEl) return;

    if (status === 'running') {
      badgeEl.className = 'badge badge-info';
      badgeEl.innerHTML = '<span class="pulse-dot"></span>Running';
      actionsEl.innerHTML = `
        <button type="button" class="btn btn-warning" id="pause-job-btn">${ICONS.pause}<span>Stop</span></button>
        <button type="button" class="btn btn-danger" id="kill-job-btn">${ICONS.stop}<span>Kill</span></button>`;
    } else if (status === 'paused') {
      badgeEl.className = 'badge badge-warning';
      badgeEl.textContent = 'Stopped (Paused)';
      actionsEl.innerHTML = `
        <button type="button" class="btn btn-success" id="resume-job-btn">${ICONS.play}<span>Resume</span></button>
        <button type="button" class="btn btn-danger" id="kill-job-btn">${ICONS.stop}<span>Kill</span></button>`;
    } else {
      badgeEl.className = `badge ${jobEnabled ? 'badge-success' : 'badge-muted'}`;
      badgeEl.textContent = jobEnabled ? 'Enabled' : 'Schedule Off';
      actionsEl.innerHTML = `
        <button type="button" class="btn btn-success" id="run-now-btn">${ICONS.play}<span>Run Backup Now</span></button>`;
    }

    bindControlButtons();
  }

  async function fetchRunLog(runId) {
    if (!runId) return;
    currentRunId = runId;
    try {
      const { run } = await RBP.apiFetch(`/api/runs/${runId}`);
      labelEl.textContent = `Showing Run #${run.id} (${run.status.toUpperCase()})${run.archive_name ? ' — ' + run.archive_name : ''}`;
      terminalEl.textContent = run.logs || 'Waiting for worker output...';
      terminalEl.scrollTop = terminalEl.scrollHeight;
      renderControlsForStatus(run.status);

      if (run.status === 'running' || run.status === 'paused') {
        startPolling(run.id);
      } else {
        stopPolling();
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
        renderControlsForStatus(run.status);
        if (run.status !== 'running' && run.status !== 'paused') {
          stopPolling();
          const toastType = run.status === 'success' ? 'success' : 'error';
          RBP.showToast(`Backup ${run.status}! Refreshing page...`, toastType);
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
    const runBtn = document.getElementById('run-now-btn');
    if (runBtn) runBtn.disabled = true;
    try {
      const res = await RBP.apiFetch(`/api/jobs/${jobId}/run`, { method: 'POST' });
      RBP.showToast(`Backup started (Run #${res.runId})`, 'info');
      renderControlsForStatus('running');
      await fetchRunLog(res.runId);
    } catch (err) {
      RBP.showToast(err.message, 'error');
      if (runBtn) runBtn.disabled = false;
    }
  }

  async function pauseRun() {
    const btn = document.getElementById('pause-job-btn');
    if (btn) btn.disabled = true;
    try {
      await RBP.apiFetch(`/api/jobs/${jobId}/pause`, { method: 'POST' });
      RBP.showToast('Backup stopped (paused). Click Resume to continue or Kill to terminate.', 'info');
      if (currentRunId) await fetchRunLog(currentRunId);
    } catch (err) {
      RBP.showToast(err.message, 'error');
      if (btn) btn.disabled = false;
    }
  }

  async function resumeRun() {
    const btn = document.getElementById('resume-job-btn');
    if (btn) btn.disabled = true;
    try {
      await RBP.apiFetch(`/api/jobs/${jobId}/resume`, { method: 'POST' });
      RBP.showToast('Backup resumed!', 'success');
      if (currentRunId) await fetchRunLog(currentRunId);
    } catch (err) {
      RBP.showToast(err.message, 'error');
      if (btn) btn.disabled = false;
    }
  }

  async function killRun() {
    if (!confirm('Kill the active backup now? Partial temporary files will be cleaned up.')) {
      return;
    }
    const btn = document.getElementById('kill-job-btn');
    if (btn) btn.disabled = true;
    try {
      await RBP.apiFetch(`/api/jobs/${jobId}/kill`, { method: 'POST' });
      RBP.showToast('Kill signal sent. Terminating backup...', 'info');
      if (currentRunId) await fetchRunLog(currentRunId);
    } catch (err) {
      RBP.showToast(err.message, 'error');
      if (btn) btn.disabled = false;
    }
  }

  function bindControlButtons() {
    document.getElementById('run-now-btn')?.addEventListener('click', triggerRunNow);
    document.getElementById('pause-job-btn')?.addEventListener('click', pauseRun);
    document.getElementById('resume-job-btn')?.addEventListener('click', resumeRun);
    document.getElementById('kill-job-btn')?.addEventListener('click', killRun);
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

  bindControlButtons();
  document.getElementById('refresh-log-btn')?.addEventListener('click', () => {
    if (currentRunId) fetchRunLog(currentRunId);
  });
  document.getElementById('load-remote-files-btn')?.addEventListener('click', loadRemoteFiles);

  if (
    (window.__INITIAL_RUN_STATUS__ === 'running' || window.__INITIAL_RUN_STATUS__ === 'paused') &&
    currentRunId
  ) {
    startPolling(currentRunId);
  }

  return {
    viewRunLog: fetchRunLog,
  };
})();
