import test from 'node:test';
import assert from 'node:assert/strict';
import { buildCodexLive, CodexLiveCache, explainAppServerError, readAppServerAnswers } from './codex-live.js';
import { RpcError } from './jsonrpc.js';
import { readSnapshot } from './codex.js';

const NOW = Date.parse('2026-12-14T06:00:00Z');
const RESET = NOW / 1000 + 3600;

test('readAppServerAnswers reads every bucket, codex first, with plan and credits', () => {
  const r = readAppServerAnswers(
    { account: { type: 'chatgpt', email: 'x', planType: 'pro' } },
    {
      rateLimits: { limitId: 'codex', primary: { usedPercent: 10, windowDurationMins: 300, resetsAt: RESET }, credits: { hasCredits: true, unlimited: false, balance: '120' } },
      rateLimitsByLimitId: {
        other: { limitId: 'other', limitName: 'Spark', primary: { usedPercent: 1, windowDurationMins: 300, resetsAt: RESET } },
        codex: { limitId: 'codex', primary: { usedPercent: 10, windowDurationMins: 300, resetsAt: RESET } },
      },
    },
  );
  assert.equal(r.plan, 'pro');
  assert.equal(r.accountType, 'chatgpt');
  assert.deepEqual(r.snapshots.map((s) => s.limitId), ['codex', 'other']);
  assert.equal(r.credits, 'Credits: 120');
});

test('buildCodexLive prefers the live reading', () => {
  const reading = readAppServerAnswers({ account: { type: 'chatgpt', planType: 'plus' } }, { rateLimits: { primary: { usedPercent: 33, windowDurationMins: 300, resetsAt: RESET } } });
  const live = buildCodexLive({ at: NOW, reading }, null, NOW);
  assert.equal(live.source, 'app-server');
  assert.equal(live.planName, 'Plus');
  assert.deepEqual(live.limits.map((l) => l.percent), [33]);
  assert.equal(live.notice, null);
});

test('buildCodexLive falls back to the last rollout snapshot and says why', () => {
  const snapshot = readSnapshot({ primary: { used_percent: 50, window_minutes: 300, resets_at: RESET }, plan_type: 'pro' })!;
  const live = buildCodexLive({ error: 'Codex is not signed in with a ChatGPT account.' }, { at: '2026-12-14T05:00:00Z', snapshot }, NOW);
  assert.equal(live.source, 'rollout');
  assert.equal(live.fetchedAt, Date.parse('2026-12-14T05:00:00Z'));
  assert.equal(live.planName, 'Pro');
  assert.equal(live.notice, 'Codex is not signed in with a ChatGPT account.');
  assert.deepEqual(live.limits.map((l) => l.percent), [50]);
});

test('buildCodexLive with nothing explains both sources', () => {
  const live = buildCodexLive({ error: 'Codex is not signed in with a ChatGPT account.' }, null, NOW);
  assert.equal(live.source, null);
  assert.deepEqual(live.limits, []);
  assert.match(live.notice!, /not signed in.*No Codex turn/);
});

test('buildCodexLive explains an API-key sign-in', () => {
  const reading = readAppServerAnswers({ account: { type: 'apiKey' } }, null);
  const live = buildCodexLive({ at: NOW, reading }, null, NOW);
  assert.match(live.notice!, /API key/);
});

test('explainAppServerError maps the signed-out answer Codex 0.177.4 gives', () => {
  assert.equal(explainAppServerError(new RpcError('codex account authentication required to read rate limits', -32600)),
    'Codex is not signed in with a ChatGPT account.');
  assert.match(explainAppServerError(new Error('spawn codex ENOENT')), /could not be started/);
});

test('CodexLiveCache asks once per 5 minutes and retries a failure after a minute', async () => {
  let now = NOW;
  let calls = 0;
  let fail = true;
  const cache = new CodexLiveCache(async () => {
    calls++;
    if (fail) throw new RpcError('codex account authentication required to read rate limits', -32600);
    return { plan: null, accountType: 'chatgpt', snapshots: [], credits: null };
  }, () => now);
  assert.deepEqual(await cache.get('codex'), { error: 'Codex is not signed in with a ChatGPT account.' });
  await cache.get('codex');
  assert.equal(calls, 1);
  now += 61_000;
  fail = false;
  assert.ok('reading' in (await cache.get('codex')));
  now += 60_000;
  await cache.get('codex');
  assert.equal(calls, 2);
  assert.match((await cache.get(null) as { error: string }).error, /No codex command/);
});
