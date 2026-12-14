import test from 'node:test';
import assert from 'node:assert/strict';
import { isSignedOutMessage, parseAgyQuota, readTier, readTime } from './antigravity.js';

test('isSignedOutMessage recognises what agy 1.5.30 prints when signed out', () => {
  assert.ok(isSignedOutMessage('Please sign in to view account usage. Launch the CLI without arguments to sign in.'));
  assert.ok(isSignedOutMessage('Authentication required'));
  assert.ok(!isSignedOutMessage('connection reset by peer'));
});

test('parseAgyQuota reads remaining fractions (protojson) as used percentages', () => {
  const limits = parseAgyQuota({
    buckets: [
      { displayName: 'Gemini 4 Neon', remainingFraction: 0.25, resetTime: '2026-12-15T00:00:00Z' },
      { model_name: 'Claude Sonnet 5.5', remaining_fraction: 1, reset_time: { seconds: '1797300000' } },
    ],
  });
  assert.deepEqual(limits.map((l) => [l.label, l.percent, l.resetsAt]), [
    ['Gemini 4 Neon', 75, '2026-12-15T00:00:00.000Z'],
    ['Claude Sonnet 5.5', 0, new Date(1797300000 * 1000).toISOString()],
  ]);
});

test('parseAgyQuota reads used percentages and falls back to the key for a label', () => {
  const limits = parseAgyQuota({ quota: { weekly: { used_percentage: 12.4 } } });
  assert.deepEqual(limits.map((l) => [l.label, l.percent, l.resetsAt]), [['weekly', 12, null]]);
});

test('parseAgyQuota finds nothing in unrelated JSON', () => {
  assert.deepEqual(parseAgyQuota({ user: 'x', plan: { name: 'Pro' } }), []);
  assert.deepEqual(parseAgyQuota(null), []);
});

test('readTier reads _meta.antigravity.tier from a session/new result', () => {
  assert.equal(readTier({ _meta: { antigravity: { tier: { name: 'Google AI Pro' } } } }), 'Google AI Pro');
  assert.equal(readTier({ _meta: { antigravity: { tier: 'Ultra' } } }), 'Ultra');
  assert.equal(readTier({ sessionId: 's' }), null);
});

test('readTime', () => {
  assert.equal(readTime('2026-12-15T00:00:00Z'), '2026-12-15T00:00:00.000Z');
  assert.equal(readTime(1797300000), new Date(1797300000000).toISOString());
  assert.equal(readTime(1797300000000), new Date(1797300000000).toISOString());
  assert.equal(readTime('soon'), null);
  assert.equal(readTime(undefined), null);
});
