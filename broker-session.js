// Angel One session lifecycle: when a token must be replaced, how quickly to retry a
// failed login, and when to tell the owner that live prices have no broker session.
//
// Evidence (Render logs, Dec 2026): every Angel REST call started failing at exactly
// 18:30 UTC = 00:00 IST, however recently the server had logged in. Angel tokens die at
// midnight IST, so a token issued on an earlier IST day is treated as expired.

const IST_OFFSET_MS = 330 * 60 * 1000;
export const MAX_TOKEN_AGE_MS = 24 * 60 * 60 * 1000; // safety net; midnight normally comes first
// Wait a moment after midnight before logging in, so the new token belongs to the new day.
export const MIDNIGHT_GRACE_MS = 60 * 1000;

export function istDay(ms) {
  return new Date(ms + IST_OFFSET_MS).toISOString().slice(0, 10);
}

function istMidnightBefore(ms) {
  const shifted = ms + IST_OFFSET_MS;
  return shifted - (shifted % 86400000) - IST_OFFSET_MS;
}

// True when the token can no longer be trusted: none held, issued before the latest IST
// midnight (once the grace minute has passed), or older than 24 hours.
export function tokenExpired({ hasToken, lastLoginAt, now = Date.now() }) {
  if (!hasToken || !lastLoginAt) return true;
  if (now - lastLoginAt > MAX_TOKEN_AGE_MS) return true;
  const midnight = istMidnightBefore(now);
  return lastLoginAt < midnight && now >= midnight + MIDNIGHT_GRACE_MS;
}

// Delay before the next login attempt after `failures` failed logins in a row:
// 1, 2, 5, 10 and then 15 minutes. Angel may lock an account that keeps logging in, so a
// broken TOTP secret or password must not turn into a login every minute all night.
const BACKOFF_MS = [60000, 120000, 300000, 600000, 900000];
export function loginBackoffMs(failures) {
  if (failures <= 0) return 0;
  return BACKOFF_MS[Math.min(failures, BACKOFF_MS.length) - 1];
}

// A TOTP code is rejected when the clocks disagree or the code was made in the last
// seconds of its 30-second step. Only that kind of failure is retried at once, with the
// next step's code; a wrong password is never retried in a loop.
const TOTP_TEXT = /\b(t?otp)\b|one.?time/i;
export function isTotpFailure(message = '', code = '') {
  return /^AB1050$|^AB1051$/i.test(String(code)) || TOTP_TEXT.test(String(message));
}
export function msUntilNextTotpStep(now = Date.now(), stepMs = 30000) {
  return stepMs - (now % stepMs) + 250;
}

// Session state shown on /health and used for alerts. Holds no token or secret.
export function createSessionStatus({ now = Date.now } = {}) {
  const s = {
    loggedIn: false, lastLoginAt: 0, lastLoginAttemptAt: 0, lastLoginError: '', loginFailures: 0,
    lastProbeAt: 0, lastProbeOk: null, lastRejectionAt: 0, lastRejectionReason: '', repairs: 0,
    downSince: 0,
  };
  const markDown = () => { if (!s.downSince) s.downSince = now(); };
  return {
    loginAttempt() { s.lastLoginAttemptAt = now(); },
    loginOk() { s.loggedIn = true; s.lastLoginAt = now(); s.lastLoginError = ''; s.loginFailures = 0; s.lastProbeOk = null; s.downSince = 0; },
    loginFailed(message) { s.loginFailures += 1; s.lastLoginError = String(message || 'login failed').replace(/[^\w .,:()'-]/g, '').slice(0, 120); markDown(); },
    rejected(reason) {
      s.lastRejectionAt = now(); s.lastRejectionReason = String(reason || '').slice(0, 80);
      // Requests sent with the old token can still come back rejected just after a re-login.
      if (now() - s.lastLoginAt >= 90000) markDown();
    },
    probeTried() { s.lastProbeAt = now(); },
    probe(ok) { s.lastProbeAt = now(); s.lastProbeOk = ok; if (!ok) markDown(); else if (s.loggedIn) s.downSince = 0; },
    repaired() { s.repairs += 1; },
    tokenDropped() { s.loggedIn = false; markDown(); },
    nextLoginAllowedAt() { return s.loginFailures ? s.lastLoginAttemptAt + loginBackoffMs(s.loginFailures) : 0; },
    healthy() { return s.loggedIn && !s.downSince; },
    snapshot() {
      const iso = ms => ms ? new Date(ms).toISOString() : null;
      return {
        healthy: s.loggedIn && !s.downSince, loggedIn: s.loggedIn, tokenDay: s.lastLoginAt ? istDay(s.lastLoginAt) : null,
        lastLoginAt: iso(s.lastLoginAt), lastLoginAttemptAt: iso(s.lastLoginAttemptAt), lastLoginError: s.lastLoginError || null,
        loginFailures: s.loginFailures, nextLoginAllowedAt: iso(this.nextLoginAllowedAt()),
        lastProbeAt: iso(s.lastProbeAt), lastProbeOk: s.lastProbeOk, lastRejectionAt: iso(s.lastRejectionAt),
        lastRejectionReason: s.lastRejectionReason || null, repairs: s.repairs, downSince: iso(s.downSince),
      };
    },
    raw: s,
  };
}

// One Telegram message when the session has been down for `afterMs`, a reminder every
// six hours while it stays down, and one message when it is back.
export const ALERT_AFTER_MS = 5 * 60 * 1000;
export const REMIND_AFTER_MS = 6 * 60 * 60 * 1000;
export function sessionAlert(alertState, status, now = Date.now()) {
  const next = { ...alertState };
  const s = status.raw;
  if (!s.downSince) {
    if (next.alertedAt) { next.alertedAt = 0; return { state: next, message: '✅ Angel One session is back. Live Indian prices, option chains and charts are using the broker again.' }; }
    return { state: next, message: null };
  }
  if (now - s.downSince < ALERT_AFTER_MS) return { state: next, message: null };
  if (next.alertedAt && now - next.alertedAt < REMIND_AFTER_MS) return { state: next, message: null };
  next.alertedAt = now;
  const mins = Math.round((now - s.downSince) / 60000);
  const why = s.lastLoginError ? `last login error: ${s.lastLoginError}` : s.lastRejectionReason ? `Angel rejected the session (${s.lastRejectionReason})` : 'no valid session';
  const retry = s.loginFailures ? ` ${s.loginFailures} login attempt${s.loginFailures > 1 ? 's' : ''} failed; retrying automatically.` : ' Retrying automatically.';
  return { state: next, message: `⚠️ Angel One session down for ${mins} min (${why}).${retry} Live Indian prices fall back to the backup source; option chains and charts may be unavailable.` };
}
