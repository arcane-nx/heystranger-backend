const express = require('express');
const { extractHttpClientIp } = require('../services/sessionStore');

/**
 * Create Express router for health checks, public config/metrics, and Turnstile session tokens.
 *
 * @param {{
 *   sessionStore: import('../services/sessionStore').SessionStore,
 *   rateLimiter: import('../utils/rateLimiter').RateLimiter,
 *   turnstileService: import('../services/turnstileService').TurnstileService,
 *   translationService: import('../services/translationService').TranslationService,
 *   config: object
 * }} deps
 * @returns {import('express').Router}
 */
function createHealthRouter({
  sessionStore,
  rateLimiter,
  turnstileService,
  translationService,
  config,
}) {
  const router = express.Router();

  router.use((req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');

    const rule = config && config.rateLimits && config.rateLimits.http;
    if (!rateLimiter || !rule || rule.max <= 0 || rule.windowMs <= 0) {
      return next();
    }

    const ip = extractHttpClientIp(req, config.trustProxyHops);
    if (!ip) {
      return res.status(400).json({ error: 'Invalid client address' });
    }

    const peerKey = sessionStore.derivePeerKey(ip);
    const result = rateLimiter.consume(peerKey, 'http', rule.max, rule.windowMs);
    if (!result.allowed) {
      res.setHeader('Retry-After', String(Math.ceil((result.retryAfterMs || 1000) / 1000)));
      return res.status(429).json({
        error: 'Too many requests',
        retryAfterMs: result.retryAfterMs,
      });
    }

    req.clientIp = ip;
    req.peerKey = peerKey;
    return next();
  });

  router.get('/health', (_req, res) => {
    const stats = sessionStore.getPublicStats();
    res.json({
      status: 'ok',
      uptimeSeconds: Math.floor(process.uptime()),
      ...stats,
    });
  });

  router.get('/api/stats', (_req, res) => {
    if (config.disableStatsBroadcast) {
      res.setHeader('Cache-Control', 'public, max-age=5');
    }
    res.json(sessionStore.getPublicStats());
  });

  router.get('/api/config', (_req, res) => {
    res.json({
      turnstileSiteKey:
        turnstileService && turnstileService.isEnabled() ? turnstileService.siteKey : null,
      translationEnabled: Boolean(translationService && translationService.isConfigured()),
      maxInterests: config.maxInterests,
      maxMessageLength: config.maxMessageLength,
      reconnectOfferMs: config.reconnectOfferMs,
    });
  });

  router.post('/api/session-token', express.json({ limit: '4kb' }), async (req, res) => {
    const ip = req.clientIp || extractHttpClientIp(req, config.trustProxyHops);
    if (!ip) {
      return res.status(400).json({ error: 'Invalid client address' });
    }
    const peerKey = req.peerKey || sessionStore.derivePeerKey(ip);

    if (turnstileService && turnstileService.isEnabled()) {
      const challengeToken = req.body && req.body.turnstileToken;
      const check = await turnstileService.verifyChallenge(challengeToken, ip);
      if (!check.ok) {
        return res.status(403).json({ error: check.error || 'Verification failed.' });
      }
      const issued = turnstileService.issueSessionToken(peerKey);
      return res.json({ sessionToken: issued.token, expiresAt: issued.expiresAt });
    }

    return res.json({ sessionToken: null, expiresAt: null });
  });

  return router;
}

module.exports = { createHealthRouter };
