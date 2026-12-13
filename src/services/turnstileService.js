const crypto = require('node:crypto');

const TURNSTILE_VERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';

/**
 * Verifies Cloudflare Turnstile challenges and issues short-lived HMAC-signed
 * handshake tokens bound to a peerKey.
 */
class TurnstileService {
  /**
   * @param {{
   *   siteKey?: string,
   *   secretKey?: string,
   *   tokenTtlMs?: number,
   *   signingKey?: Buffer,
   *   fetchImpl?: typeof fetch
   * }} options
   */
  constructor({
    siteKey = '',
    secretKey = '',
    tokenTtlMs = 5 * 60 * 1000,
    signingKey = crypto.randomBytes(32),
    fetchImpl,
  } = {}) {
    this.siteKey = siteKey.trim();
    this.secretKey = secretKey.trim();
    this.tokenTtlMs = tokenTtlMs;
    this.signingKey = signingKey;
    this.fetchImpl = fetchImpl || globalThis.fetch;
  }

  /**
   * Return true when Turnstile enforcement is active (secretKey configured).
   */
  isEnabled() {
    return Boolean(this.secretKey);
  }

  /**
   * Verify a Turnstile response token with Cloudflare's siteverify endpoint.
   *
   * @param {string} responseToken
   * @param {string} [remoteIp]
   * @returns {Promise<{ ok: boolean, error?: string }>}
   */
  async verifyChallenge(responseToken, remoteIp) {
    if (!this.isEnabled()) {
      return { ok: true };
    }
    if (typeof responseToken !== 'string' || !responseToken.trim() || responseToken.length > 2048) {
      return { ok: false, error: 'Missing or invalid verification token.' };
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);

    try {
      const form = new URLSearchParams();
      form.set('secret', this.secretKey);
      form.set('response', responseToken.trim());
      if (remoteIp) {
        form.set('remoteip', remoteIp);
      }

      const res = await this.fetchImpl(TURNSTILE_VERIFY_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: form.toString(),
        signal: controller.signal,
      });

      if (!res.ok) {
        return { ok: false, error: 'Verification service temporarily unavailable.' };
      }

      const data = await res.json();
      if (!data || data.success !== true) {
        return { ok: false, error: 'Human verification failed. Please try again.' };
      }
      return { ok: true };
    } catch (_err) {
      return { ok: false, error: 'Verification timed out. Please try again.' };
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Issue a short-lived HMAC-signed session token bound to a specific peerKey.
   *
   * @param {string} peerKey
   * @param {number} [now=Date.now()]
   * @returns {{ token: string, expiresAt: number }}
   */
  issueSessionToken(peerKey, now = Date.now()) {
    const expiresAt = now + this.tokenTtlMs;
    const nonce = crypto.randomBytes(12).toString('hex');
    const payload = `${peerKey.slice(0, 24)}.${expiresAt}.${nonce}`;
    const sig = crypto
      .createHmac('sha256', this.signingKey)
      .update(payload)
      .digest('hex');
    return { token: `${payload}.${sig}`, expiresAt };
  }

  /**
   * Verify a signed session token matches the expected peerKey and has not expired.
   *
   * @param {unknown} token
   * @param {string} peerKey
   * @param {number} [now=Date.now()]
   * @returns {boolean}
   */
  verifySessionToken(token, peerKey, now = Date.now()) {
    if (!this.isEnabled()) {
      return true;
    }
    if (typeof token !== 'string' || token.length > 256) {
      return false;
    }
    const parts = token.split('.');
    if (parts.length !== 4) {
      return false;
    }
    const [keyPrefix, expStr, nonce, sig] = parts;
    if (keyPrefix !== peerKey.slice(0, 24)) {
      return false;
    }
    const expiresAt = Number(expStr);
    if (!Number.isInteger(expiresAt) || expiresAt <= now) {
      return false;
    }

    const payload = `${keyPrefix}.${expStr}.${nonce}`;
    const expectedSig = crypto
      .createHmac('sha256', this.signingKey)
      .update(payload)
      .digest('hex');

    const sigBuf = Buffer.from(sig, 'utf8');
    const expectedBuf = Buffer.from(expectedSig, 'utf8');
    if (sigBuf.length !== expectedBuf.length) {
      return false;
    }
    return crypto.timingSafeEqual(sigBuf, expectedBuf);
  }
}

module.exports = { TurnstileService };
