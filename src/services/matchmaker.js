const crypto = require('node:crypto');
const { pickIcebreaker } = require('./icebreakers');
const { buildPartnerGeoSummary } = require('./geoService');

/**
 * Compute intersecting interest tags preserving order from the first array.
 *
 * @param {string[]} interestsA
 * @param {Set<string>} interestSetB
 * @returns {string[]}
 */
function getSharedInterests(interestsA, interestSetB) {
  const shared = [];
  for (const tag of interestsA) {
    if (interestSetB.has(tag)) {
      shared.push(tag);
    }
  }
  return shared;
}

/**
 * Interest-priority + silent trust-tier 1-on-1 matchmaking queue with indexed lookup,
 * timed random fallback, mobile reconnect grace, and mutual reconnect support.
 */
class Matchmaker {
  /**
   * @param {{
   *   sessionStore: import('./sessionStore').SessionStore,
   *   config: object,
   *   onFallbackMatch?: (matchResult: object) => void,
   *   onFallbackWait?: (socketId: string) => void
   * }} deps
   */
  constructor({ sessionStore, config, onFallbackMatch, onFallbackWait }) {
    this.sessionStore = sessionStore;
    this.config = config;
    this.onFallbackMatch = onFallbackMatch || (() => {});
    this.onFallbackWait = onFallbackWait || (() => {});
    /** @type {Map<string, object>} */
    this.queue = new Map();
    /** @type {Map<string, Set<string>>} */
    this.interestIndex = new Map();
    /** @type {Set<string>} */
    this.fallbackQueue = new Set();
    this._seq = 0;
  }

  /**
   * Add a user to the matchmaking queue or immediately pair them with an eligible waiter.
   *
   * @param {string} socketId
   * @param {string[]} [interests=[]]
   * @param {number} [now=Date.now()]
   * @returns {object}
   */
  enqueue(socketId, interests = [], now = Date.now()) {
    const session = this.sessionStore.getSession(socketId);
    if (!session) {
      return { status: 'error', code: 'SESSION_NOT_FOUND', message: 'Session not found.' };
    }

    const banRemainingMs = this.sessionStore.getTempBanRemainingMs(session.peerKey, now);
    if (banRemainingMs > 0) {
      return {
        status: 'banned',
        code: 'TEMP_BANNED',
        message: 'Temporarily restricted from matchmaking due to reports.',
        retryAfterMs: banRemainingMs,
      };
    }

    if (session.state === 'chatting') {
      return {
        status: 'already_chatting',
        code: 'ALREADY_CHATTING',
        message: 'Leave or skip your current chat before joining the queue.',
      };
    }

    if (this.queue.has(socketId)) {
      this.leaveQueue(socketId);
    }

    const normalizedInterests = [...interests];
    const interestSet = new Set(normalizedInterests);
    const immediateFallback =
      normalizedInterests.length === 0 || this.config.interestFallbackMs === 0;

    const match = this._findBestCandidate(
      session,
      normalizedInterests,
      immediateFallback,
      now
    );

    if (match) {
      return this._pairWithCandidate(session, normalizedInterests, match, now);
    }

    const entry = {
      socketId,
      seq: ++this._seq,
      interests: normalizedInterests,
      interestSet,
      enqueuedAt: now,
      fallbackReady: immediateFallback,
      fallbackTimer: null,
    };

    if (!immediateFallback) {
      entry.fallbackTimer = setTimeout(() => {
        this._handleFallbackTimeout(socketId);
      }, this.config.interestFallbackMs);
      if (typeof entry.fallbackTimer.unref === 'function') {
        entry.fallbackTimer.unref();
      }
    }

    this._addQueueEntry(entry);
    this.sessionStore.setSessionState(session, 'waiting');
    session.interests = normalizedInterests;

    return {
      status: 'waiting',
      queueSize: this.queue.size,
      interests: normalizedInterests,
      fallbackInMs: immediateFallback ? 0 : this.config.interestFallbackMs,
    };
  }

