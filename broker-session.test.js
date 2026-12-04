import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tokenExpired, istDay, loginBackoffMs, isTotpFailure, msUntilNextTotpStep, createSessionStatus, sessionAlert, ALERT_AFTER_MS, REMIND_AFTER_MS } from './broker-session.js';

const utc = s => Date.parse(s);

test('a token from before midnight IST is expired one minute after midnight, as Angel showed on 3 and 4 Dec', () => {
  // Logged in 07:26 UTC (12:56 IST); Angel rejected everything from 18:30 UTC (00:00 IST).
  const login = utc('2026-12-03T07:26:24Z');
  assert.equal(tokenExpired({ hasToken: true, lastLoginAt: login, now: utc('2026-12-03T18:29:59Z') }), false);
  assert.equal(tokenExpired({ hasToken: true, lastLoginAt: login, now: utc('2026-12-03T18:30:30Z') }), false, 'grace minute');
  assert.equal(tokenExpired({ hasToken: true, lastLoginAt: login, now: utc('2026-12-03T18:31:01Z') }), true);
  assert.equal(istDay(utc('2026-12-03T18:30:00Z')), '2026-12-04');
});
test('a token made just after midnight lasts the whole IST day; missing or day-old tokens are expired', () => {
  const login = utc('2026-12-03T18:31:10Z');
  assert.equal(tokenExpired({ hasToken: true, lastLoginAt: login, now: utc('2026-12-04T18:29:00Z') }), false);
  assert.equal(tokenExpired({ hasToken: false, lastLoginAt: login, now: login + 1000 }), true);
  assert.equal(tokenExpired({ hasToken: true, lastLoginAt: 0, now: login }), true);
  assert.equal(tokenExpired({ hasToken: true, lastLoginAt: login, now: login + 24 * 3600000 + 1 }), true);
});
test('failed logins back off to at most one attempt every 15 minutes', () => {
  assert.deepEqual([0, 1, 2, 3, 4, 5, 50].map(loginBackoffMs), [0, 60000, 120000, 300000, 600000, 900000, 900000]);
});
test('only TOTP rejections are retried at once, with the next 30-second code', () => {
  assert.equal(isTotpFailure('Invalid totp'), true);
  assert.equal(isTotpFailure('', 'AB1050'), true);
  assert.equal(isTotpFailure('Invalid Password', 'AB1007'), false);
  assert.equal(isTotpFailure('Invalid clientcode'), false);
  const wait = msUntilNextTotpStep(utc('2026-12-04T00:00:29.000Z'));
  assert.ok(wait > 1000 && wait < 1500, String(wait));
});
test('status: a rejection right after a fresh login is not an outage; a failed probe or login is', () => {
  let t = 1_000_000; const s = createSessionStatus({ now: () => t });
  assert.equal(s.healthy(), false);
  s.loginAttempt(); s.loginOk(); assert.equal(s.healthy(), true);
  t += 30000; s.rejected('snapshot HTTP 403'); assert.equal(s.healthy(), true, 'old in-flight requests');
  t += 120000; s.rejected('profile probe AG8001'); assert.equal(s.healthy(), false);
  s.probe(true); assert.equal(s.healthy(), true, 'a good probe clears it');
  s.loginAttempt(); s.loginFailed('AB1050 Invalid totp <script>'); assert.equal(s.healthy(), false);
  const snap = s.snapshot();
  assert.equal(snap.loginFailures, 1); assert.equal(snap.lastLoginError, 'AB1050 Invalid totp script');
  assert.equal(snap.nextLoginAllowedAt, new Date(t + 60000).toISOString());
  assert.equal(JSON.stringify(snap).includes('jwt'), false);
  s.loginAttempt(); s.loginOk(); assert.equal(s.snapshot().loginFailures, 0); assert.equal(s.healthy(), true);
});
test('alert: nothing for a short blip, one message after five minutes, a reminder after six hours, one recovery message', () => {
  let t = 0; const s = createSessionStatus({ now: () => t });
  s.loginAttempt(); s.loginOk();
  t = 200000; s.loginAttempt(); s.loginFailed('AB1050 Invalid totp');
  let st = {}, out;
  out = sessionAlert(st, s, t + 60000); st = out.state; assert.equal(out.message, null);
  out = sessionAlert(st, s, t + ALERT_AFTER_MS); st = out.state; assert.match(out.message, /Angel One session down for 5 min .*Invalid totp.*1 login attempt failed/);
  out = sessionAlert(st, s, t + ALERT_AFTER_MS + 60000); st = out.state; assert.equal(out.message, null);
  out = sessionAlert(st, s, t + ALERT_AFTER_MS + REMIND_AFTER_MS); st = out.state; assert.match(out.message, /down for 365 min/);
  t += ALERT_AFTER_MS + REMIND_AFTER_MS + 1000; s.loginAttempt(); s.loginOk();
  out = sessionAlert(st, s, t); st = out.state; assert.match(out.message, /back/);
  out = sessionAlert(st, s, t + 60000); assert.equal(out.message, null);
});
test('a blip that recovers before five minutes sends nothing at all', () => {
  let t = 0; const s = createSessionStatus({ now: () => t });
  s.loginAttempt(); s.loginOk(); t = 200000; s.probe(false);
  let out = sessionAlert({}, s, t + 60000); assert.equal(out.message, null);
  t += 120000; s.loginAttempt(); s.loginOk();
  out = sessionAlert(out.state, s, t); assert.equal(out.message, null);
});
