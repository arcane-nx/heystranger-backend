const { createApp } = require('./src/app');

const { server, config, close } = createApp();

server.listen(config.port, config.host, () => {
  const address = server.address();
  const actualPort = typeof address === 'object' && address ? address.port : config.port;
  console.log(`HeyStranger backend listening on ${config.host}:${actualPort}`);
});

let shuttingDown = false;

async function shutdown(signal, exitCode = 0) {
  if (shuttingDown) {
    return;
  }
  shuttingDown = true;
  console.log(`Received ${signal}, shutting down gracefully...`);

  const forceTimer = setTimeout(() => {
    console.error(`Graceful shutdown timed out after ${config.shutdownTimeoutMs}ms; forcing exit.`);
    process.exit(1);
  }, config.shutdownTimeoutMs);
  if (typeof forceTimer.unref === 'function') {
    forceTimer.unref();
  }

  try {
    await close();
    clearTimeout(forceTimer);
    process.exit(exitCode);
  } catch (err) {
    clearTimeout(forceTimer);
    console.error('Error during shutdown:', err);
    process.exit(1);
  }
}

process.on('SIGINT', () => shutdown('SIGINT', 0));
process.on('SIGTERM', () => shutdown('SIGTERM', 0));
process.on('uncaughtException', (err) => {
  console.error('Uncaught exception:', err);
  shutdown('uncaughtException', 1);
});
process.on('unhandledRejection', (reason) => {
  console.error('Unhandled promise rejection:', reason);
  shutdown('unhandledRejection', 1);
});
