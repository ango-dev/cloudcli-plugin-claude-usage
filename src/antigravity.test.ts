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

// The shape of `agy usage --json` (agy 1.5.30): Google's RetrieveUserQuotaSummaryResponse,
// whose bucket names say "Remaining". Read while signed in, the Pro account in
// the end-to-end run had 98% of its weekly and 96% of its five-hour Gemini
// quota left, and an untouched second group.
const AGY_USAGE_JSON = {
  description: 'Quota for your Google AI Pro plan',
  buckets: [
    { bucketId: 'gemini-weekly', displayName: 'Weekly Limit Remaining', window: 'weekly', remainingFraction: 0.98, resetTime: '2026-12-21T07:47:00Z' },
    { bucketId: 'gemini-5h', displayName: 'Five Hour Limit Remaining', window: '5h', remainingFraction: 0.96, resetTime: '2026-12-14T12:47:00Z' },
  ],
  groups: [
    {
      displayName: 'Gemini models',
      buckets: [
        { bucketId: 'gemini-weekly', displayName: 'Weekly Limit Remaining', window: 'weekly', remainingFraction: 0.98, resetTime: '2026-12-21T07:47:00Z' },
        { bucketId: 'gemini-5h', displayName: 'Five Hour Limit Remaining', window: '5h', remainingFraction: 0.96, resetTime: '2026-12-14T12:47:00Z' },
      ],
    },
    {
      displayName: 'Claude and GPT models',
      buckets: [
        { bucketId: 'partner-weekly', displayName: 'Weekly Limit Remaining', window: 'weekly', remainingFraction: 1 },
        { bucketId: 'partner-5h', displayName: 'Five Hour Limit Remaining', window: '5h', remainingFraction: 1 },
        // Nothing to show: switched off, or no fraction to draw.
        { bucketId: 'partner-daily', displayName: 'Daily Limit Remaining', disabled: true, remainingFraction: 1 },
        { bucketId: 'partner-credits', displayName: 'Credits Remaining', remainingAmount: '120' },
      ],
    },
  ],
  modelAvailabilities: { 'gemini-3-pro': { state: 'AVAILABLE' } },
  bankedResets: [],
};

test('parseAgyQuota shows agy usage --json as used percentages, named by group, without empty or repeated rows', () => {
  const limits = parseAgyQuota(AGY_USAGE_JSON);
  assert.deepEqual(limits.map((l) => [l.label, l.percent, l.resetsAt, l.model]), [
    ['Gemini models · Weekly Limit', 2, '2026-12-21T07:47:00.000Z', 'Gemini models'],
    ['Gemini models · Five Hour Limit', 4, '2026-12-14T12:47:00.000Z', 'Gemini models'],
    ['Claude and GPT models · Weekly Limit', 0, null, 'Claude and GPT models'],
    ['Claude and GPT models · Five Hour Limit', 0, null, 'Claude and GPT models'],
  ]);
  // The gauges are "used", like Claude's and Codex's: no label may say "Remaining".
  assert.ok(limits.every((l) => !/remaining/i.test(l.label)));
});

test('parseAgyQuota reads the summary when agy nests it, and top-level buckets when there are no groups', () => {
  const nested = parseAgyQuota({ quotaSummary: { buckets: [{ bucketId: 'w', displayName: 'Weekly Limit Remaining', remainingFraction: 0.5 }] } });
  assert.deepEqual(nested.map((l) => [l.label, l.percent, l.model]), [['Weekly Limit', 50, null]]);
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
