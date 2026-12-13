const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { loadConfig } = require('../../src/config');
const { SessionStore } = require('../../src/services/sessionStore');
const { Matchmaker } = require('../../src/services/matchmaker');
const { ModerationService } = require('../../src/services/moderationService');

describe('ModerationService', () => {
  function setup() {
    const config = loadConfig({
      interestFallbackMs: 0,
      blockTtlMs: 60000,
      reportThreshold: 2,
      reportWindowMs: 60000,
      tempBanMs: 30000,
    });
    const sessionStore = new SessionStore();
    const matchmaker = new Matchmaker({ sessionStore, config });
    const auditLogs = [];
    const moderation = new ModerationService({
      sessionStore,
      matchmaker,
      config,
      onReport: (record) => auditLogs.push(record),
    });
    return { sessionStore, matchmaker, moderation, auditLogs };
  }

  it('blocks current partner, ends chat, and prevents rematching', () => {
    const { sessionStore, matchmaker, moderation } = setup();
    sessionStore.createSession('s1', 'p1');
    sessionStore.createSession('s2', 'p2');

    matchmaker.enqueue('s1', []);
    matchmaker.enqueue('s2', []);

    const result = moderation.blockCurrentPartner('s1', 1000);
    assert.equal(result.ok, true);
    assert.equal(result.partnerSocketId, 's2');
    assert.equal(sessionStore.getSession('s1').state, 'idle');
    assert.equal(sessionStore.getSession('s2').state, 'idle');
    assert.equal(sessionStore.isBlocked('p1', 'p2', 1001), true);

    matchmaker.shutdown();
  });

  it('deduplicates reporter complaints, logs reports, clears reports on ban, and terminates all target sockets', () => {
    const { sessionStore, matchmaker, moderation, auditLogs } = setup();
    sessionStore.createSession('target', 'pTarget');
    sessionStore.createSession('targetTab2', 'pTarget');
    sessionStore.createSession('bystander', 'pBystander');
    sessionStore.createSession('r1', 'pR1');
    sessionStore.createSession('r2', 'pR2');

    // Target's second tab is chatting with a bystander.
    matchmaker.enqueue('targetTab2', [], 50);
    matchmaker.enqueue('bystander', [], 51);
    assert.equal(sessionStore.getSession('targetTab2').state, 'chatting');

    // First match & report
    matchmaker.enqueue('target', [], 100);
    matchmaker.enqueue('r1', [], 101);
    const rep1 = moderation.reportCurrentPartner(
      'r1',
      { reason: 'spam', details: 'sending links' },
      200
    );
    assert.equal(rep1.ok, true);
    assert.equal(rep1.reportCount, 1);
    assert.equal(rep1.tempBanned, false);
    assert.equal(auditLogs.length, 1);
    assert.equal(auditLogs[0].reason, 'spam');
    assert.equal(auditLogs[0].detailsLength, 'sending links'.length);

    // Same reporter reconnects with new socketId but same peerKey: still count 1
    sessionStore.createSession('r1_re', 'pR1');
    sessionStore.blocksByPeer.clear();
    matchmaker.enqueue('target', [], 300);
    matchmaker.enqueue('r1_re', [], 301);
    const repDup = moderation.reportCurrentPartner('r1_re', { reason: 'spam' }, 310);
    assert.equal(repDup.reportCount, 1);
    assert.equal(repDup.tempBanned, false);

    // Second distinct reporter triggers threshold = 2
    matchmaker.enqueue('target', [], 400);
    matchmaker.enqueue('r2', [], 401);
    const rep2 = moderation.reportCurrentPartner('r2', { reason: 'harassment' }, 410);
    assert.equal(rep2.reportCount, 2);
    assert.equal(rep2.tempBanned, true);
    assert.ok(sessionStore.getTempBanRemainingMs('pTarget', 411) > 0);

    // Reports were cleared after issuing the ban (prevents instant re-ban after ban expires).
    assert.equal(sessionStore.reportsByTarget.has('pTarget'), false);

    // Target's second tab chat with bystander was also terminated.
    assert.equal(sessionStore.getSession('targetTab2').state, 'idle');
    assert.equal(sessionStore.getSession('bystander').state, 'idle');
    assert.equal(rep2.terminatedChats.length, 1);
    assert.equal(rep2.terminatedChats[0].partnerSocketId, 'bystander');
    assert.deepEqual(rep2.bannedSocketIds.sort(), ['target', 'targetTab2']);

    matchmaker.shutdown();
  });
});
