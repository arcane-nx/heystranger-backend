const ALLOWED_RECEIPT_STATUSES = new Set(['delivered', 'read']);
const ALLOWED_REPORT_REASONS = new Set([
  'spam',
  'harassment',
  'inappropriate',
  'other',
]);
const ALLOWED_REACTIONS = new Set(['❤️', '😂', '👍', '😮']);
const ALLOWED_LANGUAGES = new Set([
  'any',
  'en',
  'es',
  'fr',
  'de',
  'pt',
  'ar',
  'ja',
  'ko',
  'zh',
  'hi',
  'ru',
  'tr',
  'it',
  'id',
]);

// Disallowed ASCII/C1 controls (keeping \t and \n), bidi overrides/isolates, and zero-width invisibles.
const DISALLOWED_CHARS_RE =
  /[\u0000-\u0008\u000B-\u001F\u007F-\u009F\u061C\u200B-\u200F\u202A-\u202E\u2060\u2066-\u2069\uFEFF]/g;
const EXCESS_COMBINING_MARKS_RE = /\p{M}{4,}/gu;
const INTEREST_DISALLOWED_RE = /[^\p{L}\p{N} _-]/gu;

/**
 * Return true when value is a non-null plain object (not an array).
 *
 * @param {unknown} value
 * @returns {boolean}
 */
function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Remove disallowed control, bidi override, and invisible format characters,
 * and cap excessive combining diacritical marks (Zalgo mitigation).
 *
 * @param {string} value
 * @returns {string}
 */
function stripControlChars(value) {
  return value
    .replace(DISALLOWED_CHARS_RE, '')
    .replace(EXCESS_COMBINING_MARKS_RE, (marks) => Array.from(marks).slice(0, 3).join(''));
}

/**
 * Validate a room identifier supplied by a client on in-chat events.
 *
 * @param {unknown} roomId
 * @returns {{ valid: boolean, roomId?: string, error?: string }}
 */
function validateRoomId(roomId) {
  if (typeof roomId !== 'string') {
    return { valid: false, error: 'roomId must be a string.' };
  }
  const cleaned = stripControlChars(roomId).trim();
  if (!cleaned || cleaned.length > 64) {
    return { valid: false, error: 'roomId must be between 1 and 64 characters.' };
  }
  return { valid: true, roomId: cleaned };
}

/**
 * Normalize and validate an optional array of Unicode interest tags.
 * Bounds total array size and per-item length upfront to prevent regex CPU DoS.
 *
 * @param {unknown} raw
 * @param {{ maxInterests?: number, maxInterestLength?: number }} [limits]
 * @returns {{ valid: boolean, interests?: string[], error?: string }}
 */
function normalizeInterests(raw, { maxInterests = 5, maxInterestLength = 24 } = {}) {
  if (raw === undefined || raw === null) {
    return { valid: true, interests: [] };
  }
  if (!Array.isArray(raw)) {
    return { valid: false, error: 'Interests must be an array of strings.' };
  }

  const maxRawItems = Math.max(maxInterests * 4, 20);
  if (raw.length > maxRawItems) {
    return {
      valid: false,
      error: `Too many interest entries (maximum ${maxRawItems} accepted).`,
    };
  }

  const maxRawEntryLen = maxInterestLength * 4;
  const seen = new Set();
  const normalized = [];

  for (const entry of raw) {
    if (typeof entry !== 'string') {
      return { valid: false, error: 'Each interest tag must be a string.' };
    }
    const bounded = entry.length > maxRawEntryLen ? entry.slice(0, maxRawEntryLen) : entry;
    const cleaned = stripControlChars(bounded)
      .normalize('NFKC')
      .toLowerCase()
      .replace(INTEREST_DISALLOWED_RE, '')
      .replace(/\s+/g, ' ')
      .trim();

    const truncated = Array.from(cleaned).slice(0, maxInterestLength).join('').trim();

    if (!truncated || seen.has(truncated)) {
      continue;
    }

    seen.add(truncated);
    normalized.push(truncated);

    if (normalized.length >= maxInterests) {
      break;
    }
  }

  return { valid: true, interests: normalized };
}

/**
 * Validate an incoming chat message payload.
 *
 * @param {unknown} payload
 * @param {number} [maxLength=1000]
 * @returns {{ valid: boolean, clientMsgId?: string, text?: string, error?: string }}
 */