  /**
   * Pair two specific idle/waiting sockets directly (used for 30s mutual reconnect).
   */
  pairSocketsDirectly(socketIdA, socketIdB, sharedInterests = [], now = Date.now()) {
    const sessionA = this.sessionStore.getSession(socketIdA);
    const sessionB = this.sessionStore.getSession(socketIdB);
    if (!sessionA || !sessionB) {
      return null;
    }
    if (sessionA.state === 'chatting' || sessionB.state === 'chatting') {
      return null;
    }

    this.leaveQueue(socketIdA);
    this.leaveQueue(socketIdB);

    return this._createRoomBetweenSessions(
      sessionA,
      sessionB,
      sharedInterests,
      now,
      { reconnected: true }
    );
  }

  /**
   * Remove a user from the waiting queue and reset their state to idle.
   */
  leaveQueue(socketId) {
    const removed = this._removeQueueEntry(socketId);
    if (!removed) {
      return false;
    }

    const session = this.sessionStore.getSession(socketId);
    if (session && session.state === 'waiting') {
      this.sessionStore.setSessionState(session, 'idle');
    }
    return true;
  }

  /**
   * End an active chat session, reward healthy chats in trust score, and reset both to idle.
   */
  endChat(socketId, { rewardTrust = true, now = Date.now() } = {}) {
    const session = this.sessionStore.getSession(socketId);
    if (!session || session.state !== 'chatting' || !session.roomId) {
      return null;
    }

    const { roomId, partnerSocketId } = session;
    const room = this.sessionStore.rooms.get(roomId);
    this.sessionStore.clearPendingReconnectByRoom(roomId);
    this.sessionStore.rooms.delete(roomId);

    const partner = partnerSocketId ? this.sessionStore.getSession(partnerSocketId) : null;

    if (rewardTrust && room && partner && room.messageCountBySocket) {
      const countA = room.messageCountBySocket.get(socketId) || 0;
      const countB = room.messageCountBySocket.get(partnerSocketId) || 0;
      if (countA >= 3 && countB >= 3) {
        this.sessionStore.adjustTrustScore(session.peerKey, 1, now);
        this.sessionStore.adjustTrustScore(partner.peerKey, 1, now);
      }
    }

    this.sessionStore.setSessionState(session, 'idle');
    session.roomId = null;
    session.partnerSocketId = null;

    if (partner && partner.roomId === roomId) {
      this.sessionStore.setSessionState(partner, 'idle');
      partner.roomId = null;
      partner.partnerSocketId = null;
    }

    return {
      roomId,
      partnerSocketId,
      sharedInterests: room ? room.sharedInterests || [] : [],
      peerA: session.peerKey,
      peerB: partner ? partner.peerKey : null,
    };
  }

  /**
   * Skip the current partner, penalize instant rapid-skippers, record cooldown, and optionally re-queue.
   */
  skipChat(socketId, { requeue = true, now = Date.now() } = {}) {
    const session = this.sessionStore.getSession(socketId);
    if (!session || session.state !== 'chatting') {
      return null;
    }

    const room = session.roomId ? this.sessionStore.rooms.get(session.roomId) : null;
    if (room) {
      const durationMs = now - room.startedAt;
      const selfMsgCount = room.messageCountBySocket
        ? room.messageCountBySocket.get(socketId) || 0
        : 0;
      if (durationMs < 10000 && selfMsgCount < 2) {
        this.sessionStore.adjustTrustScore(session.peerKey, -2, now);
      }
    }

    const partner = session.partnerSocketId
      ? this.sessionStore.getSession(session.partnerSocketId)
      : null;

    if (partner) {
      this.sessionStore.addSkipCooldown(
        session.peerKey,
        partner.peerKey,
        this.config.skipCooldownMs,
        now
      );
    }

    const ended = this.endChat(socketId, { rewardTrust: true, now });
    if (!ended) {
      return null;
    }

    const requeueResult = requeue ? this.enqueue(socketId, session.interests, now) : null;
    return { ended, requeueResult };
  }

