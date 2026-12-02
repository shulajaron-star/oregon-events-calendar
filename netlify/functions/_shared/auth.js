// Admin session tokens. admin-login signs a token with a server-side secret;
// every function that changes data checks it before doing anything.
// Token format: "<expiry ms>.<hex HMAC of expiry>".
const crypto = require('crypto');

const TOKEN_HOURS = 12;

function secret() {
  return process.env.ADMIN_TOKEN_SECRET || process.env.ADMIN_PASSWORD || '';
}

function sign(payload) {
  return crypto.createHmac('sha256', secret()).update(payload).digest('hex');
}

function issueToken() {
  const expires = String(Date.now() + TOKEN_HOURS * 3600 * 1000);
  return `${expires}.${sign(expires)}`;
}

function isValidToken(token) {
  if (!secret() || typeof token !== 'string') return false;
  const [expires, mac] = token.split('.');
  if (!expires || !mac || !/^\d+$/.test(expires) || Number(expires) < Date.now()) return false;
  const expected = Buffer.from(sign(expires));
  const given = Buffer.from(mac);
  return expected.length === given.length && crypto.timingSafeEqual(expected, given);
}

// Returns null when the request carries a valid admin token, or a 401 response
// to send back when it does not.
function requireAdmin(event) {
  const h = event.headers || {};
  const header = h.authorization || h.Authorization || '';
  const token = header.replace(/^Bearer\s+/i, '');
  if (isValidToken(token)) return null;
  return {
    statusCode: 401,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ error: 'Not logged in', message: 'Your admin session has expired. Please log in again.' })
  };
}

module.exports = { issueToken, isValidToken, requireAdmin };
