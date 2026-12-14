const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { io: createClient } = require('socket.io-client');

const { createApp } = require('../../src/app');

function waitForEvent(socket, eventName, timeoutMs = 2500) {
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

function connectSocket(baseUrl, { ip = '10.0.5.1', headers = {}, auth = {} } = {}) {
  return new Promise((resolve, reject) => {
    const client = createClient(baseUrl, {
      transports: ['websocket'],
      forceNew: true,
      reconnection: false,
      extraHeaders: {
        'x-forwarded-for': ip,
        ...headers,
      },
      auth,
    });
    const timer = setTimeout(() => {
      client.disconnect();
      reject(new Error('Timed out connecting socket'));
    }, 2500);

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

describe('HeyStranger advanced features integration', () => {
  let appCtx = null;
  const openClients = [];

  async function startServer(overrides = {}) {
    appCtx = createApp({
      nodeEnv: 'test',
      port: 0,
      trustProxyHops: 1,
      interestFallbackMs: 100,
      skipCooldownMs: 5000,
      reconnectGraceMs: 400,
      reconnectOfferMs: 10000,
      statsBroadcastIntervalMs: 0,
      cleanupIntervalMs: 0,
      fetchImpl: async (url) => {
        if (String(url).includes('turnstile')) {
          return { ok: true, json: async () => ({ success: true }) };
        }
        return {
          ok: true,
          json: async () => [[['Bonjour!', 'Hello!', null, null, 10]], null, 'en'],
        };
      },
      ...overrides,
    });
    await new Promise((resolve) => {
      appCtx.server.listen(0, '127.0.0.1', resolve);
    });
    const address = appCtx.server.address();
    return `http://127.0.0.1:${address.port}`;
  }

  async function spawnClient(baseUrl, opts) {
    const c = await connectSocket(baseUrl, opts);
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

  it('delivers geo + icebreaker, blocks early links, runs mini-games, translates, and supports mutual reconnect', async () => {
    const baseUrl = await startServer();

    const a = await spawnClient(baseUrl, {
      ip: '10.1.0.1',
      headers: { 'cf-ipcountry': 'US' },
    });
    const b = await spawnClient(baseUrl, {
      ip: '10.1.0.2',
      headers: { 'cf-ipcountry': 'JP' },
    });

    const aMatchP = waitForEvent(a, 'match:found');
    const bMatchP = waitForEvent(b, 'match:found');
    a.emit('queue:join', { interests: ['movies'], language: 'en' });
    b.emit('queue:join', { interests: ['movies'], language: 'en' });

    const [aMatch, bMatch] = await Promise.all([aMatchP, bMatchP]);
    assert.equal(aMatch.roomId, bMatch.roomId);
    assert.equal(aMatch.icebreaker.topic, 'movies');
    assert.equal(aMatch.partnerGeo.countryCode, 'JP');
    assert.equal(bMatch.partnerGeo.countryCode, 'US');
    assert.ok(aMatch.partnerGeo.approxDistanceKm > 9000);

    const roomId = aMatch.roomId;

    // Roll new icebreaker
    const bIceP = waitForEvent(b, 'chat:icebreaker');
    a.emit('chat:icebreaker', { roomId });
    const newIce = await bIceP;
    assert.notEqual(newIce.icebreaker.id, aMatch.icebreaker.id);

    // Early URL blocked by spam filter
    const linkErrP = waitForEvent(a, 'error:event');
    a.emit('chat:message', { roomId, clientMsgId: 'l1', text: 'visit https://spam.example.com' });
    const linkErr = await linkErrP;
    assert.equal(linkErr.code, 'LINKS_RESTRICTED');

    // Valid message + 1-tap reaction + on-demand translation
    const bMsgP = waitForEvent(b, 'chat:message');
    a.emit('chat:message', { roomId, clientMsgId: 'm1', text: 'Hello!' });
    const bMsg = await bMsgP;

    const aReactP = waitForEvent(a, 'chat:react');
    b.emit('chat:react', { roomId, messageId: bMsg.messageId, emoji: '❤️' });
    const reactEvt = await aReactP;
    assert.equal(reactEvt.messageId, bMsg.messageId);
    assert.equal(reactEvt.emoji, '❤️');

    const translatedP = waitForEvent(b, 'chat:translated');
    b.emit('chat:translate', {
      roomId,
      messageId: bMsg.messageId,
      text: bMsg.text,
      targetLang: 'fr',
    });
    const translated = await translatedP;
    assert.equal(translated.translatedText, 'Bonjour!');
    assert.equal(translated.targetLang, 'fr');

    // Mini-game: Tic-Tac-Toe start + move
    const aGameP = waitForEvent(a, 'game:state');
    const bGameP = waitForEvent(b, 'game:state');
    a.emit('game:start', { roomId, type: 'ttt' });
    const [aGame, bGame] = await Promise.all([aGameP, bGameP]);
    assert.equal(aGame.game.mySymbol, 'X');
    assert.equal(aGame.game.isMyTurn, true);
    assert.equal(bGame.game.mySymbol, 'O');

    const bMoveP = waitForEvent(b, 'game:state');
    a.emit('game:move', { roomId, move: 4 });
    const bAfterMove = await bMoveP;
    assert.equal(bAfterMove.game.board[4], 'X');
    assert.equal(bAfterMove.game.isMyTurn, true);

    // Leave chat -> mutual 30s reconnect restores them into a new room!
    const aEndP = waitForEvent(a, 'chat:ended');
    const bEndP = waitForEvent(b, 'chat:ended');
    a.emit('chat:leave', { roomId });
    const [aEnd, bEnd] = await Promise.all([aEndP, bEndP]);
    assert.equal(aEnd.canReconnect, true);
    assert.equal(bEnd.canReconnect, true);

    const bReqP = waitForEvent(b, 'chat:reconnect:requested');
    a.emit('chat:reconnect', { roomId });
    await bReqP;

    const aReP = waitForEvent(a, 'match:found');
    const bReP = waitForEvent(b, 'match:found');
    b.emit('chat:reconnect', { roomId });
    const [aRe, bRe] = await Promise.all([aReP, bReP]);
    assert.equal(aRe.reconnected, true);
    assert.equal(aRe.roomId, bRe.roomId);
    assert.notEqual(aRe.roomId, roomId);
  });

  it('recovers an active chat seamlessly during the mobile reconnect grace window', async () => {
    const baseUrl = await startServer({ reconnectGraceMs: 1500 });

    let resumeToken = null;
    const a = createClient(baseUrl, {
      transports: ['websocket'],
      forceNew: true,
      reconnection: false,
      extraHeaders: { 'x-forwarded-for': '10.2.0.1' },
    });
    openClients.push(a);
    const aReadyP = waitForEvent(a, 'session:ready');
    await waitForEvent(a, 'connect');
    const aReady = await aReadyP;
    resumeToken = aReady.resumeToken;
    assert.ok(resumeToken);

    const b = await spawnClient(baseUrl, { ip: '10.2.0.2' });

    const aMatchP = waitForEvent(a, 'match:found');
    const bMatchP = waitForEvent(b, 'match:found');
    a.emit('queue:join', {});
    b.emit('queue:join', {});
    const [match] = await Promise.all([aMatchP, bMatchP]);

    // Abrupt mobile drop of a -> b receives partner_reconnecting (NOT chat:ended)
    const bReconnectingP = waitForEvent(b, 'chat:partner_reconnecting');
    a.disconnect();
    const reconnectingNotice = await bReconnectingP;
    assert.equal(reconnectingNotice.roomId, match.roomId);

    // a reconnects within grace window using resumeToken
    const bReconnectedP = waitForEvent(b, 'chat:partner_reconnected');
    const a2 = createClient(baseUrl, {
      transports: ['websocket'],
      forceNew: true,
      reconnection: false,
      extraHeaders: { 'x-forwarded-for': '10.2.0.1' },
      auth: { resumeToken },
    });
    openClients.push(a2);

    const aResumedP = waitForEvent(a2, 'chat:resumed');
    const [resumed, partnerBack] = await Promise.all([aResumedP, bReconnectedP]);
    assert.equal(resumed.roomId, match.roomId);
    assert.equal(partnerBack.roomId, match.roomId);

    // Messages still flow cleanly after resume!
    const bMsgP = waitForEvent(b, 'chat:message');
    a2.emit('chat:message', { roomId: match.roomId, clientMsgId: 'after-resume', text: 'I am back!' });
    const delivered = await bMsgP;
    assert.equal(delivered.text, 'I am back!');
  });

  it('enforces Turnstile verification when TURNSTILE_SECRET_KEY is configured', async () => {
    const baseUrl = await startServer({
      turnstileSiteKey: 'site_key_demo',
      turnstileSecretKey: 'secret_key_demo',
    });

    const cfgRes = await fetch(`${baseUrl}/api/config`, {
      headers: { 'x-forwarded-for': '10.3.0.1' },
    });
    const cfg = await cfgRes.json();
    assert.equal(cfg.turnstileSiteKey, 'site_key_demo');

    // Direct socket connection without token is rejected
    await assert.rejects(
      () => connectSocket(baseUrl, { ip: '10.3.0.1' }),
      (err) => err.message === 'VERIFICATION_REQUIRED'
    );

    // Exchange Turnstile token for signed sessionToken
    const tokRes = await fetch(`${baseUrl}/api/session-token`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-forwarded-for': '10.3.0.1',
      },
      body: JSON.stringify({ turnstileToken: 'mock_cf_token' }),
    });
    assert.equal(tokRes.status, 200);
    const { sessionToken } = await tokRes.json();
    assert.ok(sessionToken);

    // Connecting with the signed sessionToken succeeds
    const client = await spawnClient(baseUrl, {
      ip: '10.3.0.1',
      auth: { sessionToken },
    });
    assert.equal(client.connected, true);
  });
});
