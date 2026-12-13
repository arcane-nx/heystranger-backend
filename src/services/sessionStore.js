const crypto = require('node:crypto');
const net = require('node:net');

/**
 * Expand a valid IPv6 address into 8 zero-padded 4-hex-char groups.
 *
 * @param {string} ip
 * @returns {string|null}
 */
function canonicalizeIpv6(ip) {
  const withoutZone = ip.split('%')[0].toLowerCase();
  if (!net.isIPv6(withoutZone)) {
    return null;
  }

  let working = withoutZone;
  const lastColon = working.lastIndexOf(':');
  const tail = working.slice(lastColon + 1);
  if (tail.includes('.') && net.isIPv4(tail)) {
    const octets = tail.split('.').map(Number);
    const high = ((octets[0] << 8) | octets[1]).toString(16);
    const low = ((octets[2] << 8) | octets[3]).toString(16);
    working = `${working.slice(0, lastColon + 1)}${high}:${low}`;
  }

  const halves = working.split('::');
  if (halves.length > 2) {
    return null;
  }

  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const missing = 8 - (left.length + right.length);
  if (halves.length === 1 && missing !== 0) {
    return null;
  }
  if (missing < 0) {
    return null;
  }

  const full = [...left, ...new Array(missing).fill('0'), ...right];
  if (full.length !== 8) {
    return null;
  }

  return full.map((group) => group.padStart(4, '0')).join(':');
}

/**
 * Normalize and validate an IP address string (stripping IPv6-mapped IPv4 prefixes and zone IDs).
 * Returns null when the input is missing or not a valid IPv4/IPv6 literal.
 *
 * @param {string|undefined|null} ip
 * @returns {string|null}
 */
function normalizeIp(ip) {
  if (typeof ip !== 'string') {
    return null;
  }
  const trimmed = ip.trim();
  if (!trimmed) {
    return null;
  }

  const lower = trimmed.toLowerCase();
  if (lower.startsWith('::ffff:')) {
    const mapped = lower.slice(7);
    if (net.isIPv4(mapped)) {
      return mapped;
    }
  }

  if (net.isIPv4(trimmed)) {
    return trimmed;
  }

  const withoutZone = lower.split('%')[0];
  if (net.isIPv6(withoutZone)) {
    const expanded = canonicalizeIpv6(withoutZone);
    if (!expanded) {
      return null;
    }
    if (expanded.startsWith('0000:0000:0000:0000:0000:ffff:')) {
      const parts = expanded.split(':');
      const hi = parseInt(parts[6], 16);
      const lo = parseInt(parts[7], 16);
      return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
    }
    return expanded;
  }

  return null;
}

/**
 * Resolve trust proxy hop count from boolean or integer.
 *
 * @param {boolean|number} [trustProxy=0]
 * @returns {number}
 */
function resolveProxyHops(trustProxy = 0) {
  if (trustProxy === true) {
    return 1;
  }
  if (typeof trustProxy === 'number' && Number.isInteger(trustProxy) && trustProxy > 0) {
    return trustProxy;
  }
  return 0;
}

/**
 * Extract client IP from headers + socket address by walking trusted proxy hops from the RIGHT.
 * Prevents clients from spoofing the leftmost X-Forwarded-For entry.
 *
 * @param {object|undefined} headers
 * @param {string|undefined} remoteAddress
 * @param {boolean|number} [trustProxy=0]
 * @returns {string|null}
 */
function extractIpFromHeadersAndAddress(headers, remoteAddress, trustProxy = 0) {
  const hops = resolveProxyHops(trustProxy);
  if (hops > 0 && headers) {
    const rawHeader = headers['x-forwarded-for'];
    const forwarded = Array.isArray(rawHeader) ? rawHeader.join(',') : rawHeader;
    if (typeof forwarded === 'string' && forwarded.trim()) {
      const parts = forwarded
        .split(',')
        .map((item) => item.trim())
        .filter(Boolean);
      if (parts.length > 0) {
        const targetIndex = Math.max(0, parts.length - hops);
        const candidate = normalizeIp(parts[targetIndex]);
        if (candidate) {
          return candidate;
        }
      }
    }
  }
  return normalizeIp(remoteAddress);
}

