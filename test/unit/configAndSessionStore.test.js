const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { loadConfig, parseCorsOrigin, parseIntOption } = require('../../src/config');
const {
  SessionStore,
  extractClientIp,
  normalizeIp,
} = require('../../src/services/sessionStore');

describe('config hardening & SessionStore IP/memory safety', () => {
  it('fails fast on invalid or zero disallowed config values', () => {
    assert.throws(() => parseIntOption('abc', 10, { min: 1, name: 'TEST' }), RangeError);
    assert.throws(() => loadConfig({ maxConnectionsPerIp: 0 }), RangeError);
    assert.throws(() => loadConfig({ reportThreshold: 0 }), RangeError);
    assert.throws(() => loadConfig({ maxMessageLength: 0 }), RangeError);
  });

  it('rejects wildcard or missing CORS_ORIGIN in production', () => {
    assert.throws(() => parseCorsOrigin('*', { nodeEnv: 'production' }));
    assert.throws(() => parseCorsOrigin(undefined, { nodeEnv: 'production' }));
    assert.throws(() => parseCorsOrigin('https://a.com, *', { nodeEnv: 'production' }));
    assert.equal(
      parseCorsOrigin('https://chat.example.com', { nodeEnv: 'production' }),
      'https://chat.example.com'
    );
    assert.deepEqual(
      parseCorsOrigin('https://a.example.com, https://b.example.com', { nodeEnv: 'production' }),
      ['https://a.example.com', 'https://b.example.com']
    );
  });

  it('walks X-Forwarded-For from the right to defeat client IP spoofing', () => {
    const handshake = {
      address: '::ffff:127.0.0.1',
      headers: {
        'x-forwarded-for': '1.1.1.1, 203.0.113.42',
      },
    };

    // With trustProxy disabled, ignore XFF completely.
    assert.equal(extractClientIp(handshake, false), '127.0.0.1');
    // With 1 trusted proxy hop, take rightmost entry (proxy-appended client IP), ignoring spoofed 1.1.1.1.
    assert.equal(extractClientIp(handshake, 1), '203.0.113.42');
    assert.equal(extractClientIp(handshake, true), '203.0.113.42');
    // With 2 trusted hops, walk 2 entries from the right.
    assert.equal(extractClientIp(handshake, 2), '1.1.1.1');
  });

  it('returns null for missing/invalid IPs and groups non-loopback IPv6 by /64 prefix', () => {
    assert.equal(normalizeIp(undefined), null);
    assert.equal(normalizeIp(''), null);
    assert.equal(normalizeIp('not-an-ip'), null);
    assert.equal(normalizeIp('::ffff:10.0.0.5'), '10.0.0.5');

    const store = new SessionStore();
    const k1 = store.derivePeerKey('2001:db8:abcd:0012::1');
    const k2 = store.derivePeerKey('2001:0db8:abcd:0012:ffff:1234:5678:9abc');
    const k3 = store.derivePeerKey('2001:db8:abcd:0013::1');
    assert.equal(k1, k2);
    assert.notEqual(k1, k3);
  });

  it('prunes expired TTL maps completely and enforces maxTrackedPeers cap', () => {
    const store = new SessionStore({ maxTrackedPeers: 3 });

    store.addBlock('p1', 'p2', 1000, 100);
    store.addSkipCooldown('p1', 'p3', 1000, 100);
    store.recordReport('p2', 'p1', 1000, 100);
    store.setTempBan('p2', 1000, 100);

    store.pruneAll(1200);
    assert.equal(store.blocksByPeer.size, 0);
    assert.equal(store.skipCooldowns.size, 0);
    assert.equal(store.reportsByTarget.size, 0);
    assert.equal(store.tempBans.size, 0);

    // Cap enforcement: 4th distinct peer evicts oldest.
    store.setTempBan('a', 10000, 100);
    store.setTempBan('b', 10000, 100);
    store.setTempBan('c', 10000, 100);
    store.setTempBan('d', 10000, 100);
    assert.equal(store.tempBans.size, 3);
    assert.equal(store.getTempBanRemainingMs('a', 200), 0);
    assert.ok(store.getTempBanRemainingMs('d', 200) > 0);
  });

  it('reserves connection slots atomically and maintains O(1) waitingCount', () => {
    const store = new SessionStore();
    assert.equal(store.reserveConnectionSlot('p1', 2), true);
    assert.equal(store.reserveConnectionSlot('p1', 2), true);
    assert.equal(store.reserveConnectionSlot('p1', 2), false);

    const s1 = store.createSession('sock1', 'p1', 100, { consumePendingSlot: true });
    assert.equal(store.getConnectionCount('p1'), 2); // 1 active + 1 pending
    store.releaseConnectionSlot('p1');
    assert.equal(store.getConnectionCount('p1'), 1);

    store.setSessionState(s1, 'waiting');
    assert.equal(store.getPublicStats().waitingCount, 1);
    store.removeSession('sock1');
    assert.equal(store.getPublicStats().waitingCount, 0);
  });
});
