import test from 'node:test';
import assert from 'node:assert/strict';
import { codexSourceNote, detectedAgents, gaugeMeta, historyStats } from './index.js';

test('detectedAgents keeps a fixed order and falls back to Claude', () => {
  assert.deepEqual(detectedAgents({ agents: [
    { id: 'antigravity', detected: true }, { id: 'claude', detected: true }, { id: 'codex', detected: false },
  ] }), ['claude', 'antigravity']);
  assert.deepEqual(detectedAgents({ agents: [{ id: 'codex', detected: false }] }), ['claude']);
  assert.deepEqual(detectedAgents({ error: 'Not found' }), ['claude']);
  assert.deepEqual(detectedAgents({ agents: [{ id: 'cursor', detected: true }] }), ['claude']);
});

const HISTORY = {
  daily: [], byModel: [], byProject: [],
  totals: { tokens: { input: 400, output: 300, cacheCreate: 0, cacheRead: 800 }, cost: 0, sessions: 2, messages: 3 },
};

test('historyStats shows cost for priced agents and cached input otherwise', () => {
  assert.deepEqual(historyStats(HISTORY), [
    ['total tokens', '1.5K'], ['output tokens', '300'], ['est. cost', '$0.00'], ['sessions', '2'],
  ]);
  assert.deepEqual(historyStats({ ...HISTORY, priced: false })[2], ['cached input', '800']);
});

test('gaugeMeta joins only the known parts', () => {
  const now = Date.parse('2026-12-14T06:00:00Z');
  assert.equal(gaugeMeta(0, null, 'UTC', now), '0%');
  assert.equal(gaugeMeta(42, '2026-12-14T08:30:00Z', 'UTC', now), '42% · resets in 2h 30m · 08:30');
});

test('codexSourceNote says when the limits are not live', () => {
  const now = Date.parse('2026-12-14T06:00:00Z');
  assert.equal(codexSourceNote({ source: 'app-server', fetchedAt: now, notice: null }, now), null);
  assert.equal(
    codexSourceNote({ source: 'rollout', fetchedAt: now - 2 * 3_600_000, notice: 'Codex is not signed in with a ChatGPT account.' }, now),
    'As recorded by your last Codex turn (2h 0m ago), not read live. Codex is not signed in with a ChatGPT account.',
  );
});
