import test from 'node:test';
import assert from 'node:assert/strict';
import {
  formatResetAt, isTimeZone, timeZoneChoices, browserTimeZone, historyZoneNote, fetchHistory,
  effectiveTimeZone, zoneLabel, timeZoneSummary, timeZoneChip, filterTimeZones, nextActive, zoneOffset,
  loadTimeZone, saveTimeZone, gaugeMeta,
} from './index.js';

// A "now" that is another day than every reset below, in every zone used.
const EARLIER = Date.parse('2026-11-20T12:00:00Z');

test('formatResetAt shows the reset time in the chosen time zone', () => {
  const iso = '2026-12-04T07:00:05Z';
  assert.equal(formatResetAt(iso, 'UTC', EARLIER), '2026-12-04 07:00');
  assert.equal(formatResetAt(iso, 'Asia/Shanghai', EARLIER), '2026-12-04 15:00');
  assert.equal(formatResetAt(iso, 'America/Los_Angeles', EARLIER), '2026-12-03 23:00');
  // Midnight is 00, not 24; the year rolls over with the zone.
  assert.equal(formatResetAt('2026-12-31T16:00:00Z', 'Asia/Shanghai', EARLIER), '2027-01-01 00:00');
});

test('formatResetAt shows only the time when the reset is today in that zone', () => {
  // 20:00 UTC on Dec 4 is 12:00 on Dec 4 in Los Angeles; the reset is 01:00 UTC on Dec 5, 17:00 on Dec 4 there.
  const now = Date.parse('2026-12-04T20:00:00Z');
  assert.equal(formatResetAt('2026-12-05T01:00:00Z', 'America/Los_Angeles', now), '17:00');
  assert.equal(formatResetAt('2026-12-05T01:00:00Z', 'UTC', now), '2026-12-05 01:00');
});

test('formatResetAt rounds to the nearest minute', () => {
  const now = Date.parse('2026-12-04T02:00:00Z');
  assert.equal(formatResetAt('2026-12-04T06:59:59.900Z', 'UTC', now), '07:00');
  assert.equal(formatResetAt('2026-12-04T07:00:29Z', 'UTC', now), '07:00');
});

test('formatResetAt returns an empty string when it cannot format', () => {
  assert.equal(formatResetAt(null, 'UTC'), '');
  assert.equal(formatResetAt('not a date', 'UTC'), '');
  assert.equal(formatResetAt('2026-12-04T07:00:00Z', 'Mars/Olympus'), '');
});

test('isTimeZone accepts IANA zones and rejects others', () => {
  assert.equal(isTimeZone('Europe/Paris'), true);
  assert.equal(isTimeZone('Mars/Olympus'), false);
});

test('timeZoneChoices lists UTC first, once', () => {
  const zones = timeZoneChoices();
  assert.equal(zones[0], 'UTC');
  assert.equal(zones.filter((z) => z === 'UTC').length, 1);
  assert.ok(zones.includes('Asia/Shanghai'));
});

test('browserTimeZone returns a valid zone', () => {
  assert.equal(isTimeZone(browserTimeZone()), true);
});

/** A Map-backed stand-in for localStorage. */
function memoryStorage(initial: Record<string, string> = {}) {
  const items = new Map(Object.entries(initial));
  return {
    items,
    getItem: (k: string) => items.get(k) ?? null,
    setItem: (k: string, v: string) => { items.set(k, v); },
    removeItem: (k: string) => { items.delete(k); },
  };
}

test('by default times follow the browser\'s zone', () => {
  const storage = memoryStorage();
  assert.equal(loadTimeZone(storage), '');
  assert.equal(effectiveTimeZone(''), browserTimeZone());
  assert.equal(effectiveTimeZone('Asia/Tokyo'), 'Asia/Tokyo');
});

test('the picked zone is kept under the same key as before, and forgotten for local time', () => {
  const storage = memoryStorage();
  saveTimeZone('Asia/Tokyo', storage);
  assert.deepEqual([...storage.items], [['claude-usage:time-zone', 'Asia/Tokyo']]);
  assert.equal(loadTimeZone(storage), 'Asia/Tokyo'); // a reload restores it
  saveTimeZone('', storage);
  assert.equal(storage.items.size, 0);
  assert.equal(loadTimeZone(storage), '');
});

test('a choice kept by the old picker carries over; one this browser does not know is ignored', () => {
  assert.equal(loadTimeZone(memoryStorage({ 'claude-usage:time-zone': 'Europe/Berlin' })), 'Europe/Berlin');
  assert.equal(loadTimeZone(memoryStorage({ 'claude-usage:time-zone': 'Mars/Olympus' })), '');
});