/**
 * Extract client IP from a Socket.IO handshake.
 *
 * @param {object} handshake
 * @param {boolean|number} [trustProxy=0]
 * @returns {string|null}
 */
function extractClientIp(handshake, trustProxy = 0) {
  if (!handshake) {
    return null;
  }
  return extractIpFromHeadersAndAddress(handshake.headers, handshake.address, trustProxy);
}

/**
 * Extract client IP from an Express/HTTP request.
 *
 * @param {import('node:http').IncomingMessage} req
 * @param {boolean|number} [trustProxy=0]
 * @returns {string|null}
 */
function extractHttpClientIp(req, trustProxy = 0) {
  if (!req) {
    return null;
  }
  return extractIpFromHeadersAndAddress(
    req.headers,
    req.socket && req.socket.remoteAddress,
    trustProxy
  );
}

/**
 * Remove expired entries from a Map<key, expiresAt>.
 *
 * @param {Map<string, number>} map
 * @param {number} now
 */
function pruneExpiredMap(map, now) {
  for (const [key, expiresAt] of map.entries()) {
    if (expiresAt <= now) {
      map.delete(key);
    }
  }
}

/**
 * Remove expired object entries ({ expiresAt }) from a Map.
 *
 * @param {Map<string, { expiresAt: number }>} map
 * @param {number} now
 */
function pruneExpiredObjectMap(map, now) {
  for (const [key, entry] of map.entries()) {
    if (!entry || entry.expiresAt <= now) {
      map.delete(key);
    }
  }
}

/**
 * Enforce an upper bound on a Map by evicting oldest-inserted keys.
 *
 * @param {Map<string, unknown>} map
 * @param {number} maxEntries
 */
function enforceMapCap(map, maxEntries) {
  while (map.size > maxEntries) {
    const oldestKey = map.keys().next().value;
    if (oldestKey === undefined) {
      break;
    }
    map.delete(oldestKey);
  }
}

const IPV6_LOOPBACK = '0000:0000:0000:0000:0000:0000:0000:0001';
const TRUST_SCORE_TTL_MS = 2 * 60 * 60 * 1000;
const OPENER_TRACK_TTL_MS = 5 * 60 * 1000;

/**
 * Ephemeral, bounded in-memory store for anonymous chat sessions, rooms, trust scores,
 * reconnect windows, blocks, and bans.
 */
class SessionStore {
  /**
   * @param {{ maxTrackedPeers?: number, maxRecentMessagesPerRoom?: number }} [options]
   */
  constructor({ maxTrackedPeers = 100000, maxRecentMessagesPerRoom = 200 } = {}) {
    this.bootSalt = crypto.randomBytes(32);
    this.maxTrackedPeers = maxTrackedPeers;
    this.maxRecentMessagesPerRoom = maxRecentMessagesPerRoom;

    /** @type {Map<string, object>} */
    this.sessions = new Map();
    /** @type {Map<string, Set<string>>} */
    this.peerSockets = new Map();
    /** @type {Map<string, number>} */
    this.pendingConnections = new Map();
    /** @type {Map<string, object>} */
    this.rooms = new Map();
    /** @type {Map<string, Map<string, number>>} */
    this.blocksByPeer = new Map();
    /** @type {Map<string, Map<string, number>>} */
    this.skipCooldowns = new Map();
    /** @type {Map<string, number>} */
    this.tempBans = new Map();
    /** @type {Map<string, Map<string, number>>} */
    this.reportsByTarget = new Map();
    /** @type {Map<string, { score: number, expiresAt: number }>} */
    this.trustScores = new Map();
    /** @type {Map<string, { hash: string, count: number, expiresAt: number }>} */
    this.recentOpeners = new Map();
    /** @type {Map<string, object>} */
    this.pendingReconnects = new Map();
    /** @type {Map<string, object>} */
    this.reconnectOffers = new Map();

    this.waitingCount = 0;
    this._cleanupTimer = null;
  }

