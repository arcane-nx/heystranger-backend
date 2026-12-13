/**
 * Handles anonymous peer blocking, structured report logging, and threshold-based temporary bans.
 */
class ModerationService {
  /**
   * @param {{
   *   sessionStore: import('./sessionStore').SessionStore,
   *   matchmaker: import('./matchmaker').Matchmaker,
   *   config: object,
   *   onReport?: (record: object) => void
   * }} deps
   */
  constructor({ sessionStore, matchmaker, config, onReport }) {
    this.sessionStore = sessionStore;
    this.matchmaker = matchmaker;
    this.config = config;
    this.onReport = typeof onReport === 'function' ? onReport : () => {};
  }

  /**
   * Block the caller's active chat partner and end the conversation.
   *
   * @param {string} socketId
   * @param {number} [now=Date.now()]
   * @returns {{ ok: boolean, roomId?: string, partnerSocketId?: string|null, error?: string }}
   */
  blockCurrentPartner(socketId, now = Date.now()) {
    const session = this.sessionStore.getSession(socketId);
    if (!session || session.state !== 'chatting' || !session.partnerSocketId) {
      return { ok: false, error: 'You are not in an active chat.' };
    }

    const partner = this.sessionStore.getSession(session.partnerSocketId);
    if (partner && partner.peerKey !== session.peerKey) {
      this.sessionStore.addBlock(
        session.peerKey,
        partner.peerKey,
        this.config.blockTtlMs,
        now
      );
    }

    const ended = this.matchmaker.endChat(socketId);
    return {
      ok: true,
      roomId: ended ? ended.roomId : undefined,
      partnerSocketId: ended ? ended.partnerSocketId : null,
    };
  }

  /**
   * Report and block the caller's active chat partner, applying a temp ban across all of
   * the target peer's sockets if the distinct-reporter threshold is met.
   *
   * @param {string} socketId
   * @param {{ reason: string, details?: string }} reportPayload
   * @param {number} [now=Date.now()]
   * @returns {{
   *   ok: boolean,
   *   roomId?: string,
   *   partnerSocketId?: string|null,
   *   tempBanned?: boolean,
   *   reportCount?: number,
   *   bannedSocketIds?: string[],
   *   terminatedChats?: Array<{ roomId: string, partnerSocketId: string|null }>,
   *   error?: string
   * }}
   */
  reportCurrentPartner(socketId, reportPayload, now = Date.now()) {
    const session = this.sessionStore.getSession(socketId);
    if (!session || session.state !== 'chatting' || !session.partnerSocketId) {
      return { ok: false, error: 'You are not in an active chat.' };
    }

    const partner = this.sessionStore.getSession(session.partnerSocketId);
    const targetPeerKey = partner ? partner.peerKey : null;
    let reportCount = 0;
    let tempBanned = false;

    if (partner && targetPeerKey !== session.peerKey) {
      const result = this.sessionStore.recordReport(
        targetPeerKey,
        session.peerKey,
        this.config.reportWindowMs,
        now
      );
      reportCount = result.count;

      if (!result.isDuplicate) {
        this.sessionStore.adjustTrustScore(targetPeerKey, -2, now);
      }

      if (reportCount >= this.config.reportThreshold) {
        this.sessionStore.setTempBan(targetPeerKey, this.config.tempBanMs, now);
        // Clear consumed reports so the peer is not immediately re-banned after ban expiry.
        this.sessionStore.clearReports(targetPeerKey);
        tempBanned = true;
      }

      this.onReport({
        event: 'moderation:report',
        targetPeerKeyPrefix: targetPeerKey.slice(0, 12),
        reason: reportPayload && reportPayload.reason ? reportPayload.reason : 'other',
        detailsLength: reportPayload && typeof reportPayload.details === 'string'
          ? reportPayload.details.length
          : 0,
        reportCount,
        tempBanned,
        timestamp: now,
      });
    }

    const blockResult = this.blockCurrentPartner(socketId, now);
    if (!blockResult.ok) {
      return blockResult;
    }

    const bannedSocketIds = [];
    const terminatedChats = [];

    if (tempBanned && targetPeerKey) {
      const peerSockets = this.sessionStore.getSocketIdsByPeer(targetPeerKey);
      for (const peerSocketId of peerSockets) {
        bannedSocketIds.push(peerSocketId);
        const { endedChat } = this.matchmaker.handleDisconnect(peerSocketId);
        if (endedChat) {
          terminatedChats.push(endedChat);
        }
      }
    }

    return {
      ok: true,
      roomId: blockResult.roomId,
      partnerSocketId: blockResult.partnerSocketId,
      reportCount,
      tempBanned,
      bannedSocketIds,
      terminatedChats,
    };
  }
}

module.exports = { ModerationService };
