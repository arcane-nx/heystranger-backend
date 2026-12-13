/**
 * Parse and validate an integer option from environment or override values.
 * Fails fast on invalid or out-of-range values instead of silently ignoring misconfigurations.
 *
 * @param {string|number|undefined|null} value
 * @param {number} fallback
 * @param {{ min?: number, max?: number, name?: string }} [options]
 * @returns {number}
 */
function parseIntOption(value, fallback, { min = 0, max = Number.MAX_SAFE_INTEGER, name = 'option' } = {}) {
  if (value === undefined || value === null || value === '') {
    return fallback;
  }
  const parsed = typeof value === 'number' ? value : Number(String(value).trim());
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
    throw new RangeError(
      `Invalid configuration for ${name}: expected an integer between ${min} and ${max}, got "${value}".`
    );
  }
  return parsed;
}

/**
 * Parse trusted reverse-proxy hop count from boolean, number, or env string.
 *
 * @param {boolean|number|string|undefined|null} value
 * @returns {number}
 */
function parseTrustProxyHops(value) {
  if (value === undefined || value === null || value === '' || value === false || value === 'false') {
    return 0;
  }
  if (value === true || value === 'true') {
    return 1;
  }
  return parseIntOption(value, 0, { min: 0, max: 32, name: 'TRUST_PROXY' });
}

/**
 * Parse CORS origin configuration from env or override.
 * Rejects wildcard/empty origins in production unless explicitly allowed.
 *
 * @param {string|string[]|undefined} value
 * @param {{ nodeEnv?: string }} [options]
 * @returns {string|string[]}
 */
function parseCorsOrigin(value, { nodeEnv = 'development' } = {}) {
  const isProd = nodeEnv === 'production';

  if (Array.isArray(value)) {
    const cleaned = value.map((item) => String(item).trim()).filter(Boolean);
    if (cleaned.length === 0 || cleaned.includes('*')) {
      if (isProd) {
        throw new Error('CORS_ORIGIN must specify an explicit allowlist of origins in production.');
      }
      return '*';
    }
    return cleaned.length === 1 ? cleaned[0] : cleaned;
  }

  if (!value || String(value).trim() === '*') {
    if (isProd) {
      throw new Error('CORS_ORIGIN must be explicitly configured (not "*") in production.');
    }
    return '*';
  }

  const list = String(value)
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);

  if (list.length === 0 || list.includes('*')) {
    if (isProd) {
      throw new Error('CORS_ORIGIN must not include "*" in production.');
    }
    return '*';
  }

  return list.length === 1 ? list[0] : list;
}

/**
 * Build and validate a single rate-limit rule.
 *
 * @param {string} action
 * @param {{ max: number, windowMs: number }} base
 * @param {object|undefined} override
 * @returns {{ max: number, windowMs: number }}
 */
function resolveRateLimitRule(action, base, override) {
  const merged = { ...base, ...(override || {}) };
  return {
    max: parseIntOption(merged.max, base.max, { min: 0, name: `rateLimits.${action}.max` }),
    windowMs: parseIntOption(merged.windowMs, base.windowMs, {
      min: 0,
      name: `rateLimits.${action}.windowMs`,
    }),
  };
}

/**
 * Build runtime configuration from environment variables and optional overrides.
 *
 * @param {object} [overrides]
 * @returns {object}
 */