  /**
   * Start periodic TTL cleanup so expired state cannot leak RAM.
   *
   * @param {number} intervalMs
   */
  startCleanup(intervalMs) {
    this.stopCleanup();
    if (!intervalMs || intervalMs <= 0) {
      return;
    }
    this._cleanupTimer = setInterval(() => {
      this.pruneAll(Date.now());
    }, intervalMs);
    if (typeof this._cleanupTimer.unref === 'function') {
      this._cleanupTimer.unref();
    }
  }

  /**
   * Stop the periodic cleanup timer and cancel any pending reconnect grace timers.
   */
  stopCleanup() {
    if (this._cleanupTimer) {
      clearInterval(this._cleanupTimer);
      this._cleanupTimer = null;
    }
    for (const entry of this.pendingReconnects.values()) {
      if (entry && entry.timer) {
        clearTimeout(entry.timer);
      }
    }
    this.pendingReconnects.clear();
  }

  /**
   * Sweep all TTL-backed maps and remove empty outer buckets.
   *
   * @param {number} [now=Date.now()]
   */
  pruneAll(now = Date.now()) {
    pruneExpiredMap(this.tempBans, now);
    pruneExpiredObjectMap(this.trustScores, now);
    pruneExpiredObjectMap(this.recentOpeners, now);
    pruneExpiredObjectMap(this.reconnectOffers, now);

    for (const nestedMap of [this.blocksByPeer, this.skipCooldowns, this.reportsByTarget]) {
      for (const [ownerKey, inner] of nestedMap.entries()) {
        pruneExpiredMap(inner, now);
        if (inner.size === 0) {
          nestedMap.delete(ownerKey);
        }
      }
    }
  }

  /**
   * Compute an ephemeral, non-persistent key for an IP address.
   * Non-loopback IPv6 addresses are grouped by /64 prefix to limit privacy-address rotation evasion.
   *
   * @param {string} ip
   * @returns {string}
   */
  derivePeerKey(ip) {
    const normalized = normalizeIp(ip);
    if (!normalized) {
      throw new Error('Cannot derive peerKey from invalid IP address.');
    }

    let keyInput = normalized;
    if (normalized.includes(':') && normalized !== IPV6_LOOPBACK) {
      keyInput = `${normalized.split(':').slice(0, 4).join(':')}::/64`;
    }

    return crypto
      .createHmac('sha256', this.bootSalt)
      .update(keyInput)
      .digest('hex');
  }

  /**
   * Count total active plus pending connections globally for load shedding.
   *
   * @returns {number}
   */
  getTotalConnectionCount() {
    let pendingTotal = 0;
    for (const count of this.pendingConnections.values()) {
      pendingTotal += count;
    }
    return this.sessions.size + pendingTotal;
  }

  /**
   * Count active plus in-flight handshake socket connections for a peerKey.
   *
   * @param {string} peerKey
   * @returns {number}
   */
  getConnectionCount(peerKey) {
    const sockets = this.peerSockets.get(peerKey);
    const active = sockets ? sockets.size : 0;
    const pending = this.pendingConnections.get(peerKey) || 0;
    return active + pending;
  }

  /**
   * Atomically reserve a connection slot during Socket.IO middleware to prevent concurrent handshake races.
   *
   * @param {string} peerKey
   * @param {number} maxConnections
   * @returns {boolean}
   */
  reserveConnectionSlot(peerKey, maxConnections) {
    if (this.getConnectionCount(peerKey) >= maxConnections) {
      return false;
    }
    const current = this.pendingConnections.get(peerKey) || 0;
    this.pendingConnections.set(peerKey, current + 1);
    return true;
  }

