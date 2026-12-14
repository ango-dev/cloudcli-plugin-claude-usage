import test from 'node:test';
import assert from 'node:assert/strict';
import { parseRollout, readSnapshot, snapshotLimits, windowLabel, codexTokens, combineRollouts, codexPlanName } from './codex.js';

// Lines in the shape codex-cli 0.177.4 writes (trimmed to the fields read).
const USAGE = { input_tokens: 1200, cached_input_tokens: 800, cache_write_input_tokens: 0, output_tokens: 300, reasoning_output_tokens: 100, total_tokens: 1500 };
const RATE = {
  limit_id: 'codex', limit_name: null,
  primary: { used_percent: 42.5, window_minutes: 300, resets_at: 1797235155 },
  secondary: { used_percent: 17.0, window_minutes: 10080, resets_at: 1797569955 },
  credits: null, plan_type: null, rate_limit_reached_type: null,
};
const ROLLOUT = [
  { timestamp: '2026-12-14T05:00:51.425Z', type: 'session_meta', payload: { id: 's1', cwd: '/home/me/projects/app', cli_version: '0.177.4' } },
  { timestamp: '2026-12-14T05:00:51.446Z', type: 'turn_context', payload: { turn_id: 't1', model: 'gpt-5.5' } },
  { timestamp: '2026-12-14T05:00:51.473Z', type: 'token_usage_record', payload: { response_id: 'resp_1', model: 'gpt-5.5', usage: USAGE } },
  { timestamp: '2026-12-14T05:00:51.474Z', type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: USAGE, last_token_usage: USAGE }, rate_limits: RATE } },
].map((o) => JSON.stringify(o)).join('\n');

test('codexTokens splits cached and cache-write input out of input', () => {
  assert.deepEqual(codexTokens(USAGE), { input: 400, output: 300, cacheCreate: 0, cacheRead: 800 });
  assert.deepEqual(codexTokens({ input_tokens: 10, cached_input_tokens: 4, cache_write_input_tokens: 2, output_tokens: 1 }),
    { input: 4, output: 1, cacheCreate: 2, cacheRead: 4 });
});

test('parseRollout reads per-response records, the project and the rate limits', () => {
  const r = parseRollout(ROLLOUT, 'f');
  assert.equal(r.project, 'app');
  assert.deepEqual(r.entries, [{ id: 'resp_1', timestamp: '2026-12-14T05:00:51.473Z', model: 'gpt-5.5', tokens: { input: 400, output: 300, cacheCreate: 0, cacheRead: 800 } }]);
  assert.equal(r.rateLimits?.at, '2026-12-14T05:00:51.474Z');
  assert.equal(r.rateLimits?.snapshot.primary?.usedPercent, 42.5);
  assert.equal(r.rateLimits?.snapshot.secondary?.windowMinutes, 10080);
});

test('parseRollout falls back to the growth of total_token_usage for older Codex', () => {
  const tc = (total: object, ts: string) => JSON.stringify({ timestamp: ts, type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: total } } });
  const text = [
    JSON.stringify({ timestamp: 'x', type: 'turn_context', payload: { model: 'gpt-5-codex' } }),
    tc({ input_tokens: 100, cached_input_tokens: 0, output_tokens: 10 }, '2026-12-01T00:00:00Z'),
    // a repeated event with the same totals adds nothing
    tc({ input_tokens: 100, cached_input_tokens: 0, output_tokens: 10 }, '2026-12-01T00:00:01Z'),
    tc({ input_tokens: 250, cached_input_tokens: 50, output_tokens: 30 }, '2026-12-01T00:01:00Z'),
  ].join('\n');
  const r = parseRollout(text, 'old');
  assert.equal(r.entries.length, 2);
  assert.equal(r.entries[0].model, 'gpt-5-codex');
  assert.deepEqual(r.entries[1].tokens, { input: 100, output: 20, cacheCreate: 0, cacheRead: 50 });
  assert.equal(r.rateLimits, null);
});

test('parseRollout ignores junk lines', () => {
  const r = parseRollout('not json\n{"type":"token_count"\n\n', 'x');
  assert.deepEqual(r, { project: null, entries: [], rateLimits: null });
});

test('readSnapshot accepts the app-server camelCase shape', () => {
  const s = readSnapshot({ limitId: 'codex', primary: { usedPercent: 5, windowDurationMins: 300, resetsAt: 100 }, secondary: null, planType: 'pro' });
  assert.deepEqual(s, {
    limitId: 'codex', limitName: null, primary: { usedPercent: 5, windowMinutes: 300, resetsAt: 100 }, secondary: null, planType: 'pro', reachedType: null,
  });
  assert.equal(readSnapshot({ primary: null, secondary: null }), null);
  assert.equal(readSnapshot(null), null);
});

test('snapshotLimits labels windows and zeroes windows that have reset', () => {
  const snap = readSnapshot(RATE)!;
  const before = snapshotLimits(snap, 1797235155 * 1000 - 60_000);
  assert.deepEqual(before.map((l) => [l.label, l.percent, l.resetsAt]), [
    ['5h window', 43, new Date(1797235155 * 1000).toISOString()],
    ['Weekly', 17, new Date(1797569955 * 1000).toISOString()],
  ]);
  const after = snapshotLimits(snap, 1797235155 * 1000 + 1);
  assert.deepEqual(after.map((l) => [l.percent, l.resetsAt]), [[0, null], [17, after[1].resetsAt]]);
});

test('snapshotLimits names non-default limits and marks a reached limit', () => {
  const snap = readSnapshot({ limit_id: 'codex_other', limit_name: 'GPT-5.5 Spark', primary: { used_percent: 100, window_minutes: 1440 }, rate_limit_reached_type: 'rate_limit_reached' })!;
  const [l] = snapshotLimits(snap, 0);
  assert.equal(l.label, '1-day — GPT-5.5 Spark');
  assert.equal(l.severity, 'reached');
});

test('windowLabel', () => {
  assert.equal(windowLabel(300), '5h window');
  assert.equal(windowLabel(10080), 'Weekly');
  assert.equal(windowLabel(2880), '2-day');
  assert.equal(windowLabel(90), '90m window');
  assert.equal(windowLabel(null), 'Usage window');
});

test('combineRollouts keeps the newest snapshot and skips empty files', () => {
  const a = parseRollout(ROLLOUT, 'a');
  const b = { project: 'b', entries: [], rateLimits: { at: '2026-12-15T00:00:00Z', snapshot: readSnapshot(RATE)! } };
  const { sessions, rateLimits } = combineRollouts([a, b]);
  assert.equal(sessions.length, 1);
  assert.equal(rateLimits?.at, '2026-12-15T00:00:00Z');
});

test('codexPlanName', () => {
  assert.equal(codexPlanName('pro'), 'Pro');
  assert.equal(codexPlanName('self_serve_business_prolite'), 'self serve business prolite');
  assert.equal(codexPlanName('unknown'), null);
  assert.equal(codexPlanName(null), null);
});
