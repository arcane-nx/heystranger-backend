const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { loadConfig } = require('../../src/config');
const { SessionStore } = require('../../src/services/sessionStore');
const { Matchmaker } = require('../../src/services/matchmaker');

describe('Matchmaker', () => {
  function setup(overrides = {}) {
    const config = loadConfig({
      interestFallbackMs: 60,
      skipCooldownMs: 5000,
      blockTtlMs: 5000,
      ...overrides,
    });
    const sessionStore = new SessionStore();
    const fallbackMatches = [];
    const fallbackWaits = [];
    const matchmaker = new Matchmaker({
      sessionStore,
      config,
      onFallbackMatch: (res) => fallbackMatches.push(res),
      onFallbackWait: (socketId) => fallbackWaits.push(socketId),
    });
    return { config, sessionStore, matchmaker, fallbackMatches, fallbackWaits };
  }

  it('pairs pure random users in FIFO order', () => {
    const { sessionStore, matchmaker } = setup();
    sessionStore.createSession('s1', 'p1');
    sessionStore.createSession('s2', 'p2');

    const r1 = matchmaker.enqueue('s1', []);
    assert.equal(r1.status, 'waiting');
    assert.equal(r1.queueSize, 1);

    const r2 = matchmaker.enqueue('s2', []);
    assert.equal(r2.status, 'matched');
    assert.deepEqual(r2.sharedInterests, []);
    assert.equal(sessionStore.getSession('s1').state, 'chatting');
    assert.equal(sessionStore.getSession('s2').state, 'chatting');
    assert.equal(sessionStore.rooms.size, 1);
    assert.equal(sessionStore.getPublicStats().waitingCount, 0);

    matchmaker.shutdown();
  });

  it('prevents self-matching across multiple sockets from the same peerKey', () => {
    const { sessionStore, matchmaker } = setup({ interestFallbackMs: 0 });
    sessionStore.createSession('s1', 'samePeer');
    sessionStore.createSession('s2', 'samePeer');

    const r1 = matchmaker.enqueue('s1', ['music']);
    const r2 = matchmaker.enqueue('s2', ['music']);
    assert.equal(r1.status, 'waiting');
    assert.equal(r2.status, 'waiting');

    matchmaker.shutdown();
  });

  it('prioritizes highest shared interest overlap and cleans up tag indexes', () => {
    const { sessionStore, matchmaker } = setup();
    sessionStore.createSession('s1', 'p1');
    sessionStore.createSession('s2', 'p2');
    sessionStore.createSession('s3', 'p3');
    sessionStore.createSession('s4', 'p4');

    matchmaker.enqueue('s1', ['sports'], 100);
    matchmaker.enqueue('s2', ['music'], 101);
    matchmaker.enqueue('s3', ['coding', 'gaming'], 102);

    // s4 shares 1 tag with s2 ("music") and 2 tags with s3 ("coding", "gaming")
    const r4 = matchmaker.enqueue('s4', ['music', 'coding', 'gaming'], 103);
    assert.equal(r4.status, 'matched');
    assert.equal(r4.partnerB.socketId, 's3');
    assert.deepEqual(r4.sharedInterests, ['coding', 'gaming']);
    assert.equal(matchmaker.interestIndex.has('coding'), false);
    assert.equal(matchmaker.interestIndex.has('gaming'), false);

    matchmaker.shutdown();
  });

  it('falls back to random pairing after interestFallbackMs elapses', async () => {
    const { sessionStore, matchmaker, fallbackMatches } = setup({
      interestFallbackMs: 40,
    });
    sessionStore.createSession('s1', 'p1');
    sessionStore.createSession('s2', 'p2');

    const r1 = matchmaker.enqueue('s1', ['astronomy']);
    const r2 = matchmaker.enqueue('s2', ['cooking']);
    assert.equal(r1.status, 'waiting');
    assert.equal(r2.status, 'waiting');

    await new Promise((resolve) => setTimeout(resolve, 90));

    assert.equal(fallbackMatches.length, 1);
    assert.deepEqual(fallbackMatches[0].sharedInterests, []);
    assert.equal(sessionStore.getSession('s1').state, 'chatting');
    assert.equal(sessionStore.getSession('s2').state, 'chatting');

    matchmaker.shutdown();
  });

  it('prevents immediate re-matching after skip and never matches blocked peers', () => {
    const { sessionStore, matchmaker } = setup({ skipCooldownMs: 10000 });
    sessionStore.createSession('s1', 'p1');
    sessionStore.createSession('s2', 'p2');
    sessionStore.createSession('s3', 'p3');

    matchmaker.enqueue('s1', [], 100);
    matchmaker.enqueue('s2', [], 101);

    const skipped = matchmaker.skipChat('s1', { requeue: true, now: 200 });
    assert.equal(skipped.requeueResult.status, 'waiting');

    // B re-joins right away: should NOT re-match with A during cooldown.
    const r2 = matchmaker.enqueue('s2', [], 250);
    assert.equal(r2.status, 'waiting');

    // C joins: matches with A (FIFO).
    const r3 = matchmaker.enqueue('s3', [], 300);
    assert.equal(r3.status, 'matched');
    assert.equal(r3.partnerB.socketId, 's1');

    // Explicit block also prevents matching.
    matchmaker.leaveQueue('s2');
    matchmaker.endChat('s1');
    sessionStore.addBlock('p1', 'p3', 10000, 400);
    matchmaker.enqueue('s1', [], 410);
    const blockedRetry = matchmaker.enqueue('s3', [], 420);
    assert.equal(blockedRetry.status, 'waiting');

    matchmaker.shutdown();
  });

  it('rejects temporarily banned peers from joining the queue', () => {
    const { sessionStore, matchmaker } = setup();
    sessionStore.createSession('s1', 'p1');
    sessionStore.setTempBan('p1', 5000, 100);

    const res = matchmaker.enqueue('s1', [], 200);
    assert.equal(res.status, 'banned');
    assert.equal(res.code, 'TEMP_BANNED');
    assert.equal(res.retryAfterMs, 4900);

    matchmaker.shutdown();
  });
});
