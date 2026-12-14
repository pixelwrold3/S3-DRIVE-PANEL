const path = require('path');
const express = require('express');
const cookieParser = require('cookie-parser');
const authRoutes = require('./routes/auth');
const pageRoutes = require('./routes/pages');
const apiRoutes = require('./routes/api');
const { getSessionUser } = require('./services/auth');

function createApp() {
  const app = express();

  app.disable('x-powered-by');
  app.set('view engine', 'ejs');
  app.set('views', path.join(__dirname, '..', 'views'));

  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'same-origin');
    next();
  });

  app.use(express.json({ limit: '2mb' }));
  app.use(express.urlencoded({ extended: true }));
  app.use(cookieParser());

  // Static public CSS & JS assets (contain zero user data or remote state)
  app.use('/public', express.static(path.join(__dirname, '..', 'public')));

  // Unauthenticated health probe only
  app.get('/api/health', (req, res) => {
    res.json({ ok: true, status: 'up' });
  });

  // Auth routes (/login, /logout, /api/auth/login, /api/auth/logout)
  app.use(authRoutes);

  // Strictly authenticated API routes
  app.use('/api', apiRoutes);

  // Strictly authenticated Page routes
  app.use(pageRoutes);

  // Fallback 404 (requires auth so unauthenticated requests cannot probe routes)
  app.use((req, res) => {
    if (req.path.startsWith('/api/')) {
      return res.status(404).json({ error: 'Endpoint not found' });
    }
    const user = getSessionUser(req);
    if (!user) {
      return res.redirect('/login');
    }
    res.locals.user = user;
    return res.status(404).render('error', {
      title: 'Page Not Found',
      activeNav: '',
      statusCode: 404,
      message: 'The requested page does not exist.',
    });
  });

  app.use((err, req, res, next) => {
    console.error('[server] Unhandled error:', err);
    if (req.path.startsWith('/api/')) {
      return res.status(err.statusCode || 500).json({ error: err.message || 'Internal server error' });
    }
    return res.status(err.statusCode || 500).send('Internal server error');
  });

  return app;
}

module.exports = { createApp };