  /**
   * Hold an active room open during a brief mobile network drop if graceMs > 0.
   */
  beginReconnectGrace(socketId, graceMs, onExpire) {
    if (!graceMs || graceMs <= 0) {
      return { holding: false };
    }
    const session = this.sessionStore.getSession(socketId);
    if (!session || session.state !== 'chatting' || !session.roomId || !session.partnerSocketId) {
      return { holding: false };
    }

    const room = this.sessionStore.rooms.get(session.roomId);
    const partner = this.sessionStore.getSession(session.partnerSocketId);
    if (!room || !partner || room.reconnectingSocketId) {
      return { holding: false };
    }

    const roomId = session.roomId;
    const partnerSocketId = session.partnerSocketId;
    const resumeToken = session.resumeToken;
    const peerKey = session.peerKey;

    room.reconnectingSocketId = socketId;

    const timer = setTimeout(() => {
      this.sessionStore.pendingReconnects.delete(resumeToken);
      const activeRoom = this.sessionStore.rooms.get(roomId);
      if (!activeRoom) {
        return;
      }
      this.sessionStore.rooms.delete(roomId);
      const livePartner = this.sessionStore.getSession(partnerSocketId);
      if (livePartner && livePartner.roomId === roomId) {
        this.sessionStore.setSessionState(livePartner, 'idle');
        livePartner.roomId = null;
        livePartner.partnerSocketId = null;
      }
      onExpire({ roomId, partnerSocketId });
    }, graceMs);

    if (typeof timer.unref === 'function') {
      timer.unref();
    }

    this.sessionStore.setPendingReconnect(resumeToken, {
      roomId,
      oldSocketId: socketId,
      partnerSocketId,
      peerKey,
      interests: [...session.interests],
      expiresAt: Date.now() + graceMs,
      timer,
    });

    return { holding: true, roomId, partnerSocketId, resumeToken };
  }

  /**
   * Resume a disconnected user back into their held room using a valid resumeToken.
   */
  resumeReconnectingSocket(newSocketId, resumeToken, now = Date.now()) {
    const newSession = this.sessionStore.getSession(newSocketId);
    if (!newSession) {
      return null;
    }

    const pending = this.sessionStore.consumePendingReconnect(
      resumeToken,
      newSession.peerKey,
      now
    );
    if (!pending) {
      return null;
    }

    const room = this.sessionStore.rooms.get(pending.roomId);
    const partner = this.sessionStore.getSession(pending.partnerSocketId);
    if (!room || !partner || partner.roomId !== pending.roomId) {
      return null;
    }

    room.reconnectingSocketId = null;
    room.participants = room.participants.map((id) =>
      id === pending.oldSocketId ? newSocketId : id
    );

    if (room.messageCountBySocket && room.messageCountBySocket.has(pending.oldSocketId)) {
      const prevCount = room.messageCountBySocket.get(pending.oldSocketId);
      room.messageCountBySocket.delete(pending.oldSocketId);
      room.messageCountBySocket.set(newSocketId, prevCount);
    }

    if (room.game) {
      if (room.game.turnSocketId === pending.oldSocketId) {
        room.game.turnSocketId = newSocketId;
      }
      if (room.game.winnerSocketId === pending.oldSocketId) {
        room.game.winnerSocketId = newSocketId;
      }
      if (room.game.symbols && room.game.symbols[pending.oldSocketId]) {
        room.game.symbols[newSocketId] = room.game.symbols[pending.oldSocketId];
        delete room.game.symbols[pending.oldSocketId];
      }
      if (room.game.picks && room.game.picks[pending.oldSocketId]) {
        room.game.picks[newSocketId] = room.game.picks[pending.oldSocketId];
        delete room.game.picks[pending.oldSocketId];
      }
    }

    this.sessionStore.setSessionState(newSession, 'chatting');
    newSession.roomId = room.roomId;
    newSession.partnerSocketId = partner.socketId;
    newSession.interests = pending.interests;

    partner.partnerSocketId = newSocketId;

    return {
      roomId: room.roomId,
      sharedInterests: room.sharedInterests || [],
      icebreaker: room.icebreaker || null,
      partnerSocketId: partner.socketId,
      partnerGeo: buildPartnerGeoSummary(newSession.geo, partner.geo),
      room,
    };
  }

