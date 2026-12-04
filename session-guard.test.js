import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isSessionRejection, createSessionRepair } from './session-guard.js';
import { recoverCandleHistory } from './candle-history.js';

test('a bare 403, a 401 and Angel auth codes count as a dead session', () => {
  assert.equal(isSessionRejection({ status: 403, json: null, text: '' }), true);
  assert.equal(isSessionRejection({ status: 401 }), true);
  assert.equal(isSessionRejection({ status: 200, json: { status: false, errorcode: 'AG8001' } }), true);
  assert.equal(isSessionRejection({ status: 200, json: { status: false, message: 'Invalid Token' } }), true);
});
test('rate limits and ordinary failures do not trigger a re-login', () => {
  assert.equal(isSessionRejection({ status: 403, text: 'Access denied because of exceeding access rate' }), false);
  assert.equal(isSessionRejection({ status: 429, text: 'Too many requests' }), false);
  assert.equal(isSessionRejection({ status: 500, text: 'oops' }), false);
  assert.equal(isSessionRejection({ status: 200, json: { status: false, errorcode: 'AB4008', message: 'bad token list' } }), false);
});
test('concurrent failures share one login and a second burst inside the gap is refused', async () => {
  let at = 0, logins = 0, finish;
  const repair = createSessionRepair({ relogin: () => { logins++; return new Promise(r => finish = r); }, now: () => at, minGapMs: 60000 });
  const a = repair(), b = repair();
  assert.equal(a, b); await new Promise(r => setImmediate(r)); finish(); assert.equal(await a, true); assert.equal(logins, 1);
  at = 30000; assert.equal(await repair(), false); assert.equal(logins, 1);
  at = 61000; const c = repair(); await new Promise(r => setImmediate(r)); finish(); await c; assert.equal(logins, 2);
});
test('a failed login does not throw to callers and still counts toward the gap', async () => {
  let logins = 0;
  const repair = createSessionRepair({ relogin: async () => { logins++; throw new Error('totp'); }, now: () => 0 });
  assert.equal(await repair(), false); assert.equal(await repair(), false); assert.equal(logins, 1);
});
test('chart history with an expired token (bare 403) re-logs in and then loads', async () => {
  let repairs = 0, calls = 0;
  const out = await recoverCandleHistory({ interval: 'ONE_DAY', fromdate: '2026-01-01 00:00' },
    async () => ++calls === 1 ? { ok: false, status: 403, json: null, text: '' } : { ok: true, status: 200, json: { status: true, data: [{ close: 3 }] } },
    x => x, Date.now(), async () => repairs++);
  assert.equal(repairs, 1); assert.equal(out[0].close, 3);
});
test('a rate-limited 403 is retried without a re-login', async () => {
  let repairs = 0, calls = 0;
  const out = await recoverCandleHistory({ interval: 'ONE_DAY', fromdate: '2026-01-01 00:00' },
    async () => ++calls === 1 ? { ok: false, status: 403, json: null, text: 'Access denied because of exceeding access rate' } : { ok: true, status: 200, json: { status: true, data: [{ close: 4 }] } },
    x => x, Date.now(), async () => repairs++);
  assert.equal(repairs, 0); assert.equal(out[0].close, 4);
});
test('a login that resolves false counts as a failed repair, and the back-off can refuse a repair', async () => {
  let at = 0, allowedAt = 0, logins = 0;
  const repair = createSessionRepair({ relogin: async () => { logins++; return false; }, now: () => at, nextAllowedAt: () => allowedAt });
  assert.equal(await repair(), false); assert.equal(logins, 1);
  at = 120000; allowedAt = 300000; assert.equal(await repair(), false); assert.equal(logins, 1, 'refused during back-off');
  at = 300001; await repair(); assert.equal(logins, 2);
});
