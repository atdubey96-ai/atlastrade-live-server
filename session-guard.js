// Angel's REST token can die long before the 23-hour re-login (a login elsewhere,
// a broker-side reset), while the websocket keeps looking healthy. These helpers
// spot a rejected session in any REST answer and repair it with one shared,
// rate-limited re-login so a burst of failing requests cannot cause a login storm.

const AUTH_CODES = new Set(['AG8001', 'AG8002', 'AG8003', 'AB1010', 'AB8050', 'AB8051']);
const AUTH_TEXT = /invalid\s*token|token\s*(is\s*)?(expired|invalid)|session\s*(expired|invalid)|unauthori[sz]ed|invalid\s*session|login\s*required/i;
const RATE_TEXT = /access\s*rate|rate\s*limit|too\s*many\s*requests|exceed/i;

export function brokerCodeOf(json) {
  return String(json?.errorcode || json?.errorCode || '').toUpperCase().replace(/[^A-Z0-9_]/g, '').slice(0, 24);
}

// status: HTTP status; json: parsed body or null; text: raw body (may be HTML or plain text).
export function isSessionRejection({ status, json, text } = {}) {
  const code = brokerCodeOf(json);
  if (AUTH_CODES.has(code)) return true;
  const message = [json?.message, json?.error, typeof text === 'string' ? text.slice(0, 400) : ''].filter(Boolean).join(' ');
  if (RATE_TEXT.test(message)) return false;
  if (status === 401) return true;
  if (AUTH_TEXT.test(message)) return true;
  // Angel answers a dead JWT with a bare 403 and no error code. Its rate limit is
  // also a 403, but that one says so in the body and is excluded above.
  return status === 403;
}

// relogin: () => Promise. Calls share one in-flight repair and are refused for
// minGapMs after the previous one started, whatever its result.
// nextAllowedAt: () => ms; lets repeated login failures back off (see broker-session.js).
// relogin may resolve false to report a failed login.
export function createSessionRepair({ relogin, minGapMs = 60000, now = Date.now, log = () => {}, nextAllowedAt = () => 0 } = {}) {
  let running = null, lastAt = -Infinity;
  return function repair(reason = 'rejected') {
    if (running) return running;
    if (now() - lastAt < minGapMs || now() < nextAllowedAt()) return Promise.resolve(false);
    lastAt = now();
    log(`Angel session rejected (${reason}); logging in again`);
    running = Promise.resolve().then(relogin).then(ok => ok !== false, () => false).finally(() => { running = null; });
    return running;
  };
}