  /**
   * Release a previously reserved pending connection slot.
   *
   * @param {string} peerKey
   */
  releaseConnectionSlot(peerKey) {
    const current = this.pendingConnections.get(peerKey) || 0;
    if (current <= 1) {
      this.pendingConnections.delete(peerKey);
    } else {
      this.pendingConnections.set(peerKey, current - 1);
    }
  }

  /**
   * Return all active socket IDs currently associated with a peerKey.
   *
   * @param {string} peerKey
   * @returns {string[]}
   */
  getSocketIdsByPeer(peerKey) {
    const sockets = this.peerSockets.get(peerKey);
    return sockets ? Array.from(sockets) : [];
  }

  /**
   * Create and register a new anonymous session for a connected socket.
   *
   * @param {string} socketId
   * @param {string} peerKey
   * @param {number} [now=Date.now()]
   * @param {{ consumePendingSlot?: boolean, geo?: object|null }} [options]
   * @returns {object}
   */
  createSession(
    socketId,
    peerKey,
    now = Date.now(),
    { consumePendingSlot = false, geo = null } = {}
  ) {
    if (consumePendingSlot) {
      this.releaseConnectionSlot(peerKey);
    }

    const session = {
      socketId,
      peerKey,
      resumeToken: crypto.randomBytes(24).toString('hex'),
      state: 'idle',
      roomId: null,
      partnerSocketId: null,
      interests: [],
      language: 'any',
      geo,
      connectedAt: now,
    };

    this.sessions.set(socketId, session);

    let sockets = this.peerSockets.get(peerKey);
    if (!sockets) {
      sockets = new Set();
      this.peerSockets.set(peerKey, sockets);
    }
    sockets.add(socketId);

    return session;
  }

  /**
   * Transition a session's state while maintaining O(1) waitingCount accuracy.
   *
   * @param {object} session
   * @param {'idle'|'waiting'|'chatting'} nextState
   */
  setSessionState(session, nextState) {
    if (!session || session.state === nextState) {
      return;
    }
    if (session.state === 'waiting') {
      this.waitingCount = Math.max(0, this.waitingCount - 1);
    }
    if (nextState === 'waiting') {
      this.waitingCount += 1;
    }
    session.state = nextState;
  }

  /**
   * Retrieve an active session by socket ID.
   *
   * @param {string} socketId
   * @returns {object|undefined}
   */
  getSession(socketId) {
    return this.sessions.get(socketId);
  }

  /**
   * Remove a session on disconnect and clean up peer socket tracking.
   *
   * @param {string} socketId
   * @returns {object|undefined}
   */
  removeSession(socketId) {
    const session = this.sessions.get(socketId);
    if (!session) {
      return undefined;
    }

    if (session.state === 'waiting') {
      this.waitingCount = Math.max(0, this.waitingCount - 1);
    }

    this.sessions.delete(socketId);

    const sockets = this.peerSockets.get(session.peerKey);
    if (sockets) {
      sockets.delete(socketId);
      if (sockets.size === 0) {
        this.peerSockets.delete(session.peerKey);
      }
    }

    return session;
  }

  /**
   * Record a message ID sent within an active room (bounded FIFO set) for receipt/translation validation.
   * Also tracks per-socket message count for spam/trust scoring.
   *
   * @param {string} roomId
   * @param {string} messageId
   * @param {string} [senderSocketId]
   */
  addRoomMessageId(roomId, messageId, senderSocketId) {
    const room = this.rooms.get(roomId);
    if (!room) {
      return;
    }
    if (!room.messageIds) {
      room.messageIds = new Set();
    }
    room.messageIds.add(messageId);
    while (room.messageIds.size > this.maxRecentMessagesPerRoom) {
      const oldest = room.messageIds.values().next().value;
      room.messageIds.delete(oldest);
    }
    room.totalMessages = (room.totalMessages || 0) + 1;
    if (senderSocketId) {
      if (!room.messageCountBySocket) {
        room.messageCountBySocket = new Map();
      }
      room.messageCountBySocket.set(
        senderSocketId,
        (room.messageCountBySocket.get(senderSocketId) || 0) + 1
      );
    }
  }

