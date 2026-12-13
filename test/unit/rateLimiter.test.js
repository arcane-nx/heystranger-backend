const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { RateLimiter } = require('../../src/utils/rateLimiter');

describe('RateLimiter', () => {
  it('enforces sliding window limits and resets after window expires', () => {
    const limiter = new RateLimiter();

    assert.equal(limiter.consume('s1', 'message', 2, 1000, 100).allowed, true);
    assert.equal(limiter.consume('s1', 'message', 2, 1000, 200).allowed, true);

    const blocked = limiter.consume('s1', 'message', 2, 1000, 300);
    assert.equal(blocked.allowed, false);
    assert.equal(blocked.retryAfterMs, 800);

    // Different action bucket for same key remains unaffected.
    assert.equal(limiter.consume('s1', 'typing', 2, 1000, 300).allowed, true);

    // After first timestamp (100) slides out at 1101, another request is allowed.
    const allowedAgain = limiter.consume('s1', 'message', 2, 1000, 1101);
    assert.equal(allowedAgain.allowed, true);
  });

  it('clears all buckets for a specific key', () => {
    const limiter = new RateLimiter();
    limiter.consume('s1', 'message', 1, 1000, 100);
    assert.equal(limiter.consume('s1', 'message', 1, 1000, 200).allowed, false);

    limiter.clearSocket('s1');
    assert.equal(limiter.consume('s1', 'message', 1, 1000, 200).allowed, true);
  });

  it('prunes expired buckets and enforces maxBuckets cap', () => {
    const limiter = new RateLimiter({ maxBuckets: 3 });
    limiter.consume('p1', 'message', 5, 1000, 100);
    limiter.consume('p2', 'message', 5, 1000, 100);

    limiter.prune(1200);
    assert.equal(limiter.buckets.size, 0);
    assert.equal(limiter.keyIndex.size, 0);

    limiter.consume('a', 'm', 5, 5000, 100);
    limiter.consume('b', 'm', 5, 5000, 100);
    limiter.consume('c', 'm', 5, 5000, 100);
    limiter.consume('d', 'm', 5, 5000, 100);
    assert.equal(limiter.buckets.size, 3);
    assert.equal(limiter.buckets.has('a:m'), false);
  });
});
