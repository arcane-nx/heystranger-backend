const crypto = require('node:crypto');
const { extractClientIp } = require('../services/sessionStore');
const { extractClientGeo } = require('../services/geoService');
const { pickIcebreaker } = require('../services/icebreakers');
const {
  createGame,
  applyGameMove,
  serializeGameForViewer,
} = require('../services/gameService');
const { checkMessageSpam, fingerprintOpener } = require('../utils/spamFilter');
const {
  isPlainObject,
  normalizeInterests,
  validateRoomId,
  validateLanguage,
  validateReaction,
  validateChatMessage,
  validateReceipt,
  validateReport,
} = require('../utils/validation');

/**
 * Emit a standardized error payload to a single client socket.
 */
function emitError(socket, code, message, extra = {}) {
  socket.emit('error:event', { code, message, ...extra });
}

/**
 * Emit match:found notifications with tailored partner geo/language context to both participants.
 */
function notifyMatchFound(io, matchResult) {
  const base = {
    roomId: matchResult.roomId,
    sharedInterests: matchResult.sharedInterests,
    matchedAt: matchResult.matchedAt,
    icebreaker: matchResult.icebreaker || null,
    reconnected: Boolean(matchResult.reconnected),
  };

  io.to(matchResult.partnerA.socketId).emit('match:found', {
    ...base,
    partnerGeo: matchResult.partnerGeoForA || null,
    partnerLanguage: matchResult.partnerLanguageForA || 'any',
  });

  io.to(matchResult.partnerB.socketId).emit('match:found', {
    ...base,
    partnerGeo: matchResult.partnerGeoForB || null,
    partnerLanguage: matchResult.partnerLanguageForB || 'any',
  });
}

/**
 * Emit viewer-specific mini-game state to both participants of a room.
 */
function broadcastGameState(io, room) {
  const [sockA, sockB] = room.participants;
  io.to(sockA).emit('game:state', {
    roomId: room.roomId,
    game: serializeGameForViewer(room.game, sockA, room.participants),
  });
  io.to(sockB).emit('game:state', {
    roomId: room.roomId,
    game: serializeGameForViewer(room.game, sockB, room.participants),
  });
}

/**
 * Wire Socket.IO middleware, connection lifecycle, chat, icebreakers, games,
 * translation, reconnect grace, mutual reconnect, and moderation events.
 */
