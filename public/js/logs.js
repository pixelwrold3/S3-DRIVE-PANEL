window.LogsViewer = (() => {
  const modal = document.getElementById('log-modal');
  const titleEl = document.getElementById('log-modal-title');
  const metaEl = document.getElementById('log-modal-meta');
  const bodyEl = document.getElementById('log-modal-body');

  async function open(runId) {
    modal.classList.add('open');
    titleEl.textContent = `Run #${runId} Output`;
    metaEl.textContent = 'Loading...';
    bodyEl.textContent = '';

    try {
      const { run } = await RBP.apiFetch(`/api/runs/${runId}`);
      titleEl.textContent = `Run #${run.id} — ${run.job_name} (${run.status.toUpperCase()})`;
      let deleted = [];
      try { deleted = JSON.parse(run.deleted_old_files || '[]'); } catch {}
      metaEl.innerHTML = `Remote: <strong>${RBP.escapeHtml(run.remote_name)}</strong> | Archive: <code class="mono">${RBP.escapeHtml(run.archive_name || '—')}</code> | Retention deleted: ${deleted.length ? RBP.escapeHtml(deleted.join(', ')) : 'None'}`;
      bodyEl.textContent = run.logs || 'No log output recorded.';
    } catch (err) {
      bodyEl.textContent = err.message;
    }
  }

  function close() {
    modal.classList.remove('open');
  }

  return { open, close };
})();
