const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const {
  normalizeInterests,
  validateRoomId,
  validateChatMessage,
  validateReceipt,
  validateReport,
} = require('../../src/utils/validation');

describe('validation utilities', () => {
  it('normalizes, deduplicates, sanitizes, and caps interests', () => {
    const result = normalizeInterests(
      [' Music! ', 'music', '  Coding  ', 'AI_Agents', 'tag-4', 'tag-5', 'tag-6'],
      { maxInterests: 5, maxInterestLength: 10 }
    );

    assert.equal(result.valid, true);
    assert.deepEqual(result.interests, ['music', 'coding', 'ai_agents', 'tag-4', 'tag-5']);
  });

  it('preserves international Unicode interest tags and rejects oversized input arrays', () => {
    const unicode = normalizeInterests(['日本語', 'Música!', 'كرة القدم', 'Музыка'], {
      maxInterests: 5,
      maxInterestLength: 24,
    });
    assert.equal(unicode.valid, true);
    assert.deepEqual(unicode.interests, ['日本語', 'música', 'كرة القدم', 'музыка']);

    const huge = new Array(100).fill('!!!');
    const rejected = normalizeInterests(huge, { maxInterests: 5, maxInterestLength: 24 });
    assert.equal(rejected.valid, false);
  });

  it('truncates oversized interest tags and rejects non-arrays', () => {
    const bad = normalizeInterests('music');
    assert.equal(bad.valid, false);

    const truncated = normalizeInterests(['verylonginteresttagname'], {
      maxInterests: 5,
      maxInterestLength: 8,
    });
    assert.equal(truncated.valid, true);
    assert.deepEqual(truncated.interests, ['verylong']);
  });

  it('validates chat messages and strips control, bidi, zero-width, and excessive Zalgo marks', () => {
    const ok = validateChatMessage(
      { clientMsgId: 'c1', text: '  Hello\u0000\u0007\u202E\u200B\nworld  ' },
      100
    );
    assert.equal(ok.valid, true);
    assert.equal(ok.clientMsgId, 'c1');
    assert.equal(ok.text, 'Hello\nworld');

    const empty = validateChatMessage({ clientMsgId: 'c2', text: '   \u0000\u200B\uFEFF  ' }, 100);
    assert.equal(empty.valid, false);

    const zalgo = validateChatMessage(
      { clientMsgId: 'c2b', text: `a${'\u0301'.repeat(20)}` },
      100
    );
    assert.equal(zalgo.valid, true);
    assert.equal(zalgo.text, `a${'\u0301'.repeat(3)}`);

    const tooLong = validateChatMessage({ clientMsgId: 'c3', text: 'abcdef' }, 5);
    assert.equal(tooLong.valid, false);
  });

  it('validates roomIds', () => {
    assert.deepEqual(validateRoomId('room_123'), { valid: true, roomId: 'room_123' });
    assert.equal(validateRoomId('').valid, false);
    assert.equal(validateRoomId(null).valid, false);
    assert.equal(validateRoomId('x'.repeat(65)).valid, false);
  });

  it('validates delivery and read receipts', () => {
    assert.deepEqual(validateReceipt({ messageId: 'm1', status: 'delivered' }), {
      valid: true,
      messageId: 'm1',
      status: 'delivered',
    });
    assert.deepEqual(validateReceipt({ messageId: 'm1', status: 'read' }), {
      valid: true,
      messageId: 'm1',
      status: 'read',
    });
    assert.equal(validateReceipt({ messageId: 'm1', status: 'deleted' }).valid, false);
    assert.equal(validateReceipt({ messageId: '', status: 'read' }).valid, false);
  });

  it('validates report payloads and trims optional details', () => {
    const valid = validateReport({ reason: 'spam', details: '  repeated links \u0000 ' });
    assert.equal(valid.valid, true);
    assert.equal(valid.reason, 'spam');
    assert.equal(valid.details, 'repeated links');

    assert.equal(validateReport({ reason: 'invalid_reason' }).valid, false);
    assert.equal(validateReport(null).valid, false);
  });
});
