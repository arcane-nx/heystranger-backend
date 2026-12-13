/**
 * Bounded in-memory sliding-window rate limiter with TTL pruning.
 * Supports keying by peerKey (persisting across reconnects) or socketId.
 */
class RateLimiter {
  /**
   * @param {{ maxBuckets?: number }} [options]
   */
  constructor({ maxBuckets = 100000 } = {}) {
    this.maxBuckets = maxBuckets;
    /** @type {Map<string, { timestamps: number[], expiresAt: number }>} */
    this.buckets = new Map();
    /** @type {Map<string, Set<string>>} */
    this.keyIndex = new Map();
    this._cleanupTimer = null;
  }

  /**
   * Start periodic cleanup of expired rate-limit buckets.
   *
   * @param {number} intervalMs
   */
  startCleanup(intervalMs) {
    this.stopCleanup();
    if (!intervalMs || intervalMs <= 0) {
      return;
    }
    this._cleanupTimer = setInterval(() => {
      this.prune(Date.now());
    }, intervalMs);
    if (typeof this._cleanupTimer.unref === 'function') {
      this._cleanupTimer.unref();
    }
  }

  /**
   * Stop periodic bucket cleanup.
   */
  stopCleanup() {
    if (this._cleanupTimer) {
      clearInterval(this._cleanupTimer);
      this._cleanupTimer = null;
    }
  }

  /**
   * Remove all expired buckets so transient IPs/peers do not leak memory.
   *
   * @param {number} [now=Date.now()]
   */
  prune(now = Date.now()) {
    for (const [bucketKey, entry] of this.buckets.entries()) {
      if (entry.expiresAt <= now) {
        this._deleteBucket(bucketKey);
      }
    }
  }

  /**
   * Attempt to consume one unit for the given key (peerKey or socketId) and action.
   *
   * @param {string} key
   * @param {string} action
   * @param {number} max
   * @param {number} windowMs
   * @param {number} [now=Date.now()]
   * @returns {{ allowed: boolean, remaining: number, retryAfterMs?: number }}
   */
  consume(key, action, max, windowMs, now = Date.now()) {
    if (max <= 0 || windowMs <= 0) {
      return { allowed: true, remaining: Infinity };
    }

    const bucketKey = `${key}:${action}`;
    const cutoff = now - windowMs;
    const record = this.buckets.get(bucketKey);
    const existing = record ? record.timestamps : [];

    // Drop timestamps outside the active sliding window.
    let firstValidIndex = 0;
    while (firstValidIndex < existing.length && existing[firstValidIndex] <= cutoff) {
      firstValidIndex += 1;
    }
    const active = firstValidIndex > 0 ? existing.slice(firstValidIndex) : existing;

    if (active.length >= max) {
      const expiresAt = active[active.length - 1] + windowMs;
      this.buckets.set(bucketKey, { timestamps: active, expiresAt });
      const retryAfterMs = Math.max(1, active[0] + windowMs - now);
      return { allowed: false, remaining: 0, retryAfterMs };
    }

    active.push(now);
    const expiresAt = now + windowMs;

    // Refresh insertion order for oldest-entry eviction.
    if (this.buckets.has(bucketKey)) {
      this.buckets.delete(bucketKey);
    }
    this.buckets.set(bucketKey, { timestamps: active, expiresAt });

    let indexedKeys = this.keyIndex.get(key);
    if (!indexedKeys) {
      indexedKeys = new Set();
      this.keyIndex.set(key, indexedKeys);
    }
    indexedKeys.add(bucketKey);

    this._enforceCap(now);

    return { allowed: true, remaining: max - active.length };
  }

  /**
   * Remove all rate-limit state associated with a specific key (e.g. socketId).
   *
   * @param {string} key
   */
  clearSocket(key) {
    const keys = this.keyIndex.get(key);
    if (!keys) {
      return;
    }
    for (const bucketKey of keys) {
      this.buckets.delete(bucketKey);
    }
    this.keyIndex.delete(key);
  }

  /**
   * @private
   */
  _deleteBucket(bucketKey) {
    this.buckets.delete(bucketKey);
    const sepIndex = bucketKey.lastIndexOf(':');
    if (sepIndex <= 0) {
      return;
    }
    const ownerKey = bucketKey.slice(0, sepIndex);
    const keys = this.keyIndex.get(ownerKey);
    if (keys) {
      keys.delete(bucketKey);
      if (keys.size === 0) {
        this.keyIndex.delete(ownerKey);
      }
    }
  }

  /**
   * @private
   */
  _enforceCap(now) {
    if (this.buckets.size <= this.maxBuckets) {
      return;
    }
    this.prune(now);
    while (this.buckets.size > this.maxBuckets) {
      const oldestKey = this.buckets.keys().next().value;
      if (oldestKey === undefined) {
        break;
      }
      this._deleteBucket(oldestKey);
    }
  }
}

module.exports = { RateLimiter };