  /**
   * Check whether a message ID was genuinely emitted in the specified active room.
   *
   * @param {string} roomId
   * @param {string} messageId
   * @returns {boolean}
   */
  hasRoomMessageId(roomId, messageId) {
    const room = this.rooms.get(roomId);
    return Boolean(room && room.messageIds && room.messageIds.has(messageId));
  }

  /**
   * Return ephemeral trust score for a peerKey (defaults to 0).
   *
   * @param {string} peerKey
   * @param {number} [now=Date.now()]
   * @returns {number}
   */
  getTrustScore(peerKey, now = Date.now()) {
    const entry = this.trustScores.get(peerKey);
    if (!entry) {
      return 0;
    }
    if (entry.expiresAt <= now) {
      this.trustScores.delete(peerKey);
      return 0;
    }
    return entry.score;
  }

  /**
   * Adjust ephemeral trust score clamped to [-10, +20].
   *
   * @param {string} peerKey
   * @param {number} delta
   * @param {number} [now=Date.now()]
   * @returns {number}
   */
  adjustTrustScore(peerKey, delta, now = Date.now()) {
    const current = this.getTrustScore(peerKey, now);
    const next = Math.max(-10, Math.min(20, current + delta));
    this.trustScores.set(peerKey, { score: next, expiresAt: now + TRUST_SCORE_TTL_MS });
    enforceMapCap(this.trustScores, this.maxTrackedPeers);
    return next;
  }

  /**
   * Classify peer into silent matchmaking trust tier.
   *
   * @param {string} peerKey
   * @param {number} [now=Date.now()]
   * @returns {'low'|'standard'|'high'}
   */
  getTrustTier(peerKey, now = Date.now()) {
    const score = this.getTrustScore(peerKey, now);
    if (score <= -4) {
      return 'low';
    }
    if (score >= 3) {
      return 'high';
    }
    return 'standard';
  }

  /**
   * Track consecutive identical opening messages across rooms to catch copy-paste bots.
   *
   * @param {string} peerKey
   * @param {string} hash
   * @param {number} [now=Date.now()]
   * @returns {number} consecutive count
   */
  recordOpenerFingerprint(peerKey, hash, now = Date.now()) {
    const existing = this.recentOpeners.get(peerKey);
    if (existing && existing.expiresAt > now && existing.hash === hash) {
      existing.count += 1;
      existing.expiresAt = now + OPENER_TRACK_TTL_MS;
      return existing.count;
    }
    this.recentOpeners.set(peerKey, {
      hash,
      count: 1,
      expiresAt: now + OPENER_TRACK_TTL_MS,
    });
    enforceMapCap(this.recentOpeners, this.maxTrackedPeers);
    return 1;
  }

  /**
   * Store a pending mobile-reconnect grace entry keyed by resumeToken.
   *
   * @param {string} resumeToken
   * @param {object} entry
   */
  setPendingReconnect(resumeToken, entry) {
    this.pendingReconnects.set(resumeToken, entry);
  }

  /**
   * Consume a valid pending reconnect entry matching both resumeToken and peerKey.
   *
   * @param {string} resumeToken
   * @param {string} peerKey
   * @param {number} [now=Date.now()]
   * @returns {object|null}
   */
  consumePendingReconnect(resumeToken, peerKey, now = Date.now()) {
    if (typeof resumeToken !== 'string' || !resumeToken) {
      return null;
    }
    const entry = this.pendingReconnects.get(resumeToken);
    if (!entry) {
      return null;
    }
    if (entry.peerKey !== peerKey || entry.expiresAt <= now) {
      return null;
    }
    if (entry.timer) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
    this.pendingReconnects.delete(resumeToken);
    return entry;
  }

