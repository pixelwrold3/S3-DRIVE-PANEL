window.RemotePanel = (() => {
  const remoteName = window.__REMOTE_NAME__;
  let jobs = Array.isArray(window.__INITIAL_JOBS__) ? window.__INITIAL_JOBS__ : [];
  let selectedDirs = [];
  let scheduleConfig = { everyHours: 1, minute: 0 };
  let fsCurrentPath = '/';
  let fsParentPath = null;
  let rfsCurrentPath = '';

  const ICONS = {
    folder: '<span class="ui-icon"><svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M2 4.2A1.2 1.2 0 0 1 3.2 3h3l1.3 1.5h5.3A1.2 1.2 0 0 1 14 5.7v6.1a1.2 1.2 0 0 1-1.2 1.2H3.2A1.2 1.2 0 0 1 2 11.8V4.2z"/></svg></span>',
    cloud: '<span class="ui-icon"><svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M4.5 12.5h7.2a2.8 2.8 0 0 0 .4-5.5A4.2 4.2 0 0 0 4 6a3 3 0 0 0 .5 6.5z"/></svg></span>',
    check: '<span class="ui-icon"><svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3.2 8.4l3 3.1 6.6-6.8"/></svg></span>',
    plus: '<span class="ui-icon"><svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M8 3v10M3 8h10"/></svg></span>',
    x: '<span class="ui-icon"><svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M4 4l8 8M12 4l-8 8"/></svg></span>',
  };

  const jobModal = document.getElementById('job-modal');
  const fsModal = document.getElementById('fs-modal');
  const rfsModal = document.getElementById('remote-fs-modal');

  const jobNameEl = document.getElementById('job-name');
  const jobFormatEl = document.getElementById('job-format');
  const backupModeEl = document.getElementById('backup-mode');
  const maxPartSizeEl = document.getElementById('max-part-size-mb');
  const remoteDestEl = document.getElementById('remote-dest');
  const retentionEl = document.getElementById('retention-count');
  const excludesEl = document.getElementById('exclude-patterns');
  const scheduleModeEl = document.getElementById('schedule-mode');
  const jobEnabledEl = document.getElementById('job-enabled');
  const scheduleControlsEl = document.getElementById('schedule-controls');
  const editJobIdEl = document.getElementById('edit-job-id');
  const jobFormErrorEl = document.getElementById('job-form-error');

  function getDirBaseName(dirPath) {
    const cleaned = String(dirPath || '').replace(/[\\/]+$/, '');
    if (!cleaned) return 'root';
    const parts = cleaned.split(/[\\/]/);
    return parts[parts.length - 1] || cleaned.replace(/:/g, '') || 'root';
  }

  function updateArchivePreview() {
    const rawName = (jobNameEl.value || 'Automated Backup').trim();
    const fmt = jobFormatEl.value === 'tar' ? '.tar' : '.tar.gz';
    const mode = backupModeEl ? backupModeEl.value : 'snapshot_folders';
    let dirLabel = 'dir';
    if (selectedDirs.length === 1) {
      dirLabel = getDirBaseName(selectedDirs[0]);
    } else if (selectedDirs.length === 2) {
      dirLabel = `${getDirBaseName(selectedDirs[0])}, ${getDirBaseName(selectedDirs[1])}`;
    } else if (selectedDirs.length > 2) {
      dirLabel = `${getDirBaseName(selectedDirs[0])}, ${getDirBaseName(selectedDirs[1])}, +${selectedDirs.length - 2} more`;
    }
    const now = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    const stamp = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}_${pad(now.getHours())}-${pad(now.getMinutes())}-${pad(now.getSeconds())}`;
    if (mode === 'snapshot_folders') {
      document.getElementById('archive-name-preview').textContent = `${rawName} (${dirLabel}) ${stamp}/<subfolder-id>/<subfolder-id>${fmt}`;
    } else {
      document.getElementById('archive-name-preview').textContent = `${rawName} (${dirLabel}) ${stamp}${fmt}`;
    }
  }

  function renderSelectedDirs() {
    const container = document.getElementById('selected-dirs-list');
    container.innerHTML = '';
    if (selectedDirs.length === 0) {
      container.innerHTML = '<div class="help-text">No directory selected yet. Browse or paste a directory path above.</div>';
    } else {
      selectedDirs.forEach((dirPath, idx) => {
        const chip = document.createElement('div');
        chip.className = 'dir-chip';
        chip.innerHTML = `<span>${RBP.escapeHtml(dirPath)}</span><button type="button" title="Remove">${ICONS.x}</button>`;
        chip.querySelector('button').addEventListener('click', () => {
          selectedDirs.splice(idx, 1);
          renderSelectedDirs();
          updateArchivePreview();
        });
        container.appendChild(chip);
      });
    }
    updateArchivePreview();
  }

  function addDirectory(dirPath) {
    const clean = String(dirPath || '').trim();
    if (!clean) return;
    if (!selectedDirs.includes(clean)) {
      selectedDirs.push(clean);
      renderSelectedDirs();
      RBP.showToast(`Added directory: ${clean}`, 'success');
    } else {
      RBP.showToast(`Already selected: ${clean}`, 'info');
    }
  }

  function readScheduleConfigFromDom() {
    const mode = scheduleModeEl.value;
    if (mode === 'minutes') {
      return { everyMinutes: parseInt(document.getElementById('sc-every-minutes')?.value || '30', 10) };
    }
    if (mode === 'hourly') {
      return {
        everyHours: parseInt(document.getElementById('sc-every-hours')?.value || '1', 10),
        minute: parseInt(document.getElementById('sc-minute')?.value || '0', 10),
      };
    }
    if (mode === 'daily') {
      return {
        hour: parseInt(document.getElementById('sc-hour')?.value || '2', 10),
        minute: parseInt(document.getElementById('sc-minute')?.value || '0', 10),
      };
    }
    if (mode === 'weekly') {
      const checked = Array.from(document.querySelectorAll('.sc-weekday:checked')).map((el) =>
        parseInt(el.value, 10)
      );
      return {
        daysOfWeek: checked.length ? checked : [0],
        hour: parseInt(document.getElementById('sc-hour')?.value || '2', 10),
        minute: parseInt(document.getElementById('sc-minute')?.value || '0', 10),
      };
    }
    if (mode === 'monthly') {
      return {
        dayOfMonth: parseInt(document.getElementById('sc-dom')?.value || '1', 10),
        hour: parseInt(document.getElementById('sc-hour')?.value || '2', 10),
        minute: parseInt(document.getElementById('sc-minute')?.value || '0', 10),
      };
    }
    return {
      cronExpression: document.getElementById('sc-custom-cron')?.value || '0 * * * *',
    };
  }

  let previewTimer = null;
  function triggerCronPreview() {
    clearTimeout(previewTimer);
    previewTimer = setTimeout(async () => {
      const mode = scheduleModeEl.value;
      const cfg = readScheduleConfigFromDom();
      scheduleConfig = cfg;
      const exprEl = document.getElementById('cron-expr-badge');
      const nextEl = document.getElementById('cron-next-runs');
      try {
        const res = await RBP.apiFetch('/api/cron/preview', {
          method: 'POST',
          body: JSON.stringify({ schedule_mode: mode, schedule_config: cfg }),
        });
        exprEl.textContent = res.cronExpression;
        exprEl.style.color = '#a5b4fc';
        const formatted = (res.nextRuns || []).map((iso) => new Date(iso).toLocaleString());
        nextEl.innerHTML = `<strong>${RBP.escapeHtml(res.summary)}</strong><br/>Next runs: ${formatted.map((s) => `<span>${RBP.escapeHtml(s)}</span>`).join(' • ')}`;
      } catch (err) {
        exprEl.textContent = 'Invalid';
        exprEl.style.color = '#f87171';
        nextEl.textContent = err.message;
      }
    }, 150);
  }

  function renderScheduleControls(mode, cfg = {}) {
    let html = '';
    if (mode === 'minutes') {
      html = `
        <div class="form-group">
          <label for="sc-every-minutes">Run Every N Minutes (1–59)</label>
          <input type="number" id="sc-every-minutes" min="1" max="59" value="${cfg.everyMinutes ?? 30}" />
        </div>`;
    } else if (mode === 'hourly') {
      html = `
        <div class="form-grid">
          <div class="form-group">
            <label for="sc-every-hours">Every N Hours (1–23)</label>
            <input type="number" id="sc-every-hours" min="1" max="23" value="${cfg.everyHours ?? 1}" />
          </div>
          <div class="form-group">
            <label for="sc-minute">At Minute Past the Hour (0–59)</label>
            <input type="number" id="sc-minute" min="0" max="59" value="${cfg.minute ?? 0}" />
          </div>
        </div>`;
    } else if (mode === 'daily') {
      html = `
        <div class="form-grid">
          <div class="form-group">
            <label for="sc-hour">Hour (0–23)</label>
            <input type="number" id="sc-hour" min="0" max="23" value="${cfg.hour ?? 2}" />
          </div>
          <div class="form-group">
            <label for="sc-minute">Minute (0–59)</label>
            <input type="number" id="sc-minute" min="0" max="59" value="${cfg.minute ?? 0}" />
          </div>
        </div>`;
    } else if (mode === 'weekly') {
      const days = Array.isArray(cfg.daysOfWeek) ? cfg.daysOfWeek : [0];
      const names = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
      html = `
        <div class="form-group">
          <label>Days of Week</label>
          <div class="weekday-grid">
            ${names
              .map(
                (label, idx) => `
              <label class="weekday-pill">
                <input type="checkbox" class="sc-weekday" value="${idx}" ${days.includes(idx) ? 'checked' : ''} style="width:auto;" />
                <span>${label}</span>
              </label>`
              )
              .join('')}
          </div>
        </div>
        <div class="form-grid">
          <div class="form-group">
            <label for="sc-hour">Hour (0–23)</label>
            <input type="number" id="sc-hour" min="0" max="23" value="${cfg.hour ?? 2}" />
          </div>
          <div class="form-group">
            <label for="sc-minute">Minute (0–59)</label>
            <input type="number" id="sc-minute" min="0" max="59" value="${cfg.minute ?? 0}" />
          </div>
        </div>`;
    } else if (mode === 'monthly') {
      html = `
        <div class="form-grid">
          <div class="form-group">
            <label for="sc-dom">Day of Month (1–31)</label>
            <input type="number" id="sc-dom" min="1" max="31" value="${cfg.dayOfMonth ?? 1}" />
          </div>
          <div class="form-group">
            <label for="sc-hour">Hour (0–23)</label>
            <input type="number" id="sc-hour" min="0" max="23" value="${cfg.hour ?? 2}" />
          </div>
          <div class="form-group">
            <label for="sc-minute">Minute (0–59)</label>
            <input type="number" id="sc-minute" min="0" max="59" value="${cfg.minute ?? 0}" />
          </div>
        </div>`;
    } else {
      html = `
        <div class="form-group">
          <label for="sc-custom-cron">5-Field Cron Expression (min hour day month weekday)</label>
          <input type="text" id="sc-custom-cron" class="mono" value="${RBP.escapeHtml(cfg.cronExpression || '0 */2 * * *')}" placeholder="0 */2 * * *" />
          <span class="help-text">Example: <code>0 * * * *</code> (every hour), <code>*/15 * * * *</code> (every 15 min), <code>30 3 * * 1-5</code> (weekdays 03:30)</span>
        </div>`;
    }

    scheduleControlsEl.innerHTML = html;
    scheduleControlsEl.querySelectorAll('input, select').forEach((el) => {
      el.addEventListener('input', triggerCronPreview);
      el.addEventListener('change', triggerCronPreview);
    });
    triggerCronPreview();
  }

  function openCreateJob() {
    editJobIdEl.value = '';
    document.getElementById('job-modal-title').textContent = `Create Automated Backup (${remoteName})`;
    jobFormErrorEl.style.display = 'none';
    jobNameEl.value = 'Automated Backup';
    jobFormatEl.value = 'tar.gz';
    if (backupModeEl) backupModeEl.value = 'snapshot_folders';
    if (maxPartSizeEl) maxPartSizeEl.value = '1200';
    remoteDestEl.value = 'backups';
    retentionEl.value = '3';
    excludesEl.value = 'node_modules/**, .git/**';
    jobEnabledEl.checked = true;
    selectedDirs = [];
    renderSelectedDirs();
    scheduleModeEl.value = 'hourly';
    scheduleConfig = { everyHours: 1, minute: 0 };
    renderScheduleControls('hourly', scheduleConfig);
    jobModal.classList.add('open');
  }

  function openEditJob(jobId) {
    const job = jobs.find((j) => Number(j.id) === Number(jobId));
    if (!job) return;
    editJobIdEl.value = String(job.id);
    document.getElementById('job-modal-title').textContent = `Edit Backup: ${job.name}`;
    jobFormErrorEl.style.display = 'none';
    jobNameEl.value = job.name;
    jobFormatEl.value = job.archive_format || 'tar.gz';
    if (backupModeEl) backupModeEl.value = job.backup_mode || 'snapshot_folders';
    if (maxPartSizeEl) maxPartSizeEl.value = String(job.max_part_size_mb ?? 1200);
    remoteDestEl.value = job.remote_dest || '';
    retentionEl.value = String(job.retention_count ?? 3);
    excludesEl.value = (job.exclude_patterns || []).join(', ');
    jobEnabledEl.checked = Boolean(job.enabled);
    selectedDirs = [...(job.source_dirs || [])];
    renderSelectedDirs();
    scheduleModeEl.value = job.schedule_mode || 'hourly';
    scheduleConfig = job.schedule_config || {};
    renderScheduleControls(scheduleModeEl.value, scheduleConfig);
    jobModal.classList.add('open');
  }

  function closeJobModal() {
    jobModal.classList.remove('open');
  }

  async function saveJob() {
    jobFormErrorEl.style.display = 'none';
    const saveBtn = document.getElementById('save-job-btn');
    saveBtn.disabled = true;
    saveBtn.textContent = 'Saving...';

    try {
      if (selectedDirs.length === 0) {
        throw new Error('Please select at least one directory to back up.');
      }

      const payload = {
        name: jobNameEl.value.trim(),
        source_dirs: selectedDirs,
        remote_dest: remoteDestEl.value.trim(),
        archive_format: jobFormatEl.value,
        backup_mode: backupModeEl ? backupModeEl.value : 'snapshot_folders',
        max_part_size_mb: maxPartSizeEl ? parseInt(maxPartSizeEl.value || '1200', 10) : 1200,
        exclude_patterns: excludesEl.value,
        retention_count: parseInt(retentionEl.value, 10),
        schedule_mode: scheduleModeEl.value,
        schedule_config: readScheduleConfigFromDom(),
        enabled: jobEnabledEl.checked,
      };

      const editId = editJobIdEl.value;
      if (editId) {
        await RBP.apiFetch(`/api/jobs/${editId}`, {
          method: 'PUT',
          body: JSON.stringify(payload),
        });
        RBP.showToast('Backup job updated!', 'success');
      } else {
        await RBP.apiFetch(`/api/remotes/${encodeURIComponent(remoteName)}/jobs`, {
          method: 'POST',
          body: JSON.stringify(payload),
        });
        RBP.showToast('Automated backup created!', 'success');
      }

      window.location.reload();
    } catch (err) {
      jobFormErrorEl.textContent = err.message;
      jobFormErrorEl.style.display = 'block';
    } finally {
      saveBtn.disabled = false;
      saveBtn.textContent = 'Save Automated Backup';
    }
  }

  async function runJob(jobId) {
    try {
      const res = await RBP.apiFetch(`/api/jobs/${jobId}/run`, { method: 'POST' });
      RBP.showToast(`Backup started (Run #${res.runId}). Opening logs...`, 'success');
      setTimeout(() => {
        window.location.href = `/remotes/${encodeURIComponent(remoteName)}/jobs/${jobId}`;
      }, 600);
    } catch (err) {
      RBP.showToast(err.message, 'error');
    }
  }

  async function pauseJob(jobId) {
    try {
      await RBP.apiFetch(`/api/jobs/${jobId}/pause`, { method: 'POST' });
      RBP.showToast('Backup stopped (paused).', 'info');
      window.location.reload();
    } catch (err) {
      RBP.showToast(err.message, 'error');
    }
  }

  async function resumeJob(jobId) {
    try {
      await RBP.apiFetch(`/api/jobs/${jobId}/resume`, { method: 'POST' });
      RBP.showToast('Backup resumed!', 'success');
      window.location.reload();
    } catch (err) {
      RBP.showToast(err.message, 'error');
    }
  }

  async function killJob(jobId) {
    if (!confirm('Kill the active backup run?')) return;
    try {
      await RBP.apiFetch(`/api/jobs/${jobId}/kill`, { method: 'POST' });
      RBP.showToast('Kill signal sent.', 'info');
      setTimeout(() => window.location.reload(), 600);
    } catch (err) {
      RBP.showToast(err.message, 'error');
    }
  }

  async function toggleJob(jobId) {
    try {
      await RBP.apiFetch(`/api/jobs/${jobId}/toggle`, { method: 'POST' });
      window.location.reload();
    } catch (err) {
      RBP.showToast(err.message, 'error');
    }
  }

  async function deleteJob(jobId, name) {
    if (!confirm(`Delete backup job "${name}"? Remote archives already uploaded will stay untouched.`)) {
      return;
    }
    try {
      await RBP.apiFetch(`/api/jobs/${jobId}`, { method: 'DELETE' });
      window.location.reload();
    } catch (err) {
      RBP.showToast(err.message, 'error');
    }
  }

  // --- Machine Filesystem Directory Browser ---
  async function loadFsDirectory(targetPath = '') {
    const errEl = document.getElementById('fs-error');
    const listEl = document.getElementById('fs-list');
    const showHidden = document.getElementById('fs-show-hidden').checked ? '1' : '0';
    errEl.style.display = 'none';
    listEl.innerHTML = '<div class="fs-row"><span class="help-text">Loading directories...</span></div>';

    try {
      const q = new URLSearchParams({ showHidden });
      if (targetPath) q.set('path', targetPath);
      const data = await RBP.apiFetch(`/api/fs/browse?${q.toString()}`);

      fsCurrentPath = data.currentPath;
      fsParentPath = data.parentPath;
      document.getElementById('fs-current-path').value = fsCurrentPath;
      document.getElementById('fs-up-btn').disabled = !fsParentPath;

      const rootsEl = document.getElementById('fs-roots');
      rootsEl.innerHTML = '';
      (data.roots || []).forEach((r) => {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'btn btn-sm';
        b.textContent = r.label;
        b.addEventListener('click', () => loadFsDirectory(r.path));
        rootsEl.appendChild(b);
      });

      listEl.innerHTML = '';
      if (!data.directories || data.directories.length === 0) {
        listEl.innerHTML = '<div class="fs-row"><span class="help-text">No subdirectories in this folder.</span></div>';
        return;
      }

      data.directories.forEach((dir) => {
        const row = document.createElement('div');
        row.className = 'fs-row';
        const isSelected = selectedDirs.includes(dir.path);

        const openBtn = document.createElement('button');
        openBtn.type = 'button';
        openBtn.className = 'fs-dir-btn';
        openBtn.innerHTML = `${ICONS.folder}<span class="mono">${RBP.escapeHtml(dir.name)}</span>${
          dir.readable ? '' : '<span class="badge badge-danger">Locked</span>'
        }`;
        if (dir.readable) {
          openBtn.addEventListener('click', () => loadFsDirectory(dir.path));
        } else {
          openBtn.disabled = true;
          openBtn.style.opacity = '0.5';
        }

        const selBtn = document.createElement('button');
        selBtn.type = 'button';
        selBtn.className = `btn btn-sm ${isSelected ? 'btn-success' : ''}`;
        selBtn.innerHTML = isSelected ? `${ICONS.check}<span>Selected</span>` : `${ICONS.plus}<span>Select</span>`;
        selBtn.disabled = !dir.readable;
        selBtn.addEventListener('click', () => {
          addDirectory(dir.path);
          selBtn.className = 'btn btn-sm btn-success';
          selBtn.innerHTML = `${ICONS.check}<span>Selected</span>`;
        });

        row.appendChild(openBtn);
        row.appendChild(selBtn);
        listEl.appendChild(row);
      });
    } catch (err) {
      listEl.innerHTML = '';
      errEl.textContent = err.message;
      errEl.style.display = 'block';
    }
  }

  function openFsModal() {
    fsModal.classList.add('open');
    loadFsDirectory(selectedDirs[0] || '');
  }

  function closeFsModal() {
    fsModal.classList.remove('open');
  }

  // --- Remote Folder Browser ---
  async function loadRemoteFolders(subpath = '') {
    const errEl = document.getElementById('rfs-error');
    const listEl = document.getElementById('rfs-list');
    errEl.style.display = 'none';
    listEl.innerHTML = '<div class="fs-row"><span class="help-text">Loading remote folders...</span></div>';

    try {
      const q = new URLSearchParams({ path: subpath });
      const data = await RBP.apiFetch(`/api/remotes/${encodeURIComponent(remoteName)}/lsd?${q.toString()}`);
      rfsCurrentPath = data.currentPath || '';
      document.getElementById('rfs-current-path').value = rfsCurrentPath;
      document.getElementById('rfs-up-btn').disabled = !rfsCurrentPath;

      listEl.innerHTML = '';
      if (!data.directories || data.directories.length === 0) {
        listEl.innerHTML = '<div class="fs-row"><span class="help-text">No subfolders here. You can still use this path or type a new subfolder name.</span></div>';
        return;
      }

      data.directories.forEach((d) => {
        const row = document.createElement('div');
        row.className = 'fs-row';
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'fs-dir-btn';
        btn.innerHTML = `${ICONS.cloud}<span class="mono">${RBP.escapeHtml(d.name)}</span>`;
        btn.addEventListener('click', () => loadRemoteFolders(d.path));

        const pickBtn = document.createElement('button');
        pickBtn.type = 'button';
        pickBtn.className = 'btn btn-sm';
        pickBtn.textContent = 'Select';
        pickBtn.addEventListener('click', () => {
          remoteDestEl.value = d.path;
          closeRemoteFsModal();
        });

        row.appendChild(btn);
        row.appendChild(pickBtn);
        listEl.appendChild(row);
      });
    } catch (err) {
      listEl.innerHTML = '';
      errEl.textContent = err.message;
      errEl.style.display = 'block';
    }
  }

  function openRemoteFsModal() {
    rfsModal.classList.add('open');
    loadRemoteFolders(remoteDestEl.value.trim());
  }

  function closeRemoteFsModal() {
    rfsModal.classList.remove('open');
  }

  // Bind UI events
  document.getElementById('open-create-job-btn')?.addEventListener('click', openCreateJob);
  document.getElementById('save-job-btn')?.addEventListener('click', saveJob);
  jobNameEl?.addEventListener('input', updateArchivePreview);
  jobFormatEl?.addEventListener('change', updateArchivePreview);
  backupModeEl?.addEventListener('change', updateArchivePreview);
  scheduleModeEl?.addEventListener('change', () => {
    renderScheduleControls(scheduleModeEl.value, {});
  });

  document.getElementById('add-manual-dir-btn')?.addEventListener('click', () => {
    const input = document.getElementById('manual-dir-input');
    if (input.value.trim()) {
      addDirectory(input.value.trim());
      input.value = '';
    }
  });

  document.getElementById('open-fs-browser-btn')?.addEventListener('click', openFsModal);
  document.getElementById('fs-up-btn')?.addEventListener('click', () => {
    if (fsParentPath) loadFsDirectory(fsParentPath);
  });
  document.getElementById('fs-go-btn')?.addEventListener('click', () => {
    loadFsDirectory(document.getElementById('fs-current-path').value);
  });
  document.getElementById('fs-current-path')?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      loadFsDirectory(e.target.value);
    }
  });
  document.getElementById('fs-show-hidden')?.addEventListener('change', () => {
    loadFsDirectory(fsCurrentPath);
  });
  document.getElementById('fs-select-current-btn')?.addEventListener('click', () => {
    if (fsCurrentPath) addDirectory(fsCurrentPath);
  });

  document.getElementById('open-remote-browser-btn')?.addEventListener('click', openRemoteFsModal);
  document.getElementById('rfs-up-btn')?.addEventListener('click', () => {
    const parts = rfsCurrentPath.split('/').filter(Boolean);
    parts.pop();
    loadRemoteFolders(parts.join('/'));
  });
  document.getElementById('rfs-use-current-btn')?.addEventListener('click', () => {
    remoteDestEl.value = document.getElementById('rfs-current-path').value.trim();
    closeRemoteFsModal();
  });

  return {
    openEditJob,
    closeJobModal,
    closeFsModal,
    closeRemoteFsModal,
    runJob,
    pauseJob,
    resumeJob,
    killJob,
    toggleJob,
    deleteJob,
  };
})();
