const fs = require('fs');
const config = require('./config');
const { db } = require('./db/database');
const { createApp } = require('./app');
const { syncScheduler, stopAllJobs } = require('./services/scheduler');

async function startServer() {
  fs.mkdirSync(config.dataDir, { recursive: true });
  fs.mkdirSync(config.tempDir, { recursive: true });

  await db.init();
  const scheduledCount = syncScheduler();

  const app = createApp();
  const server = app.listen(config.port, config.host, () => {
    console.log('====================================================');
    console.log(` rclone Backup Panel running at http://${config.host}:${config.port}`);
    console.log(` Timezone       : ${config.timezone}`);
    console.log(` Active CronJobs: ${scheduledCount}`);
    console.log(` Temp ArchiveDir: ${config.tempDir}`);
    console.log('====================================================');
  });

  const shutdown = () => {
    console.log('\nShutting down gracefully...');
    stopAllJobs();
    server.close(() => {
      db.close();
      process.exit(0);
    });
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

startServer().catch((err) => {
  console.error('Fatal startup error:', err);
  process.exit(1);
});