test('blocked storage neither throws nor keeps anything', () => {
  const blocked = {
    getItem: () => { throw new Error('SecurityError'); },
    setItem: () => { throw new Error('SecurityError'); },
    removeItem: () => { throw new Error('SecurityError'); },
  };
  assert.equal(loadTimeZone(blocked), '');
  assert.doesNotThrow(() => saveTimeZone('Asia/Tokyo', blocked));
  assert.equal(loadTimeZone(null), '');
});

test('choosing a zone moves the reset times and the history\'s days to it', async () => {
  const now = Date.parse('2026-12-04T02:00:00Z');
  const reset = '2026-12-04T07:00:00Z';
  assert.equal(gaugeMeta(42, reset, effectiveTimeZone('UTC'), now), '42% · resets in 5h 0m · 07:00');
  assert.equal(gaugeMeta(42, reset, effectiveTimeZone('Asia/Tokyo'), now), '42% · resets in 5h 0m · 16:00');
  const paths: string[] = [];
  const rpc = async (_m: string, path: string) => {
    paths.push(path);
    return { timeZone: 'Asia/Tokyo' };
  };
  await fetchHistory(rpc, effectiveTimeZone('Asia/Tokyo'));
  await fetchHistory(rpc, effectiveTimeZone(''), 'codex/history');
  assert.deepEqual(paths, [
    'history?days=30&tz=Asia%2FTokyo',
    `codex/history?days=30&tz=${encodeURIComponent(browserTimeZone())}`,
  ]);
});

test('the menu row and the header chip describe the choice', () => {
  assert.equal(zoneLabel('America/Argentina/Buenos_Aires'), 'America/Argentina/Buenos Aires');
  assert.equal(timeZoneSummary('', 'Europe/Berlin'), 'Local time · Europe/Berlin');
  assert.equal(timeZoneSummary('Asia/Tokyo', 'Europe/Berlin'), 'Asia/Tokyo');
  assert.equal(timeZoneSummary('America/New_York', 'Europe/Berlin'), 'America/New York');
  // No chip for local time, nor for a picked zone that is the browser's own.
  assert.equal(timeZoneChip('', 'Europe/Berlin'), null);
  assert.equal(timeZoneChip('Europe/Berlin', 'Europe/Berlin'), null);
  assert.equal(timeZoneChip('Asia/Tokyo', 'Europe/Berlin'), 'Times in Asia/Tokyo');
});

const ZONES = ['UTC', 'America/Los_Angeles', 'America/New_York', 'America/North_Dakota/New_Salem', 'America/Paramaribo',
  'Asia/Tokyo', 'Australia/Sydney', 'Europe/Berlin', 'Europe/Paris', 'Pacific/Port_Moresby'];

test('filterTimeZones pins local time first and lists every zone for an empty search', () => {
  assert.deepEqual(filterTimeZones('', ZONES, 'Europe/Berlin'), ['', ...ZONES]);
  assert.deepEqual(filterTimeZones('   ', ZONES, 'Europe/Berlin'), ['', ...ZONES]);
});

test('filterTimeZones finds zones by part of their name, ignoring case and underscores', () => {
  assert.deepEqual(filterTimeZones('tokyo', ZONES, 'Europe/Berlin'), ['Asia/Tokyo']);
  assert.deepEqual(filterTimeZones('TOKYO', ZONES, 'Europe/Berlin'), ['Asia/Tokyo']);
  assert.deepEqual(filterTimeZones('new york', ZONES, 'Europe/Berlin'), ['America/New_York']);
  assert.deepEqual(filterTimeZones('new_york', ZONES, 'Europe/Berlin'), ['America/New_York']);
  assert.deepEqual(filterTimeZones('atlantis', ZONES, 'Europe/Berlin'), []);
});

test('filterTimeZones puts the best matches first: city, then any word, then any part', () => {
  // "new" starts the city New_York, a word of New_Salem's path, and is inside none other.
  assert.deepEqual(filterTimeZones('new', ZONES, 'Europe/Berlin'), ['America/New_York', 'America/North_Dakota/New_Salem']);
  // "par": the city Paris and Paramaribo, in list order.
  assert.deepEqual(filterTimeZones('par', ZONES, 'Europe/Berlin'), ['America/Paramaribo', 'Europe/Paris']);
  // "a" starts America/…, Asia/…, Australia/… (words), and is only inside Paris and Pacific/….
  assert.deepEqual(filterTimeZones('a', ZONES, 'Europe/Berlin'), ['America/Los_Angeles', 'America/New_York',
    'America/North_Dakota/New_Salem', 'America/Paramaribo', 'Asia/Tokyo', 'Australia/Sydney', 'Europe/Paris',
    'Pacific/Port_Moresby']);
  // An exact zone or city beats one that merely starts with it.
  assert.deepEqual(filterTimeZones('utc', ZONES, 'Europe/Berlin'), ['UTC']);
});

