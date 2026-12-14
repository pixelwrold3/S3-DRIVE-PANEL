window.SettingsPanel = (() => {
  const pwForm = document.getElementById('change-password-form');
  const pwMsg = document.getElementById('pw-msg');
  const userForm = document.getElementById('create-user-form');
  const userMsg = document.getElementById('user-msg');

  pwForm?.addEventListener('submit', async (e) => {
    e.preventDefault();
    pwMsg.style.display = 'none';
    try {
      const res = await RBP.apiFetch('/api/settings/password', {
        method: 'POST',
        body: JSON.stringify({
          currentPassword: document.getElementById('current-password').value,
          newPassword: document.getElementById('new-password').value,
        }),
      });
      pwMsg.className = 'alert alert-success';
      pwMsg.textContent = res.message || 'Password updated!';
      pwMsg.style.display = 'block';
      pwForm.reset();
    } catch (err) {
      pwMsg.className = 'alert alert-danger';
      pwMsg.textContent = err.message;
      pwMsg.style.display = 'block';
    }
  });

  userForm?.addEventListener('submit', async (e) => {
    e.preventDefault();
    userMsg.style.display = 'none';
    try {
      await RBP.apiFetch('/api/settings/users', {
        method: 'POST',
        body: JSON.stringify({
          username: document.getElementById('new-username').value.trim(),
          password: document.getElementById('new-user-password').value,
        }),
      });
      RBP.showToast('User created!', 'success');
      setTimeout(() => window.location.reload(), 600);
    } catch (err) {
      userMsg.className = 'alert alert-danger';
      userMsg.textContent = err.message;
      userMsg.style.display = 'block';
    }
  });

  async function deleteUser(userId, username) {
    if (!confirm(`Delete user "${username}"?`)) return;
    try {
      await RBP.apiFetch(`/api/settings/users/${userId}`, { method: 'DELETE' });
      window.location.reload();
    } catch (err) {
      RBP.showToast(err.message, 'error');
    }
  }

  return { deleteUser };
})();
