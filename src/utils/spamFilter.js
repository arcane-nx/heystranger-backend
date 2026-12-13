const crypto = require('node:crypto');

// Matches raw URLs, common chat/scam redirect domains, and obfuscated links.
const URL_LIKE_RE =
  /(?:https?:\/\/|www\.|\b(?:t\.me|telegram\.me|discord\.gg|discord\.com\/invite|wa\.me|bit\.ly|tinyurl\.com|linktr\.ee|onlyfans\.com|snapchat\.com\/add)\b|\b[a-z0-9-]{2,}\.(?:com|net|org|io|gg|me|xyz|ly|tv|co|app|link|site|online)\/\S+)/i;

// Common unsolicited solicitation spam patterns.
const SOLICITATION_SPAM_RE =
  /\b(?:add\s+my\s+(?:snap|sc|tele|telegram|ig|insta)|dm\s+me\s+on\s+(?:snap|tele|telegram|ig)|free\s+crypto|guaranteed\s+profit|whatsapp\s*\+?\d{7,})\b/i;

/**
 * Normalize a message into a lightweight fingerprint for duplicate-opener spam detection.
 *
 * @param {string} text
 * @returns {string}
 */
function fingerprintOpener(text) {
  const normalized = text
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
  return crypto.createHash('sha256').update(normalized).digest('hex').slice(0, 16);
}

/**
 * Evaluate an outgoing chat message for spam/link abuse.
 *
 * @param {{
 *   text: string,
 *   roomMessageCount: number,
 *   spamLinkMinMessages: number
 * }} params
 * @returns {{ allowed: boolean, code?: string, reason?: string }}
 */
function checkMessageSpam({ text, roomMessageCount, spamLinkMinMessages = 5 }) {
  if (SOLICITATION_SPAM_RE.test(text)) {
    return {
      allowed: false,
      code: 'SPAM_DETECTED',
      reason: 'Promotional or solicitation spam is not allowed.',
    };
  }

  if (spamLinkMinMessages > 0 && roomMessageCount < spamLinkMinMessages && URL_LIKE_RE.test(text)) {
    return {
      allowed: false,
      code: 'LINKS_RESTRICTED',
      reason: `Links are disabled for the first ${spamLinkMinMessages} messages of a chat.`,
    };
  }

  return { allowed: true };
}

module.exports = {
  checkMessageSpam,
  fingerprintOpener,
};