  /**
   * Clean up any waiting or chatting state when a socket disconnects immediately.
   */
  handleDisconnect(socketId) {
    const wasWaiting = this.leaveQueue(socketId);
    const endedChat = this.endChat(socketId);
    return { wasWaiting, endedChat };
  }

  /**
   * Cancel all active fallback timers and clear indexes (used during graceful shutdown).
   */
  shutdown() {
    for (const entry of this.queue.values()) {
      if (entry.fallbackTimer) {
        clearTimeout(entry.fallbackTimer);
        entry.fallbackTimer = null;
      }
    }
    this.queue.clear();
    this.interestIndex.clear();
    this.fallbackQueue.clear();
  }

  /**
   * @private
   */
  _addQueueEntry(entry) {
    this.queue.set(entry.socketId, entry);
    for (const tag of entry.interests) {
      let bucket = this.interestIndex.get(tag);
      if (!bucket) {
        bucket = new Set();
        this.interestIndex.set(tag, bucket);
      }
      bucket.add(entry.socketId);
    }
    if (entry.fallbackReady) {
      this.fallbackQueue.add(entry.socketId);
    }
  }

  /**
   * @private
   */
  _removeQueueEntry(socketId) {
    const entry = this.queue.get(socketId);
    if (!entry) {
      return null;
    }

    if (entry.fallbackTimer) {
      clearTimeout(entry.fallbackTimer);
      entry.fallbackTimer = null;
    }

    this.queue.delete(socketId);
    this.fallbackQueue.delete(socketId);

    for (const tag of entry.interests) {
      const bucket = this.interestIndex.get(tag);
      if (bucket) {
        bucket.delete(socketId);
        if (bucket.size === 0) {
          this.interestIndex.delete(tag);
        }
      }
    }

    return entry;
  }

  /**
   * @private
   */
  _handleFallbackTimeout(socketId) {
    const entry = this.queue.get(socketId);
    if (!entry) {
      return;
    }
    entry.fallbackTimer = null;
    entry.fallbackReady = true;

    const session = this.sessionStore.getSession(socketId);
    if (!session || session.state !== 'waiting') {
      this._removeQueueEntry(socketId);
      return;
    }

    const now = Date.now();
    const match = this._findBestCandidate(session, entry.interests, true, now);

    if (match) {
      this._removeQueueEntry(socketId);
      const matchResult = this._pairWithCandidate(session, entry.interests, match, now);
      this.onFallbackMatch(matchResult);
      return;
    }

    this.fallbackQueue.add(socketId);
    this.onFallbackWait(socketId);
  }

  /**
   * @private
   */
  _isCandidateEligible(callerSession, callerTier, candidateSession, now) {
    if (!candidateSession || candidateSession.state !== 'waiting') {
      return false;
    }
    if (!this.config.allowSelfMatch && candidateSession.peerKey === callerSession.peerKey) {
      return false;
    }
    const candidateTier = this.sessionStore.getTrustTier(candidateSession.peerKey, now);
    if ((callerTier === 'low') !== (candidateTier === 'low')) {
      return false;
    }
    if (
      this.sessionStore.isBlocked(callerSession.peerKey, candidateSession.peerKey, now) ||
      this.sessionStore.isRecentlySkipped(callerSession.peerKey, candidateSession.peerKey, now)
    ) {
      return false;
    }
    return true;
  }