function registerChatHandlers({
  io,
  config,
  sessionStore,
  rateLimiter,
  matchmaker,
  moderationService,
  turnstileService,
  translationService,
  geoLookupService,
}) {
  let statsTimer = null;
  let lastBroadcastStats = null;

  function emitStatsIfChanged() {
    if (config.disableStatsBroadcast) {
      return;
    }
    const stats = sessionStore.getPublicStats();
    if (
      lastBroadcastStats &&
      lastBroadcastStats.onlineCount === stats.onlineCount &&
      lastBroadcastStats.waitingCount === stats.waitingCount &&
      lastBroadcastStats.activeChatsCount === stats.activeChatsCount
    ) {
      return;
    }
    lastBroadcastStats = stats;
    io.emit('stats:online', stats);
  }

  function scheduleStatsBroadcast() {
    if (config.disableStatsBroadcast) {
      return;
    }
    const interval = config.statsBroadcastIntervalMs;
    if (interval <= 0) {
      emitStatsIfChanged();
      return;
    }
    if (statsTimer) {
      return;
    }
    statsTimer = setTimeout(() => {
      statsTimer = null;
      emitStatsIfChanged();
    }, interval);
    if (typeof statsTimer.unref === 'function') {
      statsTimer.unref();
    }
  }

  /**
   * Enforce peer-scoped rate limits (persisting across reconnects and tabs).
   */
  function consumeLimit(socket, action) {
    const rule = config.rateLimits[action];
    if (!rule) {
      return true;
    }
    const peerKey = socket.data.peerKey;
    const result = rateLimiter.consume(peerKey, action, rule.max, rule.windowMs);
    if (!result.allowed) {
      emitError(socket, 'RATE_LIMITED', `Too many ${action} requests. Please slow down.`, {
        retryAfterMs: result.retryAfterMs,
      });
      return false;
    }
    return true;
  }

  /**
   * Validate that the caller is in an active chat and that payload.roomId matches it.
   */
  function requireActiveRoom(socket, payload, { silentIfNotInChat = false } = {}) {
    const session = sessionStore.getSession(socket.id);
    if (!session || session.state !== 'chatting' || !session.partnerSocketId || !session.roomId) {
      if (!silentIfNotInChat) {
        emitError(socket, 'NOT_IN_CHAT', 'You are not in an active chat.');
      }
      return null;
    }

    if (!isPlainObject(payload)) {
      emitError(socket, 'INVALID_PAYLOAD', 'Payload must be an object containing roomId.');
      return null;
    }

    const parsedRoom = validateRoomId(payload.roomId);
    if (!parsedRoom.valid) {
      emitError(socket, 'INVALID_PAYLOAD', parsedRoom.error);
      return null;
    }

    if (parsedRoom.roomId !== session.roomId) {
      emitError(socket, 'ROOM_MISMATCH', 'roomId does not match your active chat.');
      return null;
    }

    return session;
  }

  /**
   * Attach a synchronous + async error boundary around every Socket.IO event handler.
   */
  function safeOn(socket, eventName, handler) {
    socket.on(eventName, (...args) => {
      try {
        const maybePromise = handler(...args);
        if (maybePromise && typeof maybePromise.catch === 'function') {
          maybePromise.catch((err) => {
            console.error(`Async socket event error [${eventName}]:`, err);
            emitError(socket, 'INTERNAL_ERROR', 'An unexpected server error occurred.');
          });
        }
      } catch (err) {
        console.error(`Socket event error [${eventName}]:`, err);
        emitError(socket, 'INTERNAL_ERROR', 'An unexpected server error occurred.');
      }
    });
  }

  function emitEnqueueOutcome(socket, result) {
    if (result.status === 'matched') {
      notifyMatchFound(io, result);
      scheduleStatsBroadcast();
      return;
    }
    if (result.status === 'waiting') {
      socket.emit('queue:waiting', {
        queueSize: result.queueSize,
        interests: result.interests,
        language: result.language || 'any',
        fallbackInMs: result.fallbackInMs,
      });
      scheduleStatsBroadcast();
      return;
    }
    emitError(socket, result.code || 'QUEUE_ERROR', result.message || 'Unable to join queue.', {
      ...(result.retryAfterMs ? { retryAfterMs: result.retryAfterMs } : {}),
    });
  }

  // Enforce IP validation, global load cap, Turnstile token, handshake rate limit, temp ban, and per-IP cap.
  io.use((socket, next) => {
    try {
      const ip = extractClientIp(socket.handshake, config.trustProxyHops);
      if (!ip) {
        return next(new Error('INVALID_CLIENT_IP'));
      }

      if (sessionStore.getTotalConnectionCount() >= config.maxTotalConnections) {
        return next(new Error('SERVER_BUSY'));
      }

      const peerKey = sessionStore.derivePeerKey(ip);

      const connectRule = config.rateLimits.connect;
      if (connectRule && connectRule.max > 0 && connectRule.windowMs > 0) {
        const limit = rateLimiter.consume(peerKey, 'connect', connectRule.max, connectRule.windowMs);
        if (!limit.allowed) {
          return next(new Error('RATE_LIMITED'));
        }
      }

      if (turnstileService && turnstileService.isEnabled()) {
        const authToken = socket.handshake.auth && socket.handshake.auth.sessionToken;
        if (!turnstileService.verifySessionToken(authToken, peerKey)) {
          return next(new Error('VERIFICATION_REQUIRED'));
        }
      }

      const banRemainingMs = sessionStore.getTempBanRemainingMs(peerKey);
      if (banRemainingMs > 0) {
        const err = new Error('TEMP_BANNED');
        err.data = { retryAfterMs: banRemainingMs };
        return next(err);
      }

      if (!sessionStore.reserveConnectionSlot(peerKey, config.maxConnectionsPerIp)) {
        return next(new Error('TOO_MANY_CONNECTIONS'));
      }

      socket.data.peerKey = peerKey;
      socket.data.geo = extractClientGeo(socket.handshake, config.trustProxyHops);
      socket.data.clientIp = ip;
      socket.data.pendingSlotActive = true;

      if (socket.conn && typeof socket.conn.once === 'function') {
        socket.conn.once('close', () => {
          if (socket.data.pendingSlotActive) {
            socket.data.pendingSlotActive = false;
            sessionStore.releaseConnectionSlot(peerKey);
          }
        });
      }

      return next();
    } catch (_err) {
      return next(new Error('INTERNAL_ERROR'));
    }
  });

  io.on('connection', (socket) => {
    const consumePendingSlot = Boolean(socket.data.pendingSlotActive);
    socket.data.pendingSlotActive = false;

    const initialGeo =
      socket.data.geo ||
      (geoLookupService ? geoLookupService.getCached(socket.data.peerKey) || null : null);

    const session = sessionStore.createSession(socket.id, socket.data.peerKey, Date.now(), {
      consumePendingSlot,
      geo: initialGeo,
    });

    // Non-blocking GeoIP fallback for hosts without CF/Vercel geo headers (e.g. Heroku).
    const lookupIp = socket.data.clientIp;
    socket.data.clientIp = null;
    if (!initialGeo && lookupIp && geoLookupService) {
      geoLookupService
        .lookup(lookupIp, socket.data.peerKey)
        .then((resolvedGeo) => {
          if (resolvedGeo) {
            const liveSession = sessionStore.getSession(socket.id);
            if (liveSession && !liveSession.geo) {
              liveSession.geo = resolvedGeo;
            }
          }
        })
        .catch(() => {});
    }

    socket.emit('session:ready', { resumeToken: session.resumeToken });
    socket.emit('stats:online', sessionStore.getPublicStats());

    // Attempt seamless mobile reconnect grace recovery if client presented a resumeToken.
    const authResumeToken = socket.handshake.auth && socket.handshake.auth.resumeToken;
    if (typeof authResumeToken === 'string' && authResumeToken) {
      const resumed = matchmaker.resumeReconnectingSocket(socket.id, authResumeToken);
      if (resumed) {
        socket.emit('chat:resumed', {
          roomId: resumed.roomId,
          sharedInterests: resumed.sharedInterests,
          icebreaker: resumed.icebreaker,
          partnerGeo: resumed.partnerGeo,
          partnerLanguage: resumed.partnerLanguage,
          game: serializeGameForViewer(
            resumed.room.game,
            socket.id,
            resumed.room.participants
          ),
        });
        io.to(resumed.partnerSocketId).emit('chat:partner_reconnected', {
          roomId: resumed.roomId,
        });
      }
    }

    scheduleStatsBroadcast();

    socket.on('error', (err) => {
      console.error('Socket transport error:', err);
    });

    safeOn(socket, 'queue:join', (payload) => {
      if (!consumeLimit(socket, 'queue')) {
        return;
      }

      const rawInterests = isPlainObject(payload)
        ? payload.interests
        : payload === undefined
          ? undefined
          : null;
      if (rawInterests === null) {
        emitError(socket, 'INVALID_PAYLOAD', 'Invalid queue:join payload.');
        return;
      }

      const parsed = normalizeInterests(rawInterests, {
        maxInterests: config.maxInterests,
        maxInterestLength: config.maxInterestLength,
      });
      if (!parsed.valid) {
        emitError(socket, 'INVALID_PAYLOAD', parsed.error);
        return;
      }

      const result = matchmaker.enqueue(socket.id, parsed.interests, Date.now());
      emitEnqueueOutcome(socket, result);
    });

    safeOn(socket, 'queue:leave', () => {
      if (!consumeLimit(socket, 'control')) {
        return;
      }
      if (matchmaker.leaveQueue(socket.id)) {
        socket.emit('queue:left', {});
        scheduleStatsBroadcast();
      }
    });

    safeOn(socket, 'chat:message', (payload) => {
      if (!consumeLimit(socket, 'message')) {
        return;
      }

      const sessionObj = requireActiveRoom(socket, payload);
      if (!sessionObj) {
        return;
      }

      const parsed = validateChatMessage(payload, config.maxMessageLength);
      if (!parsed.valid) {
        emitError(socket, 'INVALID_PAYLOAD', parsed.error);
        return;
      }

      const room = sessionStore.rooms.get(sessionObj.roomId);
      const totalRoomMessages = room ? room.totalMessages || 0 : 0;
      const selfRoomMessages =
        room && room.messageCountBySocket
          ? room.messageCountBySocket.get(socket.id) || 0
          : 0;

      // Automated spam & link restriction check.
      const spamCheck = checkMessageSpam({
        text: parsed.text,
        roomMessageCount: totalRoomMessages,
        spamLinkMinMessages: config.spamLinkMinMessages,
      });
      if (!spamCheck.allowed) {
        sessionStore.adjustTrustScore(
          sessionObj.peerKey,
          spamCheck.code === 'SPAM_DETECTED' ? -3 : -1
        );
        emitError(socket, spamCheck.code, spamCheck.reason);
        return;
      }

      // Duplicate copy-paste opener detection across consecutive rooms.
      if (selfRoomMessages === 0 && config.spamDuplicateOpenerLimit > 0 && parsed.text.length >= 16) {
        const repeatCount = sessionStore.recordOpenerFingerprint(
          sessionObj.peerKey,
          fingerprintOpener(parsed.text)
        );
        if (repeatCount >= config.spamDuplicateOpenerLimit) {
          sessionStore.adjustTrustScore(sessionObj.peerKey, -3);
          emitError(
            socket,
            'SPAM_DETECTED',
            'Repeated copy-paste opening messages are not allowed.'
          );
          return;
        }
      }

      const messageId = `msg_${crypto.randomUUID()}`;
      const timestamp = Date.now();
      sessionStore.addRoomMessageId(sessionObj.roomId, messageId, socket.id);

      io.to(sessionObj.partnerSocketId).emit('chat:message', {
        roomId: sessionObj.roomId,
        messageId,
        text: parsed.text,
        timestamp,
      });

      socket.emit('chat:message:ack', {
        roomId: sessionObj.roomId,
        clientMsgId: parsed.clientMsgId,
        messageId,
        status: 'sent',
        timestamp,
      });
    });

    safeOn(socket, 'chat:typing', (payload) => {
      if (!consumeLimit(socket, 'typing')) {
        return;
      }

      const sessionObj = requireActiveRoom(socket, payload, { silentIfNotInChat: true });
      if (!sessionObj) {
        return;
      }

      if (typeof payload.isTyping !== 'boolean') {
        emitError(socket, 'INVALID_PAYLOAD', 'isTyping must be a boolean.');
        return;
      }

      io.to(sessionObj.partnerSocketId).emit('chat:typing', {
        roomId: sessionObj.roomId,
        isTyping: payload.isTyping,
      });
    });

    safeOn(socket, 'chat:receipt', (payload) => {
      if (!consumeLimit(socket, 'receipt')) {
        return;
      }

      const sessionObj = requireActiveRoom(socket, payload, { silentIfNotInChat: true });
      if (!sessionObj) {
        return;
      }

      const parsed = validateReceipt(payload);
      if (!parsed.valid) {
        emitError(socket, 'INVALID_PAYLOAD', parsed.error);
        return;
      }

      if (!sessionStore.hasRoomMessageId(sessionObj.roomId, parsed.messageId)) {
        emitError(socket, 'INVALID_PAYLOAD', 'Unknown messageId for active room.');
        return;
      }

      io.to(sessionObj.partnerSocketId).emit('chat:receipt', {
        roomId: sessionObj.roomId,
        messageId: parsed.messageId,
        status: parsed.status,
      });
    });

    safeOn(socket, 'chat:react', (payload) => {
      if (!consumeLimit(socket, 'receipt')) {
        return;
      }

      const sessionObj = requireActiveRoom(socket, payload, { silentIfNotInChat: true });
      if (!sessionObj) {
        return;
      }

      const parsed = validateReaction(payload);
      if (!parsed.valid) {
        emitError(socket, 'INVALID_PAYLOAD', parsed.error);
        return;
      }

      if (!sessionStore.hasRoomMessageId(sessionObj.roomId, parsed.messageId)) {
        emitError(socket, 'INVALID_PAYLOAD', 'Unknown messageId for active room.');
        return;
      }

      io.to(sessionObj.partnerSocketId).emit('chat:react', {
        roomId: sessionObj.roomId,
        messageId: parsed.messageId,
        emoji: parsed.emoji,
      });
    });

    safeOn(socket, 'chat:icebreaker', (payload) => {
      if (!consumeLimit(socket, 'control')) {
        return;
      }

      const sessionObj = requireActiveRoom(socket, payload);
      if (!sessionObj) {
        return;
      }

      const room = sessionStore.rooms.get(sessionObj.roomId);
      if (!room) {
        return;
      }

      const nextPrompt = pickIcebreaker(room.sharedInterests, room.usedIcebreakerIds || []);
      room.icebreaker = nextPrompt;
      room.usedIcebreakerIds = [...(room.usedIcebreakerIds || []).slice(-15), nextPrompt.id];

      const out = { roomId: room.roomId, icebreaker: nextPrompt };
      socket.emit('chat:icebreaker', out);
      io.to(sessionObj.partnerSocketId).emit('chat:icebreaker', out);
    });

    safeOn(socket, 'chat:translate', async (payload) => {
      if (!consumeLimit(socket, 'translate')) {
        return;
      }

      const sessionObj = requireActiveRoom(socket, payload);
      if (!sessionObj) {
        return;
      }

      if (!translationService || !translationService.isConfigured()) {
        emitError(socket, 'TRANSLATION_UNAVAILABLE', 'Translation is not available right now.');
        return;
      }

      if (typeof payload.messageId !== 'string' || !sessionStore.hasRoomMessageId(sessionObj.roomId, payload.messageId.trim())) {
        emitError(socket, 'INVALID_PAYLOAD', 'Unknown messageId for active room.');
        return;
      }

      if (typeof payload.text !== 'string' || !payload.text.trim() || payload.text.length > config.maxMessageLength) {
        emitError(socket, 'INVALID_PAYLOAD', 'Invalid text for translation.');
        return;
      }

      const parsedLang = validateLanguage(payload.targetLang);
      if (!parsedLang.valid || parsedLang.language === 'any') {
        emitError(socket, 'INVALID_PAYLOAD', 'A specific target language is required.');
        return;
      }

      const partner = sessionStore.getSession(sessionObj.partnerSocketId);
      const res = await translationService.translate({
        text: payload.text.trim(),
        targetLang: parsedLang.language,
        sourceLang: (partner && partner.language) || 'auto',
      });

      if (!res.ok) {
        emitError(socket, 'TRANSLATION_UNAVAILABLE', res.error || 'Unable to translate message.');
        return;
      }

      socket.emit('chat:translated', {
        roomId: sessionObj.roomId,
        messageId: payload.messageId.trim(),
        translatedText: res.translatedText,
        targetLang: res.targetLang,
      });
    });

    safeOn(socket, 'game:start', (payload) => {
      if (!consumeLimit(socket, 'game')) {
        return;
      }
      const sessionObj = requireActiveRoom(socket, payload);
      if (!sessionObj) {
        return;
      }
      const room = sessionStore.rooms.get(sessionObj.roomId);
      if (!room) {
        return;
      }
      const created = createGame(payload.type, room.participants, socket.id);
      if (!created.ok) {
        emitError(socket, 'INVALID_PAYLOAD', created.error);
        return;
      }
      room.game = created.game;
      broadcastGameState(io, room);
    });

    safeOn(socket, 'game:move', (payload) => {
      if (!consumeLimit(socket, 'game')) {
        return;
      }
      const sessionObj = requireActiveRoom(socket, payload);
      if (!sessionObj) {
        return;
      }
      const room = sessionStore.rooms.get(sessionObj.roomId);
      if (!room || !room.game) {
        emitError(socket, 'INVALID_PAYLOAD', 'No active game in this room.');
        return;
      }
      const updated = applyGameMove(room.game, socket.id, room.participants, payload.move);
      if (!updated.ok) {
        emitError(socket, 'INVALID_PAYLOAD', updated.error);
        return;
      }
      broadcastGameState(io, room);
    });

    safeOn(socket, 'game:end', (payload) => {
      if (!consumeLimit(socket, 'game')) {
        return;
      }
      const sessionObj = requireActiveRoom(socket, payload);
      if (!sessionObj) {
        return;
      }
      const room = sessionStore.rooms.get(sessionObj.roomId);
      if (!room) {
        return;
      }
      room.game = null;
      broadcastGameState(io, room);
    });

    safeOn(socket, 'chat:skip', (payload) => {
      if (!consumeLimit(socket, 'queue')) {
        return;
      }

      const sessionObj = requireActiveRoom(socket, payload);
      if (!sessionObj) {
        return;
      }

      if (payload.requeue !== undefined && typeof payload.requeue !== 'boolean') {
        emitError(socket, 'INVALID_PAYLOAD', 'requeue must be a boolean.');
        return;
      }

      const requeue = payload.requeue === false ? false : true;
      const result = matchmaker.skipChat(socket.id, { requeue });
      if (!result) {
        emitError(socket, 'NOT_IN_CHAT', 'You are not in an active chat.');
        return;
      }

      const { ended, requeueResult } = result;
      const canReconnect = Boolean(config.reconnectOfferMs > 0 && ended.partnerSocketId && ended.peerB);
      if (canReconnect) {
        sessionStore.createReconnectOffer(ended.roomId, {
          socketA: socket.id,
          peerA: ended.peerA,
          socketB: ended.partnerSocketId,
          peerB: ended.peerB,
          sharedInterests: ended.sharedInterests,
          ttlMs: config.reconnectOfferMs,
        });
      }

      if (ended.partnerSocketId) {
        io.to(ended.partnerSocketId).emit('chat:ended', {
          roomId: ended.roomId,
          reason: 'partner_skipped',
          canReconnect,
          reconnectExpiresInMs: canReconnect ? config.reconnectOfferMs : 0,
        });
      }
      socket.emit('chat:ended', {
        roomId: ended.roomId,
        reason: 'self_skipped',
        canReconnect,
        reconnectExpiresInMs: canReconnect ? config.reconnectOfferMs : 0,
      });

      if (requeueResult) {
        emitEnqueueOutcome(socket, requeueResult);
      } else {
        scheduleStatsBroadcast();
      }
    });

    safeOn(socket, 'chat:leave', (payload) => {
      if (!consumeLimit(socket, 'control')) {
        return;
      }

      const sessionObj = requireActiveRoom(socket, payload);
      if (!sessionObj) {
        return;
      }

      const ended = matchmaker.endChat(socket.id);
      if (!ended) {
        emitError(socket, 'NOT_IN_CHAT', 'You are not in an active chat.');
        return;
      }

      const canReconnect = Boolean(config.reconnectOfferMs > 0 && ended.partnerSocketId && ended.peerB);
      if (canReconnect) {
        sessionStore.createReconnectOffer(ended.roomId, {
          socketA: socket.id,
          peerA: ended.peerA,
          socketB: ended.partnerSocketId,
          peerB: ended.peerB,
          sharedInterests: ended.sharedInterests,
          ttlMs: config.reconnectOfferMs,
        });
      }

      if (ended.partnerSocketId) {
        io.to(ended.partnerSocketId).emit('chat:ended', {
          roomId: ended.roomId,
          reason: 'partner_left',
          canReconnect,
          reconnectExpiresInMs: canReconnect ? config.reconnectOfferMs : 0,
        });
      }
      socket.emit('chat:ended', {
        roomId: ended.roomId,
        reason: 'self_left',
        canReconnect,
        reconnectExpiresInMs: canReconnect ? config.reconnectOfferMs : 0,
      });
      scheduleStatsBroadcast();
    });

    safeOn(socket, 'chat:reconnect', (payload) => {
      if (!consumeLimit(socket, 'queue')) {
        return;
      }

      const sessionObj = sessionStore.getSession(socket.id);
      if (!sessionObj || sessionObj.state === 'chatting') {
        emitError(socket, 'ALREADY_CHATTING', 'You are already in an active chat.');
        return;
      }

      const parsedRoom = isPlainObject(payload) ? validateRoomId(payload.roomId) : { valid: false, error: 'roomId must be a string.' };
      if (!parsedRoom.valid) {
        emitError(socket, 'INVALID_PAYLOAD', parsedRoom.error);
        return;
      }

      const res = sessionStore.optInReconnect(parsedRoom.roomId, socket.id, sessionObj.peerKey);
      if (!res.ok) {
        emitError(socket, 'RECONNECT_UNAVAILABLE', res.error);
        return;
      }

      if (res.status === 'waiting') {
        socket.emit('chat:reconnect:waiting', { roomId: parsedRoom.roomId });
        io.to(res.partnerSocketId).emit('chat:reconnect:requested', {
          roomId: parsedRoom.roomId,
        });
        return;
      }

      const matchResult = matchmaker.pairSocketsDirectly(
        socket.id,
        res.partnerSocketId,
        res.offer.sharedInterests
      );
      if (!matchResult) {
        emitError(socket, 'RECONNECT_UNAVAILABLE', 'Stranger is currently unavailable.');
        return;
      }

      notifyMatchFound(io, matchResult);
      scheduleStatsBroadcast();
    });

    safeOn(socket, 'moderation:block', (payload) => {
      if (!consumeLimit(socket, 'control')) {
        return;
      }

      const sessionObj = requireActiveRoom(socket, payload);
      if (!sessionObj) {
        return;
      }

      const result = moderationService.blockCurrentPartner(socket.id);
      if (!result.ok) {
        emitError(socket, 'NOT_IN_CHAT', result.error);
        return;
      }

      if (result.partnerSocketId) {
        io.to(result.partnerSocketId).emit('chat:ended', {
          roomId: result.roomId,
          reason: 'partner_left',
          canReconnect: false,
          reconnectExpiresInMs: 0,
        });
      }
      socket.emit('chat:ended', {
        roomId: result.roomId,
        reason: 'self_blocked',
        canReconnect: false,
        reconnectExpiresInMs: 0,
      });
      socket.emit('moderation:ack', { action: 'blocked' });
      scheduleStatsBroadcast();
    });

    safeOn(socket, 'moderation:report', (payload) => {
      if (!consumeLimit(socket, 'report')) {
        return;
      }

      const sessionObj = requireActiveRoom(socket, payload);
      if (!sessionObj) {
        return;
      }

      const parsed = validateReport(payload);
      if (!parsed.valid) {
        emitError(socket, 'INVALID_PAYLOAD', parsed.error);
        return;
      }

      const result = moderationService.reportCurrentPartner(socket.id, {
        reason: parsed.reason,
        details: parsed.details,
      });
      if (!result.ok) {
        emitError(socket, 'NOT_IN_CHAT', result.error);
        return;
      }

      if (result.partnerSocketId) {
        io.to(result.partnerSocketId).emit('chat:ended', {
          roomId: result.roomId,
          reason: 'partner_left',
          canReconnect: false,
          reconnectExpiresInMs: 0,
        });
      }
      socket.emit('chat:ended', {
        roomId: result.roomId,
        reason: 'self_reported',
        canReconnect: false,
        reconnectExpiresInMs: 0,
      });
      socket.emit('moderation:ack', { action: 'reported' });

      if (result.tempBanned) {
        for (const terminated of result.terminatedChats || []) {
          if (terminated.partnerSocketId) {
            io.to(terminated.partnerSocketId).emit('chat:ended', {
              roomId: terminated.roomId,
              reason: 'partner_left',
              canReconnect: false,
              reconnectExpiresInMs: 0,
            });
          }
        }
        for (const bannedSocketId of result.bannedSocketIds || []) {
          const bannedSocket = io.sockets.sockets.get(bannedSocketId);
          if (bannedSocket) {
            bannedSocket.data.forceDisconnected = true;
            emitError(
              bannedSocket,
              'TEMP_BANNED',
              'Temporarily restricted due to reports.',
              { retryAfterMs: config.tempBanMs }
            );
            bannedSocket.disconnect(true);
          }
        }
      }

      scheduleStatsBroadcast();
    });

    safeOn(socket, 'disconnect', () => {
      const currentSession = sessionStore.getSession(socket.id);

      // Hold the room briefly on unexpected mobile network drops if reconnectGraceMs > 0.
      if (
        currentSession &&
        currentSession.state === 'chatting' &&
        !socket.data.forceDisconnected &&
        config.reconnectGraceMs > 0
      ) {
        const grace = matchmaker.beginReconnectGrace(
          socket.id,
          config.reconnectGraceMs,
          ({ roomId, partnerSocketId }) => {
            if (partnerSocketId) {
              io.to(partnerSocketId).emit('chat:ended', {
                roomId,
                reason: 'partner_disconnected',
                canReconnect: false,
                reconnectExpiresInMs: 0,
              });
            }
            scheduleStatsBroadcast();
          }
        );

        if (grace.holding) {
          sessionStore.removeSession(socket.id);
          if (grace.partnerSocketId) {
            io.to(grace.partnerSocketId).emit('chat:partner_reconnecting', {
              roomId: grace.roomId,
              graceMs: config.reconnectGraceMs,
            });
          }
          scheduleStatsBroadcast();
          return;
        }
      }

      const { endedChat } = matchmaker.handleDisconnect(socket.id);
      if (endedChat && endedChat.partnerSocketId) {
        io.to(endedChat.partnerSocketId).emit('chat:ended', {
          roomId: endedChat.roomId,
          reason: 'partner_disconnected',
          canReconnect: false,
          reconnectExpiresInMs: 0,
        });
      }
      sessionStore.removeSession(socket.id);
      scheduleStatsBroadcast();
    });
  });

  return {
    notifyMatchFound: (matchResult) => {
      notifyMatchFound(io, matchResult);
      scheduleStatsBroadcast();
    },
    notifyFallbackWait: (socketId) => {
      io.to(socketId).emit('queue:fallback', {
        message: 'No exact interest match found yet; broadened search to any stranger.',
      });
    },
    cleanup: () => {
      if (statsTimer) {
        clearTimeout(statsTimer);
        statsTimer = null;
      }
    },
  };
}

module.exports = {
  registerChatHandlers,
  notifyMatchFound,
};