test('filterTimeZones keeps local time when the search names it or the browser\'s zone', () => {
  assert.deepEqual(filterTimeZones('local', ZONES, 'Europe/Berlin'), ['']);
  assert.deepEqual(filterTimeZones('browser', ZONES, 'Europe/Berlin'), ['']);
  assert.deepEqual(filterTimeZones('loc', ZONES, 'Europe/Berlin'), ['']);
  assert.deepEqual(filterTimeZones('berlin', ZONES, 'Europe/Berlin'), ['', 'Europe/Berlin']);
  assert.deepEqual(filterTimeZones('berlin', ZONES, 'Asia/Tokyo'), ['Europe/Berlin']);
});

test('nextActive moves the highlight with the arrow and page keys and stops at the ends', () => {
  assert.equal(nextActive('ArrowDown', -1, 5), 0);
  assert.equal(nextActive('ArrowDown', 0, 5), 1);
  assert.equal(nextActive('ArrowDown', 4, 5), 4);
  assert.equal(nextActive('ArrowUp', 3, 5), 2);
  assert.equal(nextActive('ArrowUp', 0, 5), 0);
  assert.equal(nextActive('ArrowUp', -1, 5), 4);
  assert.equal(nextActive('PageDown', 0, 20), 8);
  assert.equal(nextActive('PageDown', 15, 20), 19);
  assert.equal(nextActive('PageUp', 5, 20), 0);
  assert.equal(nextActive('Home', 3, 5), 0);
  assert.equal(nextActive('End', 0, 5), 4);
});

test('nextActive leaves other keys and empty lists alone', () => {
  assert.equal(nextActive('a', 1, 5), null);
  assert.equal(nextActive('Enter', 1, 5), null);
  assert.equal(nextActive('ArrowDown', -1, 0), null);
});

test('zoneOffset names the zone\'s offset from UTC at a moment', () => {
  const winter = Date.parse('2026-01-15T12:00:00Z');
  const summer = Date.parse('2026-07-15T12:00:00Z');
  assert.equal(zoneOffset('UTC', winter), 'UTC');
  assert.equal(zoneOffset('Asia/Tokyo', winter), 'UTC+9');
  assert.equal(zoneOffset('Asia/Kolkata', winter), 'UTC+5:30');
  assert.equal(zoneOffset('Europe/Berlin', winter), 'UTC+1');
  assert.equal(zoneOffset('Europe/Berlin', summer), 'UTC+2');
  assert.equal(zoneOffset('Mars/Olympus', winter), '');
});

test('historyZoneNote is silent when the server used the picked zone', () => {
  assert.equal(historyZoneNote('Europe/Berlin', 'Europe/Berlin'), null);
  assert.equal(historyZoneNote('UTC', undefined), null);
});

test('historyZoneNote explains a fallback to UTC', () => {
  assert.equal(historyZoneNote('America/Ciudad_Juarez', 'UTC'), 'Days are UTC dates: the server does not know America/Ciudad_Juarez.');
  // An older server that ignores ?tz= answers without timeZone: its days are UTC.
  assert.match(historyZoneNote('Europe/Berlin', undefined)!, /^Days are UTC dates/);
});

test('fetchHistory asks for the zone and has no note when the server used it', async () => {
  const paths: string[] = [];
  const rpc = async (_method: string, path: string) => {
    paths.push(path);
    return { timeZone: 'Asia/Tokyo' };
  };
  const { history, note } = await fetchHistory(rpc, 'Asia/Tokyo');
  assert.deepEqual(paths, ['history?days=30&tz=Asia%2FTokyo']);
  assert.deepEqual(history, { timeZone: 'Asia/Tokyo' });
  assert.equal(note, null);
});

test('fetchHistory judges a fallback against the zone it asked for', async () => {
  const rpc = async () => ({ timeZone: 'UTC' });
  assert.equal(
    (await fetchHistory(rpc, 'America/Ciudad_Juarez')).note,
    'Days are UTC dates: the server does not know America/Ciudad_Juarez.',
  );
});