  /**
   * Find the highest-scoring eligible candidate via inverted interest index,
   * prioritizing shared interests and high-trust peers, then FIFO fallback.
   *
   * @private
   */
  _findBestCandidate(callerSession, callerInterests, callerFallbackReady, now) {
    const callerTier = this.sessionStore.getTrustTier(callerSession.peerKey, now);

    if (callerInterests.length > 0) {
      const seenCandidates = new Set();
      let bestInterestMatch = null;

      for (const tag of callerInterests) {
        const bucket = this.interestIndex.get(tag);
        if (!bucket) {
          continue;
        }
        for (const candidateId of bucket) {
          if (candidateId === callerSession.socketId || seenCandidates.has(candidateId)) {
            continue;
          }
          seenCandidates.add(candidateId);

          const candidate = this.queue.get(candidateId);
          if (!candidate) {
            continue;
          }

          const candidateSession = this.sessionStore.getSession(candidateId);
          if (!this._isCandidateEligible(callerSession, callerTier, candidateSession, now)) {
            continue;
          }

          const shared = getSharedInterests(callerInterests, candidate.interestSet);
          if (shared.length === 0) {
            continue;
          }

          const candidateTier = this.sessionStore.getTrustTier(candidateSession.peerKey, now);
          const trustBonus = callerTier === 'high' && candidateTier === 'high' ? 1 : 0;

          if (
            !bestInterestMatch ||
            shared.length > bestInterestMatch.sharedInterests.length ||
            (shared.length === bestInterestMatch.sharedInterests.length &&
              trustBonus > bestInterestMatch.trustBonus) ||
            (shared.length === bestInterestMatch.sharedInterests.length &&
              trustBonus === bestInterestMatch.trustBonus &&
              candidate.seq < bestInterestMatch.candidate.seq)
          ) {
            bestInterestMatch = {
              candidate,
              candidateSession,
              sharedInterests: shared,
              trustBonus,
            };
          }
        }
      }

      if (bestInterestMatch) {
        return bestInterestMatch;
      }
    }

    if (callerFallbackReady) {
      let bestFallback = null;
      for (const candidateId of this.fallbackQueue) {
        if (candidateId === callerSession.socketId) {
          continue;
        }
        const candidate = this.queue.get(candidateId);
        if (!candidate || !candidate.fallbackReady) {
          continue;
        }
        const candidateSession = this.sessionStore.getSession(candidateId);
        if (!this._isCandidateEligible(callerSession, callerTier, candidateSession, now)) {
          continue;
        }
        const candidateTier = this.sessionStore.getTrustTier(candidateSession.peerKey, now);
        if (callerTier === 'high' && candidateTier === 'high') {
          return { candidate, candidateSession, sharedInterests: [] };
        }
        if (!bestFallback) {
          bestFallback = { candidate, candidateSession, sharedInterests: [] };
          if (callerTier !== 'high') {
            return bestFallback;
          }
        }
      }
      return bestFallback;
    }

    return null;
  }

  /**
   * @private
   */
  _pairWithCandidate(callerSession, callerInterests, match, now) {
    const { candidate, candidateSession, sharedInterests } = match;
    this._removeQueueEntry(candidate.socketId);
    callerSession.interests = callerInterests;
    return this._createRoomBetweenSessions(callerSession, candidateSession, sharedInterests, now);
  }

  /**
   * @private
   */
  _createRoomBetweenSessions(
    sessionA,
    sessionB,
    sharedInterests,
    now,
    { reconnected = false } = {}
  ) {
    const roomId = `room_${crypto.randomUUID()}`;
    const icebreaker = pickIcebreaker(sharedInterests);

    this.sessionStore.setSessionState(sessionA, 'chatting');
    sessionA.roomId = roomId;
    sessionA.partnerSocketId = sessionB.socketId;

    this.sessionStore.setSessionState(sessionB, 'chatting');
    sessionB.roomId = roomId;
    sessionB.partnerSocketId = sessionA.socketId;

    this.sessionStore.rooms.set(roomId, {
      roomId,
      participants: [sessionA.socketId, sessionB.socketId],
      startedAt: now,
      sharedInterests: [...sharedInterests],
      icebreaker,
      usedIcebreakerIds: [icebreaker.id],
      messageIds: new Set(),
      messageCountBySocket: new Map(),
      totalMessages: 0,
      game: null,
      reconnectingSocketId: null,
    });

    return {
      status: 'matched',
      roomId,
      matchedAt: now,
      sharedInterests,
      icebreaker,
      reconnected,
      partnerA: sessionA,
      partnerB: sessionB,
      partnerGeoForA: buildPartnerGeoSummary(sessionA.geo, sessionB.geo),
      partnerGeoForB: buildPartnerGeoSummary(sessionB.geo, sessionA.geo),
    };
  }
}

module.exports = {
  Matchmaker,
  getSharedInterests,
};