  /**
   * Remove any pending reconnect grace entry associated with a roomId.
   *
   * @param {string} roomId
   */
  clearPendingReconnectByRoom(roomId) {
    for (const [token, entry] of this.pendingReconnects.entries()) {
      if (entry && entry.roomId === roomId) {
        if (entry.timer) {
          clearTimeout(entry.timer);
        }
        this.pendingReconnects.delete(token);
      }
    }
  }

  /**
   * Create a short-lived mutual reconnect offer after a non-abusive chat ends.
   *
   * @param {string} roomId
   * @param {{
   *   socketA: string,
   *   peerA: string,
   *   socketB: string,
   *   peerB: string,
   *   sharedInterests: string[],
   *   ttlMs: number
   * }} offerData
   * @param {number} [now=Date.now()]
   */
  createReconnectOffer(roomId, { socketA, peerA, socketB, peerB, sharedInterests, ttlMs }, now = Date.now()) {
    if (!ttlMs || ttlMs <= 0 || !socketA || !socketB) {
      return;
    }
    this.reconnectOffers.set(roomId, {
      roomId,
      socketA,
      peerA,
      socketB,
      peerB,
      sharedInterests: [...(sharedInterests || [])],
      optedIn: new Set(),
      expiresAt: now + ttlMs,
    });
    enforceMapCap(this.reconnectOffers, this.maxTrackedPeers);
  }

  /**
   * Opt in to a mutual reconnect offer for a recently ended room.
   *
   * @param {string} roomId
   * @param {string} socketId
   * @param {string} peerKey
   * @param {number} [now=Date.now()]
   * @returns {{ ok: boolean, status?: 'waiting'|'ready', partnerSocketId?: string, offer?: object, error?: string }}
   */
  optInReconnect(roomId, socketId, peerKey, now = Date.now()) {
    const offer = this.reconnectOffers.get(roomId);
    if (!offer || offer.expiresAt <= now) {
      this.reconnectOffers.delete(roomId);
      return { ok: false, error: 'Reconnect window has expired.' };
    }

    const isA = offer.socketA === socketId && offer.peerA === peerKey;
    const isB = offer.socketB === socketId && offer.peerB === peerKey;
    if (!isA && !isB) {
      return { ok: false, error: 'You are not part of that chat.' };
    }

    if (this.isBlocked(offer.peerA, offer.peerB, now)) {
      this.reconnectOffers.delete(roomId);
      return { ok: false, error: 'Reconnect is not available.' };
    }

    const partnerSocketId = isA ? offer.socketB : offer.socketA;
    if (!this.sessions.has(partnerSocketId)) {
      this.reconnectOffers.delete(roomId);
      return { ok: false, error: 'Stranger is no longer online.' };
    }

    offer.optedIn.add(socketId);
    if (offer.optedIn.has(offer.socketA) && offer.optedIn.has(offer.socketB)) {
      this.reconnectOffers.delete(roomId);
      return { ok: true, status: 'ready', partnerSocketId, offer };
    }

    return { ok: true, status: 'waiting', partnerSocketId, offer };
  }

  /**
   * Record an ephemeral directional block from blockerPeerKey to targetPeerKey.
   */
  addBlock(blockerPeerKey, targetPeerKey, ttlMs, now = Date.now()) {
    if (ttlMs <= 0 || blockerPeerKey === targetPeerKey) {
      return;
    }
    let blockedMap = this.blocksByPeer.get(blockerPeerKey);
    if (!blockedMap) {
      blockedMap = new Map();
      this.blocksByPeer.set(blockerPeerKey, blockedMap);
    }
    pruneExpiredMap(blockedMap, now);
    blockedMap.set(targetPeerKey, now + ttlMs);
    enforceMapCap(blockedMap, 500);
    enforceMapCap(this.blocksByPeer, this.maxTrackedPeers);
  }

  /**
   * Return true if either peer currently has an active block against the other.
   */
  isBlocked(peerKeyA, peerKeyB, now = Date.now()) {
    return (
      this._hasActiveEntry(this.blocksByPeer, peerKeyA, peerKeyB, now) ||
      this._hasActiveEntry(this.blocksByPeer, peerKeyB, peerKeyA, now)
    );
  }

