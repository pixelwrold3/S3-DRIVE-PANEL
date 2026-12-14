const express = require('express');
const {
  authenticateUser,
  createSession,
  getSessionUser,
  destroySession,
  setSessionCookie,
  clearSessionCookie,
  setNoCacheHeaders,
} = require('../services/auth');

const router = express.Router();

function sanitizeNextUrl(raw) {
  if (!raw || typeof raw !== 'string') return '/remotes';
  const trimmed = raw.trim();
  if (trimmed.startsWith('/') && !trimmed.startsWith('//')) {
    return trimmed;
  }
  return '/remotes';
}

router.get('/login', (req, res) => {
  setNoCacheHeaders(res);
  const existing = getSessionUser(req);
  const nextUrl = sanitizeNextUrl(req.query.next);
  if (existing) {
    return res.redirect(nextUrl);
  }
  return res.render('login', {
    title: 'Sign In — rclone Backup Panel',
    nextUrl,
    error: null,
  });
});

router.post('/api/auth/login', (req, res) => {
  setNoCacheHeaders(res);
  const { username, password, next } = req.body || {};
  const user = authenticateUser(username, password);
  if (!user) {
    return res.status(401).json({
      error: 'Invalid username or password',
    });
  }

  const session = createSession(user.id, req);
  setSessionCookie(res, session.signedCookie, session.expiresAt);

  return res.json({
    ok: true,
    user: {
      id: user.id,
      username: user.username,
      role: user.role,
    },
    redirect: sanitizeNextUrl(next),
  });
});

router.post('/api/auth/logout', (req, res) => {
  setNoCacheHeaders(res);
  destroySession(req);
  clearSessionCookie(res);
  return res.json({ ok: true, redirect: '/login' });
});

router.get('/logout', (req, res) => {
  setNoCacheHeaders(res);
  destroySession(req);
  clearSessionCookie(res);
  return res.redirect('/login');
});

module.exports = router;
