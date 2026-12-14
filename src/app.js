const http = require('node:http');
const express = require('express');
const cors = require('cors');
const { Server } = require('socket.io');

const { loadConfig } = require('./config');
const { RateLimiter } = require('./utils/rateLimiter');
const { SessionStore } = require('./services/sessionStore');
const { Matchmaker } = require('./services/matchmaker');
const { ModerationService } = require('./services/moderationService');
const { TurnstileService } = require('./services/turnstileService');
const { TranslationService } = require('./services/translationService');
const { GeoLookupService } = require('./services/geoService');
const { attachOptionalRedisAdapter } = require('./services/redisAdapter');
const { createHealthRouter } = require('./routes/health');
const { registerChatHandlers } = require('./sockets/chatHandler');

/**
 * Apply baseline HTTP security headers without extra third-party dependencies.
 */
function securityHeadersMiddleware(config) {
  return (req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'");
    res.setHeader('Permissions-Policy', 'interest-cohort=()');

    const isHttps =
      req.secure ||
      (config.trustProxyHops > 0 && req.headers['x-forwarded-proto'] === 'https');
    if (isHttps) {
      res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    }

    next();
  };
}

/**
 * Construct Express, HTTP, and Socket.IO application instances with wired services.
 *
 * @param {object} [configOverrides]
 * @returns {object}
 */
function createApp(configOverrides = {}) {
  const { onReport, fetchImpl, geoLookupEnabled, ...rawConfigOverrides } = configOverrides;
  const config = loadConfig(rawConfigOverrides);
  const sessionStore = new SessionStore({
    maxTrackedPeers: config.maxTrackedPeers,
    maxRecentMessagesPerRoom: config.maxRecentMessagesPerRoom,
  });
  const rateLimiter = new RateLimiter({
    maxBuckets: config.maxTrackedPeers,
  });
  const turnstileService = new TurnstileService({
    siteKey: config.turnstileSiteKey,
    secretKey: config.turnstileSecretKey,
    tokenTtlMs: config.sessionTokenTtlMs,
    fetchImpl,
  });
  const translationService = new TranslationService({
    apiUrl: config.translateApiUrl,
    apiKey: config.translateApiKey,
    timeoutMs: config.translateTimeoutMs,
    fetchImpl,
  });
  const geoLookupService = new GeoLookupService({
    enabled: geoLookupEnabled ?? config.nodeEnv !== 'test',
    fetchImpl,
  });

  sessionStore.startCleanup(config.cleanupIntervalMs);
  rateLimiter.startCleanup(config.cleanupIntervalMs);

  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', config.trustProxyHops);

  app.use(securityHeadersMiddleware(config));
  app.use(cors({ origin: config.corsOrigin, methods: ['GET', 'POST', 'HEAD', 'OPTIONS'] }));
  app.use(
    createHealthRouter({
      sessionStore,
      rateLimiter,
      turnstileService,
      translationService,
      config,
    })
  );

  // Express 5 centralized error handler.
  app.use((err, _req, res, _next) => {
    const status = err.status || err.statusCode || 500;
    res.status(status).json({
      error: status >= 500 ? 'Internal server error' : err.message,
    });
  });

  const server = http.createServer(app);
  server.keepAliveTimeout = config.httpKeepAliveTimeoutMs;
  server.headersTimeout = config.httpHeadersTimeoutMs;
  server.requestTimeout = config.httpRequestTimeoutMs;

  const io = new Server(server, {
    cors: {
      origin: config.corsOrigin,
      methods: ['GET', 'POST'],
    },
    maxHttpBufferSize: config.maxHttpBufferSize,
    pingInterval: config.socketPingIntervalMs,
    pingTimeout: config.socketPingTimeoutMs,
    connectTimeout: config.socketConnectTimeoutMs,
  });

  let redisHandle = { close: async () => {} };
  if (config.redisUrl) {
    attachOptionalRedisAdapter(io, config.redisUrl)
      .then((handle) => {
        redisHandle = handle;
      })
      .catch((err) => {
        console.error('Failed to attach Redis adapter:', err);
      });
  }

  let handlerControls = null;

  const matchmaker = new Matchmaker({
    sessionStore,
    config,
    onFallbackMatch: (matchResult) => {
      if (handlerControls) {
        handlerControls.notifyMatchFound(matchResult);
      }
    },
    onFallbackWait: (socketId) => {
      if (handlerControls) {
        handlerControls.notifyFallbackWait(socketId);
      }
    },
  });

  const defaultReportLogger =
    typeof onReport === 'function'
      ? onReport
      : (record) => {
          if (config.nodeEnv !== 'test') {
            console.warn(JSON.stringify(record));
          }
        };

  const moderationService = new ModerationService({
    sessionStore,
    matchmaker,
    config,
    onReport: defaultReportLogger,
  });

  handlerControls = registerChatHandlers({
    io,
    config,
    sessionStore,
    rateLimiter,
    matchmaker,
    moderationService,
    turnstileService,
    translationService,
    geoLookupService,
  });

  /**
   * Gracefully tear down timers, Redis clients, Socket.IO connections, and the HTTP server.
   */
  async function close() {
    sessionStore.stopCleanup();
    rateLimiter.stopCleanup();
    matchmaker.shutdown();
    handlerControls.cleanup();
    await redisHandle.close();
    await new Promise((resolve) => {
      io.close(() => resolve());
    });
    if (server.listening) {
      if (typeof server.closeIdleConnections === 'function') {
        server.closeIdleConnections();
      }
      await new Promise((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    }
  }

  return {
    app,
    server,
    io,
    config,
    services: {
      sessionStore,
      rateLimiter,
      matchmaker,
      moderationService,
      turnstileService,
      translationService,
    },
    close,
  };
}

module.exports = { createApp };