function loadConfig(overrides = {}) {
  const env = process.env;
  const nodeEnv = String(overrides.nodeEnv ?? env.NODE_ENV ?? 'development');

  const trustProxyHops = parseTrustProxyHops(
    overrides.trustProxyHops ?? overrides.trustProxy ?? env.TRUST_PROXY
  );

  const baseRateLimits = {
    message: {
      max: parseIntOption(env.RATE_LIMIT_MESSAGE_MAX, 15, {
        min: 0,
        name: 'RATE_LIMIT_MESSAGE_MAX',
      }),
      windowMs: parseIntOption(env.RATE_LIMIT_MESSAGE_WINDOW_MS, 10000, {
        min: 0,
        name: 'RATE_LIMIT_MESSAGE_WINDOW_MS',
      }),
    },
    queue: {
      max: parseIntOption(env.RATE_LIMIT_QUEUE_MAX, 6, {
        min: 0,
        name: 'RATE_LIMIT_QUEUE_MAX',
      }),
      windowMs: parseIntOption(env.RATE_LIMIT_QUEUE_WINDOW_MS, 10000, {
        min: 0,
        name: 'RATE_LIMIT_QUEUE_WINDOW_MS',
      }),
    },
    typing: {
      max: parseIntOption(env.RATE_LIMIT_TYPING_MAX, 12, {
        min: 0,
        name: 'RATE_LIMIT_TYPING_MAX',
      }),
      windowMs: parseIntOption(env.RATE_LIMIT_TYPING_WINDOW_MS, 10000, {
        min: 0,
        name: 'RATE_LIMIT_TYPING_WINDOW_MS',
      }),
    },
    receipt: {
      max: parseIntOption(env.RATE_LIMIT_RECEIPT_MAX, 30, {
        min: 0,
        name: 'RATE_LIMIT_RECEIPT_MAX',
      }),
      windowMs: parseIntOption(env.RATE_LIMIT_RECEIPT_WINDOW_MS, 10000, {
        min: 0,
        name: 'RATE_LIMIT_RECEIPT_WINDOW_MS',
      }),
    },
    control: {
      max: parseIntOption(env.RATE_LIMIT_CONTROL_MAX, 15, {
        min: 0,
        name: 'RATE_LIMIT_CONTROL_MAX',
      }),
      windowMs: parseIntOption(env.RATE_LIMIT_CONTROL_WINDOW_MS, 10000, {
        min: 0,
        name: 'RATE_LIMIT_CONTROL_WINDOW_MS',
      }),
    },
    report: {
      max: parseIntOption(env.RATE_LIMIT_REPORT_MAX, 5, {
        min: 0,
        name: 'RATE_LIMIT_REPORT_MAX',
      }),
      windowMs: parseIntOption(env.RATE_LIMIT_REPORT_WINDOW_MS, 60000, {
        min: 0,
        name: 'RATE_LIMIT_REPORT_WINDOW_MS',
      }),
    },
    connect: {
      max: parseIntOption(env.RATE_LIMIT_CONNECT_MAX, 25, {
        min: 0,
        name: 'RATE_LIMIT_CONNECT_MAX',
      }),
      windowMs: parseIntOption(env.RATE_LIMIT_CONNECT_WINDOW_MS, 60000, {
        min: 0,
        name: 'RATE_LIMIT_CONNECT_WINDOW_MS',
      }),
    },
    http: {
      max: parseIntOption(env.RATE_LIMIT_HTTP_MAX, 60, {
        min: 0,
        name: 'RATE_LIMIT_HTTP_MAX',
      }),
      windowMs: parseIntOption(env.RATE_LIMIT_HTTP_WINDOW_MS, 60000, {
        min: 0,
        name: 'RATE_LIMIT_HTTP_WINDOW_MS',
      }),
    },
    translate: {
      max: parseIntOption(env.RATE_LIMIT_TRANSLATE_MAX, 20, {
        min: 0,
        name: 'RATE_LIMIT_TRANSLATE_MAX',
      }),
      windowMs: parseIntOption(env.RATE_LIMIT_TRANSLATE_WINDOW_MS, 60000, {
        min: 0,
        name: 'RATE_LIMIT_TRANSLATE_WINDOW_MS',
      }),
    },
    game: {
      max: parseIntOption(env.RATE_LIMIT_GAME_MAX, 25, {
        min: 0,
        name: 'RATE_LIMIT_GAME_MAX',
      }),
      windowMs: parseIntOption(env.RATE_LIMIT_GAME_WINDOW_MS, 10000, {
        min: 0,
        name: 'RATE_LIMIT_GAME_WINDOW_MS',
      }),
    },
  };

  const overrideRateLimits = overrides.rateLimits || {};
  const rateLimits = {
    message: resolveRateLimitRule('message', baseRateLimits.message, overrideRateLimits.message),
    queue: resolveRateLimitRule('queue', baseRateLimits.queue, overrideRateLimits.queue),
    typing: resolveRateLimitRule('typing', baseRateLimits.typing, overrideRateLimits.typing),
    receipt: resolveRateLimitRule('receipt', baseRateLimits.receipt, overrideRateLimits.receipt),
    control: resolveRateLimitRule('control', baseRateLimits.control, overrideRateLimits.control),
    report: resolveRateLimitRule('report', baseRateLimits.report, overrideRateLimits.report),
    connect: resolveRateLimitRule('connect', baseRateLimits.connect, overrideRateLimits.connect),
    http: resolveRateLimitRule('http', baseRateLimits.http, overrideRateLimits.http),
    translate: resolveRateLimitRule(
      'translate',
      baseRateLimits.translate,
      overrideRateLimits.translate
    ),
    game: resolveRateLimitRule('game', baseRateLimits.game, overrideRateLimits.game),
  };

  return {
    nodeEnv,
    host: String(overrides.host ?? env.HOST ?? '0.0.0.0'),
    port: parseIntOption(overrides.port ?? env.PORT, 3000, {
      min: 0,
      max: 65535,
      name: 'PORT',
    }),
    corsOrigin: parseCorsOrigin(overrides.corsOrigin ?? env.CORS_ORIGIN, { nodeEnv }),
    trustProxy: trustProxyHops > 0,
    trustProxyHops,
    allowSelfMatch: Boolean(overrides.allowSelfMatch ?? env.ALLOW_SELF_MATCH === 'true'),
    maxTotalConnections: parseIntOption(
      overrides.maxTotalConnections ?? env.MAX_TOTAL_CONNECTIONS,
      20000,
      { min: 1, max: 500000, name: 'MAX_TOTAL_CONNECTIONS' }
    ),
    maxConnectionsPerIp: parseIntOption(
      overrides.maxConnectionsPerIp ?? env.MAX_CONNECTIONS_PER_IP,
      10,
      { min: 1, max: 1000, name: 'MAX_CONNECTIONS_PER_IP' }
    ),
    maxHttpBufferSize: parseIntOption(
      overrides.maxHttpBufferSize ?? env.MAX_HTTP_BUFFER_SIZE,
      16384,
      { min: 1024, max: 1048576, name: 'MAX_HTTP_BUFFER_SIZE' }
    ),
    maxMessageLength: parseIntOption(
      overrides.maxMessageLength ?? env.MAX_MESSAGE_LENGTH,
      1000,
      { min: 1, max: 10000, name: 'MAX_MESSAGE_LENGTH' }
    ),
    maxInterests: parseIntOption(overrides.maxInterests ?? env.MAX_INTERESTS, 5, {
      min: 1,
      max: 20,
      name: 'MAX_INTERESTS',
    }),
    maxInterestLength: parseIntOption(
      overrides.maxInterestLength ?? env.MAX_INTEREST_LENGTH,
      24,
      { min: 1, max: 64, name: 'MAX_INTEREST_LENGTH' }
    ),
    interestFallbackMs: parseIntOption(
      overrides.interestFallbackMs ?? env.INTEREST_FALLBACK_MS,
      10000,
      { min: 0, name: 'INTEREST_FALLBACK_MS' }
    ),
    skipCooldownMs: parseIntOption(
      overrides.skipCooldownMs ?? env.SKIP_COOLDOWN_MS,
      15000,
      { min: 0, name: 'SKIP_COOLDOWN_MS' }
    ),
    blockTtlMs: parseIntOption(
      overrides.blockTtlMs ?? env.BLOCK_TTL_MS,
      30 * 60 * 1000,
      { min: 0, name: 'BLOCK_TTL_MS' }
    ),
    reportThreshold: parseIntOption(
      overrides.reportThreshold ?? env.REPORT_THRESHOLD,
      3,
      { min: 1, max: 100, name: 'REPORT_THRESHOLD' }
    ),
    reportWindowMs: parseIntOption(
      overrides.reportWindowMs ?? env.REPORT_WINDOW_MS,
      15 * 60 * 1000,
      { min: 1000, name: 'REPORT_WINDOW_MS' }
    ),
    tempBanMs: parseIntOption(
      overrides.tempBanMs ?? env.TEMP_BAN_MS,
      10 * 60 * 1000,
      { min: 1000, name: 'TEMP_BAN_MS' }
    ),
    reconnectGraceMs: parseIntOption(
      overrides.reconnectGraceMs ?? env.RECONNECT_GRACE_MS,
      12000,
      { min: 0, max: 60000, name: 'RECONNECT_GRACE_MS' }
    ),
    reconnectOfferMs: parseIntOption(
      overrides.reconnectOfferMs ?? env.RECONNECT_OFFER_MS,
      30000,
      { min: 0, max: 120000, name: 'RECONNECT_OFFER_MS' }
    ),
    spamLinkMinMessages: parseIntOption(
      overrides.spamLinkMinMessages ?? env.SPAM_LINK_MIN_MESSAGES,
      5,
      { min: 0, max: 50, name: 'SPAM_LINK_MIN_MESSAGES' }
    ),
    spamDuplicateOpenerLimit: parseIntOption(
      overrides.spamDuplicateOpenerLimit ?? env.SPAM_DUPLICATE_OPENER_LIMIT,
      3,
      { min: 0, max: 20, name: 'SPAM_DUPLICATE_OPENER_LIMIT' }
    ),
    turnstileSiteKey: String(overrides.turnstileSiteKey ?? env.TURNSTILE_SITE_KEY ?? '').trim(),
    turnstileSecretKey: String(
      overrides.turnstileSecretKey ?? env.TURNSTILE_SECRET_KEY ?? ''
    ).trim(),
    sessionTokenTtlMs: parseIntOption(
      overrides.sessionTokenTtlMs ?? env.SESSION_TOKEN_TTL_MS,
      5 * 60 * 1000,
      { min: 10000, name: 'SESSION_TOKEN_TTL_MS' }
    ),
    translateApiUrl: String(
      overrides.translateApiUrl ??
        env.TRANSLATE_API_URL ??
        'https://translate.googleapis.com/translate_a/single'
    ).trim(),
    translateApiKey: String(overrides.translateApiKey ?? env.TRANSLATE_API_KEY ?? '').trim(),
    translateTimeoutMs: parseIntOption(
      overrides.translateTimeoutMs ?? env.TRANSLATE_TIMEOUT_MS,
      5000,
      { min: 500, max: 15000, name: 'TRANSLATE_TIMEOUT_MS' }
    ),
    redisUrl: String(overrides.redisUrl ?? env.REDIS_URL ?? '').trim(),
    statsBroadcastIntervalMs: parseIntOption(
      overrides.statsBroadcastIntervalMs ?? env.STATS_BROADCAST_INTERVAL_MS,
      5000,
      { min: 0, name: 'STATS_BROADCAST_INTERVAL_MS' }
    ),
    disableStatsBroadcast: Boolean(
      overrides.disableStatsBroadcast ?? env.DISABLE_STATS_BROADCAST === 'true'
    ),
    cleanupIntervalMs: parseIntOption(
      overrides.cleanupIntervalMs ?? env.CLEANUP_INTERVAL_MS,
      60000,
      { min: 0, name: 'CLEANUP_INTERVAL_MS' }
    ),
    maxTrackedPeers: parseIntOption(
      overrides.maxTrackedPeers ?? env.MAX_TRACKED_PEERS,
      100000,
      { min: 100, name: 'MAX_TRACKED_PEERS' }
    ),
    maxRecentMessagesPerRoom: parseIntOption(
      overrides.maxRecentMessagesPerRoom ?? env.MAX_RECENT_MESSAGES_PER_ROOM,
      200,
      { min: 1, max: 5000, name: 'MAX_RECENT_MESSAGES_PER_ROOM' }
    ),
    shutdownTimeoutMs: parseIntOption(
      overrides.shutdownTimeoutMs ?? env.SHUTDOWN_TIMEOUT_MS,
      10000,
      { min: 100, name: 'SHUTDOWN_TIMEOUT_MS' }
    ),
    httpKeepAliveTimeoutMs: parseIntOption(
      overrides.httpKeepAliveTimeoutMs ?? env.HTTP_KEEP_ALIVE_TIMEOUT_MS,
      5000,
      { min: 1000, name: 'HTTP_KEEP_ALIVE_TIMEOUT_MS' }
    ),
    httpHeadersTimeoutMs: parseIntOption(
      overrides.httpHeadersTimeoutMs ?? env.HTTP_HEADERS_TIMEOUT_MS,
      10000,
      { min: 1000, name: 'HTTP_HEADERS_TIMEOUT_MS' }
    ),
    httpRequestTimeoutMs: parseIntOption(
      overrides.httpRequestTimeoutMs ?? env.HTTP_REQUEST_TIMEOUT_MS,
      15000,
      { min: 1000, name: 'HTTP_REQUEST_TIMEOUT_MS' }
    ),
    socketPingIntervalMs: parseIntOption(
      overrides.socketPingIntervalMs ?? env.SOCKET_PING_INTERVAL_MS,
      25000,
      { min: 1000, name: 'SOCKET_PING_INTERVAL_MS' }
    ),
    socketPingTimeoutMs: parseIntOption(
      overrides.socketPingTimeoutMs ?? env.SOCKET_PING_TIMEOUT_MS,
      20000,
      { min: 1000, name: 'SOCKET_PING_TIMEOUT_MS' }
    ),
    socketConnectTimeoutMs: parseIntOption(
      overrides.socketConnectTimeoutMs ?? env.SOCKET_CONNECT_TIMEOUT_MS,
      10000,
      { min: 1000, name: 'SOCKET_CONNECT_TIMEOUT_MS' }
    ),
    rateLimits,
  };
}

module.exports = {
  loadConfig,
  parseIntOption,
  parseTrustProxyHops,
  parseCorsOrigin,
};