function validateChatMessage(payload, maxLength = 1000) {
  if (!isPlainObject(payload)) {
    return { valid: false, error: 'Invalid message payload.' };
  }

  if (typeof payload.clientMsgId !== 'string') {
    return { valid: false, error: 'clientMsgId must be a string.' };
  }
  const clientMsgId = stripControlChars(payload.clientMsgId).trim();
  if (!clientMsgId || clientMsgId.length > 64) {
    return {
      valid: false,
      error: 'clientMsgId must be between 1 and 64 characters.',
    };
  }

  if (typeof payload.text !== 'string') {
    return { valid: false, error: 'Message text must be a string.' };
  }

  const text = stripControlChars(payload.text).trim();
  if (!text) {
    return { valid: false, error: 'Message text cannot be empty.' };
  }
  if (text.length > maxLength) {
    return {
      valid: false,
      error: `Message text exceeds maximum length of ${maxLength} characters.`,
    };
  }

  return { valid: true, clientMsgId, text };
}

/**
 * Validate a delivery or read receipt payload.
 *
 * @param {unknown} payload
 * @returns {{ valid: boolean, messageId?: string, status?: string, error?: string }}
 */
function validateReceipt(payload) {
  if (!isPlainObject(payload)) {
    return { valid: false, error: 'Invalid receipt payload.' };
  }

  if (typeof payload.messageId !== 'string') {
    return { valid: false, error: 'messageId must be a string.' };
  }
  const messageId = stripControlChars(payload.messageId).trim();
  if (!messageId || messageId.length > 64) {
    return {
      valid: false,
      error: 'messageId must be between 1 and 64 characters.',
    };
  }

  if (typeof payload.status !== 'string' || !ALLOWED_RECEIPT_STATUSES.has(payload.status)) {
    return {
      valid: false,
      error: 'Receipt status must be "delivered" or "read".',
    };
  }

  return { valid: true, messageId, status: payload.status };
}

/**
 * Validate a peer report payload.
 *
 * @param {unknown} payload
 * @returns {{ valid: boolean, reason?: string, details?: string, error?: string }}
 */
function validateReport(payload) {
  if (!isPlainObject(payload)) {
    return { valid: false, error: 'Invalid report payload.' };
  }

  if (typeof payload.reason !== 'string' || !ALLOWED_REPORT_REASONS.has(payload.reason)) {
    return {
      valid: false,
      error: 'Report reason must be one of: spam, harassment, inappropriate, other.',
    };
  }

  let details = '';
  if (payload.details !== undefined && payload.details !== null) {
    if (typeof payload.details !== 'string') {
      return { valid: false, error: 'Report details must be a string.' };
    }
    details = stripControlChars(payload.details).trim().slice(0, 300);
  }

  return { valid: true, reason: payload.reason, details };
}

/**
 * Normalize and validate an optional preferred language code.
 *
 * @param {unknown} raw
 * @returns {{ valid: boolean, language?: string, error?: string }}
 */
function validateLanguage(raw) {
  if (raw === undefined || raw === null || raw === '') {
    return { valid: true, language: 'any' };
  }
  if (typeof raw !== 'string') {
    return { valid: false, error: 'Language must be a string.' };
  }
  const primary = raw.trim().toLowerCase().split(/[-_]/)[0];
  if (!ALLOWED_LANGUAGES.has(primary)) {
    return { valid: true, language: 'any' };
  }
  return { valid: true, language: primary };
}

/**
 * Validate a 1-tap message reaction payload.
 *
 * @param {unknown} payload
 * @returns {{ valid: boolean, messageId?: string, emoji?: string, error?: string }}
 */
function validateReaction(payload) {
  if (!isPlainObject(payload)) {
    return { valid: false, error: 'Invalid reaction payload.' };
  }
  if (typeof payload.messageId !== 'string') {
    return { valid: false, error: 'messageId must be a string.' };
  }
  const messageId = stripControlChars(payload.messageId).trim();
  if (!messageId || messageId.length > 64) {
    return { valid: false, error: 'messageId must be between 1 and 64 characters.' };
  }
  if (typeof payload.emoji !== 'string' || !ALLOWED_REACTIONS.has(payload.emoji)) {
    return { valid: false, error: 'Unsupported reaction emoji.' };
  }
  return { valid: true, messageId, emoji: payload.emoji };
}

module.exports = {
  ALLOWED_RECEIPT_STATUSES,
  ALLOWED_REPORT_REASONS,
  ALLOWED_REACTIONS,
  ALLOWED_LANGUAGES,
  isPlainObject,
  stripControlChars,
  validateRoomId,
  validateLanguage,
  validateReaction,
  normalizeInterests,
  validateChatMessage,
  validateReceipt,
  validateReport,
};
