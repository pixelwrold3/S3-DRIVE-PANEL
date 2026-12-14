const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const config = require('../config');
const { db } = require('../db/database');

function signSessionId(sessionId) {
  const sig = crypto
    .createHmac('sha256', config.sessionSecret)
    .update(sessionId)
    .digest('hex');
  return `${sessionId}.${sig}`;
}

function verifySignedCookie(cookieValue) {
  if (!cookieValue || typeof cookieValue !== 'string') return null;
  const idx = cookieValue.lastIndexOf('.');
  if (idx <= 0) return null;
  const sessionId = cookieValue.slice(0, idx);
  const sig = cookieValue.slice(idx + 1);
  const expected = crypto
    .createHmac('sha256', config.sessionSecret)
    .update(sessionId)
    .digest('hex');

  const sigBuf = Buffer.from(sig, 'utf8');
  const expBuf = Buffer.from(expected, 'utf8');
  if (sigBuf.length !== expBuf.length) return null;
  if (!crypto.timingSafeEqual(sigBuf, expBuf)) return null;
  return sessionId;
}

function purgeExpiredSessions() {
  db.run('DELETE FROM sessions WHERE expires_at <= ?', [new Date().toISOString()]);
}

function authenticateUser(username, password) {
  if (!username || !password) return null;
  const user = db.get('SELECT * FROM users WHERE username = ?', [String(username).trim()]);
  if (!user) return null;
  const ok = bcrypt.compareSync(String(password), user.password_hash);
  if (!ok) return null;
  return {
    id: user.id,
    username: user.username,
    role: user.role,
    created_at: user.created_at,
  };
}

function createSession(userId, req) {
  purgeExpiredSessions();
  const sessionId = crypto.randomBytes(32).toString('hex');
  const now = new Date();
  const expiresAt = new Date(now.getTime() + config.sessionTtlHours * 3600 * 1000);
  const userAgent = req && req.headers ? String(req.headers['user-agent'] || '').slice(0, 255) : '';
  const ipAddress = req ? String(req.ip || req.socket?.remoteAddress || '').slice(0, 64) : '';

  db.run(
    `INSERT INTO sessions (id, user_id, expires_at, created_at, user_agent, ip_address)
     VALUES (?, ?, ?, ?, ?, ?)`,
    [sessionId, userId, expiresAt.toISOString(), now.toISOString(), userAgent, ipAddress]
  );

  return {
    sessionId,
    signedCookie: signSessionId(sessionId),
    expiresAt,
  };
}

function getSessionUser(req) {
  const rawCookie = req.cookies ? req.cookies[config.cookieName] : null;
  const sessionId = verifySignedCookie(rawCookie);
  if (!sessionId) return null;

  const row = db.get(
    `SELECT s.id AS session_id, s.expires_at, u.id, u.username, u.role
     FROM sessions s
     JOIN users u ON u.id = s.user_id
     WHERE s.id = ?`,
    [sessionId]
  );

  if (!row) return null;
  if (new Date(row.expires_at) <= new Date()) {
    db.run('DELETE FROM sessions WHERE id = ?', [sessionId]);
    return null;
  }

  return {
    sessionId: row.session_id,
    id: row.id,
    username: row.username,
    role: row.role,
  };
}

function destroySession(req) {
  const rawCookie = req.cookies ? req.cookies[config.cookieName] : null;
  const sessionId = verifySignedCookie(rawCookie);
  if (sessionId) {
    db.run('DELETE FROM sessions WHERE id = ?', [sessionId]);
  }
}

function setNoCacheHeaders(res) {
  res.set('Cache-Control', 'no-store, no-cache, must-revalidate, private');
  res.set('Pragma', 'no-cache');
  res.set('Expires', '0');
}

function requirePageAuth(req, res, next) {
  setNoCacheHeaders(res);
  const user = getSessionUser(req);
  if (!user) {
    const nextUrl = encodeURIComponent(req.originalUrl || '/remotes');
    return res.redirect(`/login?next=${nextUrl}`);
  }
  req.user = user;
  res.locals.user = user;
  return next();
}

function requireApiAuth(req, res, next) {
  setNoCacheHeaders(res);
  const user = getSessionUser(req);
  if (!user) {
    return res.status(401).json({
      error: 'Authentication required',
      redirect: '/login',
    });
  }
  req.user = user;
  return next();
}

function setSessionCookie(res, signedCookie, expiresAt) {
  res.cookie(config.cookieName, signedCookie, {
    httpOnly: true,
    sameSite: 'lax',
    secure: process.env.COOKIE_SECURE === 'true',
    expires: expiresAt,
    path: '/',
  });
}

function clearSessionCookie(res) {
  res.clearCookie(config.cookieName, {
    httpOnly: true,
    sameSite: 'lax',
    path: '/',
  });
}

module.exports = {
  authenticateUser,
  createSession,
  getSessionUser,
  destroySession,
  requirePageAuth,
  requireApiAuth,
  setSessionCookie,
  clearSessionCookie,
  setNoCacheHeaders,
};