  /**
   * Record a short skip cooldown so two users who just skipped are not immediately re-paired.
   */
  addSkipCooldown(peerKeyA, peerKeyB, ttlMs, now = Date.now()) {
    if (ttlMs <= 0 || peerKeyA === peerKeyB) {
      return;
    }
    let cooldownMap = this.skipCooldowns.get(peerKeyA);
    if (!cooldownMap) {
      cooldownMap = new Map();
      this.skipCooldowns.set(peerKeyA, cooldownMap);
    }
    pruneExpiredMap(cooldownMap, now);
    cooldownMap.set(peerKeyB, now + ttlMs);
    enforceMapCap(cooldownMap, 200);
    enforceMapCap(this.skipCooldowns, this.maxTrackedPeers);
  }

  /**
   * Return true if either peer is in a recent skip cooldown with the other.
   */
  isRecentlySkipped(peerKeyA, peerKeyB, now = Date.now()) {
    return (
      this._hasActiveEntry(this.skipCooldowns, peerKeyA, peerKeyB, now) ||
      this._hasActiveEntry(this.skipCooldowns, peerKeyB, peerKeyA, now)
    );
  }

  /**
   * Record a distinct-reporter complaint against targetPeerKey and return active count.
   */
  recordReport(targetPeerKey, reporterPeerKey, windowMs, now = Date.now()) {
    if (targetPeerKey === reporterPeerKey) {
      return { count: 0, isDuplicate: true };
    }
    let targetReports = this.reportsByTarget.get(targetPeerKey);
    if (!targetReports) {
      targetReports = new Map();
      this.reportsByTarget.set(targetPeerKey, targetReports);
    }

    pruneExpiredMap(targetReports, now);

    const isDuplicate = targetReports.has(reporterPeerKey);
    targetReports.set(reporterPeerKey, now + windowMs);
    enforceMapCap(targetReports, 200);
    enforceMapCap(this.reportsByTarget, this.maxTrackedPeers);

    return { count: targetReports.size, isDuplicate };
  }

  /**
   * Clear accumulated reports for a target peer.
   */
  clearReports(targetPeerKey) {
    this.reportsByTarget.delete(targetPeerKey);
  }

  /**
   * Apply a temporary matchmaking/connection ban to a peerKey.
   */
  setTempBan(peerKey, durationMs, now = Date.now()) {
    if (durationMs <= 0) {
      return;
    }
    this.tempBans.set(peerKey, now + durationMs);
    enforceMapCap(this.tempBans, this.maxTrackedPeers);
  }

  /**
   * Return remaining ban milliseconds if peerKey is temporarily banned, or 0.
   */
  getTempBanRemainingMs(peerKey, now = Date.now()) {
    const expiresAt = this.tempBans.get(peerKey);
    if (!expiresAt) {
      return 0;
    }
    if (expiresAt <= now) {
      this.tempBans.delete(peerKey);
      return 0;
    }
    return expiresAt - now;
  }

  /**
   * Return sanitized public metrics in O(1) without any user identifiers.
   */
  getPublicStats() {
    return {
      onlineCount: this.sessions.size,
      waitingCount: this.waitingCount,
      activeChatsCount: this.rooms.size,
    };
  }

  /**
   * @private
   */
  _hasActiveEntry(nestedMap, ownerKey, targetKey, now) {
    const inner = nestedMap.get(ownerKey);
    if (!inner) {
      return false;
    }
    const expiresAt = inner.get(targetKey);
    if (!expiresAt) {
      return false;
    }
    if (expiresAt <= now) {
      inner.delete(targetKey);
      if (inner.size === 0) {
        nestedMap.delete(ownerKey);
      }
      return false;
    }
    return true;
  }
}

module.exports = {
  SessionStore,
  extractClientIp,
  extractHttpClientIp,
  normalizeIp,
  canonicalizeIpv6,
};
