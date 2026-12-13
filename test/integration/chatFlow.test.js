const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { io: createClient } = require('socket.io-client');

const { createApp } = require('../../src/app');

function waitForEvent(socket, eventName, timeoutMs = 2000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.off(eventName, onEvent);
      reject(new Error(`Timed out waiting for event "${eventName}"`));
    }, timeoutMs);

    function onEvent(payload) {
      clearTimeout(timer);
      resolve(payload);
    }

    socket.once(eventName, onEvent);
  });
}

function connectSocket(baseUrl, xff = '10.0.0.1') {
  return new Promise((resolve, reject) => {
    const client = createClient(baseUrl, {
      transports: ['websocket'],
      forceNew: true,
      reconnection: false,
      extraHeaders: xff ? { 'x-forwarded-for': xff } : {},
    });
    const timer = setTimeout(() => {
      client.disconnect();
      reject(new Error('Timed out connecting socket'));
    }, 2000);

    client.once('connect', () => {
      clearTimeout(timer);
      resolve(client);
    });
    client.once('connect_error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

describe('HeyStranger Socket.IO integration', () => {
  let appCtx = null;
  const openClients = [];

  async function startServer(overrides = {}) {
    appCtx = createApp({
      nodeEnv: 'test',
      port: 0,
      trustProxy: true,
      interestFallbackMs: 80,
      skipCooldownMs: 5000,
      reportThreshold: 2,
      reconnectGraceMs: 0,
      statsBroadcastIntervalMs: 0,
      cleanupIntervalMs: 0,
      ...overrides,
    });
    await new Promise((resolve) => {
      appCtx.server.listen(0, '127.0.0.1', resolve);
    });
    const address = appCtx.server.address();
    return `http://127.0.0.1:${address.port}`;
  }

  async function spawnClient(baseUrl, xff) {
    const c = await connectSocket(baseUrl, xff);
    openClients.push(c);
    return c;
  }

  afterEach(async () => {
    while (openClients.length > 0) {
      const c = openClients.pop();
      if (c.connected) {
        c.disconnect();
      }
    }
    if (appCtx) {
      await appCtx.close();
      appCtx = null;
    }
  });

  it('serves /health and /api/stats with security headers and HTTP rate limits', async () => {
    const baseUrl = await startServer({
      rateLimits: { http: { max: 3, windowMs: 10000 } },
    });

    const healthRes = await fetch(`${baseUrl}/health`, {
      headers: { 'x-forwarded-for': '10.0.0.50' },
    });
    assert.equal(healthRes.status, 200);
    assert.equal(healthRes.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(healthRes.headers.get('x-frame-options'), 'DENY');
    assert.equal(healthRes.headers.get('cache-control'), 'no-store');
    assert.ok(healthRes.headers.get('content-security-policy'));

    const healthJson = await healthRes.json();
    assert.equal(healthJson.status, 'ok');
    assert.equal(healthJson.onlineCount, 0);

    const c1 = await spawnClient(baseUrl, '10.0.0.1');
    assert.ok(c1.connected);

    const statsRes1 = await fetch(`${baseUrl}/api/stats`, {
      headers: { 'x-forwarded-for': '10.0.0.50' },
    });
    assert.equal(statsRes1.status, 200);
    const statsJson = await statsRes1.json();
    assert.equal(statsJson.onlineCount, 1);

    // 3rd request allowed, 4th rate limited with 429
    const statsRes2 = await fetch(`${baseUrl}/api/stats`, {
      headers: { 'x-forwarded-for': '10.0.0.50' },
    });
    assert.equal(statsRes2.status, 200);

    const limitedRes = await fetch(`${baseUrl}/api/stats`, {
      headers: { 'x-forwarded-for': '10.0.0.50' },
    });
    assert.equal(limitedRes.status, 429);
  });

  it('pairs by shared Unicode interests, validates roomId/messageId, and rejects forged receipts', async () => {
    const baseUrl = await startServer({ interestFallbackMs: 5000 });
    const a = await spawnClient(baseUrl, '10.0.1.1');
    const b = await spawnClient(baseUrl, '10.0.1.2');
    const c = await spawnClient(baseUrl, '10.0.1.3');

    const aWait = waitForEvent(a, 'queue:waiting');
    a.emit('queue:join', { interests: ['chess'] });
    await aWait;

    const bWait = waitForEvent(b, 'queue:waiting');
    b.emit('queue:join', { interests: ['música', '日本語'] });
    await bWait;

    const bMatchP = waitForEvent(b, 'match:found');
    const cMatchP = waitForEvent(c, 'match:found');
    c.emit('queue:join', { interests: ['日本語'] });

    const [bMatch, cMatch] = await Promise.all([bMatchP, cMatchP]);
    assert.equal(bMatch.roomId, cMatch.roomId);
    assert.deepEqual(bMatch.sharedInterests, ['日本語']);

    const roomId = bMatch.roomId;

    // Stale/wrong roomId is rejected with ROOM_MISMATCH
    const mismatchP = waitForEvent(b, 'error:event');
    b.emit('chat:message', { roomId: 'room_wrong', clientMsgId: 'tmp-bad', text: 'nope' });
    const mismatchErr = await mismatchP;
    assert.equal(mismatchErr.code, 'ROOM_MISMATCH');

    // Typing indicator
    const typingP = waitForEvent(c, 'chat:typing');
    b.emit('chat:typing', { roomId, isTyping: true });
    assert.deepEqual(await typingP, { roomId, isTyping: true });

    // Message + ack + valid read receipt
    const ackP = waitForEvent(b, 'chat:message:ack');
    const msgP = waitForEvent(c, 'chat:message');
    b.emit('chat:message', { roomId, clientMsgId: 'tmp-1', text: 'Hello stranger!' });

    const [ack, delivered] = await Promise.all([ackP, msgP]);
    assert.equal(ack.roomId, roomId);
    assert.equal(ack.clientMsgId, 'tmp-1');
    assert.equal(ack.status, 'sent');
    assert.equal(ack.messageId, delivered.messageId);
    assert.equal(delivered.text, 'Hello stranger!');

    // Forged receipt with unknown messageId is rejected
    const fakeReceiptErrP = waitForEvent(c, 'error:event');
    c.emit('chat:receipt', { roomId, messageId: 'msg_forged_123', status: 'read' });
    const fakeReceiptErr = await fakeReceiptErrP;
    assert.equal(fakeReceiptErr.code, 'INVALID_PAYLOAD');

    // Genuine receipt succeeds
    const receiptP = waitForEvent(b, 'chat:receipt');
    c.emit('chat:receipt', { roomId, messageId: delivered.messageId, status: 'read' });
    assert.deepEqual(await receiptP, {
      roomId,
      messageId: delivered.messageId,
      status: 'read',
    });
  });

  it('falls back to random matching when interest timer expires', async () => {
    const baseUrl = await startServer({ interestFallbackMs: 60 });
    const a = await spawnClient(baseUrl, '10.0.2.1');
    const b = await spawnClient(baseUrl, '10.0.2.2');

    const aMatchP = waitForEvent(a, 'match:found');
    const bMatchP = waitForEvent(b, 'match:found');

    a.emit('queue:join', { interests: ['pottery'] });
    b.emit('queue:join', { interests: ['skiing'] });

    const [aMatch, bMatch] = await Promise.all([aMatchP, bMatchP]);
    assert.equal(aMatch.roomId, bMatch.roomId);
    assert.deepEqual(aMatch.sharedInterests, []);
  });

  it('handles chat:skip, abrupt disconnect, and peer-scoped rate limits persisting across reconnect', async () => {
    const baseUrl = await startServer({
      rateLimits: {
        message: { max: 2, windowMs: 5000 },
      },
    });
    const a = await spawnClient(baseUrl, '10.0.3.1');
    const b = await spawnClient(baseUrl, '10.0.3.2');

    const aMatchP = waitForEvent(a, 'match:found');
    const bMatchP = waitForEvent(b, 'match:found');
    a.emit('queue:join', {});
    b.emit('queue:join', {});
    const [aMatch] = await Promise.all([aMatchP, bMatchP]);

    // Exceed message rate limit (max 2)
    const rateErrP = waitForEvent(a, 'error:event');
    a.emit('chat:message', { roomId: aMatch.roomId, clientMsgId: 'm1', text: 'one' });
    a.emit('chat:message', { roomId: aMatch.roomId, clientMsgId: 'm2', text: 'two' });
    a.emit('chat:message', { roomId: aMatch.roomId, clientMsgId: 'm3', text: 'three' });
    const rateErr = await rateErrP;
    assert.equal(rateErr.code, 'RATE_LIMITED');

    // Skip partner and re-queue
    const bEndP = waitForEvent(b, 'chat:ended');
    const aEndP = waitForEvent(a, 'chat:ended');
    const aRequeueP = waitForEvent(a, 'queue:waiting');
    a.emit('chat:skip', { roomId: aMatch.roomId, requeue: true });

    const [bEnd, aEnd, aWaiting] = await Promise.all([bEndP, aEndP, aRequeueP]);
    assert.equal(bEnd.reason, 'partner_skipped');
    assert.equal(aEnd.reason, 'self_skipped');
    assert.equal(aWaiting.queueSize, 1);

    // Connect c to match with a, then abruptly disconnect c
    const c = await spawnClient(baseUrl, '10.0.3.3');
    const aMatch2P = waitForEvent(a, 'match:found');
    c.emit('queue:join', {});
    await aMatch2P;

    const aDisconnectEndP = waitForEvent(a, 'chat:ended');
    c.disconnect();
    const aDisconnectEnd = await aDisconnectEndP;
    assert.equal(aDisconnectEnd.reason, 'partner_disconnected');

    // Disconnect a and reconnect from same IP -> peer-scoped message rate limit STILL applies!
    a.disconnect();
    const a2 = await spawnClient(baseUrl, '10.0.3.1');
    const d = await spawnClient(baseUrl, '10.0.3.4');
    const m3A = waitForEvent(a2, 'match:found');
    const m3D = waitForEvent(d, 'match:found');
    a2.emit('queue:join', {});
    d.emit('queue:join', {});
    const [match3] = await Promise.all([m3A, m3D]);

    const persistRateErrP = waitForEvent(a2, 'error:event');
    a2.emit('chat:message', { roomId: match3.roomId, clientMsgId: 'm4', text: 'still limited' });
    const persistRateErr = await persistRateErrP;
    assert.equal(persistRateErr.code, 'RATE_LIMITED');
  });

  it('kicks temp-banned peers across tabs, blocks banned reconnects, and defeats XFF spoofing', async () => {
    const baseUrl = await startServer({
      reportThreshold: 2,
      maxConnectionsPerIp: 2,
      trustProxyHops: 1,
    });

    const target = await spawnClient(baseUrl, '10.0.4.10');
    const r1 = await spawnClient(baseUrl, '10.0.4.11');
    const r2 = await spawnClient(baseUrl, '10.0.4.12');

    // Pair target + r1 and report
    const m1A = waitForEvent(target, 'match:found');
    const m1B = waitForEvent(r1, 'match:found');
    target.emit('queue:join', {});
    r1.emit('queue:join', {});
    const [match1] = await Promise.all([m1A, m1B]);

    const tEnd1 = waitForEvent(target, 'chat:ended');
    const r1End = waitForEvent(r1, 'chat:ended');
    const r1Ack = waitForEvent(r1, 'moderation:ack');
    r1.emit('moderation:report', {
      roomId: match1.roomId,
      reason: 'harassment',
      details: 'rude',
    });
    const [end1, selfEnd1, ack1] = await Promise.all([tEnd1, r1End, r1Ack]);
    assert.equal(end1.reason, 'partner_left');
    assert.equal(selfEnd1.reason, 'self_reported');
    assert.equal(ack1.action, 'reported');

    // Pair target + r2 and report -> reaches threshold 2 and disconnects target immediately
    const m2A = waitForEvent(target, 'match:found');
    const m2B = waitForEvent(r2, 'match:found');
    target.emit('queue:join', {});
    r2.emit('queue:join', {});
    const [match2] = await Promise.all([m2A, m2B]);

    const targetDisconnectP = waitForEvent(target, 'disconnect');
    const targetBanErrP = waitForEvent(target, 'error:event');
    r2.emit('moderation:report', { roomId: match2.roomId, reason: 'spam' });
    const [banErr] = await Promise.all([targetBanErrP, targetDisconnectP]);
    assert.equal(banErr.code, 'TEMP_BANNED');

    // Reconnect attempt by temp-banned IP is rejected at handshake (even with spoofed leftmost XFF!)
    await assert.rejects(
      () => connectSocket(baseUrl, '9.9.9.9, 10.0.4.10'),
      (err) => err.message === 'TEMP_BANNED'
    );

    // Per-IP cap check with spoofed leftmost XFF: rightmost proxy-appended IP (10.0.4.99) is enforced
    await spawnClient(baseUrl, '1.1.1.1, 10.0.4.99');
    await spawnClient(baseUrl, '2.2.2.2, 10.0.4.99');
    await assert.rejects(
      () => connectSocket(baseUrl, '3.3.3.3, 10.0.4.99'),
      (err) => err.message === 'TOO_MANY_CONNECTIONS'
    );
  });
});
